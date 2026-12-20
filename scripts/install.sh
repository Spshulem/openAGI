#!/usr/bin/env sh
# Download this script from the OpenAGI repository and inspect it before use.
set -eu
umask 077

RELEASES=https://github.com/Spshulem/openAGI/releases
ACTION=install
MODE=${OPENAGI_FORCE:-auto}
LAUNCH=none
TAG=${OPENAGI_VERSION:-}
DRY_RUN=0
DATA_DIR=${OPENAGI_DATA_DIR:-"$HOME/.openagi"}
INSTALL_DIR=${OPENAGI_INSTALL_DIR:-}
DOCKER_VOLUME=
LEGACY_DOCKER_DIR=${OPENAGI_LEGACY_DOCKER_DIR:-/opt/openagi}
STAGE=
MOUNT=
LOCK=
OLD_APP=
APP_PATH=
UNIT_STAGE=

say() { printf '%s\n' "$*"; }
fail() { say "OpenAGI: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "Required command is missing: $1"; }
cleanup() {
  keep_stage=0
  if [ -n "$OLD_APP" ] && [ ! -e "$APP_PATH" ] && ! mv "$OLD_APP" "$APP_PATH"; then
    say "The previous application is still at $OLD_APP." >&2
    keep_stage=1
  fi
  if [ -n "$MOUNT" ] && ! hdiutil detach "$MOUNT" -quiet >/dev/null 2>&1; then
    say "Could not detach the downloaded disk image at $MOUNT." >&2
    keep_stage=1
  fi
  if [ -n "$STAGE" ] && [ "$keep_stage" = 0 ]; then rm -rf "$STAGE"; fi
  if [ -n "$UNIT_STAGE" ]; then rm -f "$UNIT_STAGE"; fi
  if [ -n "$LOCK" ]; then rmdir "$LOCK" || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

usage() {
  cat <<'HELP'
Usage: sh install.sh [install|upgrade] [--mode portable|mac|docker]
                     [--launch none|web|service|desktop] [--version vX.Y.Z]
                     [--install-dir PATH] [--data-dir PATH] [--dry-run]
                     [--docker-volume EXISTING_NAME]
Linux defaults to the verified portable runtime; macOS defaults to the signed
desktop app. Nothing starts unless requested. Linux service mode uses your
systemd user session. Windows users can use the verified portable ZIP.
HELP
}

case "${1:-}" in install|upgrade) ACTION=$1; shift ;; esac
while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode) [ "$#" -ge 2 ] || fail "$1 needs a value"; MODE=$2; shift ;;
    --launch) [ "$#" -ge 2 ] || fail "$1 needs a value"; LAUNCH=$2; shift ;;
    --version) [ "$#" -ge 2 ] || fail "$1 needs a value"; TAG=$2; shift ;;
    --install-dir) [ "$#" -ge 2 ] || fail "$1 needs a value"; INSTALL_DIR=$2; shift ;;
    --data-dir) [ "$#" -ge 2 ] || fail "$1 needs a value"; DATA_DIR=$2; shift ;;
    --docker-volume) [ "$#" -ge 2 ] && [ -n "$2" ] || fail "$1 needs a value"; DOCKER_VOLUME=$2; shift ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) usage; exit 0 ;;
    *) fail "Unknown argument: $1 (see --help)" ;;
  esac
  shift
done

OS=$(uname -s)
case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) ARCH=unsupported ;;
esac
if [ "$OS" = Darwin ] && [ "$ARCH" = x64 ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then
  ARCH=arm64  # Terminal may be running under Rosetta.
fi
if [ "$MODE" = auto ]; then
  case "$OS" in
    Darwin) MODE=mac ;;
    Linux) MODE=portable ;;
    *) fail "Use the Windows ZIP or a source install: $RELEASES/latest" ;;
  esac
fi
if [ "$MODE" = mac ] && [ "$OS" = Darwin ] && [ "$ARCH" != arm64 ]; then
  fail "The signed desktop release requires Apple Silicon. Run the source runtime with Node.js 22+."
fi
case "$MODE:$OS:$ARCH:$LAUNCH" in
  portable:Linux:x64:none|portable:Linux:arm64:none|portable:Linux:x64:web|portable:Linux:arm64:web|portable:Linux:x64:service|portable:Linux:arm64:service)
    INSTALL_DIR=${INSTALL_DIR:-"${XDG_DATA_HOME:-"$HOME/.local/share"}/openagi"} ;;
  mac:Darwin:arm64:none|mac:Darwin:arm64:desktop)
    INSTALL_DIR=${INSTALL_DIR:-"$HOME/Applications"}
    [ "$DATA_DIR" = "$HOME/.openagi" ] || fail "The Mac app uses $HOME/.openagi. Use the source runtime for a custom data directory." ;;
  docker:Linux:x64:none|docker:Linux:arm64:none|docker:Linux:x64:service|docker:Linux:arm64:service)
    INSTALL_DIR=${INSTALL_DIR:-"${XDG_DATA_HOME:-"$HOME/.local/share"}/openagi/docker"}
    case "$LEGACY_DOCKER_DIR" in /*) ;; *) fail "The legacy Docker directory must be absolute." ;; esac
    [ "$DATA_DIR" = "$HOME/.openagi" ] || fail "Docker uses its named volume. Use portable mode for a host data directory." ;;
  systemd:*) fail "Use --mode portable --launch service for a current-user service." ;;
  source:*) fail "For a source checkout, use npm ci --ignore-scripts and npm run serve." ;;
  *) fail "Unsupported combination: $MODE on $OS/$ARCH with --launch $LAUNCH (see --help)." ;;
esac
if [ -n "$DOCKER_VOLUME" ]; then
  [ "$MODE" = docker ] || fail "--docker-volume is only available in Docker mode."
  case "$DOCKER_VOLUME" in
    [!A-Za-z0-9]*|*[!A-Za-z0-9_.-]*) fail "Invalid Docker volume name." ;;
  esac
fi

# Environment/configuration is never sourced as shell code. Use the same port
# precedence as the runtime, with the canonical state file and no cwd .env.
if [ "$MODE" = portable ]; then
  case "$DATA_DIR" in /*) ;; *) fail "The data directory must be absolute." ;; esac
  config_port=$(awk -F= '/^[[:space:]]*PORT[[:space:]]*=/ {
    v=substr($0,index($0,"=")+1); gsub(/^[[:space:]"\047]+|[[:space:]"\047]+$/, "", v);
    print v; exit
  }' "$DATA_DIR/.env" 2>/dev/null || true)
  WEB_PORT=${PORT:-${config_port:-43210}}
else
  WEB_PORT=43210
fi
case "$WEB_PORT" in ''|*[!0-9]*) fail "Invalid port; use a value from 1 to 65535." ;; esac
[ "${#WEB_PORT}" -le 5 ] && [ "$WEB_PORT" -ge 1 ] && [ "$WEB_PORT" -le 65535 ] || fail "Invalid port; use a value from 1 to 65535."
WEB_ORIGIN="http://127.0.0.1:$WEB_PORT"

case "$INSTALL_DIR" in /*) ;; *) fail "The install directory must be absolute." ;; esac
# Disallow control bytes before embedding a path in a service unit.
if printf '%s\n' "$INSTALL_DIR" "$DATA_DIR" "${PATH:-}" | LC_ALL=C grep -q '[[:cntrl:]]' ||
    [ "$(printf '%s\n' "$INSTALL_DIR" "$DATA_DIR" "${PATH:-}" | wc -l)" -ne 3 ]; then
  fail "Install paths, state paths and PATH must not contain control characters."
fi

valid_tag() {
  [ "$(printf '%s\n' "$1" | wc -l)" -eq 1 ] &&
    printf '%s\n' "$1" | grep -Eq '^v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$'
}
if [ "$MODE" = docker ] && [ -z "$TAG" ]; then TAG=${OPENAGI_IMAGE_TAG:-}; fi
if [ -n "$TAG" ]; then valid_tag "$TAG" || fail "Use a concrete stable version such as v0.0.151."; fi
if [ "$DRY_RUN" = 1 ]; then
  say "$ACTION: $MODE (${TAG:-latest published stable release}) on $OS/$ARCH"
  say "Install: $INSTALL_DIR"
  if [ "$MODE" = docker ]; then
    say "State: ${DOCKER_VOLUME:-existing OpenAGI volume if unambiguous, otherwise openagi-data on a fresh install}"
  else
    say "State: $DATA_DIR (reused in place)"
  fi
  say "Launch: $LAUNCH"
  say "Supervisor: $WEB_ORIGIN/fleet"
  exit 0
fi

[ "$(id -u)" -ne 0 ] || [ "$MODE" = docker ] || fail "Run as the normal OS user who owns your coding sessions, without sudo."
need curl
download() { curl -q --fail --silent --show-error --location --proto '=https' --connect-timeout 15 --max-time 240 "$@"; }
check_idle_port() {
  if curl -q --silent --noproxy '*' --max-time 2 --output /dev/null "$WEB_ORIGIN/health"; then
    fail "Port $WEB_PORT is already in use. Use $WEB_ORIGIN/fleet or stop its owner before continuing."
  else
    curl_status=$?
    [ "$curl_status" = 7 ] || fail "Could not confirm port $WEB_PORT is free. Check the running service first."
  fi
}
check_desktop_port() {
  # The app can adopt an external OpenAGI daemon. A generic /health response
  # does not identify OpenAGI; use its public service identity and require 200.
  if reply=$(curl -q --silent --noproxy '*' --max-time 2 --max-filesize 4096 \
      --write-out '\n%{http_code}' "$WEB_ORIGIN/health?client=g2"); then
    if printf '%s\n' "$reply" | awk '
      NR > 1 { body = body " " status }
      { sub(/\r$/, ""); status = $0 }
      END {
        exit !(NR >= 2 && status == "200" &&
          body ~ /^[[:space:]]*\{[[:space:]]*"service"[[:space:]]*:[[:space:]]*"openagi"[[:space:]]*,[[:space:]]*"pairing"[[:space:]]*:[[:space:]]*"even_g2"[[:space:]]*,[[:space:]]*"role"[[:space:]]*:[[:space:]]*"(main|node)"[[:space:]]*\}[[:space:]]*$/)
      }'; then
      say "The desktop app can use the existing OpenAGI daemon at $WEB_ORIGIN."
      return 0
    fi
  elif [ "$?" = 7 ]; then
    return 0
  fi
  fail "Port $WEB_PORT is not a healthy OpenAGI daemon. Check the process using that port before opening the app."
}
wait_for_service() {
  attempt=0
  while [ "$attempt" -lt 20 ]; do
    if health=$(curl -q --silent --fail --noproxy '*' --max-time 1 "$WEB_ORIGIN/health?client=g2") &&
        printf '%s\n' "$health" | grep -Eq '"service"[[:space:]]*:[[:space:]]*"openagi"'; then
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 1
  done
  fail "The user service did not become healthy. Check: journalctl --user -u openagi.service -n 50"
}
if [ -z "$TAG" ]; then
  redirected=$(download --output /dev/null --write-out '%{url_effective}' "$RELEASES/latest") || fail "Could not find the latest GitHub release. Try again or pass --version."
  case "$redirected" in "$RELEASES/tag/"*) TAG=${redirected#"$RELEASES/tag/"} ;; esac
  valid_tag "$TAG" || fail "GitHub did not resolve to a stable OpenAGI release. Pass --version."
fi
ASSETS="$RELEASES/download/$TAG"
version_compare() {
  awk -v a="${1#v}" -v b="${2#v}" 'BEGIN {
    split(a,x,"."); split(b,y,".");
    for (i=1; i<=3; i++) { if (x[i]+0<y[i]+0) {print -1; exit}; if (x[i]+0>y[i]+0) {print 1; exit} }
    print 0
  }'
}
check_version() {
  valid_tag "$1" || fail "Could not identify the installed version."
  [ "$(version_compare "$TAG" "$1")" != -1 ] || fail "Refusing to downgrade $1 to $TAG."
}

lock_install() {
  mkdir -p "$INSTALL_DIR"
  lock_path="$INSTALL_DIR/.openagi-install.lock"
  mkdir "$lock_path" 2>/dev/null || fail "Another installer is using $INSTALL_DIR (lock: $lock_path)."
  LOCK=$lock_path
  STAGE=$(mktemp -d "$INSTALL_DIR/.openagi-stage.XXXXXXXX")
}

# systemd has its own string and percent expansion, separate from shell quoting.
unit_quote() { printf '"%s"' "$(printf '%s' "$1" | sed 's/[\\"]/\\&/g; s/%/%%/g')"; }
shell_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
service_path() { printf '%s/systemd/user/openagi.service' "${XDG_CONFIG_HOME:-"$HOME/.config"}"; }
prepare_unit() {
  UNIT=$(service_path)
  case "$UNIT" in /*) ;; *) fail "The user systemd configuration directory must be absolute." ;; esac
  expected="$STAGE/openagi.service"
  {
    say '[Unit]'
    say 'Description=OpenAGI (current user)'
    say 'After=network-online.target'
    say '[Service]'
    # WorkingDirectory takes a literal path; unlike ExecStart and Environment
    # it does not strip quotes. Escape only the unit's percent specifiers.
    say "WorkingDirectory=$(printf '%s' "$INSTALL_DIR/runtime" | sed 's/%/%%/g')"
    say "Environment=$(unit_quote "OPENAGI_DATA_DIR=$DATA_DIR")"
    say "Environment=$(unit_quote "PATH=$PATH")"
    say "ExecStart=:$(unit_quote "$INSTALL_DIR/runtime/node/node") $(unit_quote "$INSTALL_DIR/runtime/bin/openagi.js") serve --host 127.0.0.1 --port $WEB_PORT"
    say 'Restart=always'
    say 'RestartSec=5s'
    say 'UMask=0077'
    say '[Install]'
    say 'WantedBy=default.target'
  } > "$expected"
  preflight_unit
  if [ ! -e "$UNIT" ]; then
    mkdir -p "$(dirname "$UNIT")"
    # Stage beside the destination before switching to another release. This
    # also checks that the installer can actually write to the user's unit dir.
    UNIT_STAGE=$(mktemp "$(dirname "$UNIT")/.openagi.service.XXXXXXXX") ||
      fail "Could not stage the user service at $UNIT."
    cp "$expected" "$UNIT_STAGE"
  fi
}
without_unit_path() {
  # Ignore exactly the PATH assignment our earlier installer generated.
  # Everything else (including the state dir and the launch command) must
  # still match; preserve the original PATH rather than taking this shell's.
  awk '
    /^Environment="PATH=([^"\\]|\\["\\])*"$/ { count++; next }
    { print }
    END { if (count != 1) exit 1 }
  ' "$1"
}
preflight_unit() {
  fragment=$(systemctl --user show -p FragmentPath --value openagi.service) ||
    fail "Could not verify the user unit that owns openagi.service."
  if [ -n "$fragment" ] && { [ ! -f "$UNIT" ] || [ "$(realpath -m -- "$fragment")" != "$(realpath -m -- "$UNIT")" ]; }; then
    fail "Another user unit owns openagi.service. Use its existing installation."
  fi
  dropins=$(systemctl --user show -p DropInPaths --value openagi.service) ||
    fail "Could not verify overrides for openagi.service."
  [ -z "$dropins" ] || fail "openagi.service has user or system overrides. Use its existing installation."
  if [ -e "$UNIT" ] || [ -L "$UNIT" ]; then
    [ -f "$UNIT" ] && [ ! -L "$UNIT" ] &&
      without_unit_path "$UNIT" > "$STAGE/actual-unit" &&
      without_unit_path "$expected" > "$STAGE/expected-unit" &&
      cmp -s "$STAGE/actual-unit" "$STAGE/expected-unit" ||
      fail "An existing user unit differs at $UNIT. Leave it in place and upgrade using its owning install."
  fi
}
write_unit() {
  preflight_unit
  if [ ! -e "$UNIT" ]; then
    # Keep the final installation on the same filesystem even when XDG paths differ.
    if [ -z "$UNIT_STAGE" ] || ! ln "$UNIT_STAGE" "$UNIT"; then
      fail "Could not install the user service at $UNIT."
    fi
    rm -f "$UNIT_STAGE"
    UNIT_STAGE=
  fi
  systemctl --user daemon-reload
  systemctl --user enable --now openagi.service
}

install_portable() {
  need realpath
  INSTALL_DIR=$(realpath -m -- "$INSTALL_DIR")
  DATA_DIR=$(realpath -m -- "$DATA_DIR")
  case "$DATA_DIR/" in "$INSTALL_DIR/runtime/"*|"$INSTALL_DIR/releases/"*) fail "Keep the state directory outside the runtime and release folders." ;; esac
  case "$INSTALL_DIR/" in "$DATA_DIR/"*) fail "Keep the install directory outside the state directory." ;; esac
  if [ "$LAUNCH" = service ]; then
    need systemctl
    systemctl --user show-environment >/dev/null || fail "No systemd user session. Use --launch web or start it after you sign in."
  fi
  lock_install
  if [ "$LAUNCH" = service ]; then prepare_unit; fi
  current="$INSTALL_DIR/runtime"
  if [ -L "$current" ]; then
    link=$(readlink "$current")
    linked_tag=${link#releases/}
    [ "$link" = "releases/$linked_tag" ] && valid_tag "$linked_tag" &&
      [ -f "$current/runtime-manifest.json" ] && [ ! -L "$INSTALL_DIR/releases" ] ||
      fail "Existing runtime does not belong to this installer."
    # The daemon's portable self-updater may already have updated this tree
    # in place. Compare the running payload's version, not its directory name.
    installed=$(cd "$current" && unset NODE_OPTIONS NODE_PATH && ./node/node -p '"v" + require("./package.json").version') ||
      fail "Could not read the current runtime version."
    check_version "$installed"
    [ "$ACTION" = upgrade ] || [ "$TAG" = "$installed" ] || fail "OpenAGI $installed is installed. Use upgrade to select $TAG."
    if [ "$TAG" != "$installed" ]; then
      if command -v systemctl >/dev/null 2>&1; then
        service_state=$(systemctl --user show -p ActiveState --value openagi.service 2>/dev/null || true)
        case "$service_state" in
          active|reloading|activating|deactivating) fail "Stop the existing user service before upgrading: systemctl --user stop openagi.service" ;;
        esac
      fi
      check_idle_port
    fi
  elif [ -e "$current" ]; then
    fail "Refusing to replace the existing $current."
  elif [ "$ACTION" = upgrade ]; then
    fail "Managed runtime not found at $current. Use install for a new installation."
  fi

  if [ "$LAUNCH" != none ]; then check_idle_port; fi
  if [ ! -L "$current" ] || [ "$TAG" != "$installed" ]; then
    need sha256sum
    need tar
    asset="OpenAGI-Linux-$ARCH.tar.gz"
    say "Downloading $asset from $TAG"
    download --output "$STAGE/$asset.sha256" "$ASSETS/$asset.sha256" || fail "The checksum for $asset is missing from $TAG."
    download --output "$STAGE/$asset" "$ASSETS/$asset" || fail "$asset is missing from $TAG."
    expected_hash=$(awk -v filename="$asset" 'NR==1 && NF==2 && length($1)==64 && $1 !~ /[^0-9a-fA-F]/ && $2==filename { print tolower($1) }' "$STAGE/$asset.sha256")
    [ -n "$expected_hash" ] || fail "Invalid checksum for $asset."
    printf '%s  %s\n' "$expected_hash" "$asset" | (cd "$STAGE" && sha256sum -c -) || fail "SHA-256 verification failed."
    # Extract only the verified official archive, into a private staging directory.
    tar --no-same-owner --no-same-permissions -xzf "$STAGE/$asset" -C "$STAGE"
    bundle="$STAGE/OpenAGI"
    [ -x "$bundle/node/node" ] && [ -f "$bundle/bin/openagi.js" ] && [ -f "$bundle/runtime-manifest.json" ] || fail "Incomplete runtime bundle."
    (
      cd "$bundle"
      unset NODE_OPTIONS NODE_PATH
      ./node/node -e '
        const m = require("./runtime-manifest.json"), p = require("./package.json");
        if ("v" + p.version !== process.argv[1] || m.version !== p.version ||
            m.platform !== process.platform || m.arch !== process.arch || m.nodeVersion !== process.version) process.exit(1);
      ' "$TAG"
    ) || fail "Runtime contents do not match the selected release and host."

    [ ! -L "$INSTALL_DIR/releases" ] || fail "The releases directory must not be a symlink."
    mkdir -p "$INSTALL_DIR/releases"
    target="$INSTALL_DIR/releases/$TAG"
    [ ! -e "$target" ] && [ ! -L "$target" ] || fail "Existing release directory $target. Select it only after reviewing that directory."
    ln -s "releases/$TAG" "$STAGE/runtime"
    # Check again after downloads, before switching the launcher to new code.
    if [ -L "$current" ] || [ "$LAUNCH" != none ]; then check_idle_port; fi
    if [ "$LAUNCH" = service ]; then preflight_unit; fi
    mv -T -- "$bundle" "$target"
    mv -Tf -- "$STAGE/runtime" "$current"
  fi

  say "OpenAGI $TAG installed at $current"
  say "Supervisor: $WEB_ORIGIN/fleet"
  say "Setup: $WEB_ORIGIN/setup"
  cli="$(shell_quote "$current/node/node") $(shell_quote "$current/bin/openagi.js")"
  say "CLI: OPENAGI_DATA_DIR=$(shell_quote "$DATA_DIR") $cli"
  say "Optional guided setup: cd $(shell_quote "$current") && sh scripts/setup-agent.sh"
  case "$LAUNCH" in
    service)
      write_unit
      wait_for_service
      say "OpenAGI user service is responding at $WEB_ORIGIN."
      say "Status: systemctl --user status openagi.service"
      say "Logs: journalctl --user -u openagi.service -f" ;;
    web)
      cleanup
      trap - EXIT
      cd "$current"
      export OPENAGI_DATA_DIR="$DATA_DIR"
      exec ./node/node bin/openagi.js serve --host 127.0.0.1 --port "$WEB_PORT" ;;
    none)
      say "Start in the foreground: cd $(shell_quote "$current") && OPENAGI_DATA_DIR=$(shell_quote "$DATA_DIR") ./node/node bin/openagi.js serve --host 127.0.0.1 --port $WEB_PORT" ;;
  esac
}

install_mac() {
  need hdiutil
  need spctl
  need codesign
  need plutil
  APP_PATH="$INSTALL_DIR/OpenAGI.app"
  if [ "$INSTALL_DIR" = "$HOME/Applications" ] && [ ! -e "$APP_PATH" ] && [ -d /Applications/OpenAGI.app ]; then
    INSTALL_DIR=/Applications
    APP_PATH="$INSTALL_DIR/OpenAGI.app"
  fi
  if [ "$LAUNCH" = desktop ]; then check_desktop_port; fi
  lock_install
  if [ -e "$APP_PATH" ] || [ -L "$APP_PATH" ]; then
    [ -d "$APP_PATH" ] && [ ! -L "$APP_PATH" ] || fail "Refusing to replace $APP_PATH."
    codesign --verify --strict -R '=identifier "app.openagi.daemon"' "$APP_PATH" ||
      fail "The existing app could not be verified; use Finder to review it before replacing it."
    old_version=$(plutil -extract CFBundleShortVersionString raw -o - "$APP_PATH/Contents/Info.plist") || fail "Could not identify the existing app."
    check_version "v$old_version"
    [ "$ACTION" = upgrade ] || [ "$TAG" = "v$old_version" ] || fail "OpenAGI $old_version is installed. Quit it and use upgrade."
  elif [ "$ACTION" = upgrade ]; then
    fail "No OpenAGI.app at $APP_PATH."
  fi
  if [ "$TAG" = "v${old_version:-}" ]; then
    say "OpenAGI $TAG is already installed at $APP_PATH."
  else
    if [ -n "${old_version:-}" ]; then
      if pgrep -u "$(id -u)" -x OpenAGI >/dev/null 2>&1; then fail "Quit OpenAGI before replacing the app."; fi
      check_idle_port
    fi
    asset="OpenAGI-${TAG#v}.dmg"
    download --output "$STAGE/$asset" "$ASSETS/$asset" || fail "$asset is missing from $TAG."
    spctl --assess --type install "$STAGE/$asset" || fail "Gatekeeper rejected the DMG."
    mkdir "$STAGE/mount"
    hdiutil attach -readonly -nobrowse -mountpoint "$STAGE/mount" "$STAGE/$asset" >/dev/null
    MOUNT="$STAGE/mount"
    app="$MOUNT/OpenAGI.app"
    codesign --verify --deep --strict -R '=identifier "app.openagi.daemon"' "$app" || fail "Invalid OpenAGI application signature."
    spctl --assess --type execute "$app" || fail "Gatekeeper rejected the application."
    [ "$(plutil -extract CFBundleShortVersionString raw -o - "$app/Contents/Info.plist")" = "${TAG#v}" ] || fail "Application version does not match the release."
    ditto "$app" "$STAGE/OpenAGI.app"
    codesign --verify --deep --strict -R '=identifier "app.openagi.daemon"' "$STAGE/OpenAGI.app" || fail "The copied application failed signature verification."
    if [ -d "$APP_PATH" ]; then
      check_idle_port
      backup="$STAGE/previous.app"
      mv "$APP_PATH" "$backup"
      OLD_APP=$backup
    fi
    mv "$STAGE/OpenAGI.app" "$APP_PATH"
    say "OpenAGI $TAG installed at $APP_PATH."
  fi
  say "Supervisor: $WEB_ORIGIN/fleet"
  say "Optional guided setup: sh $(shell_quote "$APP_PATH/Contents/Resources/openAGI/scripts/setup-agent.sh")"
  if [ "$LAUNCH" = desktop ]; then
    check_desktop_port
    spctl --assess --type execute "$APP_PATH" || fail "Gatekeeper rejected the installed application."
    open "$APP_PATH"
  else
    say "Start the desktop app: open $(shell_quote "$APP_PATH")"
  fi
}

check_compose_dir() {
  [ ! -d "$1" ] || [ -x "$1" ] || fail "Cannot check the existing Docker directory at $1."
  for filename in compose.yaml compose.yml docker-compose.yaml docker-compose.yml; do
    if [ -e "$1/$filename" ] || [ -L "$1/$filename" ]; then
      fail "An existing Compose file owns this install: $1/$filename. To upgrade it, keep its volume and credentials, pin $IMAGE in that file, then run Compose with that file."
    fi
  done
}

check_docker_volume_owner() {
  volume_owner=$(docker volume inspect --format '{{with index .Labels "com.docker.compose.project"}}{{.}}{{end}}' "$volume") ||
    fail "Cannot verify ownership of Docker volume $volume."
  [ -z "$volume_owner" ] || fail "Docker volume $volume is owned by Compose. Use its existing deployment."
  # An external volume has no Compose labels of its own. Look for attached
  # Compose containers too, including stopped ones.
  compose_users=$(docker ps --all --filter "volume=$volume" --filter 'label=com.docker.compose.project' --format '{{.ID}}') ||
    fail "Cannot check whether a Compose container already uses $volume."
  [ -z "$compose_users" ] || fail "Docker volume $volume is owned by Compose. Use its existing deployment."
  active_users=$(docker ps --filter "volume=$volume" --format '{{.ID}}') ||
    fail "Cannot check whether a running container already uses $volume."
  [ -z "$active_users" ] || fail "Docker volume $volume is in use by a running container. Stop that container before migrating."
}

select_docker_volume() {
  volume_names=$(docker volume ls --format '{{.Name}}') || fail "Could not list Docker volumes."
  compose_names=$(docker volume ls --filter 'label=com.docker.compose.volume=openagi-data' --format '{{.Name}}') ||
    fail "Could not list Compose volumes."
  if [ -n "$DOCKER_VOLUME" ]; then
    printf '%s\n' "$volume_names" | grep -Fxq -- "$DOCKER_VOLUME" || fail "Docker volume $DOCKER_VOLUME does not exist."
    volume=$DOCKER_VOLUME
  else
    candidates=$(
      { printf '%s\n' "$volume_names" | awk '/^(openagi-data|[A-Za-z0-9][A-Za-z0-9_.-]*_openagi-data)$/'; printf '%s\n' "$compose_names"; } |
        awk 'NF && !seen[$0]++'
    )
    case "$(printf '%s\n' "$candidates" | awk 'NF {n++} END {print n+0}')" in
      0) volume=openagi-data ;;
      1) volume=$candidates ;;
      *) fail "Multiple OpenAGI Docker volumes exist. Review them and use --docker-volume to select the standalone volume." ;;
    esac
  fi
  case "$volume" in ''|[!A-Za-z0-9]*|*[!A-Za-z0-9_.-]*) fail "Docker returned an invalid volume name." ;; esac
  external_volume=0
  if printf '%s\n' "$volume_names" | grep -Fxq -- "$volume"; then
    external_volume=1
    check_docker_volume_owner
  elif [ -n "$candidates" ]; then
    fail "Docker volume inventory changed. Re-run the installer to verify ownership."
  fi
}

# Preserve the exact prior data volume. Existing Compose deployments retain
# their Compose project, config, and credentials under their original owner.
install_docker() {
  IMAGE_REPO=ghcr.io/spshulem/openagi
  IMAGE="$IMAGE_REPO:$TAG"
  compose="$INSTALL_DIR/docker-compose.yml"
  check_compose_dir "$LEGACY_DOCKER_DIR"
  check_compose_dir "$INSTALL_DIR"
  [ "$ACTION" = install ] || fail "No Compose install found at $compose."
  need docker
  need openssl
  candidates=
  select_docker_volume
  project=openagi-installer
  existing_project=$(docker ps --all --filter "label=com.docker.compose.project=$project" --format '{{.ID}}') ||
    fail "Cannot check whether Compose project $project already exists."
  [ -z "$existing_project" ] || fail "Compose project $project already exists. Use the existing deployment."
  if [ "$LAUNCH" = service ]; then check_idle_port; fi
  lock_install
  check_compose_dir "$INSTALL_DIR"
  AUTH_TOKEN=$(openssl rand -hex 32)
  cat > "$STAGE/docker-compose.yml" <<YAML
name: $project
services:
  openagi:
    image: $IMAGE
    ports: ["127.0.0.1:43210:43210"]
    volumes: ["openagi-data:/data"]
    environment:
      OPENAGI_DATA_DIR: /data
      HOST: "0.0.0.0"
      OPENAGI_AUTH_TOKEN: "$AUTH_TOKEN"
    restart: unless-stopped
volumes:
  openagi-data:
    name: $volume
YAML
  if [ "$external_volume" = 1 ]; then
    printf '    external: true\n' >> "$STAGE/docker-compose.yml"
  fi
  docker compose --project-name "$project" --project-directory "$INSTALL_DIR" -f "$STAGE/docker-compose.yml" pull
  if [ "$external_volume" = 1 ]; then check_docker_volume_owner; fi
  check_compose_dir "$LEGACY_DOCKER_DIR"
  check_compose_dir "$INSTALL_DIR"
  if [ "$LAUNCH" = service ]; then check_idle_port; fi
  ln "$STAGE/docker-compose.yml" "$compose" || fail "Cannot write $compose."
  if [ "$LAUNCH" = service ]; then
    docker compose --project-name "$project" --project-directory "$INSTALL_DIR" -f "$compose" up -d
  fi
  say "State volume: $volume"
  say "Compose installed at $compose. Open $WEB_ORIGIN/fleet after starting it."
  say "Start: docker compose --project-name $project --project-directory $(shell_quote "$INSTALL_DIR") -f $(shell_quote "$compose") up -d"
  say "Enter the token from the private Compose file in the browser login prompt."
  cat <<'PAIR'

For another device, use an authenticated HTTPS endpoint. In Bash or zsh:
    printf 'Main pairing token: ' >&2
    IFS= read -rs OPENAGI_REMOTE_TOKEN; printf '\n' >&2
    export OPENAGI_REMOTE_TOKEN
    openagi pair https://<your-main-host>
    unset OPENAGI_REMOTE_TOKEN
PAIR
}

case "$MODE" in
  portable) install_portable ;;
  mac) install_mac ;;
  docker) install_docker ;;
esac
