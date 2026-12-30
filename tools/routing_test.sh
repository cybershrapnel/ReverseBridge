#!/bin/bash
# Provider-routing test: mock bridge (site=google-ai-mode) + provider-field queries.
cd "$(dirname "$0")/../server" || exit 1
python fake_bridge.py > "$TMPDIR/rb_route.log" 2>&1 & FAKE=$!
sleep 1.5

echo "=== health (fake bridge announced as google-ai-mode) ==="
curl -s http://127.0.0.1:8765/health; echo

echo "=== providers ==="
curl -s http://127.0.0.1:8765/providers; echo

echo "=== ask provider=google-rapi (should route to mock, extract=mock) ==="
curl -s -X POST http://127.0.0.1:8765/ask -H "Content-Type: application/json" \
  -d '{"prompt":"routing test","provider":"google-rapi","timeout":30}'; echo

echo "=== ask provider=openai-rapi (should FAIL: no chatgpt-web bridge) ==="
curl -s -X POST http://127.0.0.1:8765/ask -H "Content-Type: application/json" \
  -d '{"prompt":"should fail","provider":"openai-rapi","timeout":10}'; echo

kill $FAKE 2>/dev/null
echo "=== done ==="
