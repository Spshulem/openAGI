#!/usr/bin/env bash
set -euo pipefail

# Upload OpenAGI 1.2 App Store screenshots via `asc` CLI.
# Maps exported GitHub Actions `openagi-ui-screenshots/` folders:
#   - OpenAGI-iPhone-UI/   -> APP_IPHONE_67         (iPhone 6.9")
#   - OpenAGI-expanded-UI/ -> APP_IPAD_PRO_3GEN_129 (iPad Pro 13-inch)
#   - OpenAGI-tests/       -> APP_IPHONE_DUO        (iPhone Duo)
#
# Usage:
#   ./mobile/ios/scripts/upload-to-asc.sh --status-only
#   ./mobile/ios/scripts/upload-to-asc.sh --dry-run --screenshots-dir ~/Downloads/openagi-ui-screenshots
#   ./mobile/ios/scripts/upload-to-asc.sh --screenshots-dir ~/Downloads/openagi-ui-screenshots

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BUNDLE_ID="${ASC_BUNDLE_ID:-com.spencershulem.openagi}"
APP_ID="${ASC_APP_ID:-}"
TARGET_VERSION="${ASC_VERSION:-1.2}"
LOCALE="${ASC_LOCALE:-en-US}"
LOC_ID="${ASC_LOCALIZATION_ID:-}"
SCREENSHOTS_DIR="${OPENAGI_SCREENSHOTS_DIR:-$SCRIPT_DIR/../openagi-ui-screenshots}"
DRY_RUN=0
STATUS_ONLY=0
SKIP_EXISTING=1

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Options:
  --screenshots-dir PATH   Directory containing OpenAGI-iPhone-UI/, OpenAGI-expanded-UI/, OpenAGI-tests/
                           (default: \$OPENAGI_SCREENSHOTS_DIR or mobile/ios/openagi-ui-screenshots)
  --app-id ID              App Store Connect App ID (otherwise auto-resolved from bundle id: $BUNDLE_ID)
  --version VERSION        Marketing version to inspect/upload (default: $TARGET_VERSION)
  --locale LOCALE          App Store localization locale (default: $LOCALE)
  --localization-id ID     Explicit App Store version localization ID (skips lookup)
  --status-only            Print current $TARGET_VERSION App Store review status and exit
  --dry-run                Stage screenshots and print exact asc upload commands without uploading
  --no-skip-existing       Upload even if matching screenshot files already exist
  -h, --help               Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --screenshots-dir)
      SCREENSHOTS_DIR="$2"
      shift 2
      ;;
    --app-id)
      APP_ID="$2"
      shift 2
      ;;
    --version)
      TARGET_VERSION="$2"
      shift 2
      ;;
    --locale)
      LOCALE="$2"
      shift 2
      ;;
    --localization-id)
      LOC_ID="$2"
      shift 2
      ;;
    --status-only)
      STATUS_ONLY=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --no-skip-existing)
      SKIP_EXISTING=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

HAVE_ASC=0
if command -v asc >/dev/null 2>&1; then
  HAVE_ASC=1
fi

if [[ "$HAVE_ASC" -eq 0 ]]; then
  if [[ "$DRY_RUN" -eq 1 && "$STATUS_ONLY" -eq 0 ]]; then
    echo "Warning: 'asc' CLI not found in PATH — running local staging dry-run only." >&2
  else
    echo "Error: 'asc' CLI is required. Install or add 'asc' to PATH on your Mac first." >&2
    exit 1
  fi
fi

VERSION_ID=""
VERSION_STATE=""

if [[ "$HAVE_ASC" -eq 1 ]]; then
  if [[ -z "$APP_ID" ]]; then
    echo "==> Resolving App Store Connect App ID for bundle '$BUNDLE_ID'..."
    APPS_JSON="$(asc apps list --bundle-id "$BUNDLE_ID" --output json 2>/dev/null || asc apps list --output json)"
    APP_ID="$(printf '%s' "$APPS_JSON" | python3 -c '
import json, sys
bundle = sys.argv[1].lower()
raw = json.load(sys.stdin)
items = raw.get("data", raw) if isinstance(raw, dict) else raw
for item in items if isinstance(items, list) else []:
    attrs = item.get("attributes", item) if isinstance(item, dict) else {}
    bid = str(attrs.get("bundleId") or attrs.get("bundle_id") or "").lower()
    if bid == bundle:
        print(item.get("id", ""))
        break
' "$BUNDLE_ID")"
    if [[ -z "$APP_ID" ]]; then
      echo "Error: Could not resolve App ID for $BUNDLE_ID. Pass --app-id or set ASC_APP_ID." >&2
      exit 1
    fi
  fi

  echo "==> Checking App Store Connect versions for App ID $APP_ID (target: $TARGET_VERSION)..."
  VERSIONS_JSON="$(asc versions list --app "$APP_ID" --platform IOS --output json)"
  VERSION_SUMMARY="$(printf '%s' "$VERSIONS_JSON" | python3 -c '
import json, sys
target = sys.argv[1]
raw = json.load(sys.stdin)
items = raw.get("data", raw) if isinstance(raw, dict) else raw
found = None
print("App Store iOS Versions:")
for item in items if isinstance(items, list) else []:
    attrs = item.get("attributes", item) if isinstance(item, dict) else {}
    ver = str(attrs.get("versionString") or attrs.get("version") or "?")
    state = str(attrs.get("appStoreState") or attrs.get("appVersionState") or attrs.get("state") or "UNKNOWN")
    vid = str(item.get("id") or "")
    marker = " <-- target" if ver == target else ""
    print(f"  - v{ver} [{state}] (id: {vid}){marker}")
    if ver == target and found is None:
        found = (vid, state)
if found:
    print(f"TARGET_VERSION_ID={found[0]}")
    print(f"TARGET_VERSION_STATE={found[1]}")
' "$TARGET_VERSION")"

  printf '%s\n' "$VERSION_SUMMARY" | grep -v '^TARGET_VERSION_' || true
  VERSION_ID="$(printf '%s\n' "$VERSION_SUMMARY" | awk -F= '/^TARGET_VERSION_ID=/{print $2; exit}')"
  VERSION_STATE="$(printf '%s\n' "$VERSION_SUMMARY" | awk -F= '/^TARGET_VERSION_STATE=/{print $2; exit}')"

  if [[ -n "$VERSION_ID" ]]; then
    echo "==> OpenAGI $TARGET_VERSION review status: $VERSION_STATE (version id: $VERSION_ID)"
  else
    echo "Warning: Version $TARGET_VERSION not found in App Store Connect yet." >&2
  fi

  if [[ "$STATUS_ONLY" -eq 1 ]]; then
    exit 0
  fi

  if [[ -z "$LOC_ID" && -n "$VERSION_ID" ]]; then
    echo "==> Resolving '$LOCALE' localization ID for version $TARGET_VERSION..."
    LOCS_JSON="$(asc localizations list --version "$VERSION_ID" --output json)"
    LOC_ID="$(printf '%s' "$LOCS_JSON" | python3 -c '
import json, sys
locale = sys.argv[1].lower()
raw = json.load(sys.stdin)
items = raw.get("data", raw) if isinstance(raw, dict) else raw
fallback = ""
for item in items if isinstance(items, list) else []:
    attrs = item.get("attributes", item) if isinstance(item, dict) else {}
    loc = str(attrs.get("locale") or "").lower()
    lid = str(item.get("id") or "")
    if not fallback and lid:
        fallback = lid
    if loc == locale:
        print(lid)
        sys.exit(0)
print(fallback)
' "$LOCALE")"
  fi
fi

if [[ "$STATUS_ONLY" -eq 1 ]]; then
  exit 0
fi

if [[ -z "$LOC_ID" ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    LOC_ID="<VERSION_LOCALIZATION_ID>"
  else
    echo "Error: Could not resolve version localization ID. Pass --localization-id or set ASC_LOCALIZATION_ID." >&2
    exit 1
  fi
fi

if [[ ! -d "$SCREENSHOTS_DIR" ]]; then
  echo "Error: Screenshots directory not found: $SCREENSHOTS_DIR" >&2
  echo "Download and unzip the OpenAGI-native-UI-* GitHub Actions artifact, then pass --screenshots-dir <path>." >&2
  exit 1
fi

STAGE_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/openagi-asc-screenshots.XXXXXX")"
trap 'rm -rf "$STAGE_ROOT"' EXIT

stage_device_screenshots() {
  local src_dir="$1"
  local out_dir="$2"
  mkdir -p "$out_dir"
  python3 - "$src_dir" "$out_dir" <<'PY'
import json
import os
import re
import shutil
import sys
from pathlib import Path

src = Path(sys.argv[1])
dst = Path(sys.argv[2])

SLOT_RE = re.compile(r"(store-0[1-9]-[a-z0-9-]+)", re.IGNORECASE)
selected = {}

def consider(slot_name: str, file_path: Path):
    if not file_path.is_file() or file_path.suffix.lower() != ".png":
        return
    key = slot_name.lower()
    # Prefer the latest modified file if retries produced duplicates.
    prev = selected.get(key)
    if prev is None or file_path.stat().st_mtime >= prev.stat().st_mtime:
        selected[key] = file_path

# 1. Inspect xcresulttool export manifest.json files if present.
for manifest in src.rglob("manifest.json"):
    try:
        entries = json.loads(manifest.read_text(encoding="utf-8"))
    except Exception:
        continue
    if not isinstance(entries, list):
        continue
    for entry in entries:
        attachments = entry.get("attachments", []) if isinstance(entry, dict) else []
        for att in attachments:
            if not isinstance(att, dict):
                continue
            suggested = str(att.get("suggestedHumanReadableName") or "")
            exported = str(att.get("exportedFileName") or "")
            match = SLOT_RE.search(suggested) or SLOT_RE.search(exported)
            if match and exported:
                consider(match.group(1), manifest.parent / exported)

# 2. Also scan direct store-0*.png files (pre-extracted exports).
for png in src.rglob("*.png"):
    match = SLOT_RE.search(png.name)
    if match:
        consider(match.group(1), png)

for idx, key in enumerate(sorted(selected.keys()), start=1):
    target = dst / f"{key}.png"
    shutil.copy2(selected[key], target)
    print(f"  [{idx}] {target.name} <- {selected[key].name}")

if not selected:
    sys.exit(3)
PY
}

upload_set() {
  local label="$1"
  local subdir="$2"
  local device_type="$3"
  local src="$SCREENSHOTS_DIR/$subdir"
  local staged="$STAGE_ROOT/$device_type"

  if [[ ! -d "$src" ]]; then
    echo "==> Skipping $label ($device_type): missing directory $src"
    return 0
  fi

  echo "==> Staging $label ($device_type) from $src..."
  if ! stage_device_screenshots "$src" "$staged"; then
    echo "Warning: No store-0*.png screenshots found in $src — skipping $device_type." >&2
    return 0
  fi

  local cmd=(
    asc screenshots upload
    --version-localization "$LOC_ID"
    --device-type "$device_type"
    --path "$staged"
    --concurrency 2
  )
  if [[ "$SKIP_EXISTING" -eq 1 ]]; then
    cmd+=(--skip-existing)
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  [dry-run] ${cmd[*]}"
  else
    echo "==> Uploading $label ($device_type)..."
    "${cmd[@]}"
  fi
}

upload_set 'iPhone 6.9"'      "OpenAGI-iPhone-UI"   "APP_IPHONE_67"
upload_set "iPad Pro 13-inch" "OpenAGI-expanded-UI" "APP_IPAD_PRO_3GEN_129"
upload_set "iPhone Duo"       "OpenAGI-tests"       "APP_IPHONE_DUO"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "==> Dry run complete. Re-run without --dry-run on your Mac to upload to App Store Connect."
else
  echo "==> Done! Verify sets with: asc screenshots list --version-localization $LOC_ID"
fi
