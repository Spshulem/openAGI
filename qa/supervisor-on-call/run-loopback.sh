#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
fixture_log="$(mktemp)"
node qa/supervisor-on-call/voice-fixture.mjs >"$fixture_log" &
fixture_pid=$!
trap 'kill "$fixture_pid" 2>/dev/null || true; rm -f "$fixture_log"' EXIT
for ((n = 0; n < 100; n++)); do
  if [[ -s "$fixture_log" ]]; then break; fi
  sleep 0.1
done
OPENAGI_ON_CALL_FIXTURE_URL="$(head -n 1 "$fixture_log")"
if [[ "$OPENAGI_ON_CALL_FIXTURE_URL" != http://127.0.0.1:* ]]; then
  echo "Loopback fixture did not start" >&2
  exit 1
fi
export OPENAGI_ON_CALL_FIXTURE_URL
swift test --package-path mac --filter 'VoiceTests|SupervisorOnCallTests' "$@"
