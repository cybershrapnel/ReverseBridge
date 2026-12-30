<div align="center">

# ReverseBridge

### Turn any logged-in web chat AI into a local API — so your local model can consult frontier models when it gets stuck.

[![Release](https://img.shields.io/github/v/release/cybershrapnel/ReverseBridge?label=release&color=6D8DFF)](https://github.com/cybershrapnel/ReverseBridge/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Chrome MV3](https://img.shields.io/badge/chrome-MV3-4285F4)](https://developer.chrome.com/docs/extensions/mv3/)
[![Platform: Windows](https://img.shields.io/badge/platform-Windows-0078D6)](https://github.com/cybershrapnel/ReverseBridge/releases/latest)
![Deps: zero](https://img.shields.io/badge/deps-zero-brightgreen)

**Google AI Mode · ChatGPT · Claude · Grok · Meta AI — five brains, one endpoint.**

</div>

---

Local models are capable but hit walls — loops, stale knowledge, hard problems. **ReverseBridge** keeps your local model as the driver and gives it a *crutch*: a local endpoint that consults a frontier model's real web UI on demand. A Chrome extension drives the logged-in page exactly like a human (**type → wait → copy**), and a tiny native server exposes it as plain **REST + OpenAI-compatible** APIs any agent can call.

<p align="center">
  <img src="docs/popup.png" alt="ReverseBridge extension popup with live provider status" width="330">
</p>

<p align="center"><em>The extension popup — live server/bridge status, all five providers, a built-in test box, and one-click quick-start. (Real screenshot, live status.)</em></p>

## 🧠 How it works

<p align="center">
  <img src="docs/architecture.png" alt="ReverseBridge architecture: local AI to server to Chrome extension to frontier AI sites" width="900">
</p>

1. Your local tool `POST /ask` to the **ReverseBridge server** — a single native `.exe` that lives in your system tray.
2. The server routes the job over a **WebSocket** to your **Chrome extension**.
3. The extension **drives the real chat tab** — types the prompt, waits for the reply, copies it.
4. The answer flows back to your local model. Request in, frontier answer out.

## ⚠️ Terms of Service — read this first

> [!WARNING]
> Automating commercial AI chat interfaces **may violate those platforms' Terms of Service**, depending on each platform's current TOS and how you use this software. **You are responsible for your own use.**
> - **Use a throwaway account.** Do *not* point this at a paid or important account.
> - Keep usage at human-ish rates — a consult-when-stuck tool, not a firehose or a scraping backend.
> - Provided "as is" for personal/local use. Review each platform's TOS before use.

The extension shows this warning on first run (dismiss once with **OK**).

## 🚀 Quick start — the .exe (no Python needed)

### 1 · Download & run the server

📦 **[Download ReverseBridge-v0.2.20.zip](https://github.com/cybershrapnel/ReverseBridge/releases/download/v0.2.20/ReverseBridge-v0.2.20.zip)** (~700 KB) — or grab any version from [Releases](https://github.com/cybershrapnel/ReverseBridge/releases/latest).

Unzip, then **double-click `ReverseBridge.exe`**. A bridge icon settles into your **system tray** — right-click it for status / **Quit**, and the tooltip shows the live bridge count. The server is up at `http://127.0.0.1:8765`.

<details>
<summary>Non-default ports</summary>

`ReverseBridge.exe --http-port 9000 --ws-port 9001` — the WebSocket hub listens on its own port (the extension defaults to HTTP port + 1).
</details>

### 2 · Load the Chrome extension

1. Open `chrome://extensions`
2. Toggle **Developer mode** (top-right corner)
3. Click **Load unpacked**
4. Select the **`extension/`** folder from the unzip
5. Pin the ReverseBridge icon — the popup shows live server / bridge / provider status

> After any update, hit the ⟳ refresh on the extension card in `chrome://extensions`.

### 3 · Sign in to the AI services you want

Open + log in to whichever you'll consult: **Google** (AI Mode), **ChatGPT**, **Claude**, **Grok**, **Meta AI**. The extension opens/uses a tab per query — it needs you signed in. 👉 **Throwaway accounts recommended** (see the TOS note above).

### 4 · Ask it something

```bash
curl -s http://127.0.0.1:8765/ask \
  -H "Content-Type: application/json" \
  -d '{"prompt":"how do I resolve a git merge conflict in package-lock.json","provider":"openai-rapi","timeout":240}'
```

…or just use the built-in **Try it** box in the extension popup.

## ✨ What you get

- **Single-file native server** — `ReverseBridge.exe`, zero runtime dependencies, system-tray icon with live status + quit.
- **Five providers behind one API** — Google AI Mode, ChatGPT, Claude, Grok, Meta AI.
- **OpenAI-compatible** — point any OpenAI client at `base_url=http://127.0.0.1:8765/v1`.
- **Human-like driving** — the extension types / waits / copies on the real page; copy-capture extraction survives UI churn.
- **Server-down detection** — the popup warns you with quick-start steps when the server isn't running.
- **Durable jobs** — requests survive Chrome service-worker churn; the bridge self-heals and reconnects.
- **Hermes skill included** — teaches Hermes when and how to consult the bridge safely.

## 🎛 Providers

| Provider (aliases) | Site | Best for |
|---|---|---|
| `google-rapi` (`google`, `gemini`) | Google AI Mode | Research, current events, web synthesis |
| `openai-rapi` (`openai`, `chatgpt`) | ChatGPT | General reasoning, coding, long-form |
| `claude-rapi` (`claude`, `anthropic`) | Claude | Careful analysis, code review, writing |
| `grok-rapi` (`grok`, `xai`) | Grok | Specific technical questions, real-time / X |
| `meta-rapi` (`meta`, `facebook`, `llama`) | Meta AI | General questions |

> **Tips:** for open-ended *research*, use `google-rapi`. Grok Fast answers specific questions well but tends to return suggestion cards for broad research prompts. Claude's first query after idle can be slow (cold tab) — the server waits up to 300s before giving up.

## 🔌 API

| Endpoint | Purpose |
|---|---|
| `POST /ask` | `{"prompt":"...","provider":"google-rapi","timeout":240}` → `{"ok":true,"answer":"...","elapsed_s":12.3,"extract":{...}}` |
| `POST /v1/chat/completions` | OpenAI-compatible — the `model` field picks the provider, the **last user message** is the prompt |
| `GET /health` | server + bridge + provider status |
| `GET /providers` | connected sites · `GET /` → service info |

Errors: `503` no bridge / no matching site · `504` timeout · `502` bridge error · `400` bad request.

## 🤖 Use with Hermes

This repo ships a **Hermes skill** in [`skill/reverse-api-bridge/`](skill/reverse-api-bridge/). Load that folder into Hermes and it knows how to consult the bridge — provider choice, the get-unstuck workflow, and safety rules for treating answers as untrusted. Then just say:

```
use google-rapi: <topic>
```

…or let Hermes reach for the bridge when it's looping. The extension's **Help** panel carries the same instructions.

## 🐍 Python instead of the .exe (alternative)

Prefer no binary, or running straight from source? The stdlib-only Python server speaks the **identical protocol**:

```bash
python server/reverse_api.py
```

No pip installs. *(The `.exe` is the recommended path — Python is the fallback / dev option.)*

## 🛠 Build from source

**C++ server (Windows, MinGW-w64):**

```bash
winget install BrechtSanders.WinLibs.POSIX.UCRT   # provides g++ + windres
cd cpp
build.cmd                                          # -> ReverseBridge.exe
```

## 📁 Repo structure

```
ReverseBridge/
├── extension/     Chrome MV3 extension (popup + per-site content agents)
├── cpp/           Native C++ server + tray icon + build script
├── server/        Python reference server + mock bridge
├── skill/         Hermes skill (reverse-api-bridge)
├── tools/         Test harnesses
├── docs/          README images
├── README.md · LICENSE · .gitignore
```

## ⚖️ Limitations & honesty

- Latency is whatever the web UI takes (typically 10–120s per query).
- One job at a time per bridge; extra requests queue (max 8).
- Sites may serve captchas to automated pages — solve them manually in that tab.
- The extension drives a real logged-in page; keep it at human-ish rates.
- Web-AI frontends change constantly; adapters are text/heuristic-based to survive churn, but expect occasional tuning.

## 📄 License

MIT — see [LICENSE](LICENSE). Provided "as is" without warranty; see the Terms-of-Service note above.

---

<div align="center">
NanoCheeZe Software · cybershrapnel + Hermes
</div>