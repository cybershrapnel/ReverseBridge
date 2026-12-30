# ReverseBridge

**Turn any public-facing web chat AI into a local API endpoint — so your local
model can consult frontier models (Google, ChatGPT, Claude, Grok, Meta) when
it's stuck, looping, or needs fresh information.**

The idea: local/open models are capable but hit walls — loops, stale knowledge,
hard problems. Instead of swapping models, keep your local model as the driver
and give it a *crutch*: a reverse-API endpoint that consults a frontier-model
web UI on demand. The extension operates the real logged-in page exactly like a
human (type → wait → copy), and a local server serves it as a plain REST /
OpenAI-compatible endpoint any agent can call.

```
┌────────────┐  HTTP   ┌──────────────────┐  WebSocket  ┌───────────────────────────┐
│ local model│ ──────► │   ReverseBridge  │ ◄─────────► │  Chrome + extension        │
│ / agent /  │  /ask   │     server       │    :8766    │  drives Google / ChatGPT / │
│  Hermes    │ /v1/... │  127.0.0.1:8765  │             │  Claude / Grok / Meta tabs │
└────────────┘         └──────────────────┘             └───────────────────────────┘
```

## ⚠️ Important — Terms of Service

Automating commercial AI chat interfaces **may violate those platforms' Terms
of Service**, depending on each platform's current TOS and how you use this
software. **You are responsible for your own use.**

- **Use a throwaway account.** Do **not** point this at a paid or important account.
- Use it at human-ish rates, as a consult-when-stuck tool — not a firehose or a scraping backend.
- This is provided "as is" for personal/local use. Review each platform's TOS before use.

The extension shows this warning on first run (dismiss with **OK**).

## What's in the box

| Path | What it is |
|---|---|
| `extension/` | Chrome MV3 extension. Background worker owns the WebSocket; a content-script agent per site drives the page. Polished popup with live status, a test box, help, and the TOS notice. |
| `cpp/` | Native C++ server — HTTP + WebSocket + **system-tray icon**. Zero dependencies; builds to a single `ReverseBridge.exe`. |
| `server/reverse_api.py` | Stdlib-only Python server (identical protocol). No pip installs. |
| `skill/reverse-api-bridge/` | A **Hermes skill** that teaches Hermes how to use the bridge. |
| `server/fake_bridge.py`, `tools/` | Test harnesses (mock bridge, browser test client). |

## Quick start

### 1 · Run the server

**Option A — native exe (recommended, no Python needed):**
- Grab `ReverseBridge.exe` from [Releases](../../releases) *(or build it — see below)*.
- Double-click it. A bridge icon appears in your **system tray** — right-click
  for status + **Quit**. Tooltip shows the live bridge count.
- It listens on `http://127.0.0.1:8765` (HTTP) and `:8766` (WebSocket hub).
- Change ports with `ReverseBridge.exe --http-port 9000 --ws-port 9001`.

**Option B — Python:**
```
python server/reverse_api.py
```

### 2 · Install the extension (Developer mode)

1. Open Chrome and go to `chrome://extensions`.
2. Toggle **Developer mode** (top-right corner).
3. Click **Load unpacked**.
4. Select the **`extension/`** folder from this repo.
5. Pin the ReverseBridge icon. The popup shows live server / bridge / provider
   status, a built-in test box, help, and the TOS notice.

> After any code change, hit the ⟳ refresh on the extension card in
> `chrome://extensions` to reload it.

### 3 · Sign in to the AI services you want to use

Open + log in to whichever of these you'll consult (in Chrome):
**Google** (AI Mode), **ChatGPT**, **Claude**, **Grok**, **Meta AI**. The
extension opens/uses a tab per query — it needs you signed in.
👉 **Throwaway accounts recommended** (see the TOS note above).

### 4 · Ask it something

```bash
curl -s http://127.0.0.1:8765/ask \
  -H "Content-Type: application/json" \
  -d '{"prompt":"how do I resolve a git merge conflict in package-lock.json","provider":"openai-rapi","timeout":240}'
```

## Providers

| Provider (aliases) | Site | Best for |
|---|---|---|
| `google-rapi` (`google`, `gemini`) | Google AI Mode | Research, current events, web synthesis |
| `openai-rapi` (`openai`, `chatgpt`) | ChatGPT | General reasoning, coding, long-form |
| `claude-rapi` (`claude`, `anthropic`) | Claude | Careful analysis, code review, writing |
| `grok-rapi` (`grok`, `xai`) | Grok | Specific technical questions, real-time/X |
| `meta-rapi` (`meta`, `facebook`, `llama`) | Meta AI | General questions |

> **Tip:** for open-ended *research*, use `google-rapi`. Grok Fast answers
> specific questions well but tends to return suggestion cards for broad
> research prompts.

## API

- `GET /health` → `{"ok":true,"bridges":1,"bridge_list":[...],"providers":[...],"queue":0,"uptime_s":...}`
- `POST /ask` → `{"prompt":"...","provider":"google-rapi","timeout":240}` → `{"ok":true,"answer":"...","job_id":"...","elapsed_s":12.3,"extract":{...}}`
- `POST /v1/chat/completions` → OpenAI-compatible; the `model` field picks the provider and the **last user message** is the prompt. Point any OpenAI client at `base_url=http://127.0.0.1:8765/v1`.
- `GET /providers` → connected sites. `GET /` → service info.

Errors: `503` no bridge / no matching site · `504` timeout · `502` bridge error · `400` bad request.

## Use with Hermes

ReverseBridge ships with a Hermes skill in **`skill/reverse-api-bridge/`**.
Load that folder into Hermes and it will know how to consult the bridge —
provider choice, the get-unstuck workflow, and the untrusted-answer safety
rules. Then just say **"use google-rapi: \<topic\>"** (or let Hermes reach for
it when it's looping). The extension's **Help** panel has the same instructions.

## Build from source

**C++ server (Windows, MinGW-w64):**
```
winget install BrechtSanders.WinLibs.POSIX.UCRT   # provides g++ + windres
cd cpp
build.cmd                                          # -> ReverseBridge.exe
```

**Python server:** nothing to build — `python server/reverse_api.py` (stdlib only).

## Repo structure

```
ReverseBridge/
├── extension/          Chrome MV3 extension (popup + per-site content agents)
├── cpp/                Native C++ server + tray icon + build script
├── server/             Python reference server + mock bridge
├── skill/              Hermes skill (reverse-api-bridge)
├── tools/              Test harnesses
├── README.md
├── LICENSE
└── .gitignore
```

## Limitations & honesty

- Latency is whatever the web UI takes (typically 10–120s per query).
- One job at a time per bridge; extra requests queue (max 8).
- Sites may serve captchas to automated pages — solve them manually in that tab.
- The extension drives a real logged-in page; keep it at human-ish rates.
- Web-AI frontends change constantly; adapters are text/heuristic-based to
  survive churn, but expect occasional tuning.

## License

MIT — see [LICENSE](LICENSE). Provided "as is" without warranty; see the
Terms-of-Service note above.

---
NanoCheeZe Software · cybershrapnel + Hermes