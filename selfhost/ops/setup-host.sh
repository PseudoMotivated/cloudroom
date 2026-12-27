#!/usr/bin/env bash
# Configure a fresh Ubuntu 24.04 host (e.g. OverkillMcGee) to run self-hosted Cloudroom:
#   - Zero Docker
#   - Unix-socket-only Incus/LXD (explicitly disables core.https_address / :8443)
#   - cloudroom-control-plane.service (127.0.0.1:9860 + bridge gateway 10.244.0.1:9860)
#   - cloudroom-gui.service (127.0.0.1:39886) exposed only inside tailnet via tailscale serve
set -euo pipefail

BACKEND="auto"
REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
SERVICE_USER="cloudroom-ctrl"
CTRL_HOST="0.0.0.0"
CTRL_PORT="9860"
BRIDGE_GW="10.244.0.1"
GUI_PORT="39886"
TAILNET_URL=""
DRY_RUN=0

ENV_DIR="/etc/cloudroom-selfhost"
DATA_DIR="/var/lib/cloudroom-selfhost"
GUI_DATA_DIR="/var/lib/cloudroom-gui"

usage() {
  cat <<'EOF'
Usage: setup-host.sh [options]

Options:
  --backend auto|incus|lxd     Container runtime CLI (default: auto, prefers incus)
  --repo-root PATH             Path to cloudroom repo checkout (default: auto-detected)
  --service-user USER          Dedicated host user for control-plane & GUI (default: cloudroom-ctrl)
  --ctrl-port PORT             Control-plane listen port (default: 9860)
  --bridge-gw IP               Isolated bridge gateway IP for Core callbacks (default: 10.244.0.1)
  --gui-port PORT              GUI server loopback port (default: 39886)
  --tailnet-url https://...    Override detected Tailscale HTTPS URL for ROOM_APP_URL
  --dry-run                    Print actions without mutating the host
  -h, --help                   Show this help
EOF
}

fail() { echo "setup-host failed: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --backend) BACKEND=${2:-}; shift 2 ;;
    --repo-root) REPO_ROOT=${2:-}; shift 2 ;;
    --service-user) SERVICE_USER=${2:-}; shift 2 ;;
    --ctrl-port) CTRL_PORT=${2:-}; shift 2 ;;
    --bridge-gw) BRIDGE_GW=${2:-}; shift 2 ;;
    --gui-port) GUI_PORT=${2:-}; shift 2 ;;
    --tailnet-url) TAILNET_URL=${2:-}; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown option: $1" ;;
  esac
done

run() {
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
    return 0
  fi
  "$@"
}

if [ "$DRY_RUN" = 0 ] && [ "$(id -u)" != 0 ]; then
  fail "run as root (e.g. sudo bash selfhost/ops/setup-host.sh)"
fi

detect_cli() {
  case "$BACKEND" in
    incus) command -v incus >/dev/null || fail "incus CLI not found"; echo incus ;;
    lxd)   command -v lxc >/dev/null || fail "lxc (LXD) CLI not found"; echo lxc ;;
    auto)
      if command -v incus >/dev/null; then echo incus
      elif command -v lxc >/dev/null; then echo lxc
      else fail "neither incus nor lxc (LXD) CLI found"
      fi
      ;;
    *) fail "invalid --backend: $BACKEND (expected auto, incus, or lxd)" ;;
  esac
}

CLI=$(detect_cli)
SOCKET_GROUP=$([ "$CLI" = incus ] && echo incus-admin || echo lxd)
NODE_BIN=$(command -v node || true)
[ -n "$NODE_BIN" ] || fail "node (>= 22.18.0) is required; install Node.js 24 system-wide"

echo "Checking Node.js version..."
if [ "$DRY_RUN" = 0 ]; then
  "$NODE_BIN" -e '
    const [maj, min] = process.versions.node.split(".").map(Number);
    if (maj < 22 || (maj === 22 && min < 18)) {
      console.error(`Node ${process.versions.node} is too old; need >= 22.18.0`);
      process.exit(1);
    }
  '
fi

# 1. Enforce Unix-socket-only Incus/LXD (never expose :8443 on TCP).
echo "Enforcing Unix-socket-only $CLI (disabling core.https_address)..."
run "$CLI" config unset core.https_address || true
if [ "$DRY_RUN" = 0 ]; then
  https_addr=$($CLI config get core.https_address 2>/dev/null || true)
  [ -z "$https_addr" ] || fail "$CLI core.https_address is still set to '$https_addr'; refusing to continue"
fi

# 2. Dedicated service user (member of incus-admin/lxd for Unix-socket access only).
echo "Ensuring service user '$SERVICE_USER' exists with group '$SOCKET_GROUP'..."
if [ "$DRY_RUN" = 0 ]; then
  if ! id "$SERVICE_USER" >/dev/null 2>&1; then
    useradd --system --user-group --create-home --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
  fi
  usermod -aG "$SOCKET_GROUP" "$SERVICE_USER"
  install -d -m 750 -o root -g "$SERVICE_USER" "$ENV_DIR"
  install -d -m 700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR" "$GUI_DATA_DIR"
else
  run useradd --system --user-group --create-home --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
  run usermod -aG "$SOCKET_GROUP" "$SERVICE_USER"
  run install -d -m 750 -o root -g "$SERVICE_USER" "$ENV_DIR"
  run install -d -m 700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR" "$GUI_DATA_DIR"
fi

# 3. Resolve Tailscale HTTPS origin (if available) for ROOM_APP_URL.
if [ -z "$TAILNET_URL" ] && command -v tailscale >/dev/null; then
  if [ "$DRY_RUN" = 0 ]; then
    dns_name=$(tailscale status --json 2>/dev/null | python3 -c 'import json,sys; print((json.load(sys.stdin).get("Self",{}).get("DNSName") or "").rstrip("."))' 2>/dev/null || true)
    [ -z "$dns_name" ] || TAILNET_URL="https://$dns_name"
  else
    TAILNET_URL="https://overkillmcgee.tailnet.ts.net"
  fi
fi
APP_URL=${TAILNET_URL:-"http://127.0.0.1:${GUI_PORT}"}
WEBSITE_URL="http://127.0.0.1:${CTRL_PORT}"
CALLBACK_URL="http://${BRIDGE_GW}:${CTRL_PORT}/api/core"

# 4. Write protected env files idempotently (never rotate existing tokens on re-run).
if [ "$DRY_RUN" = 1 ]; then
  echo "[dry-run] write $ENV_DIR/control-plane.env and $ENV_DIR/gui.env"
else
  if [ ! -f "$ENV_DIR/control-plane.env" ]; then
    bootstrap_token=$(openssl rand -hex 32)
    desktop_token=$(openssl rand -hex 32)
    account_id=$(python3 -c 'import uuid; print(uuid.uuid4())')
    (
      umask 077
      set -C
      cat > "$ENV_DIR/control-plane.env" <<EOF
NODE_ENV=production
CLOUDROOM_CONTROL_PLANE_HOST=${CTRL_HOST}
CLOUDROOM_CONTROL_PLANE_PORT=${CTRL_PORT}
CLOUDROOM_CONTROL_PLANE_CORE_URL=${CALLBACK_URL}
CLOUDROOM_WEBSITE_URL=${WEBSITE_URL}
CLOUDROOM_CONTROL_PLANE_DATA_DIR=${DATA_DIR}
CLOUDROOM_CONTROL_PLANE_ACCOUNT_ID=${account_id}
CLOUDROOM_CONTROL_PLANE_ACCOUNT_EMAIL=selfhost@local.invalid
CLOUDROOM_CONTROL_PLANE_DESKTOP_TOKEN=${desktop_token}
CLOUDROOM_SELFHOST_BOOTSTRAP_TOKEN=${bootstrap_token}
CLOUDROOM_SANDBOX_TEMPLATE=cloudroom-sandbox
CLOUDROOM_SANDBOX_PROFILES=cloudroom-sandbox
CLOUDROOM_SANDBOX_MEMORY_LIMIT=8GiB
CLOUDROOM_SANDBOX_CPU_LIMIT=4
CLOUDROOM_SANDBOX_PIDS_LIMIT=8192
CLOUDROOM_SANDBOX_ATTACH_GPU=false
CLOUDROOM_TELEMETRY=false
EOF
    )
    chown root:"$SERVICE_USER" "$ENV_DIR/control-plane.env"
    chmod 640 "$ENV_DIR/control-plane.env"
  else
    echo "$ENV_DIR/control-plane.env already exists; keeping existing tokens."
  fi

  if [ ! -f "$ENV_DIR/gui.env" ]; then
    bootstrap_token=$(awk -F= '/^CLOUDROOM_SELFHOST_BOOTSTRAP_TOKEN=/{print $2}' "$ENV_DIR/control-plane.env" || true)
    (
      umask 077
      set -C
      cat > "$ENV_DIR/gui.env" <<EOF
NODE_ENV=production
ROOM_SERVER_BIND_HOST=127.0.0.1
ROOM_SERVER_PORT=${GUI_PORT}
ROOM_APP_URL=${APP_URL}
ROOM_DATA_DIR=${GUI_DATA_DIR}
CLOUDROOM_WEBSITE_URL=${WEBSITE_URL}
CLOUDROOM_SELFHOST_BOOTSTRAP=1
CLOUDROOM_SELFHOST_BOOTSTRAP_TOKEN=${bootstrap_token}
CLOUDROOM_TELEMETRY=false
ROOM_TELEMETRY=false
DO_NOT_TRACK=1
EOF
    )
    chown root:"$SERVICE_USER" "$ENV_DIR/gui.env"
    chmod 640 "$ENV_DIR/gui.env"
  else
    echo "$ENV_DIR/gui.env already exists; keeping existing configuration."
  fi
fi

# 5. Install hardened systemd units.
CTRL_UNIT_SRC="$REPO_ROOT/selfhost/ops/systemd/cloudroom-control-plane.service"
[ -f "$CTRL_UNIT_SRC" ] || fail "missing unit template: $CTRL_UNIT_SRC"

if [ "$DRY_RUN" = 1 ]; then
  echo "[dry-run] install /etc/systemd/system/cloudroom-control-plane.service (WorkingDirectory=$REPO_ROOT/selfhost, User=$SERVICE_USER, Group=$SERVICE_USER, SupplementaryGroups=$SOCKET_GROUP)"
  echo "[dry-run] install /etc/systemd/system/cloudroom-gui.service (127.0.0.1:$GUI_PORT)"
else
  sed \
    -e "s|@SERVICE_USER@|${SERVICE_USER}|g" \
    -e "s|@SOCKET_GROUP@|${SOCKET_GROUP}|g" \
    -e "s|@REPO_ROOT@|${REPO_ROOT}|g" \
    -e "s|@NODE_BIN@|${NODE_BIN}|g" \
    "$CTRL_UNIT_SRC" > /etc/systemd/system/cloudroom-control-plane.service
  chmod 644 /etc/systemd/system/cloudroom-control-plane.service

  cat > /etc/systemd/system/cloudroom-gui.service <<EOF
[Unit]
Description=Cloudroom GUI Server (self-hosted)
After=network-online.target cloudroom-control-plane.service
Wants=network-online.target cloudroom-control-plane.service

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${REPO_ROOT}/gui/apps/server
EnvironmentFile=${ENV_DIR}/gui.env
ExecStart=${NODE_BIN} dist/index.mjs
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=${GUI_DATA_DIR}
UMask=0077
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
  chmod 644 /etc/systemd/system/cloudroom-gui.service
fi

run systemctl daemon-reload
run systemctl enable --now cloudroom-control-plane.service
run systemctl enable --now cloudroom-gui.service

# 6. Expose GUI only inside Tailnet via tailscale serve (never tailscale funnel).
if command -v tailscale >/dev/null; then
  echo "Configuring Tailscale Serve for http://127.0.0.1:${GUI_PORT}..."
  run tailscale serve --bg "http://127.0.0.1:${GUI_PORT}"
  [ "$DRY_RUN" = 1 ] || tailscale serve status || true
else
  echo "Warning: tailscale CLI not found; install Tailscale and run: tailscale serve --bg http://127.0.0.1:${GUI_PORT}" >&2
fi

cat <<EOF

Host setup complete.
  Control plane: ${WEBSITE_URL} (callback from containers: ${CALLBACK_URL})
  GUI server:    http://127.0.0.1:${GUI_PORT} (ROOM_APP_URL=${APP_URL})
  Runtime:       ${CLI} (Unix socket only; core.https_address unset / :8443 closed)
  Telemetry:     CLOUDROOM_TELEMETRY=false

Ensure host firewall allows TCP ${CTRL_PORT} only from cloudroom-br0 (${BRIDGE_GW}/24) and loopback, never WAN or tailnet.
EOF
