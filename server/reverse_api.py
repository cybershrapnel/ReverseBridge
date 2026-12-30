#!/usr/bin/env python3
"""
ReverseBridge — local reverse-API server (stdlib only, zero dependencies).

A browser bridge (the ReverseBridge Chrome extension driving Google AI Mode)
connects over WebSocket. This server exposes that bridge as real HTTP
endpoints — including an OpenAI-compatible /v1/chat/completions — so any
local model or agent can ask a frontier-model web UI for help.

    ┌────────────┐  HTTP   ┌─────────────────┐  WebSocket  ┌──────────────────────┐
    │ local model│ ──────► │  reverse_api.py │ ◄─────────► │ Chrome + extension   │
    │ / agent    │ /ask or │  127.0.0.1:8765 │   :8766     │ Google AI Mode tab   │
    └────────────┘  /v1/…  └─────────────────┘             └──────────────────────┘

Run:
    python reverse_api.py                     # http :8765, ws :8766
    python reverse_api.py --http-port 9000 --ws-port 9001

Endpoints:
    GET  /                       service info
    GET  /health                 {"ok":bool,"bridges":N,"queue":N,"uptime_s":N}
    POST /ask                    {"prompt":"...","timeout":180} -> {"ok":true,"answer":"..."}
    POST /v1/chat/completions    OpenAI-compatible; uses the last user message
"""

import argparse
import base64
import hashlib
import json
import logging
import socket
import struct
import sys
import threading
import time
import uuid
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

log = logging.getLogger("reversebridge")

# --------------------------------------------------------------------------
# Shared state
# --------------------------------------------------------------------------

bridges = []            # list[Bridge]
bridges_lock = threading.Lock()

futures = {}            # job_id -> {"event": Event, "box": dict}
futures_lock = threading.Lock()

pending = deque()       # jobs waiting for a free bridge
job_by_id = {}
pending_lock = threading.Lock()

MAX_QUEUE = 8
DEFAULT_TIMEOUT = 240.0
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

# Provider name -> bridge site name. Bridges announce their site in 'hello';
# requests name a provider (or a literal site) and are routed to matching
# bridges. Adding a new web-AI provider = build its content adapter + alias here.
PROVIDER_SITES = {
    "google": "google-ai-mode",
    "google-rapi": "google-ai-mode",
    "gemini": "google-ai-mode",
    "openai": "chatgpt-web",
    "openai-rapi": "chatgpt-web",
    "chatgpt": "chatgpt-web",
    "claude": "claude-web",
    "claude-rapi": "claude-web",
    "anthropic": "claude-web",
    "grok": "grok-web",
    "grok-rapi": "grok-web",
    "xai": "grok-web",
    "meta": "meta-web",
    "meta-rapi": "meta-web",
    "facebook": "meta-web",
    "llama": "meta-web",
}


def resolve_site(provider):
    if not provider:
        return "google-ai-mode"
    p = str(provider).strip().lower()
    return PROVIDER_SITES.get(p, p)


def bridge_sites(b):
    """Sites this bridge can serve: hello 'sites' list, or legacy 'site'."""
    info = b.info or {}
    if isinstance(info.get("sites"), list) and info["sites"]:
        return [str(s) for s in info["sites"]]
    s = info.get("site")
    return [s] if s else []


class Bridge:
    """One connected extension (via its background service worker)."""

    def __init__(self, conn, addr):
        self.conn = conn
        self.addr = addr
        self.send_lock = threading.Lock()
        self.alive = True
        self.busy_job = None
        self.info = {}
        self.last_seen = time.time()

    def send_frame(self, opcode, payload):
        with self.send_lock:
            n = len(payload)
            if n < 126:
                head = bytes((0x80 | opcode, n))
            elif n < 65536:
                head = bytes((0x80 | opcode, 126)) + struct.pack(">H", n)
            else:
                head = bytes((0x80 | opcode, 127)) + struct.pack(">Q", n)
            self.conn.sendall(head + payload)  # server frames are unmasked

    def send(self, obj):
        self.send_frame(0x1, json.dumps(obj).encode("utf-8"))

    def close(self):
        try:
            self.conn.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.conn.close()
        except OSError:
            pass


# --------------------------------------------------------------------------
# Minimal WebSocket framing (RFC 6455 subset: text/ping/pong/close + fragments)
# --------------------------------------------------------------------------

def _recv_exact(conn, n, buf):
    while len(buf) < n:
        chunk = conn.recv(65536)
        if not chunk:
            raise ConnectionError("socket closed")
        buf += chunk
    return buf[:n], buf[n:]


def ws_handshake(conn):
    """Do the HTTP upgrade. Returns True on success."""
    data = b""
    while b"\r\n\r\n" not in data:
        b = conn.recv(1)
        if not b:
            return False
        data += b
    lines = data.decode("latin-1").split("\r\n")
    headers = {}
    for ln in lines[1:]:
        if ":" in ln:
            k, v = ln.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    if headers.get("upgrade", "").lower() != "websocket" or "sec-websocket-key" not in headers:
        conn.sendall(b"HTTP/1.1 400 Bad Request\r\n\r\n")
        return False
    accept = base64.b64encode(
        hashlib.sha1((headers["sec-websocket-key"] + WS_GUID).encode()).digest()
    ).decode()
    conn.sendall(
        ("HTTP/1.1 101 Switching Protocols\r\n"
         "Upgrade: websocket\r\n"
         "Connection: Upgrade\r\n"
         f"Sec-WebSocket-Accept: {accept}\r\n\r\n").encode()
    )
    return True


def bridge_reader(bridge):
    """Read loop for one bridge: dispatch results, answer pings."""
    buf = b""
    frag_op = None
    frag = b""
    try:
        while bridge.alive:
            hdr, buf = _recv_exact(bridge.conn, 2, buf)
            b0, b1 = hdr[0], hdr[1]
            fin = bool(b0 & 0x80)
            op = b0 & 0x0F
            masked = bool(b1 & 0x80)
            ln = b1 & 0x7F
            if ln == 126:
                ext, buf = _recv_exact(bridge.conn, 2, buf)
                ln = struct.unpack(">H", ext)[0]
            elif ln == 127:
                ext, buf = _recv_exact(bridge.conn, 8, buf)
                ln = struct.unpack(">Q", ext)[0]
            mask = b""
            if masked:
                mask, buf = _recv_exact(bridge.conn, 4, buf)
            payload = b""
            if ln:
                payload, buf = _recv_exact(bridge.conn, ln, buf)
            if masked:
                payload = bytes(c ^ mask[i % 4] for i, c in enumerate(payload))

            if op == 0x8:    # close
                raise ConnectionError("close frame")
            if op == 0x9:    # ws-level ping -> pong
                bridge.send_frame(0xA, payload)
                continue
            if op == 0xA:    # pong
                continue

            # text / binary / continuation
            if op == 0x0:
                if frag_op is None:
                    raise ConnectionError("unexpected continuation")
                frag += payload
                if not fin:
                    continue
                msg_op, frag_op = frag_op, None
                payload = frag
                frag = b""
            elif op in (0x1, 0x2):
                if not fin:
                    frag_op, frag = op, payload
                    continue
                msg_op = op
            else:
                continue

            if msg_op != 0x1:
                continue  # we only speak JSON text

            bridge.last_seen = time.time()
            try:
                m = json.loads(payload.decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                log.warning("bridge %s sent non-JSON; ignoring", bridge.addr)
                continue

            t = m.get("type")
            if t == "hello":
                bridge.info = m
                log.info("bridge hello from %s: %s", bridge.addr, m.get("client", "?"))
            elif t == "pong":
                pass
            elif t in ("result", "error"):
                handle_result(bridge, m)
            elif t == "heal":
                log.info("heal[%s]: %s", m.get("job_id", "?"), m.get("info", "?"))
            else:
                log.debug("bridge %s: unknown type %r", bridge.addr, t)
    except (ConnectionError, OSError) as e:
        log.info("bridge %s disconnected: %s", bridge.addr, e)
    finally:
        bridge.alive = False
        bridge.close()
        with bridges_lock:
            if bridge in bridges:
                bridges.remove(bridge)
        fail_bridge_jobs(bridge, "bridge disconnected mid-job (service-worker churn)")


# --------------------------------------------------------------------------
# Job plumbing
# --------------------------------------------------------------------------

def fail_bridge_jobs(bridge, reason):
    """Fast-fail any job that was in flight on a bridge that just went away,
    so callers get an error instead of waiting out the full timeout."""
    jid = bridge.busy_job
    if not jid:
        return
    bridge.busy_job = None
    with futures_lock:
        fut = futures.get(jid)
    if fut:
        fut["box"] = {"error": reason}
        fut["event"].set()


def handle_result(bridge, m):
    jid = m.get("job_id")
    with futures_lock:
        fut = futures.get(jid)
    if not fut:
        log.debug("result for unknown/abandoned job %s", jid)
        return
    fut["box"] = {
        "answer": m.get("answer"),
        "error": m.get("error"),
        "extract": m.get("extract"),
    }
    ans = m.get("answer") or ""
    log.info("job %s %s (%d chars, extract=%s)", jid,
             "done" if not m.get("error") else "failed: " + str(m.get("error"))[:120],
             len(ans), (m.get("extract") or {}).get("strategy", "?"))
    fut["event"].set()
    bridge.busy_job = None


def submit_job(prompt, timeout, provider=None):
    """Queue a job and wait for a bridge serving `provider`. Returns (answer, error, job_id, elapsed_s)."""
    site = resolve_site(provider)
    with bridges_lock:
        matching = [b for b in bridges if b.alive and site in bridge_sites(b)]
    if not matching:
        known = sorted({s for b in bridges if b.alive for s in bridge_sites(b)})
        if provider:
            err = (f"no bridge for provider '{provider}' (site '{site}') — "
                   f"connected sites: {known or 'none'}")
        else:
            err = ("no bridge connected — start reverse_api.py AND open google.com "
                   "in Chrome with the ReverseBridge extension")
        return (None, err, None, 0.0, None)

    job_id = uuid.uuid4().hex[:12]
    ev = threading.Event()
    job = {"id": job_id, "prompt": prompt, "site": site, "dead": False}
    with futures_lock:
        futures[job_id] = {"event": ev, "box": {}}
    with pending_lock:
        if len(pending) >= MAX_QUEUE:
            futures.pop(job_id, None)
            return (None, "server queue full — try again later", None, 0.0, None)
        pending.append(job)
        job_by_id[job_id] = job

    t0 = time.time()
    done = ev.wait(timeout)
    with futures_lock:
        fut = futures.pop(job_id, None)
    elapsed = round(time.time() - t0, 1)

    if not done:
        with pending_lock:
            job["dead"] = True
            j = job_by_id.pop(job_id, None)
            # release the bridge this job went to — otherwise it stays busy
            # forever and can never serve another job (a late result will
            # clear it harmlessly if one still arrives)
            b = (j or job).get("bridge")
            if b is not None:
                b.busy_job = None
        log.warning("job %s timed out after %ss", job_id, timeout)
        return (None, f"timeout after {timeout}s waiting for the bridge", job_id, elapsed, None)

    box = fut["box"] if fut else {}
    if box.get("error"):
        return (None, box["error"], job_id, elapsed, None)
    answer = (box.get("answer") or "").strip()
    if not answer:
        return (None, "bridge returned an empty answer", job_id, elapsed, None)
    return (answer, None, job_id, elapsed, box.get("extract"))


def dispatch_loop():
    """Hand queued jobs to free bridges whose site matches the job's provider."""
    while True:
        time.sleep(0.2)
        with bridges_lock:
            free = [b for b in bridges if b.alive and b.busy_job is None]
        if not free:
            continue
        dispatched = None
        with pending_lock:
            for job in list(pending):
                if job.get("dead"):
                    continue
                site = job.get("site")
                b = next((x for x in free if site in bridge_sites(x)), None)
                if b:
                    try:
                        pending.remove(job)
                    except ValueError:
                        continue
                    job["dispatched_at"] = time.time()
                    b.busy_job = job["id"]
                    job["bridge"] = b
                    dispatched = (job, b)
                    break
        if not dispatched:
            continue
        job, b = dispatched
        try:
            b.send({"type": "ask", "job_id": job["id"], "prompt": job["prompt"],
                    "site": job.get("site")})
            log.info("job %s -> bridge %s site=%s (%d chars)",
                     job["id"], b.addr, job.get("site"), len(job["prompt"]))
        except OSError:
            b.busy_job = None
            b.alive = False


def ping_loop():
    """App-level ping; drop bridges that go silent."""
    while True:
        time.sleep(20)
        with bridges_lock:
            bs = list(bridges)
        now = time.time()
        for b in bs:
            if now - b.last_seen > 90:
                log.info("bridge %s silent >90s — dropping", b.addr)
                b.alive = False
                b.close()
                with bridges_lock:
                    if b in bridges:
                        bridges.remove(b)
                fail_bridge_jobs(b, "bridge silent >90s")
            else:
                try:
                    b.send({"type": "ping"})
                except OSError:
                    b.alive = False


def ws_accept_loop(host, port):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((host, port))
    srv.listen(8)
    log.info("WebSocket bridge hub listening on ws://%s:%d", host, port)
    while True:
        conn, addr = srv.accept()
        try:
            conn.settimeout(10)
            if not ws_handshake(conn):
                conn.close()
                continue
            conn.settimeout(None)
            b = Bridge(conn, addr)
            with bridges_lock:
                bridges.append(b)
            log.info("bridge connected from %s (%d total)", addr, len(bridges))
            threading.Thread(target=bridge_reader, args=(b,), daemon=True).start()
        except OSError as e:
            log.warning("handshake failed from %s: %s", addr, e)
            try:
                conn.close()
            except OSError:
                pass


# --------------------------------------------------------------------------
# HTTP API
# --------------------------------------------------------------------------

def openai_response(job_id, prompt, answer):
    pt = max(1, len(prompt) // 4)
    ct = max(1, len(answer) // 4)
    return {
        "id": "chatcmpl-" + (job_id or uuid.uuid4().hex[:12]),
        "object": "chat.completion",
        "created": int(time.time()),
        "model": "google-ai-mode",
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": answer},
            "finish_reason": "stop",
        }],
        "usage": {"prompt_tokens": pt, "completion_tokens": ct, "total_tokens": pt + ct},
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "ReverseBridge/0.1"

    def log_message(self, fmt, *args):
        log.info("http %s %s", self.address_string(), fmt % args)

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/health":
            with bridges_lock:
                blist = [{"sites": bridge_sites(b),
                          "client": (b.info or {}).get("client"),
                          "v": (b.info or {}).get("v"),
                          "busy": bool(b.busy_job)} for b in bridges if b.alive]
            with pending_lock:
                nq = len(pending)
            self._json(200, {
                "ok": len(blist) > 0,
                "bridges": len(blist),
                "bridge_list": blist,
                "providers": sorted({s for x in blist for s in x["sites"]}),
                "queue": nq,
                "uptime_s": round(time.time() - START_TIME, 1),
            })
        elif path == "/providers":
            with bridges_lock:
                sites = {}
                for b in bridges:
                    if b.alive:
                        for s in bridge_sites(b) or ["unknown"]:
                            sites[s] = sites.get(s, 0) + 1
            self._json(200, {"providers": sites,
                             "known": sorted(set(PROVIDER_SITES)),
                             "note": "requests route to bridges announcing a matching site"})
        elif path == "/":
            self._json(200, {
                "service": "ReverseBridge",
                "version": "0.1.0",
                "description": "local reverse-API backed by a Chrome bridge driving Google AI Mode",
                "endpoints": {
                    "ask": "POST /ask  {\"prompt\": \"...\", \"timeout\": 180, \"provider\": \"google\"}",
                    "openai": "POST /v1/chat/completions  (OpenAI-compatible; 'model' picks the provider)",
                    "providers": "GET /providers",
                    "health": "GET /health",
                },
            })
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        try:
            ln = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(ln) or b"{}")
        except (ValueError, OSError):
            return self._json(400, {"error": "invalid JSON body"})

        if path == "/ask":
            prompt = str(body.get("prompt") or "").strip()
            if not prompt:
                return self._json(400, {"error": "prompt required"})
            try:
                timeout = float(body.get("timeout", DEFAULT_TIMEOUT))
            except (TypeError, ValueError):
                timeout = DEFAULT_TIMEOUT
            timeout = max(5.0, min(timeout, 600.0))
            answer, err, job_id, elapsed, meta = submit_job(prompt, timeout, body.get("provider"))
            if err:
                code = 504 if err.startswith("timeout") else (503 if "no bridge" in err or "no google" in err else 502)
                return self._json(code, {"ok": False, "error": err, "job_id": job_id})
            return self._json(200, {"ok": True, "answer": answer, "job_id": job_id,
                                     "elapsed_s": elapsed, "extract": meta or {}})

        if path == "/v1/chat/completions":
            msgs = body.get("messages") or []
            prompt = None
            for m in reversed(msgs):
                if isinstance(m, dict) and m.get("role") == "user":
                    c = m.get("content")
                    if isinstance(c, list):
                        c = " ".join(p.get("text", "") for p in c if isinstance(p, dict))
                    prompt = str(c or "").strip()
                    if prompt:
                        break
            if not prompt:
                return self._json(400, {"error": "no user message found in messages[]"})
            answer, err, job_id, elapsed, _meta = submit_job(
                prompt, DEFAULT_TIMEOUT, body.get("provider") or body.get("model"))
            if err:
                code = 504 if err.startswith("timeout") else (503 if "no bridge" in err else 502)
                return self._json(code, {"error": {"message": err, "type": "reversebridge_error"}})
            return self._json(200, openai_response(job_id, prompt, answer))

        self._json(404, {"error": "not found"})


START_TIME = time.time()


def main():
    global DEFAULT_TIMEOUT
    ap = argparse.ArgumentParser(description="ReverseBridge local server")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--http-port", type=int, default=8765)
    ap.add_argument("--ws-port", type=int, default=8766)
    ap.add_argument("--timeout", type=float, default=240.0,
                    help="default per-job timeout in seconds")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args()
    DEFAULT_TIMEOUT = args.timeout

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)-7s %(message)s",
        datefmt="%H:%M:%S",
    )

    threading.Thread(target=ws_accept_loop, args=(args.host, args.ws_port), daemon=True).start()
    threading.Thread(target=dispatch_loop, daemon=True).start()
    threading.Thread(target=ping_loop, daemon=True).start()

    httpd = ThreadingHTTPServer((args.host, args.http_port), Handler)
    log.info("ReverseBridge HTTP API on http://%s:%d  (ws hub on :%d)",
             args.host, args.http_port, args.ws_port)
    log.info("waiting for a bridge — open google.com in Chrome with the extension")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        log.info("shutting down")


if __name__ == "__main__":
    main()
