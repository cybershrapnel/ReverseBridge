#!/usr/bin/env python3
"""
Mock ReverseBridge bridge — connects to reverse_api.py over WebSocket and
answers jobs with canned text. For testing the server without Chrome.

    python fake_bridge.py                    # echo-style answers
    python fake_bridge.py --no-answer        # connect but never answer (timeout tests)
    python fake_bridge.py --ws-port 8766
"""

import argparse
import base64
import hashlib
import json
import os
import socket
import struct
import sys
import time


class Buf:
    def __init__(self):
        self.data = b""

    def read(self, n):
        while len(self.data) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("closed")
            self.data += chunk
        out, self.data = self.data[:n], self.data[n:]
        return out


def ws_connect(host, port):
    key = base64.b64encode(os.urandom(16)).decode()
    req = (
        f"GET / HTTP/1.1\r\n"
        f"Host: {host}:{port}\r\n"
        f"Upgrade: websocket\r\n"
        f"Connection: Upgrade\r\n"
        "Sec-WebSocket-Key: " + key + "\r\n"
        f"Sec-WebSocket-Version: 13\r\n\r\n"
    )
    s = socket.create_connection((host, port), timeout=10)
    s.sendall(req.encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = s.recv(1)
        if not chunk:
            raise ConnectionError("server closed during handshake")
        buf += chunk
    status = buf.split(b"\r\n", 1)[0].decode()
    if "101" not in status:
        raise ConnectionError(f"handshake failed: {status}")
    # verify accept header
    accept = base64.b64encode(
        hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
    ).decode()
    if accept.encode() not in buf:
        raise ConnectionError("bad Sec-WebSocket-Accept")
    return s


def ws_send(s, text):
    payload = text.encode("utf-8")
    n = len(payload)
    mask = os.urandom(4)
    if n < 126:
        head = bytes((0x81, 0x80 | n))
    elif n < 65536:
        head = bytes((0x81, 0x80 | 126)) + struct.pack(">H", n)
    else:
        head = bytes((0x81, 0x80 | 127)) + struct.pack(">Q", n)
    masked = bytes(c ^ mask[i % 4] for i, c in enumerate(payload))
    s.sendall(head + mask + masked)


def ws_recv(sock, buf):
    """One frame -> (opcode, payload). Handles masked client frames (we don't
    send any, but be tolerant) and extended lengths."""
    while True:
        hdr = buf.read(2)
        op = hdr[0] & 0x0F
        masked = bool(hdr[1] & 0x80)
        ln = hdr[1] & 0x7F
        if ln == 126:
            ln = struct.unpack(">H", buf.read(2))[0]
        elif ln == 127:
            ln = struct.unpack(">Q", buf.read(8))[0]
        mask = buf.read(4) if masked else b""
        payload = buf.read(ln) if ln else b""
        if masked:
            payload = bytes(c ^ mask[i % 4] for i, c in enumerate(payload))
        if op != 0x0:  # we never fragment; return data frames only
            return op, payload


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--ws-port", type=int, default=8766)
    ap.add_argument("--no-answer", action="store_true", help="connect but never answer")
    ap.add_argument("--site", default="google-ai-mode", help="bridge site name announced in hello")
    ap.add_argument("--sites", default=None, help="comma-separated site list (modern hello)")
    args = ap.parse_args()

    s = ws_connect(args.host, args.ws_port)
    buf = Buf()
    buf.sock = s
    print(f"[fake-bridge] connected to {args.host}:{args.ws_port}", flush=True)
    hello = {"type": "hello", "role": "bridge", "client": "fake_bridge.py"}
    if args.sites:
        hello["sites"] = [x.strip() for x in args.sites.split(",") if x.strip()]
    else:
        hello["site"] = args.site
    ws_send(s, json.dumps(hello))

    while True:
        try:
            op, payload = ws_recv(s, buf)
        except ConnectionError:
            print("[fake-bridge] disconnected", flush=True)
            return 1
        if op == 0x8:
            return 0
        if op == 0x9:
            continue  # server pings are app-level in our protocol; ignore ws pings
        if op != 0x1:
            continue
        try:
            m = json.loads(payload.decode())
        except ValueError:
            continue
        t = m.get("type")
        if t == "ping":
            ws_send(s, json.dumps({"type": "pong"}))
        elif t == "ask":
            jid = m.get("job_id")
            if args.no_answer:
                print(f"[fake-bridge] got job {jid} — staying silent (--no-answer)", flush=True)
                continue
            time.sleep(0.5)
            answer = f"[mock-bridge] You said: {m.get('prompt', '')[:200]}"
            ws_send(s, json.dumps({"type": "result", "job_id": jid, "answer": answer,
                                   "extract": {"strategy": "mock"}}))
            print(f"[fake-bridge] answered job {jid}", flush=True)


if __name__ == "__main__":
    sys.exit(main())
