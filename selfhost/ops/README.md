# Self-Hosted Cloudroom on OverkillMcGee (Zero Docker, Incus + Tailscale)

Runbook for rebuilding a fresh Ubuntu 24.04 host with **Incus** (preferred over LXD), **Tailscale**, and internal **YunoHost** coexistence.

## Security Invariants

- **Zero Docker** anywhere in the Cloudroom stack.
- **Unix-socket-only Incus/LXD**: `core.https_address` must remain unset so port `:8443` is never exposed.
- **No `tailscale funnel`**: use `tailscale serve --bg` so access stays private to your tailnet.
- **Sandbox isolation**: `cloudroom-br0` (`10.244.0.1/24`) + `cloudroom-sandbox-acl` block container-to-container traffic, RFC1918/LAN/YunoHost ranges, link-local, Tailscale CGNAT (`100.64.0.0/10`), and every host gateway port except DNS (`53`) and control-plane callback (`9860`).
- **Telemetry off**: `CLOUDROOM_TELEMETRY=false`, `ROOM_TELEMETRY=false`, `DO_NOT_TRACK=1`.

---

## Prerequisites (Fresh Ubuntu 24.04 Host)

1. Install **Incus** (or LXD), **Tailscale**, **Node.js 24**, and `python3`:
   - `sudo incus admin init` (choose a local `dir`, `zfs`, or `btrfs` storage pool; do **not** enable network/clustering listen addresses).
   - Confirm `sudo incus config get core.https_address` is empty.
2. Join Tailscale and enable MagicDNS + HTTPS certificates in the Tailscale admin console:
   - `sudo tailscale up`
3. Clone this repository on the `refactor/selfhosted-lxc` branch (e.g. `/opt/cloudroom`).

---

## Path A: Zero-Shim Single Core (Fastest, One Trusted User)

No control plane or per-thread containers required. Every thread shares one VM/LXC container running Cloudroom Core.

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

## Path B: Full LXC Per-Thread Sandboxes (`selfhost/`)

Each Cloud thread clones the golden `cloudroom-sandbox` template via CoW with isolated networking, zero `cloudroom.dev` dependency, and zero manual browser OAuth.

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

This creates and stops `cloudroom-sandbox` with Node 24, `cloudroom` + `cloudroom-agent` (no sudo, primary group only), `/etc/cloudroom/storage.json`, and `/etc/cloudroom/core.env.template` ready for per-clone injection.

### 3. Build `gui/apps/server` and provision host systemd services

Build `gui/apps/server` (outside quiet hours, using `heavy` if running locally on a shared box), then run:

```bash
sudo bash selfhost/ops/setup-host.sh
```

What it configures:
- Unsets `core.https_address` so `:8443` stays closed.
- Creates dedicated `cloudroom-ctrl` user with only the `incus-admin` (or `lxd`) supplementary group.
- Generates `/etc/cloudroom-selfhost/control-plane.env` and `/etc/cloudroom-selfhost/gui.env` (mode `0640`, tokens preserved on re-runs).
- Sets `CLOUDROOM_WEBSITE_URL=http://127.0.0.1:9860`, `CLOUDROOM_SELFHOST_BOOTSTRAP=1`, `ROOM_APP_URL=https://<host>.ts.net`, and `CLOUDROOM_TELEMETRY=false`.
- Installs and starts `cloudroom-control-plane.service` and `cloudroom-gui.service`.
- Runs `tailscale serve --bg http://127.0.0.1:39886` (never `tailscale funnel`).

---

## Verification Checklist

1. **No TCP Incus/LXD socket**:
   ```bash
   sudo incus config get core.https_address   # must be empty
   ss -tlnp | grep ':8443' || echo "OK: 8443 closed"
   ```
2. **Services healthy**:
   ```bash
   systemctl status cloudroom-control-plane cloudroom-gui --no-pager
   curl -fsS http://127.0.0.1:9860/health
   tailscale serve status
   ```
3. **Sandbox ACL isolation** (from a test clone on `cloudroom-sandbox`):
   - Outbound internet works: `curl -I https://example.com`
   - Control-plane callback works: `curl -fsS http://10.244.0.1:9860/health`
   - Host gateway SSH/GUI blocked: `nc -zv -w2 10.244.0.1 22` and `nc -zv -w2 10.244.0.1 39886` fail
   - Sibling container & YunoHost bridge/LAN IPs blocked: `nc -zv -w2 <other-ip> 443` fails
4. **YunoHost coexistence**:
   - Keep YunoHost on its own bridge/IP range and expose it internally via Tailscale only.
   - Because `cloudroom-sandbox-acl` rejects all RFC1918 + Tailscale CGNAT (`100.64.0.0/10`) destinations, sandboxes cannot reach YunoHost even while both run on the same host.
5. **Host firewall**:
   - Permit TCP `9860` only on `lo` and `cloudroom-br0`; never expose `9860` or `39886` on WAN.
