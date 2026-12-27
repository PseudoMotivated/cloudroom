#!/usr/bin/env bash
# End-to-end verification battery for the self-hosted SpacetimeDB + Rust Incus/LXD Cloudroom stack.
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
QUICK=0
RUST_TOOLCHAIN=""

while [ $# -gt 0 ]; do
  case "$1" in
    --quick) QUICK=1; shift ;;
    --rust-toolchain) RUST_TOOLCHAIN=${2:-}; shift 2 ;;
    -h|--help)
      echo "Usage: smoke-test.sh [--quick] [--rust-toolchain NAME]"
      exit 0
      ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

run_heavy() {
  if command -v heavy >/dev/null 2>&1; then
    heavy "$@"
  else
    "$@"
  fi
}

pick_cargo() {
  if [ -n "$RUST_TOOLCHAIN" ]; then
    echo "rustup run $RUST_TOOLCHAIN cargo"
    return 0
  fi
  local cur_minor
  cur_minor=$(rustc --version 2>/dev/null | sed -n 's/^rustc 1\.\([0-9]*\)\..*/\1/p' || echo 0)
  if [ "${cur_minor:-0}" -ge 97 ]; then
    echo "cargo"
    return 0
  fi
  if command -v rustup >/dev/null 2>&1; then
    local tc
    tc=$(rustup toolchain list | awk '{print $1}' | grep -E '^1\.(9[7-9]|[1-9][0-9]{2})\.' | sort -V | tail -n 1 || true)
    if [ -n "$tc" ]; then
      echo "rustup run $tc cargo"
      return 0
    fi
  fi
  echo "cargo"
}

read -r -a CARGO_CMD <<< "$(pick_cargo)"

echo "=== 1. Shell script syntax checks ==="
bash -n "$REPO_ROOT"/selfhost/ops/*.sh
echo "OK: all selfhost/ops/*.sh valid"

echo "=== 2. Upstream copy-paste patch check ==="
bash "$REPO_ROOT/selfhost/ops/sync-upstream.sh" --check-patch

echo "=== 3. Rust workspace unit & integration tests ==="
(cd "$REPO_ROOT/selfhost" && run_heavy "${CARGO_CMD[@]}" test --workspace)

echo "=== 4. SpacetimeDB stdb-plugin unit tests ==="
(cd "$REPO_ROOT/selfhost/stdb-plugin" && node --experimental-strip-types --test test/sync.test.ts)

if [ "$QUICK" = 1 ]; then
  echo "Quick smoke test passed."
  exit 0
fi

echo "=== 5. Release builds (bridge binary + SpacetimeDB wasm32 module) ==="
bash "$REPO_ROOT/selfhost/ops/build-all.sh" ${RUST_TOOLCHAIN:+--rust-toolchain "$RUST_TOOLCHAIN"}

echo "=== 6. Live cloudroom-stdb-bridge release binary E2E check ==="
BRIDGE_BIN="$REPO_ROOT/selfhost/target/release/cloudroom-stdb-bridge"
TMPDIR=$(mktemp -d)
PORT=19863
BTOK="smoke-bootstrap-secret-0123456789"

CLOUDROOM_CONTROL_PLANE_DATA_DIR="$TMPDIR" \
CLOUDROOM_CONTROL_PLANE_HOST="127.0.0.1" \
CLOUDROOM_CONTROL_PLANE_PORT="$PORT" \
CLOUDROOM_SELFHOST_BOOTSTRAP_TOKEN="$BTOK" \
CLOUDROOM_LXC_SOCKET="$TMPDIR/missing.sock" \
SPACETIMEDB_URL="http://127.0.0.1:19999" \
"$BRIDGE_BIN" >"$TMPDIR/bridge.log" 2>&1 &
SPID=$!
trap 'kill "$SPID" 2>/dev/null || true; rm -rf "$TMPDIR"' EXIT

for _ in $(seq 1 40); do
  if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then break; fi
  sleep 0.1
done

curl -fsS "http://127.0.0.1:$PORT/health" | python3 -c 'import sys,json; d=json.load(sys.stdin); assert d["ok"] is True; print("health OK:", d)'
code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/desktop/handoff")
[ "$code" = "401" ] || { echo "Expected 401 on unauthenticated handoff, got $code" >&2; exit 1; }
HANDOFF=$(curl -fsS -H "Authorization: Bearer $BTOK" "http://127.0.0.1:$PORT/api/desktop/handoff")
DTOK=$(echo "$HANDOFF" | python3 -c 'import sys,json,re; d=json.load(sys.stdin); assert re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", d["account"]["email"]); assert re.match(r"^[a-f0-9]{64}$", d["sandboxes"]["token"]); print(d["sandboxes"]["token"])')
snap_unauth=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/stdb/snapshot")
[ "$snap_unauth" = "401" ] || { echo "Expected 401 on unauthenticated snapshot, got $snap_unauth" >&2; exit 1; }
echo "handoff + auth gates OK (token len=${#DTOK})"

kill "$SPID" 2>/dev/null || true
wait "$SPID" 2>/dev/null || true
rm -rf "$TMPDIR"
trap - EXIT

echo ""
echo "ALL SMOKE TESTS PASSED."
