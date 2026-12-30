#!/bin/bash
# End-to-end test: server + mock bridge client + HTTP round-trips + timeout path.
cd "$(dirname "$0")/../server" || exit 1
LOG1="$TMPDIR/rb1.log"; LOGF="$TMPDIR/rbf.log"; LOG2="$TMPDIR/rb2.log"; LOGF2="$TMPDIR/rbf2.log"

python reverse_api.py > "$LOG1" 2>&1 & SRV=$!
sleep 1.5

echo "=== 1. health, no bridges (expect ok:false) ==="
curl -s http://127.0.0.1:8765/health; echo

echo "=== 2. ask, no bridge (expect 503) ==="
curl -s -w "\nHTTP %{http_code}" -X POST http://127.0.0.1:8765/ask \
  -H "Content-Type: application/json" -d '{"prompt":"hi"}'; echo

echo "=== 3. start fake bridge ==="
python fake_bridge.py > "$LOGF" 2>&1 & FAKE=$!
sleep 1.5
curl -s http://127.0.0.1:8765/health; echo

echo "=== 4. ask with bridge (expect mock answer) ==="
curl -s -X POST http://127.0.0.1:8765/ask \
  -H "Content-Type: application/json" -d '{"prompt":"what is 2+2","timeout":30}'; echo

echo "=== 5. OpenAI-compatible endpoint ==="
curl -s -X POST http://127.0.0.1:8765/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"google-ai-mode","messages":[{"role":"system","content":"be helpful"},{"role":"user","content":"say hello"}]}'; echo

echo "=== 6. GET / info ==="
curl -s http://127.0.0.1:8765/; echo

kill $FAKE 2>/dev/null

echo "=== 7. timeout path (bridge that never answers, timeout=5) ==="
python reverse_api.py --http-port 8775 --ws-port 8776 > "$LOG2" 2>&1 & SRV2=$!
sleep 1
python fake_bridge.py --ws-port 8776 --no-answer > "$LOGF2" 2>&1 & FAKE2=$!
sleep 1
curl -s -w "\nHTTP %{http_code}" -X POST http://127.0.0.1:8775/ask \
  -H "Content-Type: application/json" -d '{"prompt":"never comes back","timeout":5}'; echo

kill $SRV $SRV2 $FAKE $FAKE2 2>/dev/null
sleep 0.5
echo "=== server log ==="
cat "$LOG1"
echo "=== fake bridge log ==="
cat "$LOGF"
