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

echo "=== 7. SQLite -> SpacetimeDB consolidator + upstream auditor check ==="
python3 - "$TMPDIR/fixture.sqlite" <<'PY'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.executescript("""
CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, git_remote_url TEXT, default_branch TEXT);
CREATE TABLE environments (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, host_id TEXT NOT NULL, name TEXT, path TEXT, branch_name TEXT, is_worktree INTEGER, owner_thread_id TEXT, status TEXT, status_message TEXT, teardown_status TEXT, teardown_message TEXT, parked_at INTEGER);
CREATE TABLE threads (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT, status TEXT NOT NULL, parent_thread_id TEXT, archived_at INTEGER, deleted_at INTEGER);
CREATE TABLE events (id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, created_at INTEGER);
CREATE TABLE queued_thread_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, content TEXT NOT NULL, sender_thread_id TEXT, model TEXT, sort_key TEXT NOT NULL, send_at INTEGER, waiting_on TEXT, claim_token TEXT, claimed_at INTEGER, failure_reason TEXT);
CREATE TABLE pending_interactions (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, origin_kind TEXT, provider_id TEXT, plugin_id TEXT, payload TEXT, status TEXT, resolution TEXT, status_reason TEXT, expires_at INTEGER);
CREATE TABLE cloudroom_commands (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, command TEXT NOT NULL, input TEXT, state TEXT);
INSERT INTO projects VALUES ('proj_1', 'Cloudroom', 'https://github.com/PseudoMotivated/cloudroom', 'main');
INSERT INTO environments VALUES ('env_1', 'proj_1', 'host_1', 'main', '/work/cr', 'main', 0, NULL, 'ready', NULL, NULL, NULL, NULL);
INSERT INTO threads VALUES ('thr_1', 'proj_1', 'Consolidate', 'active', NULL, NULL, NULL);
INSERT INTO events VALUES (1, 'thr_1', 1, 'user_message', '{"text":"hello"}', 1000);
INSERT INTO queued_thread_messages VALUES ('qm_1', 'thr_1', 'follow up', NULL, 'gemini', '0001', NULL, NULL, NULL, NULL, NULL);
INSERT INTO pending_interactions VALUES ('int_1', 'thr_1', 'provider', 'acp', NULL, '{"q":"ok?"}', 'pending', NULL, NULL, NULL);
INSERT INTO cloudroom_commands VALUES ('cmd_1', 'thr_1', 'prompt', '{"text":"hi"}', 'sending');
""")
c.commit()
c.close()
PY
bash "$REPO_ROOT/selfhost/ops/consolidate-to-stdb.sh" --db "$TMPDIR/fixture.sqlite" --dry-run | python3 -c 'import sys,json; d=json.load(sys.stdin); ex=d["extracted"]; assert all(ex[k]==1 for k in ex), ex; print("consolidator dry-run OK:", ex)'
bash "$REPO_ROOT/selfhost/ops/upstream-consolidation-check.sh" --json | python3 -c 'import sys,json; d=json.load(sys.stdin); assert d["patchClean"] and d["coreZeroDiff"]; print("upstream check OK:", d["consolidation"]["consolidatedCount"], "of", d["consolidation"]["sqliteTableCount"], "SQLite tables consolidated")'

kill "$SPID" 2>/dev/null || true
wait "$SPID" 2>/dev/null || true
rm -rf "$TMPDIR"
trap - EXIT

echo ""
echo "ALL SMOKE TESTS PASSED."
