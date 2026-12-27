# Self-Hosted Cloudroom on OverkillMcGee (Zero Docker, SpacetimeDB + Rust Bridge + LXD)

Runbook for rebuilding a fresh Ubuntu 24.04 host with **SpacetimeDB**, the pure-Rust **`cloudroom-stdb-bridge`** control plane, **LXD** (Unix socket only), **Tailscale**, and internal **YunoHost** coexistence.

## Architecture Overview

```text
Tailnet (HTTPS via tailscale serve)
  └── cloudroom-gui.service (127.0.0.1:39886, optional Node.js UI server)
        └── cloudroom-control-plane.service (/usr/local/bin/cloudroom-stdb-bridge, pure Rust)
              ├── SpacetimeDB (127.0.0.1:3000, db=cloudroom, loopback only)
              ├── LXD Unix socket (core.https_address unset, :8443 closed)
              └── Sandboxes on cloudroom-br0 (10.244.0.1/24, ACL-isolated)
                    └── Core callbacks -> http://127.0.0.1:9860/api/core (via LXD bind=instance proxy)
```

**No Docker. No Node.js required for the control plane.**

## Security Invariants

- **Zero Docker** anywhere in the Cloudroom stack.
- **SpacetimeDB loopback-only**: `spacetimedb.service` binds strictly to `127.0.0.1:3000` with `IPAddressDeny=any` / `IPAddressAllow=localhost`. Never expose `:3000` on LAN, WAN, tailnet, or `cloudroom-br0`.
- **Unix-socket-only Incus/LXD**: `core.https_address` must remain unset so port `:8443` is never exposed.
- **No `tailscale funnel`**: use `tailscale serve --bg` so access stays private to your tailnet.
- **Sandbox isolation**: `cloudroom-br0` (`10.244.0.1/24`) + `cloudroom-sandbox-acl` block container-to-container traffic, RFC1918/LAN/YunoHost ranges, link-local, Tailscale CGNAT (`100.64.0.0/10`), and every host gateway port except DNS (`53`) and control-plane callback (`9860`).
- **Telemetry off**: `CLOUDROOM_TELEMETRY=false`, `ROOM_TELEMETRY=false`, `DO_NOT_TRACK=1`.

---

## Prerequisites (Fresh Ubuntu 24.04 Host)

1. Install **LXD**, **Tailscale**, **SpacetimeDB CLI**, and `python3` (plus **Node.js 24** only if hosting `cloudroom-gui.service` on this box):
   - `sudo lxd init --minimal` (choose a local `dir`, `zfs`, or `btrfs` storage pool; do **not** enable network/clustering listen addresses).
   - Confirm `lxc config get core.https_address` is empty.
   - Install SpacetimeDB: `curl -sSf https://install.spacetimedb.com | sh`
2. Join Tailscale and enable MagicDNS + HTTPS certificates in the Tailscale admin console:
   - `sudo tailscale up`
3. Clone this repository on the `refactor/stdb-control-plane` branch (e.g. `/opt/cloudroom`).

---

## Path A: Zero-Shim Single Core (Fastest, One Trusted User)

No SpacetimeDB, control plane, or per-thread containers required. Every thread shares one VM/LXC container running Cloudroom Core.

1. Install Core directly on the target Ubuntu 24.04 host/container:
   ```bash
   sudo bash core/install/install.sh
   ```
2. Sign in to your agent harness under `cloudroom-agent` (never give it sudo):
   ```bash
   sudo -u cloudroom-agent -H /usr/local/bin/codex login --device-auth
   ```
3. Expose Core strictly inside your tailnet:
   ```bash
   sudo tailscale serve --bg 9840
   tailscale serve status
   ```
4. In Cloudroom desktop/web: **Settings → Cloudroom account → Connect your own Core**, enter the `https://*.ts.net` URL and `CLOUDROOM_TOKEN` from `/etc/cloudroom/core.env`.

---

## Path B: SpacetimeDB + Rust Bridge + CoW LXC Sandboxes (`selfhost/`)

Each Cloud thread clones the golden `cloudroom-sandbox` template via CoW with isolated networking, SpacetimeDB-backed state, zero `cloudroom.dev` dependency, and zero manual browser OAuth.

### 1. Create isolated bridge, ACL, and profile

```bash
sudo bash selfhost/ops/setup-lxc-network.sh
```

Dry-run first if desired with `--dry-run`. Defaults:
- Bridge: `cloudroom-br0` (`10.244.0.1/24`, IPv4 NAT, IPv6 disabled)
- ACL: `cloudroom-sandbox-acl` (blocks lateral + RFC1918/YunoHost + non-callback gateway ports; allows `10.244.0.1:9860`, DNS `53`, and outbound internet)
- Profile: `cloudroom-sandbox` (`security.privileged=false`, `security.nesting=true`, `limits.memory=8GiB`, `limits.cpu=4`, `limits.processes=8192`)

### 2. Build the golden template container

```bash
# CPU template (downloads latest core-v release automatically):
sudo bash selfhost/ops/build-sandbox-template.sh

# Or with a locally built Core binary:
sudo bash selfhost/ops/build-sandbox-template.sh --core-bin core/target/release/cloudroom

# Optional RTX 3060 Ti CUDA userspace (no host kernel driver inside container):
sudo bash selfhost/ops/build-sandbox-template.sh --gpu
```

This creates and stops `cloudroom-sandbox` with Node 24, `cloudroom` + `cloudroom-agent` (no sudo, primary group only), `/etc/cloudroom/storage.json`, and `/etc/cloudroom/core.env.template` pointing at `http://10.244.0.1:9860/api/core`.

### 3. Build `cloudroom-stdb-bridge` and provision host systemd services

Build `cloudroom-stdb-bridge` (outside quiet hours, using `heavy` if running locally on a shared box), and optionally build `gui/apps/server` if running the GUI on the same host. Then run:

```bash
# Install prebuilt binary + services + publish SpacetimeDB module:
sudo bash selfhost/ops/setup-host.sh --publish-stdb

# Or build selfhost/target/release/cloudroom-stdb-bridge as part of setup:
sudo bash selfhost/ops/setup-host.sh --build --publish-stdb
```

Dry-run anytime without mutating the host:
```bash
bash selfhost/ops/setup-host.sh --dry-run
```

What it configures:
- Copies `selfhost/target/release/cloudroom-stdb-bridge` to `/usr/local/bin/cloudroom-stdb-bridge` (no Node.js required for the control plane).
- Unsets `core.https_address` so `:8443` stays closed.
- Creates dedicated `cloudroom-ctrl` user with only the `incus-admin` (or `lxd`) supplementary group.
- Creates `/var/lib/cloudroom-stdb` (`0700`) for SpacetimeDB persistent data.
- Generates `/etc/cloudroom-selfhost/control-plane.env` (mode `0640`, tokens preserved on re-runs) with `SPACETIMEDB_URL=http://127.0.0.1:3000`, `SPACETIMEDB_DB=cloudroom`, optional `SPACETIMEDB_TOKEN=`, `CLOUDROOM_CONTROL_PLANE_*`, `CLOUDROOM_SANDBOX_*`, and `CLOUDROOM_SELFHOST_BOOTSTRAP_TOKEN`.
- Generates `/etc/cloudroom-selfhost/gui.env` when Node.js >= 22.18.0 is installed.
- Installs and enables `spacetimedb.service`, `cloudroom-control-plane.service`, and (if Node.js is present) `cloudroom-gui.service`.
- Runs `tailscale serve --bg http://127.0.0.1:39886` (never `tailscale funnel`).

To publish or update the SpacetimeDB module manually (mint a persistent local identity once so updates never hit 403):
```bash
# First time only (if not logged in):
TOKEN=$(curl -fsS -X POST http://127.0.0.1:3000/v1/identity | jq -r .token)
spacetime login --token "$TOKEN"

spacetime publish --server http://127.0.0.1:3000 -y --module-path /opt/cloudroom/selfhost/stdb-module cloudroom
```

---

## Strangler-Fig & Upstream Copy-Paste Maintainability

Everything custom lives inside `selfhost/`:
- **`core/` has 0 diff against `upstream/main`.**
- **`gui/` has only 1 small 70-line patch** tracked at `selfhost/patches/gui-selfhost-bootstrap.patch` (zero-click `CLOUDROOM_SELFHOST_BOOTSTRAP=1` pairing).
- **Project/thread/event mirroring to SpacetimeDB** runs as a standalone Cloudroom plugin (`selfhost/stdb-plugin/`), requiring **zero edits to upstream `gui/`**.

### Pulling upstream updates (git merge OR raw copy-paste)

```bash
# Option 1: Git merge from davidondrej/cloudroom
bash selfhost/ops/sync-upstream.sh --git

# Option 2: Literal copy-paste of an upstream checkout/tarball
bash selfhost/ops/sync-upstream.sh --copy-from /path/to/fresh-upstream-cloudroom

# Verify everything end-to-end after syncing
bash selfhost/ops/smoke-test.sh
```

### Installing the SpacetimeDB Mirror Plugin (optional, zero GUI diff)

```bash
room-cli plugin install /opt/cloudroom/selfhost/stdb-plugin --yes
room-cli stdb status --json
room-cli stdb sync --json
```

### Building all release artifacts in one command

```bash
bash selfhost/ops/build-all.sh              # bridge release binary + SpacetimeDB wasm32 + plugin tests
bash selfhost/ops/build-all.sh --with-gui   # also builds headless Linux gui/apps/server + gui/apps/app (no Electron/Xvfb)
```

---

## Strangler-Fig Roadmap

- **Phase 1 (Complete)**: SpacetimeDB schema/reducers (`selfhost/stdb-module/`), pure-Rust LXD driver (`selfhost/lxc-driver/`), pure-Rust compatibility bridge (`selfhost/stdb-bridge/` → `/usr/local/bin/cloudroom-stdb-bridge`), zero-invasive live sync plugin (`selfhost/stdb-plugin/`), upstream copy-paste patch/scripts (`selfhost/patches/`, `selfhost/ops/`).
- **Phase 2A (Complete)**: Consolidated `environment_row`, `queued_message`, `pending_interaction`, and `cloud_command` into SpacetimeDB (`17` tables total) with `selfhost/ops/consolidate-to-stdb.sh`, `selfhost/ops/action-graph.sh`, and pure blackbox LXD E2E (`selfhost/e2e/run-lxd-blackbox-e2e.sh`).
- **Phase 2 (Optional)**: Point new external clients (CLI, custom dashboards, mobile shortcuts) straight at SpacetimeDB's live `project`, `thread_row`, `thread_event`, `sandbox`, and `automation_loop` tables.
- **Phase 3 (Optional)**: Unshim individual UI panels onto SpacetimeDB subscriptions only where you want to own them, while keeping `core/` and `gui/` upstream-syncable.

---

## Verification Checklist

1. **No TCP LXD socket**:
   ```bash
   lxc config get core.https_address   # must be empty
   ss -tlnp | grep ':8443' || echo "OK: 8443 closed"
   ```
2. **SpacetimeDB bound strictly to loopback**:
   ```bash
   ss -tlnp | grep ':3000'   # must show 127.0.0.1:3000 only, never 0.0.0.0 or [::]
   curl -fsS http://127.0.0.1:3000/v1/ping
   ```
3. **Services healthy**:
   ```bash
   systemctl status spacetimedb cloudroom-control-plane cloudroom-gui --no-pager
   curl -fsS http://127.0.0.1:9860/health
   tailscale serve status
   ```
4. **Sandbox ACL isolation** (from a test clone on `cloudroom-sandbox`):
   - Outbound internet works: `curl -I https://example.com`
   - Control-plane callback works (via LXD `bind=instance` proxy): `curl -fsS http://127.0.0.1:9860/health`
   - SpacetimeDB blocked from sandboxes: `nc -zv -w2 10.244.0.1 3000` fails
   - Host gateway SSH/GUI blocked: `nc -zv -w2 10.244.0.1 22` and `nc -zv -w2 10.244.0.1 39886` fail
   - Sibling container & YunoHost bridge/LAN IPs blocked: `nc -zv -w2 <other-ip> 443` fails
5. **YunoHost coexistence**:
   - Keep YunoHost on its own bridge/IP range and expose it internally via Tailscale only.
   - Because `cloudroom-sandbox-acl` rejects all RFC1918 + Tailscale CGNAT (`100.64.0.0/10`) destinations, sandboxes cannot reach YunoHost even while both run on the same host.
6. **Host firewall**:
   - Permit TCP `9860` only on `lo` and `cloudroom-br0`; never expose `3000`, `9860`, or `39886` on WAN.

---

## Permanent Host LXC Deployment (`cloudroom-server`)

On this host, the permanent self-hosted stack runs inside the unprivileged LXD container **`cloudroom-server`** (`boot.autostart=true`, `8GiB` RAM, `4` CPU, `security.nesting=true`, zero host `sudo` or firewall edits). Do not create duplicate server containers.

- Loopback-only inside `cloudroom-server`: SpacetimeDB (`127.0.0.1:3000`), Rust bridge (`127.0.0.1:9860`), Cloudroom GUI + host-daemon (`127.0.0.1:39886` / `39888`), Tailnet caller-proof proxy (`127.0.0.1:39887`), nested LXD (`cloudroom-sandbox` template, `:8443` closed).
- Remote access: `tailscale serve --bg http://127.0.0.1:39887` (`cloudroom-tailscale-serve.service`, private Tailnet HTTPS only, never `tailscale funnel`).
- Ephemeral E2E containers: `cr-e2e-server` and `cr-e2e-client` (`boot.autostart=false`, stopped when idle; run `bash selfhost/e2e/run-lxd-blackbox-e2e.sh`).
