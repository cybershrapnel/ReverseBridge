#!/bin/bash
# Multi-site bridge test: one mock announcing BOTH sites via the modern hello.
cd "$(dirname "$0")/../server" || exit 1
python fake_bridge.py --sites "google-ai-mode,chatgpt-web" > "$TMPDIR/rb_ms.log" 2>&1 & FAKE=$!
sleep 1.5

echo "=== health (mock announces both sites) ==="
curl -s http://127.0.0.1:8765/health; echo

echo "=== openai-rapi -> should route to the multi-site mock ==="
curl -s -X POST http://127.0.0.1:8765/ask -H "Content-Type: application/json" \
  -d '{"prompt":"chatgpt via multisite","provider":"openai-rapi","timeout":30}'; echo

echo "=== google-rapi -> same mock serves it too ==="
curl -s -X POST http://127.0.0.1:8765/ask -H "Content-Type: application/json" \
  -d '{"prompt":"google via multisite","provider":"google-rapi","timeout":30}'; echo

kill $FAKE 2>/dev/null
echo "=== done ==="
