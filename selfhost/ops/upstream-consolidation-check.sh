#!/usr/bin/env bash
# Read-only upstream drift & SpacetimeDB consolidation auditor.
# Designed for both manual checks and recurring Cloudroom Consolidation Loops.
#
# Checks:
#   1. New commits on upstream/main (davidondrej/cloudroom) not yet merged into HEAD
#   2. core/ 0-diff invariant vs upstream/main
#   3. Dry-run apply check of selfhost/patches/gui-selfhost-bootstrap.patch on upstream/main
#   4. Protocol/endpoint drift in gui/.../services/cloudroom/ and core/src/session/
#   5. SQLite -> SpacetimeDB consolidation ledger (gui/packages/db/src/schema.ts vs stdb-module)
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
UPSTREAM_REMOTE="upstream"
UPSTREAM_BRANCH="main"
DO_FETCH=0
QUIET_IF_UNCHANGED=0
AS_JSON=0
STATE_FILE=""

usage() {
  cat <<'EOF'
Usage: upstream-consolidation-check.sh [options]

Options:
  --fetch                 Run `git fetch upstream main` before auditing
  --quiet-if-unchanged    Print nothing and exit 0 when no new commits, patch clean, and core/ has 0 diff
  --json                  Emit structured JSON report
  --state-file PATH       File recording last audited upstream SHA (read-only unless --record-sha is set)
  --remote NAME           Upstream remote (default: upstream)
  --branch NAME           Upstream branch (default: main)
  -h, --help              Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --fetch) DO_FETCH=1; shift ;;
    --quiet-if-unchanged) QUIET_IF_UNCHANGED=1; shift ;;
    --json) AS_JSON=1; shift ;;
    --state-file) STATE_FILE=${2:-}; shift 2 ;;
    --remote) UPSTREAM_REMOTE=${2:-}; shift 2 ;;
    --branch) UPSTREAM_BRANCH=${2:-}; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

cd "$REPO_ROOT"

if [ "$DO_FETCH" = 1 ]; then
  git fetch --quiet "$UPSTREAM_REMOTE" "$UPSTREAM_BRANCH"
fi

UPSTREAM_REF="${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}"
UPSTREAM_SHA=$(git rev-parse "$UPSTREAM_REF")
HEAD_SHA=$(git rev-parse HEAD)
BEHIND_COUNT=$(git rev-list --count "HEAD..${UPSTREAM_REF}")

NEW_COMMITS=$(git log --oneline "HEAD..${UPSTREAM_REF}" -n 20 || true)
CORE_DIFF=$(git diff --stat "$UPSTREAM_REF" -- core/ || true)
CLOUDROOM_SVC_DIFF=$(git diff --stat "HEAD...${UPSTREAM_REF}" -- gui/apps/server/src/services/cloudroom/ || true)
CORE_SESSION_DIFF=$(git diff --stat "HEAD...${UPSTREAM_REF}" -- core/src/session/ || true)
SCHEMA_DIFF=$(git diff --stat "HEAD...${UPSTREAM_REF}" -- gui/packages/db/src/schema.ts || true)

PATCH_OK=1
PATCH_ERR=""
if ! PATCH_ERR=$(bash "$REPO_ROOT/selfhost/ops/sync-upstream.sh" --check-patch --remote "$UPSTREAM_REMOTE" --branch "$UPSTREAM_BRANCH" 2>&1); then
  PATCH_OK=0
fi

# Compute SQLite -> SpacetimeDB consolidation progress dynamically from source files.
LEDGER_JSON=$(python3 - "$REPO_ROOT" <<'PY'
import json, pathlib, re, sys

root = pathlib.Path(sys.argv[1])
schema_txt = (root / "gui/packages/db/src/schema.ts").read_text(encoding="utf-8")
stdb_txt = (root / "selfhost/stdb-module/src/tables.rs").read_text(encoding="utf-8")

sqlite_tables = sorted(set(re.findall(r'sqliteTable\(\s*"([^"]+)"', schema_txt)))
stdb_tables = sorted(set(re.findall(r'accessor\s*=\s*([a-z0-9_]+)', stdb_txt)))

# Explicit mapping of SQLite tables already consolidated into SpacetimeDB (Phase 1 + Phase 2A).
consolidated_map = {
    "projects": "project",
    "environments": "environment_row",
    "threads": "thread_row",
    "events": "thread_event",
    "queued_thread_messages": "queued_message",
    "pending_interactions": "pending_interaction",
    "cloudroom_commands": "cloud_command",
    "cloudroom_threads": "sandbox",
    "app_settings": "config_entry",
    "app_settings_values": "config_entry",
}
consolidated = sorted(t for t in sqlite_tables if t in consolidated_map and consolidated_map[t] in stdb_tables)
remaining = sorted(t for t in sqlite_tables if t not in consolidated)

print(json.dumps({
    "stdbTables": stdb_tables,
    "stdbTableCount": len(stdb_tables),
    "sqliteTableCount": len(sqlite_tables),
    "consolidatedSqliteTables": consolidated,
    "consolidatedCount": len(consolidated),
    "remainingSqliteTables": remaining,
    "remainingCount": len(remaining),
}))
PY
)

LAST_SEEN=""
if [ -n "$STATE_FILE" ] && [ -r "$STATE_FILE" ]; then
  LAST_SEEN=$(tr -d '[:space:]' < "$STATE_FILE")
fi

NEEDS_ATTENTION=0
[ "$BEHIND_COUNT" -gt 0 ] && NEEDS_ATTENTION=1
[ "$PATCH_OK" = 0 ] && NEEDS_ATTENTION=1
[ -n "$CORE_DIFF" ] && NEEDS_ATTENTION=1
[ -n "$LAST_SEEN" ] && [ "$LAST_SEEN" != "$UPSTREAM_SHA" ] && NEEDS_ATTENTION=1

if [ "$QUIET_IF_UNCHANGED" = 1 ] && [ "$NEEDS_ATTENTION" = 0 ]; then
  exit 0
fi

if [ "$AS_JSON" = 1 ]; then
  python3 - "$UPSTREAM_SHA" "$HEAD_SHA" "$BEHIND_COUNT" "$PATCH_OK" "$CORE_DIFF" "$CLOUDROOM_SVC_DIFF" "$CORE_SESSION_DIFF" "$SCHEMA_DIFF" "$NEW_COMMITS" "$LEDGER_JSON" "$NEEDS_ATTENTION" <<'PY'
import json, sys
up_sha, head_sha, behind, patch_ok, core_diff, svc_diff, sess_diff, schema_diff, commits, ledger_s, attn = sys.argv[1:12]
print(json.dumps({
    "upstreamSha": up_sha,
    "headSha": head_sha,
    "commitsBehind": int(behind),
    "patchClean": patch_ok == "1",
    "coreZeroDiff": len(core_diff.strip()) == 0,
    "needsAttention": attn == "1",
    "newCommits": [c for c in commits.splitlines() if c.strip()],
    "drift": {
        "cloudroomServices": [l for l in svc_diff.splitlines() if l.strip()],
        "coreSession": [l for l in sess_diff.splitlines() if l.strip()],
        "sqliteSchema": [l for l in schema_diff.splitlines() if l.strip()],
    },
    "consolidation": json.loads(ledger_s),
}, indent=2))
PY
  exit 0
fi

echo "Upstream ref:   ${UPSTREAM_REF} (${UPSTREAM_SHA:0:12})"
echo "Fork HEAD:      ${HEAD_SHA:0:12}"
echo "Commits behind: ${BEHIND_COUNT}"
echo "Patch status:   $([ "$PATCH_OK" = 1 ] && echo "CLEAN" || echo "CONFLICT")"
echo "core/ 0-diff:   $([ -z "$CORE_DIFF" ] && echo "OK" || echo "DRIFT DETECTED")"

if [ "$BEHIND_COUNT" -gt 0 ]; then
  echo ""
  echo "New upstream commits:"
  echo "$NEW_COMMITS"
fi

if [ "$PATCH_OK" = 0 ]; then
  echo ""
  echo "Patch check failure:"
  echo "$PATCH_ERR"
fi

if [ -n "$CLOUDROOM_SVC_DIFF" ]; then
  echo ""
  echo "Control-plane API drift (gui/apps/server/src/services/cloudroom/):"
  echo "$CLOUDROOM_SVC_DIFF"
fi

if [ -n "$CORE_SESSION_DIFF" ]; then
  echo ""
  echo "Core session protocol drift (core/src/session/):"
  echo "$CORE_SESSION_DIFF"
fi

if [ -n "$SCHEMA_DIFF" ]; then
  echo ""
  echo "SQLite schema drift (gui/packages/db/src/schema.ts):"
  echo "$SCHEMA_DIFF"
fi

echo ""
python3 - "$LEDGER_JSON" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
print(f"SpacetimeDB tables:       {d['stdbTableCount']} ({', '.join(d['stdbTables'])})")
print(f"SQLite consolidated:      {d['consolidatedCount']}/{d['sqliteTableCount']} ({', '.join(d['consolidatedSqliteTables'])})")
print(f"Remaining SQLite backlog: {d['remainingCount']} tables")
PY
