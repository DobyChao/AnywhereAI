#!/usr/bin/env bash
# AnywhereAI personal server one-command installer (unified Core + Web + Chief Super Agent + HTTPS).
#
# Quick start (zero arguments required on a public Linux VPS — auto-selects arch bundle + IP HTTPS):
#   curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash
#
# With custom domain (automatic Let's Encrypt HTTPS):
#   curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
#     | sudo bash -s -- --domain hub.example.com --email me@example.com
#
# Options:
#   --bundle <path-or-url>       Prebuilt server bundle (default: auto-resolved from GitHub Releases by CPU arch)
#   --chief-bundle <path-or-url> Optional separate Chief runtime bundle (not needed with unified server bundles)
#   --domain <host>              Custom domain with automatic Caddy Let's Encrypt HTTPS (ports 80/443)
#   --email <addr>               Optional email for Let's Encrypt notices
#   --public-ip <ip>             Override detected public IPv4 for Let's Encrypt shortlived IP HTTPS
#   --tunnel none|tailscale|cloudflare
#   --public-url <https://...>   Public URL exposed by tunnel (auto-detected for Tailscale when omitted)
#   --mirror <prefix>            Mirror prefix for GitHub downloads (e.g. https://ghfast.top/)
#   --with-browser               Install headless Chromium + OS libs for Chief (default; kept for compatibility)
#   --without-browser            Skip installing headless Chromium (alias: --no-browser; for minimal/offline hosts)
#   --behind-nginx               Keep Core on 127.0.0.1:<port>, skip Caddy, and write a ready-to-use Nginx reverse-proxy config to /etc/anywhereai/nginx-anywhereai.conf (alias: --behind-proxy)
#   --no-tls                     Skip HTTPS setup (LAN / direct HTTP mode; binds 127.0.0.1:<port> unless --lan or --intranet is set)
#   --lan                        With --no-tls, listen on 0.0.0.0:<port> for trusted LAN / intranet access
#   --intranet                   Direct intranet HTTP/WebSocket mode (implies --no-tls --lan; never uses SSH tunnels or VPN)
#   --port <port>                Core HTTP/WebSocket listen port (default: 8787)
#   --advertise-host <host>      Hostname or IP to advertise in connection URL for intranet / --no-tls installs
#   --service-manager <mode>     auto|systemd|supervisor (default: auto; uses lightweight supervisor in containers without systemd)
#   --code-ttl <seconds>         One-time pairing code TTL (default: 3600)
#   --dry-run                    Print planned operations without modifying the host
#   --print-json                 Output single-line JSON connection card to stdout (diagnostics go to stderr)
#
# Idempotent: re-running upgrades /opt/anywhereai cleanly while preserving /var/lib/anywhereai/data and Postgres.
set -euo pipefail

GITHUB_REPO=${AA_GITHUB_REPO:-Fanzy27/AnywhereAI}
RELEASE_TAG=${AA_RELEASE_TAG:-latest}
ROOT=${AA_INSTALL_ROOT:-/opt/anywhereai}
STATE_DIR=${AA_STATE_DIR:-/etc/anywhereai}
DATA_DIR=${AA_DATA_DIR:-/var/lib/anywhereai/data}
DATA_PARENT=$(dirname "$DATA_DIR")
VAULT_DIR=${AA_VAULT_DIR:-$DATA_PARENT/vault}
BACKUP_DIR=${AA_BACKUP_DIR:-$DATA_PARENT/backups}
RUN_DIR=${AA_RUN_DIR:-/var/lib/anywhereai/run}
LOG_DIR=${AA_LOG_DIR:-/var/log/anywhereai}
CHIEF_HOME=${AA_CHIEF_HOME:-/var/lib/anywhereai-chief}
CHIEF_BROWSERS_DIR=${AA_CHIEF_BROWSERS_DIR:-$CHIEF_HOME/browsers}
BIN_DIR=${AA_BIN_DIR:-/usr/local/bin}
SERVICE_USER=${AA_SERVICE_USER:-anywhereai}
CHIEF_USER=${AA_CHIEF_USER:-anywhereai-chief}
CHIEF_GROUP=${AA_CHIEF_GROUP:-$CHIEF_USER}
VAULT_GROUP=${AA_VAULT_GROUP:-anywhereai-vault}
NODE_VERSION=${AA_NODE_VERSION:-24.22.3}
MIRROR_PREFIX=${AA_MIRROR_PREFIX:-}
MIRROR_FALLBACKS=${AA_MIRROR_FALLBACKS:-"https://ghfast.top/ https://gh-proxy.com/"}
NODE_MIRROR_BASE=${AA_NODE_MIRROR_BASE:-https://npmmirror.com/mirrors/node}
PLAYWRIGHT_MIRROR=${AA_PLAYWRIGHT_MIRROR:-https://npmmirror.com/mirrors/playwright}
HEALTH_TIMEOUT_SECONDS=${AA_HEALTH_TIMEOUT_SECONDS:-60}

BUNDLE=""
CHIEF_BUNDLE=""
DOMAIN=""
EMAIL=""
PUBLIC_IP_OVERRIDE=""
NO_TLS=0
BEHIND_PROXY=0
LAN_BIND=0
INTRANET_MODE=0
CORE_PORT=${AA_PORT:-8787}
PORT_EXPLICIT=0
ADVERTISE_HOST=""
SERVICE_MANAGER_OPT="auto"
WITH_BROWSER=1
BROWSER_READY="false"
BROWSER_EXECUTABLE=""
TUNNEL="none"
PUBLIC_URL=""
DRY_RUN=0
PRINT_JSON=0
CODE_TTL=${AA_JOIN_TTL_SECONDS:-3600}

while [ $# -gt 0 ]; do
  case "$1" in
    --bundle) BUNDLE=${2:?}; shift 2 ;;
    --chief-bundle) CHIEF_BUNDLE=${2:?}; shift 2 ;;
    --domain) DOMAIN=${2:?}; shift 2 ;;
    --email) EMAIL=${2:?}; shift 2 ;;
    --public-ip) PUBLIC_IP_OVERRIDE=${2:?}; shift 2 ;;
    --no-tls) NO_TLS=1; shift ;;
    --behind-nginx|--behind-proxy) BEHIND_PROXY=1; shift ;;
    --lan) LAN_BIND=1; shift ;;
    --intranet) INTRANET_MODE=1; NO_TLS=1; LAN_BIND=1; shift ;;
    --port) CORE_PORT=${2:?}; PORT_EXPLICIT=1; shift 2 ;;
    --advertise-host) ADVERTISE_HOST=${2:?}; shift 2 ;;
    --service-manager) SERVICE_MANAGER_OPT=${2:?}; shift 2 ;;
    --with-browser) WITH_BROWSER=1; shift ;;
    --without-browser|--no-browser) WITH_BROWSER=0; shift ;;
    --tunnel) TUNNEL=${2:?}; shift 2 ;;
    --public-url) PUBLIC_URL=${2:?}; shift 2 ;;
    --mirror) MIRROR_PREFIX=${2:?}; shift 2 ;;
    --code-ttl) CODE_TTL=${2:?}; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --print-json) PRINT_JSON=1; shift ;;
    -h|--help) sed -n '2,32p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

say() {
  if [ "$PRINT_JSON" = 1 ]; then
    printf '[anywhereai] %s\n' "$*" >&2
  else
    printf '[anywhereai] %s\n' "$*"
  fi
}
die() { printf '[anywhereai] ERROR: %s\n' "$*" >&2; exit 1; }
run() { if [ "$DRY_RUN" = 1 ]; then say "DRY: $*"; else "$@"; fi; }

case "$TUNNEL" in none|tailscale|cloudflare) ;; *) die "--tunnel must be none|tailscale|cloudflare";; esac
case "$SERVICE_MANAGER_OPT" in auto|systemd|supervisor) ;; *) die "--service-manager must be auto|systemd|supervisor";; esac
if ! printf '%s' "$CORE_PORT" | grep -Eq '^[0-9]+$' || [ "$CORE_PORT" -lt 1 ] || [ "$CORE_PORT" -gt 65535 ]; then
  die "--port must be an integer between 1 and 65535"
fi
if ! printf '%s' "$CODE_TTL" | grep -Eq '^[0-9]+$' || [ "$CODE_TTL" -lt 60 ] || [ "$CODE_TTL" -gt 86400 ]; then
  die "--code-ttl must be an integer between 60 and 86400"
fi
if ! printf '%s' "$HEALTH_TIMEOUT_SECONDS" | grep -Eq '^[0-9]+$' || [ "$HEALTH_TIMEOUT_SECONDS" -lt 1 ]; then
  HEALTH_TIMEOUT_SECONDS=60
fi

detect_container_type() {
  if [ -f /.dockerenv ]; then
    printf 'docker'
  elif [ -f /run/.containerenv ]; then
    printf 'podman'
  elif grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null; then
    printf 'wsl'
  elif grep -qaE 'docker|kubepods|containerd|lxc|podman' /proc/1/cgroup 2>/dev/null; then
    printf 'container'
  else
    printf 'none'
  fi
}

CONTAINER_TYPE=$(detect_container_type)
HAS_SYSTEMD=0
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  HAS_SYSTEMD=1
fi
if [ "$SERVICE_MANAGER_OPT" = "auto" ]; then
  if [ "$HAS_SYSTEMD" = 1 ]; then SERVICE_MANAGER="systemd"; else SERVICE_MANAGER="supervisor"; fi
else
  SERVICE_MANAGER="$SERVICE_MANAGER_OPT"
fi

if [ "$DRY_RUN" = 0 ]; then
  [ "$(uname -s)" = "Linux" ] || die "server installation requires Linux (this host is $(uname -s))"
  [ "$(id -u)" = 0 ] || die "run as root (e.g. sudo bash install-server.sh)"
  command -v curl >/dev/null || die "curl is required"
  command -v tar >/dev/null || die "tar is required"
  if [ "$SERVICE_MANAGER" = "systemd" ] && [ "$HAS_SYSTEMD" != 1 ]; then
    die "systemd was explicitly requested (--service-manager systemd) but active systemd is not running"
  fi
fi

case "$(uname -m)" in
  x86_64|amd64) ARCH=x64; DEB_ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64; DEB_ARCH=arm64 ;;
  *) die "unsupported CPU architecture: $(uname -m) (x86_64 and aarch64 are supported)" ;;
esac

if [ -z "$BUNDLE" ]; then
  if [ "$RELEASE_TAG" = "latest" ]; then
    BUNDLE="https://github.com/${GITHUB_REPO}/releases/latest/download/anywhereai-server-linux-${ARCH}.tar.gz"
  else
    BUNDLE="https://github.com/${GITHUB_REPO}/releases/download/${RELEASE_TAG}/anywhereai-server-linux-${ARCH}.tar.gz"
  fi
fi

normalize_mirror() {
  local m=$1
  [ -n "$m" ] || return 0
  case "$m" in
    */) printf '%s' "$m" ;;
    *) printf '%s/' "$m" ;;
  esac
}
MIRROR_PREFIX=$(normalize_mirror "$MIRROR_PREFIX")

download_url() {
  local url=$1 dest=$2
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: download $url -> $dest"
    return 0
  fi
  local candidates=()
  case "$url" in
    https://github.com/*|https://raw.githubusercontent.com/*)
      if [ -n "$MIRROR_PREFIX" ]; then
        candidates+=("${MIRROR_PREFIX}${url}" "$url")
      else
        candidates+=("$url")
        for m in $MIRROR_FALLBACKS; do
          m=$(normalize_mirror "$m")
          [ -n "$m" ] && candidates+=("${m}${url}")
        done
      fi
      ;;
    https://nodejs.org/dist/*)
      local rel=${url#https://nodejs.org/dist/}
      local nm_base=${NODE_MIRROR_BASE%/}
      if [ -n "$MIRROR_PREFIX" ]; then
        candidates+=("${nm_base}/${rel}" "$url")
      else
        candidates+=("$url" "${nm_base}/${rel}")
      fi
      ;;
    *)
      candidates+=("$url")
      ;;
  esac

  local last_err=""
  for cand in "${candidates[@]}"; do
    say "downloading: $cand"
    if curl -fsSL --connect-timeout 15 --max-time 600 --speed-limit 10240 --speed-time 25 --retry 2 "$cand" -o "$dest"; then
      return 0
    fi
    last_err="failed: $cand"
    rm -f "$dest"
  done
  die "failed to download $url ($last_err). If on a restricted network, pass --mirror <prefix>."
}

fetch_bundle() {
  local src=$1 dest=$2
  case "$src" in
    http://*|https://*) download_url "$src" "$dest" ;;
    *)
      if [ -d "$src" ]; then
        die "internal: fetch_bundle expects file or url"
      fi
      run cp "$src" "$dest"
      ;;
  esac
}

is_public_ipv4() {
  local ip=$1
  printf '%s' "$ip" | grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' || return 1
  local a b c d
  IFS=. read -r a b c d <<< "$ip"
  for n in "$a" "$b" "$c" "$d"; do
    [ "$n" -ge 0 ] && [ "$n" -le 255 ] || return 1
  done
  # Reject loopback, RFC1918 private, CGNAT, link-local, multicast/reserved
  [ "$a" -eq 0 ] || [ "$a" -eq 10 ] || [ "$a" -eq 127 ] && return 1
  [ "$a" -eq 169 ] && [ "$b" -eq 254 ] && return 1
  [ "$a" -eq 172 ] && [ "$b" -ge 16 ] && [ "$b" -le 31 ] && return 1
  [ "$a" -eq 192 ] && [ "$b" -eq 168 ] && return 1
  [ "$a" -eq 100 ] && [ "$b" -ge 64 ] && [ "$b" -le 127 ] && return 1
  [ "$a" -ge 224 ] && return 1
  return 0
}

detect_local_ip() {
  local ip=""
  ip=$(hostname -I 2>/dev/null | awk '{for(i=1;i<=NF;i++) if ($i ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ && $i !~ /^127\./) {print $i; exit}}' || true)
  if [ -z "$ip" ] && command -v ip >/dev/null 2>&1; then
    ip=$(ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n 1 || true)
  fi
  printf '%s' "${ip:-127.0.0.1}"
}

detect_public_ip() {
  if [ -n "$PUBLIC_IP_OVERRIDE" ]; then
    printf '%s' "$PUBLIC_IP_OVERRIDE"
    return 0
  fi
  if [ "$DRY_RUN" = 1 ]; then
    if [ "$INTRANET_MODE" = 1 ]; then
      printf '%s' "${ADVERTISE_HOST:-10.0.0.10}"
    else
      printf '203.0.113.10'
    fi
    return 0
  fi
  local ip=""
  for ep in "https://api.ipify.org" "https://4.ipw.cn" "https://myip.ipip.net/s" "https://ifconfig.me/ip" "https://icanhazip.com" "https://ip.sb"; do
    ip=$(curl -fsS -4 --connect-timeout 4 --max-time 6 "$ep" 2>/dev/null | tr -d '[:space:]' || true)
    if is_public_ipv4 "$ip"; then
      printf '%s' "$ip"
      return 0
    fi
  done
  detect_local_ip
}

svc_restart() {
  local name=$1
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    systemctl daemon-reload
    systemctl enable "$name" >/dev/null 2>&1 || true
    systemctl restart "$name"
  else
    local short="${name#anywhereai-}"
    "$ROOT/bin/anywhereai-ctl" restart "$short"
  fi
}

svc_stop() {
  local name=$1
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    systemctl stop "$name" >/dev/null 2>&1 || true
  else
    local short="${name#anywhereai-}"
    [ -x "$ROOT/bin/anywhereai-ctl" ] && "$ROOT/bin/anywhereai-ctl" stop "$short" >/dev/null 2>&1 || true
  fi
}

svc_reload_caddy() {
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    systemctl enable --now caddy >/dev/null 2>&1 || true
    systemctl reload caddy >/dev/null 2>&1 || systemctl restart caddy
  else
    "$ROOT/bin/anywhereai-ctl" reload caddy >/dev/null 2>&1 || "$ROOT/bin/anywhereai-ctl" restart caddy
  fi
}

install_supervisor_scripts() {
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: write lightweight supervisor scripts to $ROOT/bin/anywhereai-ctl and $ROOT/bin/anywhereai-supervise"
    return 0
  fi
  install -d -m 0755 "$ROOT/bin" "$RUN_DIR"
  install -d -m 0700 "$LOG_DIR"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'set -u\n'
    printf 'umask 0077\n'
    printf 'SVC=${1:?service name required}\n'
    printf 'ROOT=%q\n' "$ROOT"
    printf 'STATE_DIR=%q\n' "$STATE_DIR"
    printf 'DATA_DIR=%q\n' "$DATA_DIR"
    printf 'BACKUP_DIR=%q\n' "$BACKUP_DIR"
    printf 'VAULT_DIR=%q\n' "$VAULT_DIR"
    printf 'RUN_DIR=%q\n' "$RUN_DIR"
    printf 'LOG_DIR=%q\n' "$LOG_DIR"
    printf 'CHIEF_HOME=%q\n' "$CHIEF_HOME"
    printf 'SERVICE_USER=%q\n' "$SERVICE_USER"
    printf 'CHIEF_USER=%q\n' "$CHIEF_USER"
    printf 'NODE_BIN=%q\n' "$NODE_BIN"
    printf 'CHIEF_WORKDIR=%q\n' "${CHIEF_WORKDIR:-$ROOT/current}"
    printf 'CHIEF_ENTRYPOINT=%q\n' "${CHIEF_ENTRYPOINT:-packages/agents/runtime/device.mjs}"
    cat <<'SUPBIN'

case "$SVC" in
  core|chief|caddy|ip-renew|upgrader) ;;
  *)
    printf 'unknown service: %s\n' "$SVC" >&2
    exit 2
    ;;
esac

mkdir -p "$RUN_DIR" "$LOG_DIR"
chmod 0755 "$RUN_DIR" 2>/dev/null || true
echo "$$" > "$RUN_DIR/$SVC.sup.pid"

STOPPING=0
CHILD_PID=""
SLEEP_PID=""

reap_child_group() {
  local pgid=$1
  [ -n "$pgid" ] || return 0
  if kill -0 -- -"$pgid" 2>/dev/null; then
    kill -TERM -- -"$pgid" 2>/dev/null || true
    for _ in $(seq 1 10); do
      kill -0 -- -"$pgid" 2>/dev/null || break
      sleep 0.5
    done
    kill -KILL -- -"$pgid" 2>/dev/null || true
  fi
}

cleanup() {
  STOPPING=1
  if [ -n "$SLEEP_PID" ] && kill -0 "$SLEEP_PID" 2>/dev/null; then
    kill -TERM "$SLEEP_PID" 2>/dev/null || true
  fi
  if [ -n "$CHILD_PID" ]; then
    if kill -0 "$CHILD_PID" 2>/dev/null; then
      # Signal direct child first so Core/Chief perform graceful shutdown (Postgres / DSH host).
      kill -TERM "$CHILD_PID" 2>/dev/null || true
      for _ in $(seq 1 20); do
        kill -0 "$CHILD_PID" 2>/dev/null || break
        sleep 0.5
      done
    fi
    # Clean up any surviving grandchildren in the child's process group (created via setsid).
    reap_child_group "$CHILD_PID"
    kill -KILL "$CHILD_PID" 2>/dev/null || true
  fi
  rm -f "$RUN_DIR/$SVC.pid" "$RUN_DIR/$SVC.sup.pid"
  exit 0
}
trap cleanup TERM INT HUP

interruptible_sleep() {
  local secs=$1
  sleep "$secs" &
  SLEEP_PID=$!
  wait "$SLEEP_PID" 2>/dev/null || true
  SLEEP_PID=""
}

exec_in_new_group() {
  if command -v setsid >/dev/null 2>&1; then
    exec setsid "$@"
  else
    exec "$@"
  fi
}

load_env_file_safe() {
  local file=$1
  [ -f "$file" ] || return 0
  # Parse KEY=VALUE lines strictly as data without shell evaluation (never source untrusted/env files).
  local line key val
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    case "$line" in
      ''|'#'*) continue ;;
      *=*)
        key=${line%%=*}
        val=${line#*=}
        ;;
      *) continue ;;
    esac
    case "$key" in
      *[!A-Za-z0-9_]*|''|[0-9]*) continue ;;
    esac
    if [ "${#val}" -ge 2 ]; then
      if [ "${val#\"}" != "$val" ] && [ "${val%\"}" != "$val" ]; then
        val=${val#\"}; val=${val%\"}
      elif [ "${val#\'}" != "$val" ] && [ "${val%\'}" != "$val" ]; then
        val=${val#\'}; val=${val%\'}
      fi
    fi
    export "$key=$val"
  done < "$file"
}

run_as_target() {
  local target_user=$1 target_home=$2 workdir=$3 target_umask=$4
  shift 4
  cd "$workdir" || exit 1
  umask "$target_umask"
  if [ "$(id -u)" != 0 ] || [ "$(id -un)" = "$target_user" ] || [ "$target_user" = "root" ]; then
    exec_in_new_group "$@"
  fi
  export HOME="$target_home" USER="$target_user" LOGNAME="$target_user"
  local uid gid
  uid=$(id -u "$target_user" 2>/dev/null || true)
  gid=$(id -g "$target_user" 2>/dev/null || true)
  if [ -n "$uid" ] && [ -n "$gid" ] && command -v setpriv >/dev/null 2>&1 && setpriv --reuid="$uid" --regid="$gid" --init-groups true >/dev/null 2>&1; then
    exec_in_new_group setpriv --reuid="$uid" --regid="$gid" --init-groups -- "$@"
  elif command -v runuser >/dev/null 2>&1; then
    exec_in_new_group runuser -u "$target_user" -- "$@"
  elif command -v su >/dev/null 2>&1; then
    exec_in_new_group su -s /bin/sh "$target_user" -c 'exec "$@"' -- sh "$@"
  else
    exec_in_new_group sudo -E -u "$target_user" -- "$@"
  fi
}

while [ "$STOPPING" = 0 ]; do
  case "$SVC" in
    core)
      (
        export MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX:-2}"
        export VIPS_CONCURRENCY="${VIPS_CONCURRENCY:-1}"
        load_env_file_safe "$STATE_DIR/core.env"
        _core_heap_mb=512
        if [ -r /proc/meminfo ]; then
          _mem_mb=$(awk '/^MemTotal:/ { printf "%d", $2/1024 }' /proc/meminfo 2>/dev/null || echo 2048)
          if [ "${_mem_mb:-2048}" -le 2600 ]; then _core_heap_mb=320
          elif [ "${_mem_mb:-2048}" -le 4600 ]; then _core_heap_mb=512
          elif [ "${_mem_mb:-2048}" -le 8600 ]; then _core_heap_mb=768
          else _core_heap_mb=1024; fi
        fi
        run_as_target "$SERVICE_USER" "$ROOT" "$ROOT/current" 0077 "$NODE_BIN" "--max-old-space-size=${_core_heap_mb}" packages/core/dist/main.js
      ) &
      CHILD_PID=$!
      echo "$CHILD_PID" > "$RUN_DIR/$SVC.pid"
      wait "$CHILD_PID" || true
      # Reap orphaned grandchildren (e.g. embedded postgres after Core OOM/SIGKILL) before restarting,
      # matching systemd KillMode=control-group so restart never deadlocks on stale postmaster.pid.
      reap_child_group "$CHILD_PID"
      rm -f "$RUN_DIR/$SVC.pid"
      [ "$STOPPING" = 1 ] && break
      printf '[%s] anywhereai-core exited; restarting in 3s...\n' "$(date -u +%FT%TZ)"
      interruptible_sleep 3
      ;;
    chief)
      (
        export MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX:-2}"
        export VIPS_CONCURRENCY="${VIPS_CONCURRENCY:-1}"
        load_env_file_safe "$STATE_DIR/chief.env"
        run_as_target "$CHIEF_USER" "$CHIEF_HOME" "$CHIEF_WORKDIR" 0007 "$NODE_BIN" --max-old-space-size=256 "$CHIEF_ENTRYPOINT"
      ) &
      CHILD_PID=$!
      echo "$CHILD_PID" > "$RUN_DIR/$SVC.pid"
      wait "$CHILD_PID" || true
      reap_child_group "$CHILD_PID"
      rm -f "$RUN_DIR/$SVC.pid"
      [ "$STOPPING" = 1 ] && break
      printf '[%s] anywhereai-chief exited; restarting in 5s...\n' "$(date -u +%FT%TZ)"
      interruptible_sleep 5
      ;;
    caddy)
      CADDY_BIN=$(command -v caddy || echo /usr/local/bin/caddy)
      (
        cd /etc/caddy 2>/dev/null || true
        exec_in_new_group "$CADDY_BIN" run --environ --config /etc/caddy/Caddyfile
      ) &
      CHILD_PID=$!
      echo "$CHILD_PID" > "$RUN_DIR/$SVC.pid"
      wait "$CHILD_PID" || true
      reap_child_group "$CHILD_PID"
      rm -f "$RUN_DIR/$SVC.pid"
      [ "$STOPPING" = 1 ] && break
      printf '[%s] caddy exited; restarting in 5s...\n' "$(date -u +%FT%TZ)"
      interruptible_sleep 5
      ;;
    ip-renew)
      while [ "$STOPPING" = 0 ]; do
        interruptible_sleep 21600
        [ "$STOPPING" = 1 ] && break
        if [ -x "$ROOT/acme/acme.sh" ]; then
          "$ROOT/acme/acme.sh" --cron --home "$ROOT/acme" --config-home "$ROOT/acme/config" --cert-home "$ROOT/acme/certs" || true
        fi
      done
      ;;
    upgrader)
      (
        cd "$ROOT" 2>/dev/null || true
        umask 0027
        load_env_file_safe "$STATE_DIR/upgrader.env"
        exec_in_new_group env \
          AA_INSTALL_ROOT="$ROOT" \
          AA_STATE_DIR="$STATE_DIR" \
          AA_DATA_DIR="$DATA_DIR" \
          AA_BACKUP_DIR="${BACKUP_DIR:-/var/lib/anywhereai/backups}" \
          AA_RUN_DIR="$RUN_DIR" \
          AA_LOG_DIR="$LOG_DIR" \
          AA_SERVICE_USER="$SERVICE_USER" \
          "$NODE_BIN" "$ROOT/current/ops/server-upgrader-daemon.mjs"
      ) &
      CHILD_PID=$!
      echo "$CHILD_PID" > "$RUN_DIR/$SVC.pid"
      wait "$CHILD_PID" || true
      reap_child_group "$CHILD_PID"
      rm -f "$RUN_DIR/$SVC.pid"
      [ "$STOPPING" = 1 ] && break
      printf '[%s] anywhereai-upgrader exited; restarting in 3s...\n' "$(date -u +%FT%TZ)"
      interruptible_sleep 3
      ;;
  esac
done
SUPBIN
  } > "$ROOT/bin/anywhereai-supervise"
  chmod 0755 "$ROOT/bin/anywhereai-supervise"

  {
    printf '#!/usr/bin/env bash\n'
    printf 'set -euo pipefail\n'
    printf 'umask 0077\n'
    printf 'ROOT=%q\n' "$ROOT"
    printf 'STATE_DIR=%q\n' "$STATE_DIR"
    printf 'DATA_DIR=%q\n' "$DATA_DIR"
    printf 'BACKUP_DIR=%q\n' "${BACKUP_DIR:-/var/lib/anywhereai/backups}"
    printf 'RUN_DIR=%q\n' "$RUN_DIR"
    printf 'LOG_DIR=%q\n' "$LOG_DIR"
    cat <<'CTLBIN'
SUP_BIN="$ROOT/bin/anywhereai-supervise"

mkdir -p "$RUN_DIR" "$LOG_DIR"
chmod 0755 "$RUN_DIR" 2>/dev/null || true

validate_svc() {
  case "$1" in
    core|chief|caddy|ip-renew|upgrader) return 0 ;;
    *)
      printf 'unknown service: %s (expected core|chief|caddy|ip-renew|upgrader)\n' "$1" >&2
      exit 2
      ;;
  esac
}

is_running() {
  local svc=$1
  local pf="$RUN_DIR/$svc.sup.pid"
  [ -s "$pf" ] && kill -0 "$(cat "$pf" 2>/dev/null)" 2>/dev/null
}

start_one() {
  local svc=$1
  validate_svc "$svc"
  if is_running "$svc"; then
    return 0
  fi
  if command -v setsid >/dev/null 2>&1; then
    setsid bash "$SUP_BIN" "$svc" </dev/null >>"$LOG_DIR/$svc.log" 2>&1 &
  else
    nohup bash "$SUP_BIN" "$svc" </dev/null >>"$LOG_DIR/$svc.log" 2>&1 &
  fi
  disown 2>/dev/null || true
  for _ in $(seq 1 20); do
    [ -s "$RUN_DIR/$svc.sup.pid" ] && break
    sleep 0.1
  done
}

stop_one() {
  local svc=$1
  validate_svc "$svc"
  local sup_pid="" child_pid=""
  [ -s "$RUN_DIR/$svc.sup.pid" ] && sup_pid=$(cat "$RUN_DIR/$svc.sup.pid" 2>/dev/null || true)
  [ -s "$RUN_DIR/$svc.pid" ] && child_pid=$(cat "$RUN_DIR/$svc.pid" 2>/dev/null || true)
  if [ -n "$sup_pid" ] && kill -0 "$sup_pid" 2>/dev/null; then
    # Let the supervisor handle graceful child + process-group teardown without racing its restart loop.
    kill -TERM "$sup_pid" 2>/dev/null || true
  elif [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null; then
    kill -TERM "$child_pid" 2>/dev/null || true
  fi
  for _ in $(seq 1 30); do
    local alive=0
    [ -n "$sup_pid" ] && kill -0 "$sup_pid" 2>/dev/null && alive=1
    [ -n "$child_pid" ] && kill -0 "$child_pid" 2>/dev/null && alive=1
    [ -n "$child_pid" ] && kill -0 -- -"$child_pid" 2>/dev/null && alive=1
    [ "$alive" = 0 ] && break
    sleep 0.5
  done
  [ -n "$child_pid" ] && kill -KILL -- -"$child_pid" 2>/dev/null || true
  [ -n "$child_pid" ] && kill -KILL "$child_pid" 2>/dev/null || true
  [ -n "$sup_pid" ] && kill -KILL "$sup_pid" 2>/dev/null || true
  rm -f "$RUN_DIR/$svc.pid" "$RUN_DIR/$svc.sup.pid"
}

reload_one() {
  local svc=$1
  validate_svc "$svc"
  if [ "$svc" = "caddy" ] && is_running caddy; then
    CADDY_BIN=$(command -v caddy || echo /usr/local/bin/caddy)
    "$CADDY_BIN" reload --config /etc/caddy/Caddyfile --force
  else
    stop_one "$svc"
    start_one "$svc"
  fi
}

status_one() {
  local svc=$1
  validate_svc "$svc"
  local sup_pid="" child_pid=""
  [ -s "$RUN_DIR/$svc.sup.pid" ] && sup_pid=$(cat "$RUN_DIR/$svc.sup.pid" 2>/dev/null || true)
  [ -s "$RUN_DIR/$svc.pid" ] && child_pid=$(cat "$RUN_DIR/$svc.pid" 2>/dev/null || true)
  if [ -n "$sup_pid" ] && kill -0 "$sup_pid" 2>/dev/null; then
    printf '%-18s active (supervisor=%s, pid=%s)  log=%s/%s.log\n' "anywhereai-$svc" "$sup_pid" "${child_pid:-starting}" "$LOG_DIR" "$svc"
  else
    printf '%-18s inactive  log=%s/%s.log\n' "anywhereai-$svc" "$LOG_DIR" "$svc"
  fi
}

default_targets() {
  local list=(core)
  [ -f "$ROOT/current/ops/server-upgrader-daemon.mjs" ] && list+=(upgrader)
  [ -f "$STATE_DIR/chief.env" ] && list+=(chief)
  [ -s /etc/caddy/Caddyfile ] && list+=(caddy)
  [ -x "$ROOT/acme/acme.sh" ] && list+=(ip-renew)
  printf '%s\n' "${list[@]}"
}

do_rollback() {
  local requested=${1:-}
  local cur_real="" target_dir=""
  [ -L "$ROOT/current" ] && cur_real=$(readlink -f "$ROOT/current" 2>/dev/null || true)
  if [ -n "$requested" ]; then
    case "$requested" in
      */*|*..*)
        echo "Invalid release name: $requested" >&2
        exit 2
        ;;
    esac
    target_dir="$ROOT/releases/$requested"
    if [ ! -d "$target_dir" ]; then
      echo "Release not found: $target_dir" >&2
      exit 1
    fi
  else
    local cand=""
    while IFS= read -r full; do
      [ -n "$full" ] && [ -d "$full" ] || continue
      cand=$(basename "$full")
      case "$cand" in
        staged-*) continue ;;
      esac
      [ -f "$full/.staged.json" ] && continue
      local full_real
      full_real=$(readlink -f "$full" 2>/dev/null || printf '%s' "$full")
      if [ "$full_real" != "$cur_real" ]; then
        target_dir="$full"
        break
      fi
    done < <(ls -1dt "$ROOT/releases"/* 2>/dev/null || true)
    if [ -z "$target_dir" ]; then
      echo "No previous release available in $ROOT/releases" >&2
      exit 1
    fi
  fi
  ln -sfn "$target_dir" "$ROOT/current"
  stop_one chief 2>/dev/null || true
  stop_one core 2>/dev/null || true
  start_one core
  if [ -f "$STATE_DIR/chief.env" ]; then
    start_one chief
  fi
  printf 'Rolled back %s/current -> %s\n' "$ROOT" "$target_dir"
}

ACTION=${1:-status}
TARGET=${2:-all}

case "$ACTION" in
  start)
    if [ "$TARGET" = "all" ]; then
      for s in $(default_targets); do start_one "$s"; done
    else
      start_one "$TARGET"
    fi
    ;;
  stop)
    if [ "$TARGET" = "all" ]; then
      for s in ip-renew caddy chief core upgrader; do stop_one "$s"; done
    else
      stop_one "$TARGET"
    fi
    ;;
  restart)
    if [ "$TARGET" = "all" ]; then
      for s in $(default_targets); do stop_one "$s"; start_one "$s"; done
    else
      stop_one "$TARGET"
      start_one "$TARGET"
    fi
    ;;
  reload)
    if [ "$TARGET" = "all" ]; then
      for s in $(default_targets); do reload_one "$s"; done
    else
      reload_one "$TARGET"
    fi
    ;;
  status)
    if [ "$TARGET" = "all" ]; then
      for s in $(default_targets); do status_one "$s"; done
    else
      status_one "$TARGET"
    fi
    ;;
  logs)
    SVC_LOG="${2:-core}"
    validate_svc "$SVC_LOG"
    if [ -f "$LOG_DIR/$SVC_LOG.log" ]; then
      tail -n 80 "$LOG_DIR/$SVC_LOG.log"
    else
      echo "No log file yet at $LOG_DIR/$SVC_LOG.log" >&2
      exit 1
    fi
    ;;
  rollback)
    do_rollback "${2:-}"
    ;;
  upgrade)
    shift
    if [ ! -f "$ROOT/current/ops/upgrade-server.sh" ]; then
      echo "upgrade-server.sh not found in $ROOT/current/ops/" >&2
      exit 1
    fi
    umask 0022
    exec env \
      AA_INSTALL_ROOT="$ROOT" \
      AA_STATE_DIR="$STATE_DIR" \
      AA_DATA_DIR="$DATA_DIR" \
      AA_BACKUP_DIR="$BACKUP_DIR" \
      AA_RUN_DIR="$RUN_DIR" \
      AA_LOG_DIR="$LOG_DIR" \
      bash "$ROOT/current/ops/upgrade-server.sh" "$@"
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|reload|status|logs|rollback|upgrade} [core|chief|caddy|ip-renew|upgrader|all|<release>]" >&2
    exit 2
    ;;
esac
CTLBIN
  } > "$ROOT/bin/anywhereai-ctl"
  chmod 0755 "$ROOT/bin/anywhereai-ctl"
}

install_caddy() {
  if command -v caddy >/dev/null 2>&1; then
    return 0
  fi
  say "installing Caddy reverse proxy..."
  if command -v apt-get >/dev/null 2>&1; then
    if apt-get update -qq >/dev/null 2>&1 \
      && apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl gnupg >/dev/null 2>&1 \
      && curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg 2>/dev/null \
      && curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list \
      && apt-get update -qq >/dev/null 2>&1 \
      && apt-get install -y -qq caddy >/dev/null 2>&1; then
      return 0
    fi
  elif command -v dnf >/dev/null 2>&1; then
    if dnf install -y -q 'dnf-command(copr)' >/dev/null 2>&1 && dnf copr enable -y @caddy/caddy >/dev/null 2>&1 && dnf install -y -q caddy >/dev/null 2>&1; then
      return 0
    fi
  fi

  # Universal static binary fallback (works on Alibaba Linux, Rocky, Alpine-glibc, restricted apt/dnf networks)
  local caddy_ver=${AA_CADDY_VERSION:-2.9.1}
  local caddy_arch=$DEB_ARCH
  local caddy_url="https://github.com/caddyserver/caddy/releases/download/v${caddy_ver}/caddy_${caddy_ver}_linux_${caddy_arch}.tar.gz"
  local tmp
  tmp=$(mktemp -d)
  download_url "$caddy_url" "$tmp/caddy.tar.gz"
  tar -xzf "$tmp/caddy.tar.gz" -C "$tmp" caddy
  install -m 0755 "$tmp/caddy" /usr/local/bin/caddy
  rm -rf "$tmp"
  if ! id -u caddy >/dev/null 2>&1; then
    useradd --system --home-dir /var/lib/caddy --create-home --shell /usr/sbin/nologin caddy 2>/dev/null || true
  fi
  install -d -m 0755 /etc/caddy /var/lib/caddy
  chown -R caddy:caddy /var/lib/caddy 2>/dev/null || true
  if [ "$SERVICE_MANAGER" = "systemd" ] && [ ! -f /etc/systemd/system/caddy.service ] && [ ! -f /lib/systemd/system/caddy.service ]; then
    cat > /etc/systemd/system/caddy.service <<'CADDYUNIT'
[Unit]
Description=Caddy
After=network.target network-online.target
Requires=network-online.target

[Service]
Type=notify
User=caddy
Group=caddy
ExecStart=/usr/local/bin/caddy run --environ --config /etc/caddy/Caddyfile
ExecReload=/usr/local/bin/caddy reload --config /etc/caddy/Caddyfile --force
TimeoutStopSec=5s
LimitNOFILE=1048576
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
CADDYUNIT
    systemctl daemon-reload
  fi
}

write_caddy_site() {
  local site_header=$1 tls_directive=$2 acme_webroot=$3
  local web_block=""
  if [ -d "$ROOT/current/web" ]; then
    chmod o+x "$(readlink -f "$ROOT/current")" 2>/dev/null || true
    chmod -R o+rX "$ROOT/current/web" 2>/dev/null || true
    web_block="	@web not path /api/* /healthz /.well-known/acme-challenge/*
	handle @web {
		root * $ROOT/current/web
		try_files {path} /index.html
		file_server
	}"
  fi
  local acme_block=""
  if [ -n "$acme_webroot" ]; then
    acme_block="	handle /.well-known/acme-challenge/* {
		root * $acme_webroot
		file_server
	}"
  fi
  cat <<SITE
$site_header {
${tls_directive:+	$tls_directive}
	@compressible not path /api/v1/docs/stream /api/v1/client/events /api/v1/stream /api/v1/chief/events /api/v1/sessions/*/stream /api/v1/mcp/*
	encode @compressible gzip
$acme_block
$web_block
	handle {
		reverse_proxy 127.0.0.1:$CORE_PORT {
			flush_interval -1
		}
	}
}
SITE
}

is_stock_caddyfile() {
  local f=$1
  [ ! -s "$f" ] && return 0
  # Pipe-free check (immune to SIGPIPE under `set -o pipefail`):
  # A stock Debian/Ubuntu Caddyfile has an uncommented `/usr/share/caddy` directive and ONLY `:80 {` block(s).
  awk '
    {
      line = $0
      sub(/^[[:space:]]+/, "", line)
      if (line == "" || line ~ /^#/) next
      if (index(line, "/usr/share/caddy") > 0) has_stock_root = 1
      if (line ~ /^[^#{]*\{/) {
        if (line !~ /^:80[[:space:]]*\{/) has_custom_site = 1
      }
    }
    END {
      if (has_stock_root && !has_custom_site) exit 0
      exit 1
    }
  ' "$f"
}

apply_caddyfile() {
  local match_key=$1 site_block=$2
  local caddyfile=/etc/caddy/Caddyfile
  install -d -m 0755 /etc/caddy
  if is_stock_caddyfile "$caddyfile"; then
    printf '# BEGIN ANYWHEREAI\n%s\n# END ANYWHEREAI\n' "$site_block" > "$caddyfile"
  elif grep -q '# BEGIN ANYWHEREAI' "$caddyfile"; then
    local backup="$caddyfile.bak.$(date -u +%Y%m%dT%H%M%SZ).pre-anywhereai"
    cp "$caddyfile" "$backup"
    awk 'BEGIN{skip=0} /# BEGIN ANYWHEREAI/{skip=1;next} /# END ANYWHEREAI/{skip=0;next} !skip{print}' "$backup" > "$caddyfile"
    printf '\n# BEGIN ANYWHEREAI\n%s\n# END ANYWHEREAI\n' "$site_block" >> "$caddyfile"
    if ! caddy validate --config "$caddyfile" --adapter caddyfile >/dev/null 2>&1; then
      cp "$backup" "$caddyfile"
      say "ERROR: Caddy rejected updated site for $match_key; restored $backup"
      return 1
    fi
  elif grep -Fq "$match_key {" "$caddyfile"; then
    say "Caddy already has an unmanaged site for $match_key; leaving it unchanged"
  else
    local backup="$caddyfile.bak.$(date -u +%Y%m%dT%H%M%SZ).pre-anywhereai"
    cp "$caddyfile" "$backup"
    printf '\n# BEGIN ANYWHEREAI\n%s\n# END ANYWHEREAI\n' "$site_block" >> "$caddyfile"
    if ! caddy validate --config "$caddyfile" --adapter caddyfile >/dev/null 2>&1; then
      cp "$backup" "$caddyfile"
      say "ERROR: Caddy rejected the new site for $match_key; restored $backup"
      return 1
    fi
    say "appended site to existing Caddyfile (backup: $backup)"
  fi
  svc_reload_caddy
}

say "release bundle: $BUNDLE"
[ -n "$CHIEF_BUNDLE" ] && say "chief bundle (separate): $CHIEF_BUNDLE"
if [ "$BEHIND_PROXY" = 1 ]; then
  say "network mode: behind existing reverse proxy / Nginx (127.0.0.1:$CORE_PORT, Caddy skipped)"
elif [ -n "$DOMAIN" ]; then
  say "domain: $DOMAIN"
elif [ "$INTRANET_MODE" = 1 ]; then
  say "network mode: direct intranet HTTP (0.0.0.0:$CORE_PORT, no SSH tunnel or VPN)"
else
  say "domain: (none — will auto-configure public IP HTTPS if reachable, or intranet HTTP if private)"
fi
say "service manager: $SERVICE_MANAGER (container: $CONTAINER_TYPE)"
say "tunnel: $TUNNEL"
say "architecture: linux-$ARCH"
[ -n "$MIRROR_PREFIX" ] && say "mirror prefix: $MIRROR_PREFIX"
[ "$DRY_RUN" = 1 ] && say "dry run: no changes will be made"

# ── 1. Directories and system users ──────────────────────────────────────────────────────────────────────────
ensure_system_group() {
  local grp=$1
  [ -n "$grp" ] || return 0
  if command -v getent >/dev/null 2>&1 && getent group "$grp" >/dev/null 2>&1; then
    return 0
  fi
  if command -v groupadd >/dev/null 2>&1; then
    groupadd --system "$grp" 2>/dev/null || true
  elif command -v addgroup >/dev/null 2>&1; then
    addgroup --system "$grp" 2>/dev/null || true
  fi
}

run install -d -m 0755 "$ROOT"
if [ "$DRY_RUN" = 0 ]; then
  [ "$SERVICE_USER" != "root" ] && ensure_system_group "$SERVICE_USER"
  [ "$CHIEF_GROUP" != "root" ] && ensure_system_group "$CHIEF_GROUP"
  ensure_system_group "$VAULT_GROUP"
  if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
    useradd --system --gid "$SERVICE_USER" --home-dir "$ROOT" --shell /usr/sbin/nologin "$SERVICE_USER" 2>/dev/null \
      || adduser --system --ingroup "$SERVICE_USER" --home "$ROOT" --shell /usr/sbin/nologin "$SERVICE_USER" 2>/dev/null \
      || useradd --system --home-dir "$ROOT" --shell /usr/sbin/nologin "$SERVICE_USER"
  fi
  if ! id -u "$CHIEF_USER" >/dev/null 2>&1; then
    # Chief runs under its own primary group, NEVER the core SERVICE_USER group.
    useradd --system --gid "$CHIEF_GROUP" --home-dir "$CHIEF_HOME" --shell /usr/sbin/nologin "$CHIEF_USER" 2>/dev/null \
      || adduser --system --ingroup "$CHIEF_GROUP" --home "$CHIEF_HOME" --shell /usr/sbin/nologin "$CHIEF_USER" 2>/dev/null \
      || useradd --system --home-dir "$CHIEF_HOME" --shell /usr/sbin/nologin "$CHIEF_USER"
  fi
  if [ "$SERVICE_USER" != "root" ]; then
    usermod -aG "$VAULT_GROUP" "$SERVICE_USER" 2>/dev/null || true
  fi
  if [ "$CHIEF_USER" != "root" ] && [ "$CHIEF_USER" != "$SERVICE_USER" ]; then
    # Upgrade hardening: move Chief off legacy SERVICE_USER group; grant ONLY VAULT_GROUP for shared Markdown Vault.
    usermod -g "$CHIEF_GROUP" "$CHIEF_USER" 2>/dev/null || true
    usermod -G "$VAULT_GROUP" "$CHIEF_USER" 2>/dev/null || true
    command -v gpasswd >/dev/null 2>&1 && gpasswd -d "$CHIEF_USER" "$SERVICE_USER" >/dev/null 2>&1 || true
  fi
fi
run install -d -m 0700 "$STATE_DIR"
[ "$DATA_PARENT" != "/" ] && [ "$DATA_PARENT" != "." ] && run install -d -m 0755 "$DATA_PARENT"
if [ -d "$DATA_DIR/vault" ]; then
  # Existing legacy layout: keep DATA_DIR traversable until post-preflight migration moves vault to VAULT_DIR.
  run install -d -m 0750 "$DATA_DIR"
else
  run install -d -m 0700 "$DATA_DIR"
fi
run install -d -m 2770 "$VAULT_DIR"
run install -d -m 0700 "$CHIEF_HOME"
if [ "$DRY_RUN" = 0 ]; then
  chown root:root "$STATE_DIR"
  chmod 700 "$STATE_DIR"
  chown "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"
  [ -d "$DATA_DIR/vault" ] || chmod 700 "$DATA_DIR"
  chown "$SERVICE_USER:$VAULT_GROUP" "$VAULT_DIR"
  chmod 2770 "$VAULT_DIR"
  chown -R "$CHIEF_USER:$CHIEF_GROUP" "$CHIEF_HOME"
  chmod 700 "$CHIEF_HOME"
fi

# ── 2. Node 24 runtime ───────────────────────────────────────────────────────────────────────────────────────
node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  local cand real
  cand=$(command -v node)
  real=$(readlink -f "$cand" 2>/dev/null || printf '%s' "$cand")
  # Never bind systemd services (ProtectHome=true, unprivileged users) to a Node binary under /root or /home (e.g. nvm).
  case "$cand" in /root/*|/home/*) return 1 ;; esac
  case "$real" in /root/*|/home/*) return 1 ;; esac
  "$cand" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>24||(a===24&&b>=9)?0:1)' 2>/dev/null
}
NODE_BIN=""
if node_ok; then
  NODE_BIN=$(command -v node)
  say "using existing system Node $("$NODE_BIN" -v) ($NODE_BIN)"
else
  NODE_DIR="$ROOT/runtime/node-v$NODE_VERSION-linux-$ARCH"
  if [ -x "$NODE_DIR/bin/node" ]; then
    NODE_BIN="$NODE_DIR/bin/node"
    say "using installed Node runtime $NODE_BIN"
  else
    NODE_URL=${AA_NODE_TARBALL_URL:-https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$ARCH.tar.xz}
    if [ "$DRY_RUN" = 1 ]; then
      say "DRY: download and extract $NODE_URL"
      NODE_BIN="$NODE_DIR/bin/node"
    else
      command -v xz >/dev/null || die "xz is required to extract the Node runtime (install xz-utils)"
      tmp=$(mktemp -d)
      download_url "$NODE_URL" "$tmp/node.tar.xz"
      mkdir -p "$ROOT/runtime"
      tar -xJf "$tmp/node.tar.xz" -C "$ROOT/runtime"
      rm -rf "$tmp"
      NODE_BIN="$NODE_DIR/bin/node"
      [ -x "$NODE_BIN" ] || die "Node runtime missing after extraction"
    fi
  fi
fi
run mkdir -p "$ROOT/runtime"
run ln -sfn "$(dirname "$NODE_BIN")" "$ROOT/runtime/current-bin" 2>/dev/null || true

# ── 3. Unpack unified server bundle (zero npm ci when preinstalled!) ─────────────────────────────────────────
PREV_RELEASE=""
PREV_CHIEF_RELEASE=""
if [ "$DRY_RUN" = 0 ] && [ -L "$ROOT/current" ]; then
  PREV_RELEASE=$(readlink -f "$ROOT/current" 2>/dev/null || true)
fi
if [ "$DRY_RUN" = 0 ] && [ -L "$ROOT/chief/current" ]; then
  PREV_CHIEF_RELEASE=$(readlink -f "$ROOT/chief/current" 2>/dev/null || true)
fi

STAMP=$(date +%Y%m%d%H%M%S)
CORE_DIR="$ROOT/releases/$STAMP"
if [ "$DRY_RUN" = 0 ] && [ -e "$CORE_DIR" ]; then
  CORE_DIR="$ROOT/releases/${STAMP}-$$"
fi
run install -d -m 0755 "$ROOT/releases" "$CORE_DIR"

if [ -d "$BUNDLE" ]; then
  run cp -a "$BUNDLE"/. "$CORE_DIR"/
elif [ "$DRY_RUN" = 1 ]; then
  fetch_bundle "$BUNDLE" "<tmp-bundle.tar.gz>"
  say "DRY: tar -xzf <tmp-bundle.tar.gz> -C $CORE_DIR"
else
  CORE_TGZ=$(mktemp)
  fetch_bundle "$BUNDLE" "$CORE_TGZ"
  run tar -xzf "$CORE_TGZ" -C "$CORE_DIR"
  rm -f "$CORE_TGZ"
fi

[ "$DRY_RUN" = 1 ] || [ -f "$CORE_DIR/package.json" ] || die "bundle does not look like an AnywhereAI server release (package.json missing)"

detect_linux_libc() {
  if ldd --version 2>&1 | grep -qi musl; then
    printf 'musl'
  else
    printf 'gnu'
  fi
}

install_native_addon_isolated() {
  local pkg_spec=$1 pkg_name=$2 dest_nm=$3
  local tmp_nb
  tmp_nb=$(mktemp -d)
  printf '{"name":"aa-native-addon-fetch","private":true}\n' > "$tmp_nb/package.json"
  local npm_reg_args=()
  if ! curl -fsSI --connect-timeout 5 https://registry.npmjs.org >/dev/null 2>&1; then
    npm_reg_args+=(--registry=https://registry.npmmirror.com)
  fi
  local ok=0
  if ( cd "$tmp_nb" && PATH="$(dirname "$NODE_BIN"):$PATH" npm install --ignore-scripts --no-audit --no-fund "$pkg_spec" ${npm_reg_args[@]+"${npm_reg_args[@]}"} >/dev/null 2>&1 ); then
    ok=1
  elif [ "${#npm_reg_args[@]}" -eq 0 ]; then
    say "retrying $pkg_spec via https://registry.npmmirror.com..."
    if ( cd "$tmp_nb" && PATH="$(dirname "$NODE_BIN"):$PATH" npm install --ignore-scripts --no-audit --no-fund "$pkg_spec" --registry=https://registry.npmmirror.com >/dev/null 2>&1 ); then
      ok=1
    fi
  fi
  if [ "$ok" = 1 ] && [ -d "$tmp_nb/node_modules/$pkg_name" ]; then
    mkdir -p "$(dirname "$dest_nm/$pkg_name")"
    rm -rf "$dest_nm/$pkg_name"
    cp -a "$tmp_nb/node_modules/$pkg_name" "$dest_nm/$pkg_name"
    # Copy any missing transitive dependencies from isolated staging without overwriting existing packages.
    local dep_entry dep_base scope_entry scope_base
    for dep_entry in "$tmp_nb/node_modules"/*; do
      [ -e "$dep_entry" ] || continue
      dep_base=$(basename "$dep_entry")
      [ "$dep_base" = ".bin" ] || [ "$dep_base" = ".package-lock.json" ] && continue
      if [[ "$dep_base" == @* ]]; then
        for scope_entry in "$dep_entry"/*; do
          [ -e "$scope_entry" ] || continue
          scope_base=$(basename "$scope_entry")
          case "${dep_base}/${scope_base}" in
            @deepseek-ai/libreoffice-kit-*) continue ;;
          esac
          if [ ! -e "$dest_nm/$dep_base/$scope_base" ]; then
            mkdir -p "$dest_nm/$dep_base"
            cp -a "$scope_entry" "$dest_nm/$dep_base/$scope_base"
          fi
        done
      elif [ ! -e "$dest_nm/$dep_base" ]; then
        cp -a "$dep_entry" "$dest_nm/$dep_base"
      fi
    done
    rm -rf "$tmp_nb"
    return 0
  fi
  rm -rf "$tmp_nb"
  return 1
}

ensure_chief_native_bindings() {
  local nm_dir="$CORE_DIR/node_modules"
  local libc
  libc=$(detect_linux_libc)

  # Restore executable bits on helper binaries skipped by --ignore-scripts
  local bin_path
  for bin_path in \
    "$nm_dir/@vscode/ripgrep-linux-${ARCH}/bin/rg" \
    "$nm_dir/@deepseek-ai/node-addon-system-linux-${ARCH}/bin/landlock-run" \
    "$nm_dir/node-pty/prebuilds/linux-${ARCH}/spawn-helper" \
    "$nm_dir/@deepseek-ai/dsh-subprocess-local/node_modules/node-pty/prebuilds/linux-${ARCH}/spawn-helper"; do
    [ -f "$bin_path" ] && chmod 0755 "$bin_path" 2>/dev/null || true
  done

  # Verify & self-heal required Chief DSH JS packages (protects against older tarballs pruned by earlier bundlers)
  local js_checks=(
    "@deepseek-ai/dsh-win32-process|0.2.2-rc.1"
    "@deepseek-ai/dsh-sandbox-windows-acl|0.2.2-rc.1"
    "@deepseek-ai/dsh-client-store|0.2.2-rc.1"
    "immer|10.1.1"
    "zustand|4.5.7"
    "@deepseek-ai/libreoffice-kit|0.1.5"
    "@xmldom/xmldom|0.9.12"
  )
  local js_entry js_pkg js_ver js_spec
  for js_entry in "${js_checks[@]}"; do
    IFS='|' read -r js_pkg js_ver <<< "$js_entry"
    [ -f "$nm_dir/$js_pkg/package.json" ] && continue
    js_spec="${js_pkg}@${js_ver}"
    say "Chief runtime package ${js_pkg} missing from bundle; auto-installing ${js_spec} in isolated staging..."
    if install_native_addon_isolated "$js_spec" "$js_pkg" "$nm_dir" && [ -f "$nm_dir/$js_pkg/package.json" ]; then
      say "installed missing Chief runtime package: ${js_spec}"
    else
      die "Chief runtime package ${js_spec} is missing and could not be installed automatically. Upgrade to a fixed AnywhereAI server release."
    fi
  done

  # Verify & self-heal platform-specific native optionalDependencies (protects against older tarballs or musl hosts)
  local checks=(
    "node-addon-require-builtin|node-addon-require-builtin-linux-${ARCH}-${libc}|required"
    "@deepseek-ai/node-addon-system|@deepseek-ai/node-addon-system-linux-${ARCH}|optional"
    "@ubjs/node|@ubjs/node-linux-${ARCH}-${libc}|optional"
  )
  local entry parent_pkg child_pkg severity parent_json child_dir ver spec
  for entry in "${checks[@]}"; do
    IFS='|' read -r parent_pkg child_pkg severity <<< "$entry"
    parent_json="$nm_dir/$parent_pkg/package.json"
    [ -f "$parent_json" ] || continue
    child_dir="$nm_dir/$child_pkg"
    if [ -d "$child_dir" ] && [ -n "$(find "$child_dir" -type f -name '*.node' 2>/dev/null)" ]; then
      continue
    fi
    ver=$("$NODE_BIN" -e '
      const fs = require("node:fs");
      const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const name = process.argv[2];
      process.stdout.write((p.optionalDependencies && p.optionalDependencies[name]) || p.version || "");
    ' "$parent_json" "$child_pkg" 2>/dev/null || true)
    spec="${child_pkg}${ver:+@${ver}}"
    say "native addon ${child_pkg} missing from bundle; auto-installing ${spec} in isolated staging..."
    if install_native_addon_isolated "$spec" "$child_pkg" "$nm_dir" \
      && [ -n "$(find "$child_dir" -type f -name '*.node' 2>/dev/null)" ]; then
      say "installed missing native addon: ${spec}"
    elif [ "$severity" = "required" ]; then
      die "Chief native binding ${spec} is missing and could not be installed automatically. Check npm registry connectivity or upgrade to a fixed AnywhereAI server release."
    else
      say "WARNING: optional native addon ${spec} could not be installed; continuing"
    fi
  done
}

run_chief_preflight() {
  local target_dir=${1:?preflight workdir required}
  local preflight_script=""
  if [ -f "$target_dir/packages/agents/runtime/preflight.mjs" ]; then
    preflight_script="$target_dir/packages/agents/runtime/preflight.mjs"
  elif [ -f "$target_dir/runtime/preflight.mjs" ]; then
    preflight_script="$target_dir/runtime/preflight.mjs"
  else
    return 0
  fi
  say "running Chief DSH runtime preflight (verifying all Cordis plugins & ds-bot initialize cleanly)..."
  local uid gid preflight_out preflight_rc=0
  if [ "$(id -u)" != 0 ] || [ "$(id -un)" = "$CHIEF_USER" ] || [ "$CHIEF_USER" = "root" ]; then
    preflight_out=$(cd "$target_dir" && AA_DSH_INSTALL_ANCHOR="$target_dir/package.json" "$NODE_BIN" --expose-internals "$preflight_script" 2>&1) || preflight_rc=$?
  else
    uid=$(id -u "$CHIEF_USER" 2>/dev/null || true)
    gid=$(id -g "$CHIEF_USER" 2>/dev/null || true)
    if [ -n "$uid" ] && [ -n "$gid" ] && command -v setpriv >/dev/null 2>&1 && setpriv --reuid="$uid" --regid="$gid" --init-groups true >/dev/null 2>&1; then
      preflight_out=$(cd "$target_dir" && AA_DSH_INSTALL_ANCHOR="$target_dir/package.json" setpriv --reuid="$uid" --regid="$gid" --init-groups -- "$NODE_BIN" --expose-internals "$preflight_script" 2>&1) || preflight_rc=$?
    elif command -v runuser >/dev/null 2>&1; then
      preflight_out=$(cd "$target_dir" && AA_DSH_INSTALL_ANCHOR="$target_dir/package.json" runuser -u "$CHIEF_USER" -- "$NODE_BIN" --expose-internals "$preflight_script" 2>&1) || preflight_rc=$?
    elif command -v su >/dev/null 2>&1; then
      preflight_out=$(cd "$target_dir" && AA_DSH_INSTALL_ANCHOR="$target_dir/package.json" su -s /bin/sh "$CHIEF_USER" -c 'exec "$@"' -- sh "$NODE_BIN" --expose-internals "$preflight_script" 2>&1) || preflight_rc=$?
    else
      preflight_out=$(cd "$target_dir" && AA_DSH_INSTALL_ANCHOR="$target_dir/package.json" "$NODE_BIN" --expose-internals "$preflight_script" 2>&1) || preflight_rc=$?
    fi
  fi
  if [ "$preflight_rc" != 0 ]; then
    printf '%s\n' "$preflight_out" >&2
    die "Chief DSH runtime preflight failed (exit $preflight_rc); refusing to switch current release or mark server installation as succeeded."
  fi
  say "Chief DSH runtime preflight passed: $(printf '%s' "$preflight_out" | tail -n 1)"
}

rollback_release_on_failure() {
  if [ "$DRY_RUN" != 0 ] || [ -z "$PREV_RELEASE" ] || [ ! -d "$PREV_RELEASE" ] || [ "$PREV_RELEASE" = "$CORE_DIR" ]; then
    return 0
  fi
  say "rolling back $ROOT/current -> $PREV_RELEASE after failed upgrade..."
  ln -sfn "$PREV_RELEASE" "$ROOT/current"
  if [ -n "$PREV_CHIEF_RELEASE" ] && [ -d "$PREV_CHIEF_RELEASE" ]; then
    ln -sfn "$PREV_CHIEF_RELEASE" "$ROOT/chief/current"
  fi
  svc_restart anywhereai-core >/dev/null 2>&1 || true
  if [ -f "$STATE_DIR/chief.env" ]; then
    svc_restart anywhereai-chief >/dev/null 2>&1 || true
  fi
}

find_playwright_browser_exe() {
  local root_dir=$1
  [ -d "$root_dir" ] || return 1
  local d cand
  for d in $(ls -1d "$root_dir"/chromium_headless_shell-* 2>/dev/null | sort -t- -k2,2nr || true); do
    [ -d "$d" ] || continue
    for cand in \
      "$d/chrome-headless-shell-linux64/chrome-headless-shell" \
      "$d/chrome-headless-shell-linux-arm64/chrome-headless-shell" \
      "$d/chrome-linux/headless_shell"; do
      if [ -f "$cand" ] && [ -x "$cand" ]; then
        printf '%s' "$cand"
        return 0
      fi
    done
  done
  for d in $(ls -1d "$root_dir"/chromium-* 2>/dev/null | sort -t- -k2,2nr || true); do
    [ -d "$d" ] || continue
    for cand in \
      "$d/chrome-linux64/chrome" \
      "$d/chrome-linux-arm64/chrome" \
      "$d/chrome-linux/chrome"; do
      if [ -f "$cand" ] && [ -x "$cand" ]; then
        printf '%s' "$cand"
        return 0
      fi
    done
  done
  return 1
}

find_system_browser_exe() {
  local cand
  for cand in \
    /usr/bin/chromium \
    /usr/bin/chromium-browser \
    /usr/bin/google-chrome \
    /usr/bin/google-chrome-stable \
    /usr/bin/microsoft-edge \
    /usr/bin/microsoft-edge-stable \
    /snap/bin/chromium; do
    if [ -f "$cand" ] && [ -x "$cand" ]; then
      printf '%s' "$cand"
      return 0
    fi
  done
  return 1
}

install_chief_browser() {
  local pw_cli="$CORE_DIR/node_modules/playwright-core/cli.js"
  local existing=""
  install -d -m 0755 "$CHIEF_BROWSERS_DIR"

  # 1. Reuse already-installed Playwright browser in $CHIEF_BROWSERS_DIR, or migrate legacy $DATA_DIR/browser/browsers.
  existing=$(find_playwright_browser_exe "$CHIEF_BROWSERS_DIR" || true)
  if [ -z "$existing" ] && [ -d "$DATA_DIR/browser/browsers" ]; then
    if find_playwright_browser_exe "$DATA_DIR/browser/browsers" >/dev/null 2>&1; then
      say "migrating existing Playwright browser cache from $DATA_DIR/browser/browsers to $CHIEF_BROWSERS_DIR..."
      cp -a "$DATA_DIR/browser/browsers"/. "$CHIEF_BROWSERS_DIR"/ 2>/dev/null || true
      existing=$(find_playwright_browser_exe "$CHIEF_BROWSERS_DIR" || true)
    fi
  fi

  # 2. Download lightweight chromium-headless-shell (~50% smaller than full Chromium) with mirror fallback.
  if [ -z "$existing" ] && [ -f "$pw_cli" ]; then
    say "installing headless Chromium for Chief (chromium-headless-shell -> $CHIEF_BROWSERS_DIR)..."
    local dl_ok=0
    if [ -n "$MIRROR_PREFIX" ]; then
      if PLAYWRIGHT_BROWSERS_PATH="$CHIEF_BROWSERS_DIR" PLAYWRIGHT_DOWNLOAD_HOST="$PLAYWRIGHT_MIRROR" PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT=60000 \
          "$NODE_BIN" "$pw_cli" install --no-progress chromium-headless-shell >&2; then
        dl_ok=1
      else
        say "Playwright mirror ($PLAYWRIGHT_MIRROR) failed; retrying official Playwright CDN..."
        if PLAYWRIGHT_BROWSERS_PATH="$CHIEF_BROWSERS_DIR" PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT=60000 \
            "$NODE_BIN" "$pw_cli" install --no-progress chromium-headless-shell >&2; then
          dl_ok=1
        fi
      fi
    else
      if PLAYWRIGHT_BROWSERS_PATH="$CHIEF_BROWSERS_DIR" PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT=60000 \
          "$NODE_BIN" "$pw_cli" install --no-progress chromium-headless-shell >&2; then
        dl_ok=1
      else
        say "official Playwright CDN failed; retrying via mirror ($PLAYWRIGHT_MIRROR)..."
        if PLAYWRIGHT_BROWSERS_PATH="$CHIEF_BROWSERS_DIR" PLAYWRIGHT_DOWNLOAD_HOST="$PLAYWRIGHT_MIRROR" PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT=60000 \
            "$NODE_BIN" "$pw_cli" install --no-progress chromium-headless-shell >&2; then
          dl_ok=1
        fi
      fi
    fi
    if [ "$dl_ok" = 1 ]; then
      existing=$(find_playwright_browser_exe "$CHIEF_BROWSERS_DIR" || true)
    fi
  fi

  # 3. Install OS shared libraries needed by headless Chromium when a Playwright binary is present.
  if [ -n "$existing" ] && [ -f "$pw_cli" ]; then
    if command -v apt-get >/dev/null 2>&1; then
      say "ensuring Chromium OS runtime libraries (apt)..."
      ( cd "$CORE_DIR" && DEBIAN_FRONTEND=noninteractive "$NODE_BIN" "$pw_cli" install-deps chromium-headless-shell >&2 ) || true
    elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
      local pm
      pm=$(command -v dnf || command -v yum)
      say "ensuring Chromium OS runtime libraries ($pm)..."
      "$pm" install -y atk at-spi2-atk at-spi2-core cups-libs libdrm libxkbcommon libXcomposite libXdamage libXfixes libXrandr libXext libX11 libxcb mesa-libgbm pango cairo fontconfig freetype glib2 nss nspr alsa-lib >&2 || true
    fi
  fi

  # 4. Fallback to system Chromium/Chrome (e.g. older distros like Ubuntu 20.04 / Debian 11 or restricted CDNs).
  if [ -z "$existing" ]; then
    existing=$(find_system_browser_exe || true)
    if [ -z "$existing" ] && [ -f "$pw_cli" ]; then
      if command -v apt-get >/dev/null 2>&1; then
        say "Playwright download unavailable; trying OS chromium package fallback..."
        ( DEBIAN_FRONTEND=noninteractive apt-get update -qq && (DEBIAN_FRONTEND=noninteractive apt-get install -y -qq chromium || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq chromium-browser) ) >&2 || true
      elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
        local pm
        pm=$(command -v dnf || command -v yum)
        say "Playwright download unavailable; trying OS chromium package fallback ($pm)..."
        "$pm" install -y chromium >&2 || true
      fi
      existing=$(find_system_browser_exe || true)
    fi
  fi

  chown -R "$CHIEF_USER:$CHIEF_GROUP" "$CHIEF_BROWSERS_DIR" 2>/dev/null || true
  chmod -R u+rwX,go-w "$CHIEF_BROWSERS_DIR" 2>/dev/null || true

  if [ -n "$existing" ] && [ -x "$existing" ]; then
    BROWSER_EXECUTABLE="$existing"
    BROWSER_READY="true"
    say "Chief headless browser verified ready: $BROWSER_EXECUTABLE"
  else
    BROWSER_EXECUTABLE=""
    BROWSER_READY="false"
    say "WARNING: headless Chromium could not be installed automatically (Chief browser_task will be unavailable until installed). Re-run install-server.sh or install chromium manually."
  fi
}

if [ "$DRY_RUN" = 0 ]; then
  PG_PKG="$CORE_DIR/node_modules/@embedded-postgres/linux-$ARCH"
  if [ -d "$PG_PKG" ]; then
    say "using preinstalled dependencies from release bundle (zero npm ci)"
  else
    say "installing server dependencies (npm ci / install)..."
    NPM_REG_ARGS=()
    if ! curl -fsSI --connect-timeout 5 https://registry.npmjs.org >/dev/null 2>&1; then
      say "npmjs.org unreachable; falling back to https://registry.npmmirror.com"
      NPM_REG_ARGS+=(--registry=https://registry.npmmirror.com)
    fi
    if [ -f "$CORE_DIR/package-lock.json" ]; then
      ( cd "$CORE_DIR" && PATH="$(dirname "$NODE_BIN"):$PATH" npm ci --include=optional --ignore-scripts --omit=dev --no-audit --no-fund ${NPM_REG_ARGS[@]+"${NPM_REG_ARGS[@]}"} >/dev/null )
    else
      ( cd "$CORE_DIR" && PATH="$(dirname "$NODE_BIN"):$PATH" npm install --include=optional --ignore-scripts --omit=dev --no-audit --no-fund ${NPM_REG_ARGS[@]+"${NPM_REG_ARGS[@]}"} >/dev/null )
    fi
  fi
  [ -d "$PG_PKG" ] || die "embedded Postgres for linux-$ARCH was not installed"
  [ -f "$PG_PKG/scripts/hydrate-symlinks.js" ] && "$NODE_BIN" "$PG_PKG/scripts/hydrate-symlinks.js" >/dev/null 2>&1 || true
  ensure_chief_native_bindings

  # Headless browser for Chief Super Agent (enabled by default; skip with --without-browser)
  if [ "$WITH_BROWSER" = 1 ]; then
    install_chief_browser
  else
    say "skipping headless Chromium installation (--without-browser)"
    BROWSER_EXECUTABLE=$(find_playwright_browser_exe "$CHIEF_BROWSERS_DIR" || find_system_browser_exe || true)
    if [ -n "$BROWSER_EXECUTABLE" ] && [ -x "$BROWSER_EXECUTABLE" ]; then
      BROWSER_READY="true"
    fi
  fi
  # Release artifacts are root-owned and readable/executable by both core and chief without group sharing.
  chown -R root:root "$CORE_DIR"
  chmod -R a+rX,go-w "$CORE_DIR"
  # Run offline Chief preflight against the staged release BEFORE atomically swapping `$ROOT/current`
  # so a broken bundle never disrupts or bricks an already-running server.
  if [ -z "$CHIEF_BUNDLE" ] && [ -f "$CORE_DIR/packages/agents/runtime/device.mjs" ]; then
    run_chief_preflight "$CORE_DIR"
  fi
else
  if [ "$WITH_BROWSER" = 1 ]; then
    say "DRY: install Playwright chromium-headless-shell into $CHIEF_BROWSERS_DIR and set PLAYWRIGHT_BROWSERS_PATH in $STATE_DIR/chief.env"
    BROWSER_READY="true"
  else
    say "DRY: skip headless Chromium installation (--without-browser)"
    BROWSER_READY="false"
  fi
fi
run ln -sfn "$CORE_DIR" "$ROOT/current"

# ── 4. Core owner credentials & core.env ─────────────────────────────────────────────────────────────────────
read_env_val() {
  local file=$1 key=$2
  [ -f "$file" ] || return 0
  AA_ENV_K="$key" awk '
    BEGIN { k = ENVIRON["AA_ENV_K"] "="; klen = length(k) }
    substr($0, 1, klen) == k { print substr($0, klen + 1); exit }
  ' "$file" 2>/dev/null || true
}

preserve_file_mode() {
  local ref=$1 dst=$2 fallback=${3:-600}
  if chmod --reference="$ref" "$dst" 2>/dev/null; then
    return 0
  fi
  local mode=""
  mode=$(stat -c '%a' "$ref" 2>/dev/null || stat -f '%Lp' "$ref" 2>/dev/null || true)
  if [ -n "$mode" ]; then
    chmod "$mode" "$dst" 2>/dev/null || chmod "$fallback" "$dst"
  else
    chmod "$fallback" "$dst"
  fi
}

upsert_env() {
  local file=$1 key=$2 val=$3
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    local tmp="${file}.tmp.$$"
    (
      umask 077
      AA_ENV_K="$key" AA_ENV_V="$val" awk '
        BEGIN { k = ENVIRON["AA_ENV_K"]; v = ENVIRON["AA_ENV_V"]; kprefix = k "="; klen = length(kprefix) }
        substr($0, 1, klen) == kprefix { print kprefix v; next }
        { print }
      ' "$file" > "$tmp"
    )
    preserve_file_mode "$file" "$tmp" 600
    chown --reference="$file" "$tmp" 2>/dev/null || true
    mv "$tmp" "$file"
  else
    ( umask 077; printf '%s=%s\n' "$key" "$val" >> "$file" )
  fi
}

ENV_FILE="$STATE_DIR/core.env"
CORE_HOST="127.0.0.1"
CORE_TRUST_PROXY="true"
if [ "$LAN_BIND" = 1 ] || [ "$INTRANET_MODE" = 1 ]; then
  CORE_HOST="0.0.0.0"
  CORE_TRUST_PROXY="false"
fi

if [ ! -f "$ENV_FILE" ]; then
  ADMIN_TOKEN="aa-admin-$(openssl rand -hex 32 2>/dev/null || od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: write $ENV_FILE (AA_HOST=$CORE_HOST AA_PORT=$CORE_PORT AA_TRUST_PROXY=$CORE_TRUST_PROXY AA_VAULT=$VAULT_DIR) with generated owner token"
  else
    (
      umask 077
      cat > "$ENV_FILE" <<ENV
AA_HOST=$CORE_HOST
AA_PORT=$CORE_PORT
AA_TRUST_PROXY=$CORE_TRUST_PROXY
AA_DATA_DIR=$DATA_DIR
AA_VAULT=$VAULT_DIR
AA_LOG_LEVEL=info
AA_ADMIN_TOKEN=$ADMIN_TOKEN
ENV
    )
    chown root:root "$ENV_FILE"
    chmod 600 "$ENV_FILE"
  fi
else
  if [ "$DRY_RUN" = 0 ]; then
    EXISTING_VAULT=$(read_env_val "$ENV_FILE" "AA_VAULT")
    if [ -z "$EXISTING_VAULT" ]; then
      upsert_env "$ENV_FILE" "AA_VAULT" "$VAULT_DIR"
    elif [ "$EXISTING_VAULT" = "$DATA_DIR/vault" ] && [ "$VAULT_DIR" != "$DATA_DIR/vault" ]; then
      # Migrate legacy nested $DATA_DIR/vault -> sibling $VAULT_DIR so Core DB/attachments stay isolated in 0700 $DATA_DIR.
      say "migrating Vault directory from $DATA_DIR/vault to isolated $VAULT_DIR..."
      svc_stop anywhereai-chief || true
      svc_stop anywhereai-core || true
      install -d -m 2770 "$VAULT_DIR"
      if [ -d "$DATA_DIR/vault" ]; then
        cp -a "$DATA_DIR/vault"/. "$VAULT_DIR"/ 2>/dev/null || true
        rm -rf "$DATA_DIR/vault"
      fi
      upsert_env "$ENV_FILE" "AA_VAULT" "$VAULT_DIR"
      [ -f "$STATE_DIR/chief.env" ] && upsert_env "$STATE_DIR/chief.env" "AA_VAULT" "$VAULT_DIR"
    else
      VAULT_DIR="$EXISTING_VAULT"
    fi
    # Remove legacy Chief-only key from core.env if present.
    if grep -q '^PLAYWRIGHT_BROWSERS_PATH=' "$ENV_FILE" 2>/dev/null; then
      local_tmp="${ENV_FILE}.tmp.$$"
      ( umask 077; grep -v '^PLAYWRIGHT_BROWSERS_PATH=' "$ENV_FILE" > "$local_tmp" || true )
      chmod 600 "$local_tmp"
      chown root:root "$local_tmp" 2>/dev/null || true
      mv "$local_tmp" "$ENV_FILE"
    fi
    if [ "$PORT_EXPLICIT" = 1 ]; then
      upsert_env "$ENV_FILE" "AA_PORT" "$CORE_PORT"
    else
      EXISTING_PORT=$(read_env_val "$ENV_FILE" "AA_PORT")
      [ -n "$EXISTING_PORT" ] && CORE_PORT="$EXISTING_PORT"
    fi
    if [ "$LAN_BIND" = 1 ] || [ "$INTRANET_MODE" = 1 ]; then
      upsert_env "$ENV_FILE" "AA_HOST" "0.0.0.0"
      CORE_HOST="0.0.0.0"
    else
      EXISTING_HOST=$(read_env_val "$ENV_FILE" "AA_HOST")
      [ -n "$EXISTING_HOST" ] && CORE_HOST="$EXISTING_HOST"
      if [ "$CORE_HOST" = "127.0.0.1" ]; then
        grep -q '^AA_TRUST_PROXY=' "$ENV_FILE" || ( umask 077; printf 'AA_TRUST_PROXY=true\n' >> "$ENV_FILE" )
      fi
    fi
    chown root:root "$ENV_FILE"
    chmod 600 "$ENV_FILE"
  fi
fi

# Enforce post-migration isolation between Core private DATA_DIR and shared VAULT_DIR.
VAULT_INSIDE_DATA=0
case "$VAULT_DIR" in
  "$DATA_DIR"/*) VAULT_INSIDE_DATA=1 ;;
esac
if [ "$DRY_RUN" = 0 ]; then
  install -d -m 2770 "$VAULT_DIR"
  chown -R "$SERVICE_USER:$VAULT_GROUP" "$VAULT_DIR"
  find "$VAULT_DIR" -type d -exec chmod 2770 {} + 2>/dev/null || true
  find "$VAULT_DIR" -type f -exec chmod 660 {} + 2>/dev/null || true
  if [ "$VAULT_INSIDE_DATA" = 0 ]; then
    chown "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"
    chmod 700 "$DATA_DIR"
  else
    chown "$SERVICE_USER:$VAULT_GROUP" "$DATA_DIR"
    chmod 710 "$DATA_DIR"
  fi
fi

# ── 5. Start anywhereai-core & privilege-separated self-upgrader (systemd OR container supervisor) ─────────
UPGRADER_SOCK_DIR="$RUN_DIR/upgrader"
if [ "$DRY_RUN" = 0 ]; then
  install -d -m 0755 "$RUN_DIR"
  chown root:root "$RUN_DIR" 2>/dev/null || true
  install -d -m 0750 "$UPGRADER_SOCK_DIR"
  chown "root:$SERVICE_USER" "$UPGRADER_SOCK_DIR" 2>/dev/null || true
fi

if [ "$SERVICE_MANAGER" = "systemd" ]; then
  CORE_UNIT=/etc/systemd/system/anywhereai-core.service
  UPGRADER_UNIT=/etc/systemd/system/anywhereai-upgrader.service
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: write and enable $CORE_UNIT and $UPGRADER_UNIT"
  else
    CORE_HEAP_MB=512
    if [ -r /proc/meminfo ]; then
      _host_mem_mb=$(awk '/^MemTotal:/ { printf "%d", $2/1024 }' /proc/meminfo 2>/dev/null || echo 2048)
      if [ "${_host_mem_mb:-2048}" -le 2600 ]; then CORE_HEAP_MB=320
      elif [ "${_host_mem_mb:-2048}" -le 4600 ]; then CORE_HEAP_MB=512
      elif [ "${_host_mem_mb:-2048}" -le 8600 ]; then CORE_HEAP_MB=768
      else CORE_HEAP_MB=1024; fi
    fi
    cat > "$CORE_UNIT" <<UNIT
[Unit]
Description=AnywhereAI core (hub)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
SupplementaryGroups=$VAULT_GROUP
WorkingDirectory=$ROOT/current
Environment=MALLOC_ARENA_MAX=2
Environment=VIPS_CONCURRENCY=1
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN --max-old-space-size=$CORE_HEAP_MB packages/core/dist/main.js
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true
CapabilityBoundingSet=
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA_DIR $VAULT_DIR -$UPGRADER_SOCK_DIR
InaccessiblePaths=-$STATE_DIR -$CHIEF_HOME -$ROOT/acme
KillMode=control-group
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
UNIT
    if [ -f "$ROOT/current/ops/server-upgrader-daemon.mjs" ]; then
      cat > "$UPGRADER_UNIT" <<UNIT
[Unit]
Description=AnywhereAI privilege-separated server self-upgrader
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
Group=root
WorkingDirectory=$ROOT
Environment=AA_INSTALL_ROOT=$ROOT
Environment=AA_STATE_DIR=$STATE_DIR
Environment=AA_DATA_DIR=$DATA_DIR
Environment=AA_BACKUP_DIR=${BACKUP_DIR:-/var/lib/anywhereai/backups}
Environment=AA_RUN_DIR=$RUN_DIR
Environment=AA_LOG_DIR=$LOG_DIR
Environment=AA_SERVICE_USER=$SERVICE_USER
EnvironmentFile=-$STATE_DIR/upgrader.env
ExecStart=$NODE_BIN $ROOT/current/ops/server-upgrader-daemon.mjs
Restart=always
RestartSec=3
KillMode=process
TimeoutStopSec=180
PrivateTmp=true
MemoryHigh=384M
MemoryMax=768M
UMask=0027

[Install]
WantedBy=multi-user.target
UNIT
      svc_restart anywhereai-upgrader
    fi
    svc_restart anywhereai-core
  fi
else
  install_supervisor_scripts
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: start anywhereai-core and anywhereai-upgrader via lightweight supervisor ($ROOT/bin/anywhereai-ctl restart core)"
  else
    say "starting anywhereai-core via lightweight supervisor (container=$CONTAINER_TYPE, no systemd)..."
    if [ -f "$ROOT/current/ops/server-upgrader-daemon.mjs" ]; then
      svc_restart anywhereai-upgrader || true
    fi
    svc_restart anywhereai-core
  fi
fi

wait_health() {
  for _ in $(seq 1 "$HEALTH_TIMEOUT_SECONDS"); do
    if curl -fsS --noproxy '*' "http://127.0.0.1:${CORE_PORT}/healthz" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}
if [ "$DRY_RUN" = 0 ]; then
  if ! wait_health; then
    rollback_release_on_failure
    if [ "$SERVICE_MANAGER" = "systemd" ]; then
      die "core did not become healthy (inspect: journalctl -u anywhereai-core -n 60)"
    else
      die "core did not become healthy (inspect: $ROOT/bin/anywhereai-ctl logs core)"
    fi
  fi
fi

ADMIN_TOKEN=""
if [ "$DRY_RUN" = 0 ]; then
  ADMIN_TOKEN=$(read_env_val "$ENV_FILE" "AA_ADMIN_TOKEN")
fi
api() {
  local esc_tok=${ADMIN_TOKEN//\\/\\\\}
  esc_tok=${esc_tok//\"/\\\"}
  printf 'header = "authorization: Bearer %s"\n' "$esc_tok" \
    | curl -fsS --noproxy '*' -K - -H 'content-type: application/json' "$@"
}

# ── 6. Unified Chief (Super Agent) automatic provisioning & mandatory health gate ────────────────────────────
CHIEF_INSTALLED=false
CHIEF_STATUS="unknown"
CHIEF_WORKDIR=""
CHIEF_ENTRYPOINT=""

if [ -n "$CHIEF_BUNDLE" ]; then
  CHIEF_DIR="$ROOT/chief/releases/$STAMP"
  if [ "$DRY_RUN" = 0 ] && [ -e "$CHIEF_DIR" ]; then
    CHIEF_DIR="$ROOT/chief/releases/${STAMP}-$$"
  fi
  run install -d -m 0755 "$ROOT/chief/releases" "$CHIEF_DIR"
  if [ -d "$CHIEF_BUNDLE" ]; then
    run cp -a "$CHIEF_BUNDLE"/. "$CHIEF_DIR"/
  elif [ "$DRY_RUN" = 1 ]; then
    fetch_bundle "$CHIEF_BUNDLE" "<tmp-chief.tar.gz>"
    say "DRY: tar -xzf <tmp-chief.tar.gz> -C $CHIEF_DIR"
  else
    T=$(mktemp); fetch_bundle "$CHIEF_BUNDLE" "$T"; run tar -xzf "$T" -C "$CHIEF_DIR"; rm -f "$T"
  fi
  if [ "$DRY_RUN" = 0 ]; then
    chown -R root:root "$CHIEF_DIR" 2>/dev/null || true
    chmod -R a+rX,go-w "$CHIEF_DIR" 2>/dev/null || true
    run_chief_preflight "$CHIEF_DIR"
  fi
  run ln -sfn "$CHIEF_DIR" "$ROOT/chief/current"
  [ "$DRY_RUN" = 1 ] || chown -R root:root "$ROOT/chief" 2>/dev/null || true
  CHIEF_WORKDIR="$ROOT/chief/current"
  CHIEF_ENTRYPOINT="runtime/device.mjs"
elif [ "$DRY_RUN" = 1 ] || [ -f "$CORE_DIR/packages/agents/runtime/device.mjs" ]; then
  CHIEF_WORKDIR="$ROOT/current"
  CHIEF_ENTRYPOINT="packages/agents/runtime/device.mjs"
fi

if [ -z "$CHIEF_WORKDIR" ]; then
  die "Chief (Super Agent) runtime (packages/agents/runtime/device.mjs) is missing from the server bundle; refusing to mark server installation as succeeded."
fi

CHIEF_ENV="$STATE_DIR/chief.env"
CHIEF_UNIT=/etc/systemd/system/anywhereai-chief.service
CHIEF_TOKEN_FILE="$CHIEF_HOME/node/device-token.json"
CHIEF_STATUS_FILE="$CHIEF_HOME/node/status.json"

dump_chief_logs() {
  say "--- anywhereai-chief recent logs ---"
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    journalctl -u anywhereai-chief -n 40 --no-pager >&2 2>/dev/null || true
  else
    tail -n 40 "$LOG_DIR/chief.log" >&2 2>/dev/null || true
  fi
}

provision_chief_device_token() {
  local pair_code pair_json
  pair_code=$(api -X POST "http://127.0.0.1:${CORE_PORT}/api/v1/pairing" \
    -d '{"role":"device","scope":"full","ttlSeconds":600,"label":"server chief"}' \
    | "$NODE_BIN" -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(d.pairingCode||"")')
  [ -n "$pair_code" ] || die "failed to mint Chief device pairing code"
  pair_json=$(curl -fsS --noproxy '*' -X POST "http://127.0.0.1:${CORE_PORT}/api/v1/pair" \
    -H 'content-type: application/json' \
    -d "{\"protocolVersions\":[\"1.0\"],\"pairingCode\":\"$pair_code\",\"device\":{\"id\":\"server-chief-device\",\"name\":\"AnywhereAI Super Agent\",\"platform\":\"linux\",\"os\":{\"name\":\"linux\"},\"app\":{\"name\":\"AnywhereAI Chief\",\"version\":\"0.1.0\"}},\"client\":{\"kind\":\"node\",\"version\":\"0.1.0\"}}")
  install -d -m 0700 -o "$CHIEF_USER" -g "$CHIEF_GROUP" "$CHIEF_HOME/node"
  (
    umask 077
    printf '%s' "$pair_json" | "$NODE_BIN" -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const crypto = require("node:crypto");
      const d = JSON.parse(fs.readFileSync(0, "utf8"));
      if (!d.deviceId || !d.deviceToken) process.exit(1);
      const target = process.argv[2];
      const dir = path.dirname(target);
      if (fs.lstatSync(dir).isSymbolicLink()) process.exit(1);
      try {
        if (fs.lstatSync(target).isSymbolicLink()) fs.unlinkSync(target);
      } catch (e) {
        if (e.code !== "ENOENT") process.exit(1);
      }
      const out = {
        deviceId: d.deviceId,
        deviceToken: d.deviceToken,
        ...(d.tokenId ? { tokenId: d.tokenId } : {}),
        hubUrl: process.argv[1],
      };
      const tmp = path.join(dir, `.device-token.${crypto.randomBytes(6).toString("hex")}.tmp`);
      const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(out, null, 2) + "\n", "utf8");
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, target);
    ' "ws://127.0.0.1:${CORE_PORT}/api/v1/link" "$CHIEF_TOKEN_FILE"
  ) || die "failed to exchange Chief device pairing code into $CHIEF_TOKEN_FILE"
  chown -h "$CHIEF_USER:$CHIEF_GROUP" "$CHIEF_TOKEN_FILE"
  chmod 600 "$CHIEF_TOKEN_FILE"
}

provision_chief_agent_token() {
  local agent_pair_code tok
  agent_pair_code=$(api -X POST "http://127.0.0.1:${CORE_PORT}/api/v1/pairing" \
    -d '{"role":"client","scope":"write","agent":true,"ttlSeconds":600,"label":"server chief agent"}' \
    | "$NODE_BIN" -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(d.pairingCode||"")')
  [ -n "$agent_pair_code" ] || die "failed to mint Chief agent pairing code"
  tok=$(curl -fsS --noproxy '*' -X POST "http://127.0.0.1:${CORE_PORT}/api/v1/pair" \
    -H 'content-type: application/json' \
    -d "{\"protocolVersions\":[\"1.0\"],\"pairingCode\":\"$agent_pair_code\",\"device\":{\"id\":\"server-chief-agent\",\"name\":\"AnywhereAI Chief\",\"platform\":\"linux\",\"os\":{\"name\":\"linux\"},\"app\":{\"name\":\"AnywhereAI Chief\",\"version\":\"0.1.0\"}},\"client\":{\"kind\":\"node\",\"version\":\"0.1.0\"}}" \
    | "$NODE_BIN" -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(d.deviceToken||"")')
  [ -n "$tok" ] || die "failed to exchange Chief agent token"
  printf '%s' "$tok"
}

chief_device_token_valid() {
  [ -s "$CHIEF_TOKEN_FILE" ] || return 1
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const crypto = require("node:crypto");
    try {
      const f = process.argv[1];
      const wantHub = process.argv[2];
      if (fs.lstatSync(path.dirname(f)).isSymbolicLink() || fs.lstatSync(f).isSymbolicLink()) process.exit(1);
      const d = JSON.parse(fs.readFileSync(f, "utf8"));
      if (!d || typeof d.deviceId !== "string" || !d.deviceId || typeof d.deviceToken !== "string" || !d.deviceToken) process.exit(1);
      if (d.hubUrl !== wantHub) {
        d.hubUrl = wantHub;
        const tmp = path.join(path.dirname(f), `.device-token.${crypto.randomBytes(6).toString("hex")}.tmp`);
        const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify(d, null, 2) + "\n", "utf8");
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(tmp, f);
      }
      process.exit(0);
    } catch { process.exit(1); }
  ' "$CHIEF_TOKEN_FILE" "ws://127.0.0.1:${CORE_PORT}/api/v1/link" 2>/dev/null
}

chief_agent_token_valid() {
  local tok http_code esc_tok
  tok=$(read_env_val "$CHIEF_ENV" "ANYWHERE_AGENT_TOKEN")
  [ -n "$tok" ] || return 1
  esc_tok=${tok//\\/\\\\}
  esc_tok=${esc_tok//\"/\\\"}
  http_code=$(printf 'header = "authorization: Bearer %s"\n' "$esc_tok" \
    | curl -sS --noproxy '*' --max-time 5 -K - -o /dev/null -w '%{http_code}' \
    "http://127.0.0.1:${CORE_PORT}/api/v1/chief/runtime-model" 2>/dev/null || echo "000")
  [ "$http_code" = "200" ]
}

strip_env_key() {
  local file=$1 key=$2
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    local tmp="${file}.tmp.$$"
    ( umask 077; grep -v "^${key}=" "$file" > "$tmp" || true )
    preserve_file_mode "$file" "$tmp" 600
    chown --reference="$file" "$tmp" 2>/dev/null || true
    mv "$tmp" "$file"
  fi
}

wait_chief_ready() {
  local max_wait=75 elapsed=0 parsed state pid code err svc_state
  for elapsed in $(seq 1 "$max_wait"); do
    parsed=""
    if [ -s "$CHIEF_STATUS_FILE" ]; then
      parsed=$("$NODE_BIN" -e '
        const fs = require("node:fs");
        try {
          const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          const clean = (v) => String(v ?? "").replace(/[\r\n|]/g, " ").trim();
          process.stdout.write([clean(d.state), clean(d.pid), clean(d.code), clean(d.error)].join("|"));
        } catch {}
      ' "$CHIEF_STATUS_FILE" 2>/dev/null || true)
    fi
    IFS='|' read -r state pid code err <<< "$parsed"
    if [ "$state" = "awaiting_model" ] || [ "$state" = "online" ]; then
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        if [ "$SERVICE_MANAGER" != "systemd" ] || systemctl is-active --quiet anywhereai-chief; then
          CHIEF_STATUS="$state"
          return 0
        fi
      fi
    elif [ "$state" = "error" ]; then
      dump_chief_logs
      rollback_release_on_failure
      die "anywhereai-chief failed during startup (${code:-E_CHIEF_RUNTIME_START}: ${err:-unknown error})"
    fi

    # Fail fast after 20s if Chief never even wrote status.json (e.g. 203/EXEC, permission error, ESM crash)
    if [ "$elapsed" -ge 20 ] && [ "$state" != "starting" ] && [ "$state" != "pairing" ]; then
      if [ "$SERVICE_MANAGER" = "systemd" ]; then
        svc_state=$(systemctl is-active anywhereai-chief 2>/dev/null || echo "inactive")
        if [ "$svc_state" != "active" ]; then
          dump_chief_logs
          rollback_release_on_failure
          die "anywhereai-chief service is $svc_state (did not reach ready state; inspect logs above)"
        fi
      fi
      if [ "$elapsed" -ge 30 ]; then
        dump_chief_logs
        rollback_release_on_failure
        die "anywhereai-chief did not report ready state within 30s (last state: ${state:-none})"
      fi
    fi
    sleep 1
  done
  dump_chief_logs
  rollback_release_on_failure
  die "anywhereai-chief did not become ready within ${max_wait}s (last state: ${state:-none})"
}

if [ "$DRY_RUN" = 1 ]; then
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    say "DRY: pre-exchange Chief device token ($CHIEF_TOKEN_FILE) + agent token, write $CHIEF_ENV, enable $CHIEF_UNIT, verify Chief ready"
  else
    say "DRY: pre-exchange Chief device token ($CHIEF_TOKEN_FILE) + agent token, write $CHIEF_ENV, start via $ROOT/bin/anywhereai-ctl restart chief, verify Chief ready"
  fi
  CHIEF_INSTALLED=true
  CHIEF_STATUS="awaiting_model"
else
  if [ ! -f "$CHIEF_ENV" ]; then
    say "provisioning Chief (7x24 Super Agent) durable device + agent credentials..."
    provision_chief_device_token
    CHIEF_AGENT_TOKEN=$(provision_chief_agent_token)
    (
      umask 077
      cat > "$CHIEF_ENV" <<CENV
ANYWHERE_HUB_URL=http://127.0.0.1:${CORE_PORT}
AA_HOME=$CHIEF_HOME
AA_VAULT=$VAULT_DIR
AA_DSH_ROLE=chief
AA_DSH_INSTALL_ANCHOR=$CHIEF_WORKDIR/package.json
PLAYWRIGHT_BROWSERS_PATH=$CHIEF_BROWSERS_DIR
ANYWHERE_AGENT_TOKEN=$CHIEF_AGENT_TOKEN
CENV
    )
    chown root:root "$CHIEF_ENV"
    chmod 600 "$CHIEF_ENV"
  else
    upsert_env "$CHIEF_ENV" "ANYWHERE_HUB_URL" "http://127.0.0.1:${CORE_PORT}"
    upsert_env "$CHIEF_ENV" "AA_VAULT" "$VAULT_DIR"
    upsert_env "$CHIEF_ENV" "AA_DSH_INSTALL_ANCHOR" "$CHIEF_WORKDIR/package.json"
    upsert_env "$CHIEF_ENV" "PLAYWRIGHT_BROWSERS_PATH" "$CHIEF_BROWSERS_DIR"
    if ! chief_device_token_valid; then
      say "Chief device-token.json missing or invalid; provisioning durable Chief device credentials..."
      provision_chief_device_token
    else
      chown -h "$CHIEF_USER:$CHIEF_GROUP" "$CHIEF_TOKEN_FILE" 2>/dev/null || true
      chmod 600 "$CHIEF_TOKEN_FILE" 2>/dev/null || true
    fi
    # Remove any legacy 1-hour AA_PAIR_CODE left behind by older installers now that durable token is stored.
    strip_env_key "$CHIEF_ENV" "AA_PAIR_CODE"
    if ! chief_agent_token_valid; then
      say "Chief agent token missing or rejected by hub; refreshing ANYWHERE_AGENT_TOKEN..."
      CHIEF_AGENT_TOKEN=$(provision_chief_agent_token)
      upsert_env "$CHIEF_ENV" "ANYWHERE_AGENT_TOKEN" "$CHIEF_AGENT_TOKEN"
    fi
    chown root:root "$CHIEF_ENV"
    chmod 600 "$CHIEF_ENV"
  fi

  # Seed plain Markdown skills into the server's shared skills directory without overwriting local edits.
  SKILLS_SEED_DIR=""
  if [ -d "$ROOT/current/skills" ]; then
    SKILLS_SEED_DIR="$ROOT/current/skills"
  elif [ -d "$ROOT/skills" ]; then
    SKILLS_SEED_DIR="$ROOT/skills"
  fi
  if [ -n "$SKILLS_SEED_DIR" ]; then
    install -d -m 700 -o "$CHIEF_USER" -g "$CHIEF_GROUP" "$CHIEF_HOME/skills"
    for skill_src in "$SKILLS_SEED_DIR"/*; do
      [ -e "$skill_src" ] || continue
      skill_name="$(basename "$skill_src")"
      [ -e "$CHIEF_HOME/skills/$skill_name" ] || cp -a "$skill_src" "$CHIEF_HOME/skills/$skill_name"
    done
    chown -R "$CHIEF_USER:$CHIEF_GROUP" "$CHIEF_HOME/skills"
  fi

  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    CHIEF_INACCESSIBLE_DATA=""
    [ "$VAULT_INSIDE_DATA" = 0 ] && CHIEF_INACCESSIBLE_DATA="-$DATA_DIR"
    cat > "$CHIEF_UNIT" <<CUNIT
[Unit]
Description=AnywhereAI Super Agent (Chief)
After=network-online.target anywhereai-core.service
Wants=network-online.target anywhereai-core.service

[Service]
Type=simple
User=$CHIEF_USER
Group=$CHIEF_GROUP
SupplementaryGroups=$VAULT_GROUP
WorkingDirectory=$CHIEF_WORKDIR
Environment=MALLOC_ARENA_MAX=2
Environment=VIPS_CONCURRENCY=1
EnvironmentFile=$CHIEF_ENV
ExecStart=$NODE_BIN --max-old-space-size=256 $CHIEF_ENTRYPOINT
Restart=always
RestartSec=5
KillMode=control-group
TimeoutStopSec=25
NoNewPrivileges=true
CapabilityBoundingSet=
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$CHIEF_HOME $VAULT_DIR
InaccessiblePaths=-$STATE_DIR ${CHIEF_INACCESSIBLE_DATA:+$CHIEF_INACCESSIBLE_DATA }-$ROOT/acme -$LOG_DIR -$UPGRADER_SOCK_DIR
UMask=0007

[Install]
WantedBy=multi-user.target
CUNIT
  else
    install_supervisor_scripts
  fi
  # Stop old Chief before removing status.json so a shutting-down process cannot race a stale status/error entry.
  svc_stop anywhereai-chief
  rm -f "$CHIEF_STATUS_FILE"
  svc_restart anywhereai-chief
  say "verifying Chief (7x24 Super Agent) startup health..."
  wait_chief_ready
  CHIEF_INSTALLED=true
  if [ "$CHIEF_STATUS" = "online" ]; then
    say "Chief service verified ONLINE and connected to hub"
  else
    say "Chief service verified READY (paired & standing by; will activate automatically once Model API is synced from client)"
  fi
fi

# ── 7. HTTPS & networking (Behind-Proxy -> Domain -> Tunnel -> Intranet -> Auto Public IP HTTPS) ────────────
EXTERNAL_URL=""
TLS_MODE="none"
TLS_WARNING=""
TLS_ERROR=""
IS_INTRANET="false"
PORT80_OWNER=""
NGINX_SNIPPET_PATH=""

ensure_core_bind_all() {
  if [ "$DRY_RUN" = 0 ] && [ "$CORE_HOST" != "0.0.0.0" ]; then
    upsert_env "$ENV_FILE" "AA_HOST" "0.0.0.0"
    CORE_HOST="0.0.0.0"
    svc_restart anywhereai-core
    wait_health || die "core failed to restart after switching AA_HOST=0.0.0.0"
  fi
}

detect_port80_owner() {
  [ "$DRY_RUN" = 0 ] || return 0
  local out="" proc=""
  if command -v ss >/dev/null 2>&1; then
    out=$(ss -tlnp 2>/dev/null | awk 'NR>1 && ($3 ~ /:(80|443)$/ || $4 ~ /:(80|443)$/) {print}' || true)
    if [ -n "$out" ]; then
      proc=$(printf '%s\n' "$out" | sed -n 's/.*users:(("\([^"]*\)".*/\1/p' | grep -vx 'caddy' | head -n 1 || true)
      if [ -z "$proc" ] && ! printf '%s\n' "$out" | grep -q '"caddy"'; then
        proc="unknown"
      fi
    fi
  elif command -v netstat >/dev/null 2>&1; then
    out=$(netstat -tlnp 2>/dev/null | awk 'NR>2 && $4 ~ /:(80|443)$/ {print}' || true)
    if [ -n "$out" ]; then
      proc=$(printf '%s\n' "$out" | awk '{print $7}' | sed 's/^[0-9]*\///; s/:.*//' | grep -vx 'caddy' | head -n 1 || true)
      if [ -z "$proc" ] && ! printf '%s\n' "$out" | grep -q '/caddy'; then
        proc="unknown"
      fi
    fi
  fi
  printf '%s' "$proc"
}

write_nginx_proxy_snippet() {
  local server_name=${1:-_}
  NGINX_SNIPPET_PATH="$STATE_DIR/nginx-anywhereai.conf"
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: write Nginx reverse-proxy snippet to $NGINX_SNIPPET_PATH (server_name $server_name -> 127.0.0.1:$CORE_PORT)"
    return 0
  fi
  # Keep STATE_DIR locked to 0700 root:root; nginx master parses config as root.
  local web_section=""
  if [ -d "$ROOT/current/web" ]; then
    chmod o+x "$ROOT" "$ROOT/releases" "$(readlink -f "$ROOT/current")" 2>/dev/null || true
    chmod -R o+rX "$ROOT/current/web" 2>/dev/null || true
    web_section="    root $ROOT/current/web;
    index index.html;

    location / {
        try_files \$uri \$uri/ /index.html;
    }"
  else
    web_section="    location / {
        proxy_pass http://127.0.0.1:${CORE_PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Forwarded-Host \$host;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \"upgrade\";
        gzip on;
        gzip_min_length 1024;
        gzip_comp_level 5;
        gzip_vary on;
        gzip_types application/json text/plain text/css application/javascript text/javascript application/xml image/svg+xml;
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 600s;
    }"
  fi
  cat > "$NGINX_SNIPPET_PATH" <<NGINXCONF
# AnywhereAI Nginx reverse proxy configuration (generated by install-server.sh)
# AnywhereAI Core listens on 127.0.0.1:${CORE_PORT}.
#
# Option A - Dedicated vhost (domain or dedicated port 80):
#   Copy this file to /etc/nginx/conf.d/anywhereai.conf (or /etc/nginx/sites-enabled/anywhereai.conf)
#   and adjust listen / server_name / TLS certificates if needed.
#
# Option B - Shared port-80 default server (Nginx already hosts other services):
#   1. Back up your existing nginx.conf before editing.
#   2. Check /etc/nginx/default.d/ for stale anywhereai-acme.conf or conflicting location blocks and remove them.
#   3. Replace/insert the location blocks inside your existing server { ... } as a WHOLE block
#      (never edit nginx.conf by commenting lines one-by-one).
#   4. Always validate before reload:
#        sudo nginx -t && sudo systemctl reload nginx

server {
    listen 80;
    server_name ${server_name};

    client_max_body_size 105m;

    location = /healthz {
        proxy_pass http://127.0.0.1:${CORE_PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Forwarded-Host \$host;
    }

    location /api/ {
        proxy_pass http://127.0.0.1:${CORE_PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Forwarded-Host \$host;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        gzip on;
        gzip_min_length 1024;
        gzip_comp_level 5;
        gzip_vary on;
        gzip_types application/json text/plain text/css application/javascript text/javascript application/xml image/svg+xml;
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 600s;
    }

${web_section}
}
NGINXCONF
  chmod 0644 "$NGINX_SNIPPET_PATH"
}

cleanup_temp_caddy_block() {
  if [ -f /etc/caddy/Caddyfile ] && grep -q '# BEGIN ANYWHEREAI' /etc/caddy/Caddyfile; then
    awk 'BEGIN{skip=0} /# BEGIN ANYWHEREAI/{skip=1;next} /# END ANYWHEREAI/{skip=0;next} !skip{print}' /etc/caddy/Caddyfile > /etc/caddy/Caddyfile.tmp.clean
    mv /etc/caddy/Caddyfile.tmp.clean /etc/caddy/Caddyfile
    svc_reload_caddy >/dev/null 2>&1 || true
  fi
}

extract_acme_error() {
  printf '%s\n' "$1" \
    | sed -E $'s/\x1B\\[[0-9;]*[A-Za-z]//g' \
    | { grep -Ei 'error|invalid|timeout|refused|firewall|detail|status|forbidden|failed|cannot|unable|rate' || true; } \
    | tail -n 3 \
    | tr '\r\n' ' ' \
    | sed -E 's/[[:space:]]+/ /g; s/^ //; s/ $//' \
    | cut -c1-280
}

setup_ip_shortlived_https() {
  local ip=$1
  TLS_ERROR=""
  say "configuring automatic Let's Encrypt shortlived HTTPS for public IP: $ip"

  # acme.sh requires openssl for CSR/key generation
  if ! command -v openssl >/dev/null 2>&1; then
    say "installing openssl for Let's Encrypt certificate generation..."
    if command -v apt-get >/dev/null 2>&1; then
      apt-get update -qq >/dev/null 2>&1 && apt-get install -y -qq openssl >/dev/null 2>&1 || true
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y -q openssl >/dev/null 2>&1 || true
    elif command -v yum >/dev/null 2>&1; then
      yum install -y -q openssl >/dev/null 2>&1 || true
    fi
  fi
  if ! command -v openssl >/dev/null 2>&1; then
    TLS_ERROR="openssl_missing: install openssl and re-run to issue Let's Encrypt shortlived IP certificate"
    say "WARNING: $TLS_ERROR"
    return 1
  fi

  if ! ( install_caddy ); then
    TLS_ERROR="caddy_install_failed: could not install Caddy reverse proxy"
    say "WARNING: $TLS_ERROR"
    return 1
  fi

  local acme_webroot="/var/lib/anywhereai/acme-webroot"
  # Keep TLS certs outside 0700 root:root STATE_DIR so Caddy can read them without exposing core.env/chief.env.
  local cert_dir="$ROOT/certs"
  local acme_home="$ROOT/acme"
  install -d -m 0755 /var/lib/anywhereai "$acme_webroot" "$acme_webroot/.well-known" "$acme_webroot/.well-known/acme-challenge"
  install -d -m 0750 "$cert_dir"
  install -d -m 0700 "$acme_home"
  chown root:root "$acme_home" 2>/dev/null || true
  chmod 0700 "$acme_home" 2>/dev/null || true
  chown root:caddy "$cert_dir" 2>/dev/null || true
  chmod 0750 "$cert_dir" 2>/dev/null || true
  chmod 0755 /var/lib/anywhereai "$acme_webroot" "$acme_webroot/.well-known" "$acme_webroot/.well-known/acme-challenge" 2>/dev/null || true

  # Temporary HTTP-only Caddy listener on :80 for ACME HTTP-01 validation
  local temp_site
  temp_site=$(cat <<TMPSITE
http://$ip {
	handle /.well-known/acme-challenge/* {
		root * $acme_webroot
		file_server
	}
	handle {
		reverse_proxy 127.0.0.1:$CORE_PORT
	}
}
TMPSITE
)
  if ! apply_caddyfile "http://$ip" "$temp_site"; then
    TLS_ERROR="caddy_port80_bind_failed: failed to start or reload Caddy on port 80"
    say "WARNING: $TLS_ERROR"
    cleanup_temp_caddy_block
    return 1
  fi

  # Verify Caddy is actually serving the ACME webroot locally on port 80 before calling Let's Encrypt
  local probe_name="aa-probe-$$"
  local probe_ok=0
  ( umask 0022 && printf 'ok' > "$acme_webroot/.well-known/acme-challenge/$probe_name" )
  for _ in 1 2 3 4 5; do
    if [ "$(curl -fsS --max-time 3 --noproxy '*' -H "Host: $ip" "http://127.0.0.1/.well-known/acme-challenge/$probe_name" 2>/dev/null || true)" = "ok" ]; then
      probe_ok=1
      break
    fi
    sleep 1
  done
  rm -f "$acme_webroot/.well-known/acme-challenge/$probe_name"
  if [ "$probe_ok" != 1 ]; then
    TLS_ERROR="caddy_port80_self_check_failed: Caddy is not serving /.well-known/acme-challenge/ on port 80 (check if another service occupies port 80 or Caddy logs)"
    say "WARNING: $TLS_ERROR"
    cleanup_temp_caddy_block
    return 1
  fi

  # Install acme.sh into /opt/anywhereai/acme
  if [ ! -x "$acme_home/acme.sh" ]; then
    local acme_tmp
    acme_tmp=$(mktemp -d)
    local acme_tar_url="https://github.com/acmesh-official/acme.sh/archive/refs/heads/master.tar.gz"
    if ( download_url "$acme_tar_url" "$acme_tmp/acme.tar.gz" ); then
      tar -xzf "$acme_tmp/acme.tar.gz" -C "$acme_tmp"
      local acme_src
      acme_src=$(find "$acme_tmp" -maxdepth 1 -type d -name 'acme.sh-*' | head -n 1 || true)
      if [ -n "$acme_src" ] && [ -f "$acme_src/acme.sh" ]; then
        ( cd "$acme_src" && ./acme.sh --install --nocron --home "$acme_home" --config-home "$acme_home/config" --cert-home "$acme_home/certs" >/dev/null 2>&1 ) || true
      fi
    fi
    rm -rf "$acme_tmp"
  fi
  if [ ! -x "$acme_home/acme.sh" ]; then
    TLS_ERROR="acme_sh_install_failed: failed to download or install acme.sh from GitHub (pass --mirror if GitHub is blocked)"
    say "WARNING: $TLS_ERROR"
    cleanup_temp_caddy_block
    return 1
  fi

  local email_args=()
  [ -n "$EMAIL" ] && email_args=(--accountemail "$EMAIL")
  "$acme_home/acme.sh" --home "$acme_home" --config-home "$acme_home/config" --cert-home "$acme_home/certs" \
    --register-account --server letsencrypt ${email_args[@]+"${email_args[@]}"} >/dev/null 2>&1 || true

  # Issue shortlived (~6 days) Let's Encrypt IP cert with --days 3 renewal threshold and world-readable challenge files.
  local acme_rc=0
  local acme_log=""
  acme_log=$( ( umask 0022 && "$acme_home/acme.sh" --home "$acme_home" --config-home "$acme_home/config" --cert-home "$acme_home/certs" \
    --issue --server letsencrypt --cert-profile shortlived --days 3 \
    -d "$ip" --webroot "$acme_webroot" --keylength ec-256 ) 2>&1 ) || acme_rc=$?
  # acme.sh exits 2 when a valid cert is already issued and not yet due for renewal
  if [ "$acme_rc" -ne 0 ] && [ "$acme_rc" -ne 2 ]; then
    if [ ! -s "$cert_dir/ip.fullchain.pem" ] || [ ! -s "$cert_dir/ip.key.pem" ]; then
      local err_summary
      err_summary=$(extract_acme_error "$acme_log")
      TLS_ERROR="acme_issue_failed (exit $acme_rc): ${err_summary:-Lets Encrypt HTTP-01 validation failed; verify cloud security group and host firewall allow inbound TCP 80 and 443}"
      say "WARNING: $TLS_ERROR"
      cleanup_temp_caddy_block
      return 1
    fi
  fi

  local reload_cmd="systemctl reload caddy || systemctl restart caddy"
  if [ "$SERVICE_MANAGER" != "systemd" ]; then
    reload_cmd="$ROOT/bin/anywhereai-ctl reload caddy || $ROOT/bin/anywhereai-ctl restart caddy"
  fi
  local install_log=""
  local install_rc=0
  install_log=$( "$acme_home/acme.sh" --home "$acme_home" --config-home "$acme_home/config" --cert-home "$acme_home/certs" \
    --install-cert -d "$ip" --ecc \
    --fullchain-file "$cert_dir/ip.fullchain.pem" \
    --key-file "$cert_dir/ip.key.pem" \
    --reloadcmd "$reload_cmd" 2>&1 ) || install_rc=$?
  if [ "$install_rc" -ne 0 ] || [ ! -s "$cert_dir/ip.fullchain.pem" ] || [ ! -s "$cert_dir/ip.key.pem" ]; then
    local inst_err
    inst_err=$(extract_acme_error "$install_log")
    TLS_ERROR="acme_install_cert_failed (exit $install_rc): ${inst_err:-failed to install shortlived IP certificate into $cert_dir}"
    say "WARNING: $TLS_ERROR"
    cleanup_temp_caddy_block
    return 1
  fi

  chown root:root "$acme_home" 2>/dev/null || true
  chmod 0700 "$acme_home" 2>/dev/null || true
  chmod -R go-rwx "$acme_home/config" "$acme_home/certs" 2>/dev/null || true
  chown root:caddy "$cert_dir" "$cert_dir/ip.fullchain.pem" "$cert_dir/ip.key.pem" 2>/dev/null || true
  chmod 750 "$cert_dir" 2>/dev/null || true
  chmod 644 "$cert_dir/ip.fullchain.pem"
  chmod 640 "$cert_dir/ip.key.pem"

  # Write final HTTPS + HTTP-01 Caddyfile for public IP
  local final_site
  final_site=$(cat <<IPSITE
http://$ip {
	handle /.well-known/acme-challenge/* {
		root * $acme_webroot
		file_server
	}
	handle {
		redir https://$ip{uri} 308
	}
}

$(write_caddy_site "https://$ip" "tls $cert_dir/ip.fullchain.pem $cert_dir/ip.key.pem" "$acme_webroot")
IPSITE
)
  if ! apply_caddyfile "https://$ip" "$final_site"; then
    TLS_ERROR="caddy_https_reload_failed: certificate was issued but Caddy failed to start/reload on port 443"
    say "WARNING: $TLS_ERROR"
    return 1
  fi

  # Verify Caddy is serving HTTPS locally on 443
  local tls_ok=0
  for _ in 1 2 3 4 5; do
    if curl -fsSk --max-time 3 --noproxy '*' --resolve "$ip:443:127.0.0.1" "https://$ip/healthz" >/dev/null 2>&1; then
      tls_ok=1
      break
    fi
    sleep 1
  done
  if [ "$tls_ok" != 1 ]; then
    TLS_ERROR="caddy_port443_self_check_failed: Caddy did not answer https://$ip/healthz on port 443"
    say "WARNING: $TLS_ERROR"
    return 1
  fi

  # 6-hour automatic renewal (shortlived IP certs are valid ~6 days; --days 3 renews midway)
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    cat > /etc/systemd/system/anywhereai-ip-cert-renew.service <<RENEWSVC
[Unit]
Description=Renew AnywhereAI Let's Encrypt shortlived IP certificate
After=network-online.target

[Service]
Type=oneshot
UMask=0022
ExecStart=$acme_home/acme.sh --cron --home $acme_home --config-home $acme_home/config --cert-home $acme_home/certs
RENEWSVC
    cat > /etc/systemd/system/anywhereai-ip-cert-renew.timer <<'RENEWTMR'
[Unit]
Description=Run AnywhereAI IP certificate renewal every 6 hours

[Timer]
OnBootSec=10min
OnUnitActiveSec=6h
Persistent=true

[Install]
WantedBy=timers.target
RENEWTMR
    systemctl daemon-reload
    systemctl enable --now anywhereai-ip-cert-renew.timer >/dev/null 2>&1 || true
  else
    "$ROOT/bin/anywhereai-ctl" restart ip-renew >/dev/null 2>&1 || true
  fi
  return 0
}

EXISTING_PUBLIC_URL=""
EXISTING_ADVERTISE_URL=""
if [ "$DRY_RUN" = 0 ] && [ -f "$ENV_FILE" ]; then
  EXISTING_PUBLIC_URL=$(read_env_val "$ENV_FILE" "AA_PUBLIC_URL")
  EXISTING_ADVERTISE_URL=$(read_env_val "$ENV_FILE" "AA_ADVERTISE_URL")
  if printf '%s' "$EXISTING_PUBLIC_URL" | grep -Eqi '^https?://(127\.0\.0\.1|localhost|\[::1\])(:|/|$)'; then
    EXISTING_PUBLIC_URL=""
  fi
  if printf '%s' "$EXISTING_ADVERTISE_URL" | grep -Eqi '^https?://(127\.0\.0\.1|localhost|\[::1\])(:|/|$)'; then
    EXISTING_ADVERTISE_URL=""
  fi
fi
EXISTING_EXTERNAL_URL="${EXISTING_PUBLIC_URL:-$EXISTING_ADVERTISE_URL}"

if [ "$BEHIND_PROXY" = 1 ]; then
  [ "$DRY_RUN" = 0 ] && upsert_env "$ENV_FILE" "AA_TRUST_PROXY" "true"
  PORT80_OWNER=$(detect_port80_owner)
  if [ -n "$PUBLIC_URL" ]; then
    EXTERNAL_URL="$PUBLIC_URL"
  elif [ -n "$DOMAIN" ]; then
    if [ "$NO_TLS" = 1 ]; then EXTERNAL_URL="http://$DOMAIN"; else EXTERNAL_URL="https://$DOMAIN"; fi
  elif [ -n "$ADVERTISE_HOST" ]; then
    EXTERNAL_URL="http://${ADVERTISE_HOST}"
  elif [ -n "$EXISTING_EXTERNAL_URL" ]; then
    EXTERNAL_URL="$EXISTING_EXTERNAL_URL"
  else
    EXTERNAL_URL="http://$(detect_public_ip)"
  fi
  write_nginx_proxy_snippet "${DOMAIN:-_}"
  TLS_MODE="behind-nginx"
  say "behind-nginx mode: Core listens on ${CORE_HOST}:${CORE_PORT}; Caddy skipped. Nginx snippet written to ${NGINX_SNIPPET_PATH}"
  say "configure your Nginx with ${NGINX_SNIPPET_PATH}, verify with 'sudo nginx -t && sudo systemctl reload nginx', then connect via ${EXTERNAL_URL}"
elif [ -n "$DOMAIN" ] && [ "$NO_TLS" = 0 ]; then
  PORT80_OWNER=$(detect_port80_owner)
  if [ -n "$PORT80_OWNER" ]; then
    upsert_env "$ENV_FILE" "AA_TRUST_PROXY" "true"
    write_nginx_proxy_snippet "$DOMAIN"
    EXTERNAL_URL="${PUBLIC_URL:-https://$DOMAIN}"
    TLS_MODE="behind-existing-proxy"
    TLS_WARNING="port_80_occupied_by_${PORT80_OWNER}"
    say "WARNING: port 80/443 is already occupied by '${PORT80_OWNER}'; skipped Caddy so existing web services are untouched."
    say "Core listens on ${CORE_HOST}:${CORE_PORT}. Ready-to-use Nginx reverse-proxy config written to: ${NGINX_SNIPPET_PATH}"
  else
    if [ "$DRY_RUN" = 1 ]; then
      say "DRY: install Caddy and reverse_proxy https://$DOMAIN -> 127.0.0.1:$CORE_PORT"
    else
      install_caddy
      SITE=$(write_caddy_site "$DOMAIN" "${EMAIL:+tls $EMAIL}" "")
      apply_caddyfile "$DOMAIN" "$SITE"
    fi
    EXTERNAL_URL="https://$DOMAIN"
    TLS_MODE="domain-https"
  fi
elif [ "$TUNNEL" != "none" ]; then
  if [ "$TUNNEL" = "tailscale" ]; then
    if [ "$DRY_RUN" = 1 ]; then
      say "DRY: install Tailscale and funnel 443 -> http://127.0.0.1:$CORE_PORT"
      EXTERNAL_URL="${PUBLIC_URL:-https://anywhereai.your-tailnet.ts.net}"
    else
      command -v tailscale >/dev/null 2>&1 || curl -fsSL https://tailscale.com/install.sh | sh
      if [ -n "${TAILSCALE_AUTHKEY:-}" ]; then
        tailscale up --authkey "$TAILSCALE_AUTHKEY" --hostname anywhereai
      else
        tailscale status >/dev/null 2>&1 || tailscale up --hostname anywhereai
      fi
      # Serve Web + API via loopback Caddy :8788 if web build exists, else proxy Core directly
      TS_TARGET="http://127.0.0.1:${CORE_PORT}"
      if [ -d "$ROOT/current/web" ]; then
        install_caddy || true
        if command -v caddy >/dev/null 2>&1; then
          TS_SITE=$(write_caddy_site "http://127.0.0.1:8788" "" "")
          apply_caddyfile "http://127.0.0.1:8788" "$TS_SITE" || true
          TS_TARGET="http://127.0.0.1:8788"
        fi
      fi
      tailscale funnel --bg 443 "$TS_TARGET" || tailscale serve --bg 443 "$TS_TARGET"
      if [ -z "$PUBLIC_URL" ]; then
        TS_DNS=$(tailscale status --json 2>/dev/null | "$NODE_BIN" -e 'try{const s=JSON.parse(require("fs").readFileSync(0,"utf8"));const n=(s.Self&&s.Self.DNSName)||"";process.stdout.write(n.replace(/\.$/,""))}catch{}' || true)
        [ -n "$TS_DNS" ] && PUBLIC_URL="https://$TS_DNS"
      fi
      [ -n "$PUBLIC_URL" ] || die "could not auto-detect Tailscale URL; re-run with --public-url https://<host>.ts.net"
      EXTERNAL_URL="$PUBLIC_URL"
    fi
    TLS_MODE="tunnel-tailscale"
  else
    [ -n "$PUBLIC_URL" ] || die "--public-url is required with --tunnel cloudflare"
    if [ "$DRY_RUN" = 1 ]; then
      say "DRY: install cloudflared with CLOUDFLARE_TUNNEL_TOKEN and route to 127.0.0.1:$CORE_PORT"
    else
      if ! command -v cloudflared >/dev/null 2>&1; then
        download_url "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$DEB_ARCH" /usr/local/bin/cloudflared
        chmod +x /usr/local/bin/cloudflared
      fi
      [ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ] || die "CLOUDFLARE_TUNNEL_TOKEN is required for --tunnel cloudflare"
      cloudflared service install "$CLOUDFLARE_TUNNEL_TOKEN"
    fi
    EXTERNAL_URL="$PUBLIC_URL"
    TLS_MODE="tunnel-cloudflare"
  fi
elif [ "$INTRANET_MODE" = 1 ]; then
  ensure_core_bind_all
  HOST_ADDR="${ADVERTISE_HOST:-$(detect_local_ip)}"
  EXTERNAL_URL="http://${HOST_ADDR}:${CORE_PORT}"
  TLS_MODE="intranet-http"
  IS_INTRANET="true"
  say "intranet direct HTTP ready: $EXTERNAL_URL (listening on 0.0.0.0:$CORE_PORT; no SSH tunnel or VPN used)"
elif [ "$NO_TLS" = 1 ]; then
  if [ "$LAN_BIND" = 1 ]; then
    HOST_ADDR="${ADVERTISE_HOST:-${DOMAIN:-$(detect_local_ip)}}"
  else
    HOST_ADDR="${ADVERTISE_HOST:-${DOMAIN:-$(detect_public_ip)}}"
  fi
  EXTERNAL_URL="http://${HOST_ADDR:-127.0.0.1}:${CORE_PORT}"
  TLS_MODE="http-no-tls"
  say "no TLS: connection card uses $EXTERNAL_URL (direct HTTP; mobile apps require trusted HTTPS)"
  if [ "$LAN_BIND" = 0 ]; then
    say "NOTE: Core is bound to ${CORE_HOST}:${CORE_PORT} (loopback only). Put Nginx/reverse proxy in front (or use --behind-nginx), or pass --lan to listen on 0.0.0.0:${CORE_PORT}."
  fi
else
  # Default no-domain path: attempt automatic Let's Encrypt shortlived IP HTTPS (or reuse existing reverse proxy / intranet HTTP)
  DETECTED_IP=$(detect_public_ip)
  PORT80_OWNER=$(detect_port80_owner)
  if ! is_public_ipv4 "$DETECTED_IP"; then
    # Private / intranet host (no public IPv4): auto-configure direct intranet HTTP with zero tunnels/VPN
    ensure_core_bind_all
    HOST_ADDR="${ADVERTISE_HOST:-${PUBLIC_IP_OVERRIDE:-$(detect_local_ip)}}"
    EXTERNAL_URL="http://${HOST_ADDR}:${CORE_PORT}"
    TLS_MODE="intranet-http"
    IS_INTRANET="true"
    say "private/intranet network detected (no public IPv4); configured direct intranet HTTP at $EXTERNAL_URL (0.0.0.0:$CORE_PORT, no SSH tunnel or VPN)"
  elif [ "$DRY_RUN" = 1 ]; then
    say "DRY: detect public IP ($DETECTED_IP), issue Let's Encrypt shortlived IP cert via acme.sh + Caddy + 6h renewal"
    EXTERNAL_URL="https://$DETECTED_IP"
    TLS_MODE="ip-https"
  elif [ -n "$PORT80_OWNER" ]; then
    # Port 80/443 already owned by nginx/apache/etc.: do NOT install Caddy or disrupt existing web services.
    upsert_env "$ENV_FILE" "AA_TRUST_PROXY" "true"
    write_nginx_proxy_snippet "_"
    if [ -n "$PUBLIC_URL" ]; then
      EXTERNAL_URL="$PUBLIC_URL"
    elif [ -n "$ADVERTISE_HOST" ]; then
      EXTERNAL_URL="http://${ADVERTISE_HOST}"
    elif [ -n "$EXISTING_EXTERNAL_URL" ]; then
      EXTERNAL_URL="$EXISTING_EXTERNAL_URL"
    else
      EXTERNAL_URL="http://${DETECTED_IP}"
    fi
    TLS_MODE="behind-existing-proxy"
    TLS_WARNING="port_80_occupied_by_${PORT80_OWNER}"
    say "WARNING: port 80/443 is already occupied by '${PORT80_OWNER}'; skipped Caddy/ACME so existing web services are untouched."
    say "Core listens on ${CORE_HOST}:${CORE_PORT}. Ready-to-use Nginx reverse-proxy snippet written to: ${NGINX_SNIPPET_PATH}"
    say "Apply ${NGINX_SNIPPET_PATH} to your existing ${PORT80_OWNER} (test with 'sudo nginx -t' before reload) to expose AnywhereAI at ${EXTERNAL_URL}."
  elif setup_ip_shortlived_https "$DETECTED_IP"; then
    EXTERNAL_URL="https://$DETECTED_IP"
    TLS_MODE="ip-https"
    say "public IP HTTPS ready: $EXTERNAL_URL (auto-renews every 6 hours)"
  else
    LOCAL_IP=$(detect_local_ip)
    if [ "$CONTAINER_TYPE" != "none" ] && ! is_public_ipv4 "$LOCAL_IP"; then
      # Container behind corporate/NAT egress where 80/443 don't route back: switch cleanly to direct intranet HTTP
      ensure_core_bind_all
      HOST_ADDR="${ADVERTISE_HOST:-$LOCAL_IP}"
      EXTERNAL_URL="http://${HOST_ADDR}:${CORE_PORT}"
      TLS_MODE="intranet-http"
      IS_INTRANET="true"
      TLS_WARNING="intranet_or_container_no_public_https"
      say "container behind NAT/intranet detected; switched to direct intranet HTTP at $EXTERNAL_URL (0.0.0.0:$CORE_PORT, no SSH tunnel or VPN)"
    else
      EXTERNAL_URL="http://${DETECTED_IP:-127.0.0.1}:${CORE_PORT}"
      TLS_MODE="http-local-only"
      TLS_WARNING="ip_https_unavailable_ports_80_443_or_private_ip"
      say "WARNING: could not issue public IP HTTPS certificate for $DETECTED_IP (ports 80/443 may be blocked or IP is private). Core is bound to ${CORE_HOST}:${CORE_PORT}."
      say "Options: open TCP 80 & 443 and re-run for HTTPS; OR use --behind-nginx if behind an existing reverse proxy; OR use --tunnel tailscale (on personal hosts)."
    fi
  fi
fi

# Strip any trailing slash(es) from EXTERNAL_URL consistently across all networking modes.
while [[ "$EXTERNAL_URL" == */ ]]; do
  EXTERNAL_URL="${EXTERNAL_URL%/}"
done

# Keep AA_ADVERTISE_URL in sync so `anywhereai-code` and `/api/v1/pairing` always know the resolved address;
# keep AA_PUBLIC_URL strictly for https:// origins so OAuth callbacks work cleanly.
# Never persist loopback 127.0.0.1/localhost as an advertised server URL.
if [ "$DRY_RUN" = 0 ] && [ -n "$EXTERNAL_URL" ]; then
  if ! printf '%s' "$EXTERNAL_URL" | grep -Eqi '^https?://(127\.0\.0\.1|localhost|\[::1\])(:|/|$)'; then
    PREV_ADV=$(read_env_val "$ENV_FILE" "AA_ADVERTISE_URL")
    PREV_PUB=$(read_env_val "$ENV_FILE" "AA_PUBLIC_URL")
    NEED_CORE_RELOAD=0
    if [ "$PREV_ADV" != "$EXTERNAL_URL" ]; then
      upsert_env "$ENV_FILE" "AA_ADVERTISE_URL" "$EXTERNAL_URL"
      NEED_CORE_RELOAD=1
    fi
    if [[ "$EXTERNAL_URL" == https://* ]] && [ "$PREV_PUB" != "$EXTERNAL_URL" ]; then
      upsert_env "$ENV_FILE" "AA_PUBLIC_URL" "$EXTERNAL_URL"
      NEED_CORE_RELOAD=1
    fi
    if [ "$NEED_CORE_RELOAD" = 1 ]; then
      svc_restart anywhereai-core
      wait_health || die "core failed to restart after updating AA_PUBLIC_URL/AA_ADVERTISE_URL"
    fi
  fi
fi

# ── 7b. Install permanent `anywhereai-code` CLI (works on both systemd and supervisor) ──────────────────────
install_code_cli() {
  if [ "$DRY_RUN" = 1 ]; then
    say "DRY: install $ROOT/bin/anywhereai-code and symlink ${BIN_DIR:+$BIN_DIR/anywhereai-code}"
    return 0
  fi
  install -d -m 0755 "$ROOT/bin"
  [ -n "$BIN_DIR" ] && install -d -m 0755 "$BIN_DIR"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'set -euo pipefail\n'
    printf 'umask 0077\n'
    printf 'ROOT=%q\n' "$ROOT"
    printf 'ENV_FILE=%q\n' "$ENV_FILE"
    printf 'DEFAULT_NODE_BIN=%q\n' "$NODE_BIN"
    cat <<'CODEEOF'
usage() {
  cat <<'HELP'
Usage: sudo anywhereai-code [desktop|mobile|both|token] [options]

Mint a fresh one-time connection code or client access token anytime after install
(never prints or exposes AA_ADMIN_TOKEN).

Modes:
  both     (default) Mint both a desktop connection code and a mobile connection code
  desktop  Mint a one-time desktop connection code + deep link
  mobile   Mint a one-time mobile connection code (+ terminal QR if qrencode is installed)
  token    Mint a fresh long-lived client token (for "URL + Token" manual connection)

Options:
  --ttl <seconds>   Code expiry in seconds (60..86400, default: 3600)
  --label <name>    Label recorded for this code or token (default: anywhereai-code)
  --url <origin>    Override advertised server URL (e.g. https://ai.example.com)
  --json            Print machine-readable JSON only
  -h, --help        Show this help
HELP
}

MODE="both"
MODE_SET=0
TTL=3600
LABEL="anywhereai-code"
URL_OVERRIDE=""
JSON_OUT=0

while [ $# -gt 0 ]; do
  case "$1" in
    desktop|mobile|both|token)
      if [ "$MODE_SET" = 1 ]; then
        echo "Duplicate mode argument: $1 (already set to $MODE)" >&2
        exit 2
      fi
      MODE="$1"
      MODE_SET=1
      shift
      ;;
    --ttl) TTL="${2:?missing value for --ttl}"; shift 2 ;;
    --label) LABEL="${2:?missing value for --label}"; shift 2 ;;
    --url) URL_OVERRIDE="${2:?missing value for --url}"; shift 2 ;;
    --json) JSON_OUT=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$TTL" in
  ''|*[!0-9]*) echo "Invalid --ttl: $TTL (must be integer 60..86400)" >&2; exit 2 ;;
esac
if [ "$TTL" -lt 60 ] || [ "$TTL" -gt 86400 ]; then
  echo "Invalid --ttl: $TTL (must be between 60 and 86400)" >&2
  exit 2
fi
if [ -n "$URL_OVERRIDE" ]; then
  case "$URL_OVERRIDE" in
    http://*|https://*) ;;
    *) echo "Invalid --url: $URL_OVERRIDE (must start with http:// or https://)" >&2; exit 2 ;;
  esac
fi

if [ ! -f "$ENV_FILE" ]; then
  echo "AnywhereAI server config not found at $ENV_FILE." >&2
  exit 1
fi
if [ ! -r "$ENV_FILE" ]; then
  echo "Permission denied reading $ENV_FILE. Run with sudo: sudo anywhereai-code $MODE" >&2
  exit 1
fi

NODE_BIN=""
for cand in "$DEFAULT_NODE_BIN" "$ROOT/runtime/current-bin/node" "$ROOT/node/bin/node" "$(command -v node 2>/dev/null || true)"; do
  if [ -n "$cand" ] && [ -x "$cand" ]; then
    NODE_BIN="$cand"
    break
  fi
done
if [ -z "$NODE_BIN" ]; then
  echo "Node.js runtime not found (checked $DEFAULT_NODE_BIN, $ROOT/runtime/current-bin/node, and PATH)." >&2
  exit 1
fi

LOCAL_IP=$(hostname -I 2>/dev/null | awk '{for(i=1;i<=NF;i++) if ($i !~ /^127\./ && $i ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) {print $i; exit}}' || true)

AA_ENV_FILE="$ENV_FILE" \
AA_CODE_MODE="$MODE" \
AA_CODE_TTL="$TTL" \
AA_CODE_LABEL="$LABEL" \
AA_CODE_URL_OVERRIDE="$URL_OVERRIDE" \
AA_CODE_JSON="$JSON_OUT" \
AA_CODE_LOCAL_IP="${LOCAL_IP:-127.0.0.1}" \
"$NODE_BIN" -e '
const fs = require("node:fs");
const http = require("node:http");

function readEnv(file) {
  const out = {};
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("\x27") && val.endsWith("\x27"))) {
      val = val.slice(1, -1);
    }
    out[line.slice(0, eq).trim()] = val;
  }
  return out;
}

function postJson(port, path, body, bearer) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const headers = {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
    };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    const req = http.request(
      { host: "127.0.0.1", port, path, method: "POST", headers, timeout: 10000 },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let parsed = null;
          try { parsed = JSON.parse(data); } catch {}
          if (res.statusCode >= 200 && res.statusCode < 300 && parsed) {
            resolve(parsed);
          } else {
            const msg = parsed?.error?.message || parsed?.error?.code || data.slice(0, 200) || `HTTP ${res.statusCode}`;
            reject(new Error(`Core API ${path} failed (${res.statusCode}): ${msg}`));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`Core API ${path} timed out on 127.0.0.1:${port}`)));
    req.on("error", (err) => reject(new Error(`Cannot reach AnywhereAI Core on 127.0.0.1:${port}: ${err.message}`)));
    req.end(payload);
  });
}

(async () => {
  const env = readEnv(process.env.AA_ENV_FILE);
  const port = Number(env.AA_PORT || "8787");
  const adminToken = env.AA_ADMIN_TOKEN || "";
  if (!adminToken) {
    throw new Error("AA_ADMIN_TOKEN is missing from core.env");
  }
  const mode = process.env.AA_CODE_MODE || "both";
  const ttlSeconds = Number(process.env.AA_CODE_TTL || "3600");
  const label = process.env.AA_CODE_LABEL || "anywhereai-code";
  const jsonOut = process.env.AA_CODE_JSON === "1";
  const url = (
    process.env.AA_CODE_URL_OVERRIDE ||
    env.AA_PUBLIC_URL ||
    env.AA_ADVERTISE_URL ||
    `http://${process.env.AA_CODE_LOCAL_IP || "127.0.0.1"}:${port}`
  ).replace(/\/+$/, "");

  const out = { ok: true, mode, url, ttlSeconds };

  if (mode === "desktop" || mode === "both") {
    const r = await postJson(port, "/api/v1/pairing", { role: "device", scope: "full", ttlSeconds, label }, adminToken);
    if (!r.pairingCode) throw new Error("Server returned empty desktop pairingCode");
    out.deviceCode = r.pairingCode;
    out.desktopPairString = `${url}|${r.pairingCode}`;
    out.deepLink = `anywhereai://connect?url=${encodeURIComponent(url)}&code=${encodeURIComponent(r.pairingCode)}`;
  }

  if (mode === "mobile" || mode === "both") {
    const r = await postJson(port, "/api/v1/pairing", { role: "client", scope: "full", ttlSeconds, label }, adminToken);
    if (!r.pairingCode) throw new Error("Server returned empty mobile pairingCode");
    out.clientCode = r.pairingCode;
    out.mobilePairString = `${url}|${r.pairingCode}`;
  }

  if (mode === "token") {
    const r = await postJson(port, "/api/v1/pairing", { role: "client", scope: "full", ttlSeconds: 300, label }, adminToken);
    if (!r.pairingCode) throw new Error("Server returned empty client pairingCode");
    const joined = await postJson(port, "/api/v1/join", {
      code: r.pairingCode,
      deviceName: label,
      platform: "web",
      appVersion: "0.1.7",
    });
    if (!joined.deviceToken) throw new Error("Server returned empty clientToken");
    out.clientToken = joined.deviceToken;
    out.deviceId = joined.deviceId || "";
    delete out.ttlSeconds;
  }

  if (jsonOut) {
    process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }

  const ttlDesc = ttlSeconds >= 3600 ? `${Math.round(ttlSeconds / 3600)} 小时` : `${ttlSeconds} 秒`;
  console.log("");
  console.log("============================================================");
  console.log(` AnywhereAI 连接凭证 · ${url}`);
  if (out.desktopPairString) {
    console.log("");
    console.log(` 电脑连接码 (${ttlDesc}内有效，一次性):`);
    console.log(`   ${out.desktopPairString}`);
    console.log(` 电脑一键拉起链接:`);
    console.log(`   ${out.deepLink}`);
  }
  if (out.mobilePairString) {
    console.log("");
    console.log(` 手机连接码 (${ttlDesc}内有效，一次性):`);
    console.log(`   ${out.mobilePairString}`);
  }
  if (out.clientToken) {
    console.log("");
    console.log(" 长期客户端访问令牌（用于「地址 + 令牌」方式，请妥善保管）:");
    console.log(`   地址: ${url}`);
    console.log(`   令牌: ${out.clientToken}`);
  }
  console.log("============================================================");
  if (out.mobilePairString) {
    const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(url);
    if (isLoopback) {
      console.log("\n[提示] 当前地址为本机回环地址 (" + url + ")，手机无法直连，已跳过生成手机二维码。请先配置公网 HTTPS（开放 80/443 或 --domain / --tunnel tailscale），或通过 --url https://<公网地址> 指定对外地址。");
    } else {
      try {
        const { execFileSync } = require("node:child_process");
        console.log("\n手机扫码（客户端连接码）:");
        execFileSync("qrencode", ["-t", "ANSIUTF8", out.mobilePairString], { stdio: "inherit" });
      } catch {}
    }
  }
})().catch((err) => {
  console.error("anywhereai-code error:", err.message || String(err));
  process.exit(1);
});
'
CODEEOF
  } > "$ROOT/bin/anywhereai-code"
  chmod 0755 "$ROOT/bin/anywhereai-code"
  [ -n "$BIN_DIR" ] && ln -sfn "$ROOT/bin/anywhereai-code" "$BIN_DIR/anywhereai-code"
}

install_code_cli

# ── 8. Connection codes, Deep Link & Connection Card ─────────────────────────────────────────────────────────
mkcode() {
  api -X POST "http://127.0.0.1:${CORE_PORT}/api/v1/pairing" \
    -d "{\"role\":\"$1\",\"scope\":\"full\",\"ttlSeconds\":$CODE_TTL,\"label\":\"install card\"}" \
    | "$NODE_BIN" -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(d.pairingCode||"")'
}
DEVICE_CODE=""; CLIENT_CODE=""
if [ "$DRY_RUN" = 0 ]; then
  if [ "$SERVICE_MANAGER" = "systemd" ]; then
    systemctl is-active --quiet anywhereai-chief || { dump_chief_logs; die "anywhereai-chief is no longer active after network/TLS setup"; }
  else
    [ -s "$RUN_DIR/chief.sup.pid" ] && kill -0 "$(cat "$RUN_DIR/chief.sup.pid" 2>/dev/null)" 2>/dev/null || { dump_chief_logs; die "anywhereai-chief supervisor is no longer active after network/TLS setup"; }
  fi
  DEVICE_CODE=$(mkcode device)
  CLIENT_CODE=$(mkcode client)
  [ -n "$DEVICE_CODE" ] || die "failed to create the device connection code"
  [ -n "$CLIENT_CODE" ] || die "failed to create the client connection code"
fi

JSON_NODE_BIN=""
if [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ]; then
  JSON_NODE_BIN="$NODE_BIN"
elif command -v node >/dev/null 2>&1; then
  JSON_NODE_BIN=$(command -v node)
fi

uri_encode() {
  if [ -n "$JSON_NODE_BIN" ]; then
    "$JSON_NODE_BIN" -e 'process.stdout.write(encodeURIComponent(process.argv[1]||""))' "$1" 2>/dev/null || printf '%s' "$1"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import sys,urllib.parse; sys.stdout.write(urllib.parse.quote(sys.argv[1], safe=""))' "$1" 2>/dev/null || printf '%s' "$1"
  else
    printf '%s' "$1"
  fi
}

URL_ENCODED=$(uri_encode "$EXTERNAL_URL")
CODE_ENCODED=$(uri_encode "$DEVICE_CODE")
DEEP_LINK="anywhereai://connect?url=${URL_ENCODED}&code=${CODE_ENCODED}"

MANAGE_CMD="systemctl status anywhereai-core anywhereai-chief"
LOG_HINT="journalctl -u anywhereai-core -n 60"
NOTICES_LIST=()
if [ "$SERVICE_MANAGER" != "systemd" ]; then
  MANAGE_CMD="$ROOT/bin/anywhereai-ctl status"
  LOG_HINT="$LOG_DIR/core.log"
  if [ "$CONTAINER_TYPE" != "none" ]; then
    NOTICES_LIST+=("container_supervisor_mode")
  else
    NOTICES_LIST+=("non_systemd_supervisor_mode")
  fi
fi
if [ "$IS_INTRANET" = "true" ]; then
  NOTICES_LIST+=("intranet_direct_http_mode")
fi
if [ "$TLS_MODE" = "behind-nginx" ] || [ "$TLS_MODE" = "behind-existing-proxy" ]; then
  NOTICES_LIST+=("behind_reverse_proxy_mode")
fi
if [ "$WITH_BROWSER" = 1 ] && [ "$BROWSER_READY" != "true" ]; then
  NOTICES_LIST+=("browser_not_installed")
fi
NOTICES_CSV=$(IFS=,; echo "${NOTICES_LIST[*]:-}")

print_json() {
  local u=${EXTERNAL_URL:-"http://127.0.0.1:${CORE_PORT}"}
  if [ -n "$JSON_NODE_BIN" ]; then
    "$JSON_NODE_BIN" -e '
      const notices = (process.argv[17] || "").split(",").filter(Boolean);
      const out = {
        ok: true,
        url: process.argv[1],
        deviceCode: process.argv[2],
        clientCode: process.argv[3],
        deepLink: process.argv[4],
        tlsMode: process.argv[5],
        ...(process.argv[6] ? { tlsWarning: process.argv[6] } : {}),
        ...(process.argv[21] ? { tlsError: process.argv[21] } : {}),
        chiefInstalled: process.argv[7] === "true",
        chiefStatus: process.argv[18] || "unknown",
        browserReady: process.argv[22] === "true",
        ...(process.argv[23] ? { browserExecutable: process.argv[23] } : {}),
        dataDir: process.argv[8],
        installRoot: process.argv[9],
        serviceManager: process.argv[10],
        containerType: process.argv[11],
        isIntranet: process.argv[12] === "true",
        listenHost: process.argv[13],
        listenPort: Number(process.argv[14] || "8787"),
        manageCommand: process.argv[15],
        logPath: process.argv[16],
        codeCommand: "sudo anywhereai-code",
        ...(process.argv[19] ? { nginxSnippetPath: process.argv[19] } : {}),
        ...(process.argv[20] ? { port80Owner: process.argv[20] } : {}),
        ...(notices.length ? { notices } : {}),
      };
      process.stdout.write(JSON.stringify(out) + "\n");
    ' "$u" "$DEVICE_CODE" "$CLIENT_CODE" "$DEEP_LINK" "$TLS_MODE" "$TLS_WARNING" "$CHIEF_INSTALLED" "$DATA_DIR" "$ROOT" \
      "$SERVICE_MANAGER" "$CONTAINER_TYPE" "$IS_INTRANET" "$CORE_HOST" "$CORE_PORT" "$MANAGE_CMD" "$LOG_HINT" "$NOTICES_CSV" "$CHIEF_STATUS" \
      "$NGINX_SNIPPET_PATH" "$PORT80_OWNER" "$TLS_ERROR" "$BROWSER_READY" "$BROWSER_EXECUTABLE"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
a = sys.argv
notices = [x for x in (a[17] or "").split(",") if x]
out = {
  "ok": True,
  "url": a[1],
  "deviceCode": a[2],
  "clientCode": a[3],
  "deepLink": a[4],
  "tlsMode": a[5],
  "chiefInstalled": a[7] == "true",
  "chiefStatus": a[18] or "unknown",
  "browserReady": a[22] == "true",
  "dataDir": a[8],
  "installRoot": a[9],
  "serviceManager": a[10],
  "containerType": a[11],
  "isIntranet": a[12] == "true",
  "listenHost": a[13],
  "listenPort": int(a[14] or "8787"),
  "manageCommand": a[15],
  "logPath": a[16],
  "codeCommand": "sudo anywhereai-code",
}
if a[23]: out["browserExecutable"] = a[23]
if a[6]: out["tlsWarning"] = a[6]
if a[21]: out["tlsError"] = a[21]
if a[19]: out["nginxSnippetPath"] = a[19]
if a[20]: out["port80Owner"] = a[20]
if notices: out["notices"] = notices
sys.stdout.write(json.dumps(out, separators=(",", ":")) + "\n")
' "$u" "$DEVICE_CODE" "$CLIENT_CODE" "$DEEP_LINK" "$TLS_MODE" "$TLS_WARNING" "$CHIEF_INSTALLED" "$DATA_DIR" "$ROOT" \
      "$SERVICE_MANAGER" "$CONTAINER_TYPE" "$IS_INTRANET" "$CORE_HOST" "$CORE_PORT" "$MANAGE_CMD" "$LOG_HINT" "$NOTICES_CSV" "$CHIEF_STATUS" \
      "$NGINX_SNIPPET_PATH" "$PORT80_OWNER" "$TLS_ERROR" "$BROWSER_READY" "$BROWSER_EXECUTABLE"
  else
    die "neither node nor python3 is available to render --print-json output"
  fi
}

print_card() {
  local u=${EXTERNAL_URL:-"http://127.0.0.1:${CORE_PORT}"}
  local browser_label="未安装"
  [ "$BROWSER_READY" = "true" ] && browser_label="就绪"
  cat <<CARD

============================================================
 AnywhereAI 服务器已就绪 (TLS: $TLS_MODE · 托管: $SERVICE_MANAGER · Chief: $CHIEF_STATUS · 浏览器: $browser_label)
 地址: $u

 电脑连接码: $DEVICE_CODE   （$( [ "$CODE_TTL" -ge 3600 ] && echo "$((CODE_TTL/3600)) 小时" || echo "$CODE_TTL 秒" )内有效，用一次）
 手机连接码: $CLIENT_CODE

 1) 打开桌面/手机客户端 →「连接已有服务器」→ 粘贴下面任意一行:
    电脑: $u|$DEVICE_CODE
    手机: $u|$CLIENT_CODE

 2) 电脑端一键拉起配对链接:
    $DEEP_LINK

 3) 随时重新获取连接码或客户端令牌:
    sudo anywhereai-code              # 重新签发电脑 + 手机连接码
    sudo anywhereai-code mobile       # 仅签发手机连接码（含扫码）
    sudo anywhereai-code token        # 签发长期访问令牌（地址 + 令牌方式）

 4) 管理命令:
    $MANAGE_CMD
    日志位置: $LOG_HINT
    安装目录: $ROOT   数据目录: $DATA_DIR
============================================================
CARD
  if [ "$SERVICE_MANAGER" != "systemd" ]; then
    cat <<SUPWARN
[环境告知 · 容器 / 无 systemd 托管模式]
  • 检测到当前环境无运行中的 systemd（环境类型: ${CONTAINER_TYPE}），已自动改用轻量后台守护进程托管 core / chief。
  • 常用管理命令: ${ROOT}/bin/anywhereai-ctl {status|restart|stop|logs}
  • 注意: 若容器被重启或重建，后台进程不会自动恢复，需重新执行一次 ${ROOT}/bin/anywhereai-ctl start。
SUPWARN
  fi
  if [ "$IS_INTRANET" = "true" ]; then
    cat <<NETWARN
[环境告知 · 内网直连模式]
  • 已自动采用纯内网 HTTP/WebSocket 直连（监听 ${CORE_HOST}:${CORE_PORT}），未启用 SSH 端口转发（ssh -L/-D/-R）或任何 VPN/穿透隧道。
  • 如客户端无法直连 ${u}，请确认内网防火墙/平台是否放行端口 ${CORE_PORT}（可用 --port <允许端口> 重跑本脚本切换端口）。
  • 手机 App 远程接入需受信任 HTTPS；内网直连模式主要供同内网桌面客户端使用。
NETWARN
  elif [ -n "$NGINX_SNIPPET_PATH" ]; then
    cat <<NGINXWARN
[环境告知 · 复用现有 Nginx / 反向代理模式]
  • ${PORT80_OWNER:+检测到 80 端口已被 ${PORT80_OWNER} 占用，已跳过 Caddy 以避免影响现有业务。}${PORT80_OWNER:-已跳过 Caddy，采用外部反向代理模式。}
  • Core 监听在 ${CORE_HOST}:${CORE_PORT}；可直接参考生成的 Nginx 反代配置（含 WebSocket/SSE 参数）：
    ${NGINX_SNIPPET_PATH}
  • 修改现有 Nginx 配置时请先备份，检查 /etc/nginx/default.d/ 是否残留 anywhereai-acme.conf 或冲突 location 块，采用整块替换（勿逐行注释），并先执行：
    sudo nginx -t && sudo systemctl reload nginx
NGINXWARN
  elif [ -n "$TLS_WARNING" ]; then
    cat <<WARN
[提示] 未能自动签发公网 IP HTTPS 证书（可能是安全组未放行 80/443 或为内网/国内未备案主机）。
${TLS_ERROR:+  • 失败原因: ${TLS_ERROR}
}  • 海外/开放 80·443 的公网主机：放行 TCP 80 与 443 后重新运行本脚本即可自动升级为 HTTPS。
  • 若本机 80 端口已有 Nginx：可加 --behind-nginx 生成反代配置（不安装 Caddy）。
  • 个人无公网 IP 或国内未备案主机：执行下方命令用 Tailscale 一键开启手机 HTTPS 访问：
    sudo bash ${0} --tunnel tailscale
WARN
  fi
  if [ "$WITH_BROWSER" = 1 ] && [ "$BROWSER_READY" != "true" ]; then
    cat <<BWARN
[提示 · 无头浏览器未就绪]
  • 未能自动下载 Chief 的无头 Chromium（网络受限或旧版系统），核心与总管服务不受影响，但 browser_task 暂不可用。
  • 可检查网络后重跑本脚本，或手动安装：
    sudo PLAYWRIGHT_BROWSERS_PATH=$CHIEF_BROWSERS_DIR $NODE_BIN $ROOT/current/node_modules/playwright-core/cli.js install chromium-headless-shell
BWARN
  fi
  if command -v qrencode >/dev/null 2>&1; then
    if ! printf '%s' "$u" | grep -Eqi '^https?://(127\.0\.0\.1|localhost|\[::1\])(:|/|$)'; then
      printf '\n手机扫码（客户端连接码）:\n'
      qrencode -t ANSIUTF8 "$u|$CLIENT_CODE" || true
    fi
  fi
}

if [ "$PRINT_JSON" = 1 ]; then print_json; else print_card; fi
