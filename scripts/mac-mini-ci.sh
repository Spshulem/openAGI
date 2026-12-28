#!/usr/bin/env bash
set -euo pipefail

# Run OpenAGI CI suites locally or over SSH on a Mac mini — zero GitHub Actions minutes.
#
# Examples:
#   ./scripts/mac-mini-ci.sh --suite smoke
#   ./scripts/mac-mini-ci.sh --suite mac-fleet
#   ./scripts/mac-mini-ci.sh --ssh spencer@mac-mini.local --repo ~/Dev/openAGI --ref main --suite all
#   MAC_MINI_SSH=spencer@mac-mini.local ./scripts/mac-mini-ci.sh --suite mac

SSH_TARGET="${MAC_MINI_SSH:-}"
REPO_DIR="${MAC_MINI_REPO:-}"
GIT_REF=""
SUITE="smoke"

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Options:
  --suite NAME     Suite to run: smoke | node | relay | g2 | kit | mac | mac-fleet | mac-build | ios-unit | all (default: smoke)
  --ssh USER@HOST  Run remotely on your Mac mini over SSH (defaults to \$MAC_MINI_SSH if set)
  --repo PATH      Repo checkout path (local default: current repo root; remote default: ~/Dev/openAGI)
  --ref REF        Optional git branch/tag/SHA to fetch & detach-checkout before running (safe only on clean checkout)
  -h, --help       Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --suite)
      SUITE="$2"
      shift 2
      ;;
    --ssh)
      SSH_TARGET="$2"
      shift 2
      ;;
    --repo)
      REPO_DIR="$2"
      shift 2
      ;;
    --ref)
      GIT_REF="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

case "$SUITE" in
  smoke|node|relay|g2|kit|mac|mac-fleet|mac-build|ios-unit|all) ;;
  *)
    echo "Invalid --suite: $SUITE" >&2
    usage >&2
    exit 1
    ;;
esac

if [[ -z "$REPO_DIR" ]]; then
  if [[ -n "$SSH_TARGET" ]]; then
    REPO_DIR="~/Dev/openAGI"
  else
    REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
  fi
fi

run_remote_or_local() {
  local script_body
  script_body="$(cat <<'SCRIPT'
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/Library/pnpm:$PATH"

REPO_DIR="$1"
GIT_REF="$2"
SUITE="$3"

case "$REPO_DIR" in
  "~/"*) REPO_DIR="$HOME/${REPO_DIR#~/}" ;;
  "~")   REPO_DIR="$HOME" ;;
esac

cd "$REPO_DIR"

if [[ -n "$GIT_REF" ]]; then
  if [[ -n "$(git status --porcelain)" ]]; then
    echo "ERROR: $REPO_DIR has uncommitted changes; refusing to switch to --ref $GIT_REF" >&2
    exit 1
  fi
  echo "==> Fetching and checking out $GIT_REF in $REPO_DIR"
  git fetch origin "$GIT_REF" --tags --quiet
  if git rev-parse --verify "origin/$GIT_REF" >/dev/null 2>&1; then
    git checkout --detach "origin/$GIT_REF"
  else
    git checkout --detach "$GIT_REF"
  fi
fi

run_suite() {
  local label="$1"
  shift
  local start end
  start="$(date +%s)"
  echo ""
  echo "================================================================"
  echo "==> [$label] $*"
  echo "================================================================"
  "$@"
  end="$(date +%s)"
  echo "==> [$label] PASSED in $((end - start))s"
}

run_smoke() {
  run_suite "smoke" node --test --test-concurrency=1 test/ci-cost-gating.test.js
  run_suite "smoke-bin" node --check bin/openagi.js
}

run_node() {
  run_suite "node" node --test test/*.test.js
}

run_relay() {
  run_suite "relay" bash -lc 'cd relay && npm test'
}

run_g2() {
  run_suite "g2" bash -lc 'cd integration-clients/even-g2-overlay && pnpm run typecheck && pnpm run lint && pnpm run test && pnpm run package:agents && pnpm run check:bundle && pnpm run check:secrets'
}

run_kit() {
  run_suite "kit" swift test --package-path shared/SupervisorChannelsKit
}

run_mac_fleet() {
  run_suite "mac-fleet" swift test --package-path mac --filter 'Fleet|AppLink|PhonePairing|PendingApproval|AttentionBadge|MenuBarIcon|MacPendingQueue|SupervisorQueueControlsTests/testPartialText|ComposerKey'
}

run_mac_build() {
  run_suite "mac-build" swift build --package-path mac
}

run_mac() {
  run_suite "mac" swift test --package-path mac
}

run_ios_unit() {
  run_suite "ios-unit" bash -lc '
    cd mobile/ios
    if command -v xcodegen >/dev/null 2>&1; then xcodegen generate; fi
    DEST="$(xcrun simctl list devices available | grep -m1 -oE "iPhone [0-9]+ Pro" || echo "iPhone 16")"
    xcodebuild test -project OpenAGI.xcodeproj -scheme OpenAGI -destination "platform=iOS Simulator,name=${DEST}" -only-testing:OpenAGITests
  '
}

echo "OpenAGI Mac mini CI — suite=$SUITE repo=$REPO_DIR head=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"

case "$SUITE" in
  smoke) run_smoke ;;
  node) run_node ;;
  relay) run_relay ;;
  g2) run_g2 ;;
  kit) run_kit ;;
  mac-fleet) run_mac_fleet ;;
  mac-build) run_mac_build ;;
  mac) run_mac ;;
  ios-unit) run_ios_unit ;;
  all)
    run_smoke
    run_relay
    run_kit
    run_mac
    run_node
    ;;
esac

echo ""
echo "All requested suite(s) PASSED ($SUITE)."
SCRIPT
)"

  if [[ -n "$SSH_TARGET" ]]; then
    ssh "$SSH_TARGET" "bash -s -- $(printf '%q %q %q' "$REPO_DIR" "$GIT_REF" "$SUITE")" <<< "$script_body"
  else
    bash -s -- "$REPO_DIR" "$GIT_REF" "$SUITE" <<< "$script_body"
  fi
}

run_remote_or_local
