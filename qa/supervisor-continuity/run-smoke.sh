#!/bin/bash
# iPhone Supervisor chat continuity smoke on one Mac: the simulator app
# against an isolated QA hub with synthetic fixture decisions. Never touches
# ~/.openagi or the owner's main; no card is acted on. See README.md.
#   qa/supervisor-continuity/run-smoke.sh <out-dir> <simulator-udid> <lan-ip> [derived-data]
set -euo pipefail
OUT=$1; SIM=$2; HOST=$3; DERIVED=${4:-/tmp/openagi-continuity-ios}; PORT=${PORT:-47812}
REPO=$(cd "$(dirname "$0")/../.." && pwd)
NODE=${NODE:-node}
mkdir -p "$OUT"; rm -f "$OUT"/*.jsonl "$OUT"/hub.json

echo "== start hub"
(cd "$REPO" && exec "$NODE" qa/supervisor-continuity/hub.mjs --host "$HOST" --port "$PORT" --out "$OUT" >"$OUT/hub.log" 2>&1) &
HUB=$!
trap 'kill $HUB 2>/dev/null || true' EXIT
for _ in $(seq 1 600); do [ -s "$OUT/hub.json" ] && break; sleep 0.2; done
[ -s "$OUT/hub.json" ] || { echo "hub did not start"; cat "$OUT/hub.log"; exit 1; }
URL=$("$NODE" -e 'console.log(require(process.argv[1]).url)' "$OUT/hub.json")
OWNER=$("$NODE" -e 'console.log(require(process.argv[1]).ownerToken)' "$OUT/hub.json")
PID=$("$NODE" -e 'console.log(require(process.argv[1]).phone.id)' "$OUT/hub.json")
PTOKEN=$("$NODE" -e 'console.log(require(process.argv[1]).phone.token)' "$OUT/hub.json")
echo "== hub $URL"

status=0
( cd "$REPO/mobile/ios" && TEST_RUNNER_OPENAGI_UI_HUB_URL=$URL TEST_RUNNER_OPENAGI_UI_HUB_NODE=$PID TEST_RUNNER_OPENAGI_UI_HUB_TOKEN=$PTOKEN \
  xcodebuild test -project OpenAGI.xcodeproj -scheme OpenAGI -configuration Debug \
  -destination "platform=iOS Simulator,id=$SIM" -derivedDataPath "$DERIVED" \
  -resultBundlePath "$OUT/continuity.xcresult" \
  -only-testing:OpenAGIUITests/SupervisorContinuityHubTests \
  -parallel-testing-enabled NO -collect-test-diagnostics never \
  CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=YES ) >"$OUT/ios-test.log" 2>&1 || status=$?
curl -s -H "Authorization: Bearer $OWNER" "$URL/conversations/supervisor/messages?limit=100" >"$OUT/history.json" || true
if [ -f "$OUT/continuity.xcresult/Info.plist" ]; then
  xcrun xcresulttool export attachments --path "$OUT/continuity.xcresult" --output-path "$OUT/screenshots" || true
fi
grep -E "Test Case .*(passed|failed|skipped)|Executed|error:" "$OUT/ios-test.log" | tail -8 || true
echo "== model calls"; cat "$OUT/calls.jsonl" 2>/dev/null || true
exit $status
