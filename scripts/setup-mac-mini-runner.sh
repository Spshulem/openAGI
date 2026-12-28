#!/usr/bin/env bash
set -euo pipefail

# Register a self-hosted GitHub Actions runner on your Mac mini for MANUAL
# workflow_dispatch runs (use `-f use_self_hosted=true`).
#
# Run this script directly ON the Mac mini, ideally under a dedicated non-admin
# macOS user without personal iCloud/keychain credentials.
#
# All workflows in this repo are workflow_dispatch-only (zero automatic PR,
# push, tag, or scheduled triggers), so untrusted fork PR code never runs on
# this runner.

REPO="Spshulem/openAGI"
RUNNER_NAME="openagi-mac-mini"
RUNNER_LABELS="openagi-mac-mini"
RUNNER_DIR="$HOME/actions-runner-openagi"
RUNNER_VERSION="2.323.0"
EPHEMERAL=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Options:
  --repo OWNER/REPO   GitHub repository (default: $REPO)
  --name NAME         Runner name (default: $RUNNER_NAME)
  --labels CSV        Extra comma-separated runner labels (default: $RUNNER_LABELS)
  --dir PATH          Installation directory (default: $RUNNER_DIR)
  --version VERSION   actions/runner release version (default: $RUNNER_VERSION)
  --ephemeral         Configure as an ephemeral single-job runner
  -h, --help          Show this help message

Environment:
  RUNNER_REG_TOKEN    Optional pre-fetched registration token (otherwise uses \`gh api\`)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --name) RUNNER_NAME="$2"; shift 2 ;;
    --labels) RUNNER_LABELS="$2"; shift 2 ;;
    --dir) RUNNER_DIR="$2"; shift 2 ;;
    --version) RUNNER_VERSION="$2"; shift 2 ;;
    --ephemeral) EPHEMERAL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "ERROR: This helper is intended for macOS (detected: $(uname -s))." >&2
  exit 1
fi

ARCH="$(uname -m)"
if [[ "$ARCH" != "arm64" ]]; then
  echo "ERROR: Expected Apple Silicon (arm64) Mac mini, detected: $ARCH" >&2
  exit 1
fi

cat <<'SECURITY'
========================================================================
Security Checklist (public repo self-hosted runner):
  1. Run under a dedicated non-admin macOS account (no personal iCloud,
     no personal SSH keys, no personal Apple signing keychain).
  2. Keep GitHub Actions manual-only (workflow_dispatch) — never enable
     automatic pull_request triggers on a self-hosted runner.
  3. Prefer --ephemeral if you want single-job isolation with cleanup.
========================================================================
SECURITY

mkdir -p "$RUNNER_DIR"
cd "$RUNNER_DIR"

TARBALL="actions-runner-osx-arm64-${RUNNER_VERSION}.tar.gz"
URL="https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/${TARBALL}"

if [[ ! -f "./config.sh" ]]; then
  echo "==> Downloading ${URL}"
  curl -fL -o "$TARBALL" "$URL"

  EXPECTED_SHA="$(gh api "repos/actions/runner/releases/tags/v${RUNNER_VERSION}" \
    --jq ".assets[] | select(.name == \"${TARBALL}\") | .digest // empty" 2>/dev/null || true)"
  if [[ -n "$EXPECTED_SHA" ]]; then
    EXPECTED_HEX="${EXPECTED_SHA#sha256:}"
    ACTUAL_HEX="$(shasum -a 256 "$TARBALL" | awk '{print $1}')"
    if [[ "$ACTUAL_HEX" != "$EXPECTED_HEX" ]]; then
      echo "ERROR: SHA-256 mismatch for $TARBALL (expected $EXPECTED_HEX, got $ACTUAL_HEX)" >&2
      exit 1
    fi
    echo "==> Verified SHA-256: $ACTUAL_HEX"
  else
    echo "WARNING: GitHub API did not return a digest for $TARBALL; verify manually if required." >&2
  fi

  tar xzf "$TARBALL"
  rm -f "$TARBALL"
fi

TOKEN="${RUNNER_REG_TOKEN:-}"
if [[ -z "$TOKEN" ]]; then
  echo "==> Requesting short-lived registration token for $REPO via gh api"
  TOKEN="$(gh api -X POST "repos/${REPO}/actions/runners/registration-token" --jq '.token')"
fi

CONFIG_ARGS=(
  --unattended
  --url "https://github.com/${REPO}"
  --token "$TOKEN"
  --name "$RUNNER_NAME"
  --labels "$RUNNER_LABELS"
  --replace
)
if [[ "$EPHEMERAL" -eq 1 ]]; then
  CONFIG_ARGS+=(--ephemeral)
fi

echo "==> Configuring runner '$RUNNER_NAME' with labels '$RUNNER_LABELS'"
./config.sh "${CONFIG_ARGS[@]}"

cat <<EOF

Runner configured in: $RUNNER_DIR
To run it as a background launch agent on this Mac mini:
  cd "$RUNNER_DIR"
  ./svc.sh install
  ./svc.sh start
  ./svc.sh status

To dispatch a GitHub workflow to this Mac mini manually:
  gh workflow run mac-tests.yml -R "$REPO" --ref main -f use_self_hosted=true
  gh workflow run release-mac.yml -R "$REPO" --ref vX.Y.Z -f publish_release=true -f use_self_hosted=true
  gh workflow run ios-store-archive.yml -R "$REPO" --ref main -f use_self_hosted=true
EOF
