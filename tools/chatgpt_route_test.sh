#!/bin/bash
# Provider-routing proof for the future ChatGPT adapter (mock bridge).
cd "$(dirname "$0")/../server" || exit 1
python fake_bridge.py --site chatgpt-web > "$TMPDIR/rb_ct.log" 2>&1 & FAKE=$!
sleep 1.5

echo "=== health (chatgpt-web mock attached) ==="
curl -s http://127.0.0.1:8765/health; echo

echo "=== ask provider=openai-rapi (should route to the chatgpt-web mock) ==="
curl -s -X POST http://127.0.0.1:8765/ask -H "Content-Type: application/json" \
  -d '{"prompt":"chatgpt routing test","provider":"openai-rapi","timeout":30}'; echo

echo "=== ask provider=google-rapi while only chatgpt bridge is up (should FAIL cleanly) ==="
curl -s -X POST http://127.0.0.1:8765/ask -H "Content-Type: application/json" \
  -d '{"prompt":"wrong provider","provider":"google-rapi","timeout":10}'; echo

kill $FAKE 2>/dev/null
echo "=== done ==="
