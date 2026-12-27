#!/usr/bin/env bash
# Sync upstream davidondrej/cloudroom cleanly without ever touching selfhost/.
#
# Supports two workflows:
#   1. Git merge (default):   bash selfhost/ops/sync-upstream.sh --git
#   2. Copy-paste directory:  bash selfhost/ops/sync-upstream.sh --copy-from /path/to/upstream-cloudroom
#   3. Patch dry-run check:   bash selfhost/ops/sync-upstream.sh --check-patch
#   4. Refresh saved patch:   bash selfhost/ops/sync-upstream.sh --refresh-patch
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
PATCH_FILE="$REPO_ROOT/selfhost/patches/gui-selfhost-bootstrap.patch"
MODE="git"
COPY_FROM=""
UPSTREAM_REMOTE="upstream"
UPSTREAM_BRANCH="main"

usage() {
  cat <<'EOF'
Usage: sync-upstream.sh [options]

Options:
  --git                      Fetch upstream and merge upstream/main (default)
  --copy-from DIR            Copy-paste core/, gui/, and skills/ from an upstream checkout/archive,
                             preserving selfhost/, then re-apply gui-selfhost-bootstrap.patch
  --check-patch              Verify gui-selfhost-bootstrap.patch applies cleanly to upstream/main
  --refresh-patch            Regenerate selfhost/patches/gui-selfhost-bootstrap.patch from git diff
  --remote NAME              Upstream git remote (default: upstream)
  --branch NAME              Upstream branch (default: main)
  -h, --help                 Show this help
EOF
}

fail() { echo "sync-upstream failed: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --git) MODE="git"; shift ;;
    --copy-from) MODE="copy"; COPY_FROM=${2:-}; shift 2 ;;
    --check-patch) MODE="check"; shift ;;
    --refresh-patch) MODE="refresh"; shift ;;
    --remote) UPSTREAM_REMOTE=${2:-}; shift 2 ;;
    --branch) UPSTREAM_BRANCH=${2:-}; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown option: $1" ;;
  esac
done

cd "$REPO_ROOT"

case "$MODE" in
  refresh)
    mkdir -p "$(dirname "$PATCH_FILE")"
    git diff "${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}" -- gui/ > "$PATCH_FILE"
    echo "Refreshed $PATCH_FILE ($(wc -l < "$PATCH_FILE") lines)"
    ;;

  check)
    [ -s "$PATCH_FILE" ] || fail "patch file missing or empty: $PATCH_FILE"
    tmp_dir=$(mktemp -d)
    trap 'rm -rf "$tmp_dir"' EXIT
    git archive "${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}" -- gui/apps/server/src/services/cloudroom/ | tar -x -C "$tmp_dir"
    (cd "$tmp_dir" && git apply --check "$PATCH_FILE")
    echo "OK: gui-selfhost-bootstrap.patch applies cleanly to ${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}."
    core_diff=$(git diff --stat "${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}" -- core/ || true)
    if [ -n "$core_diff" ]; then
      echo "WARN: core/ has local modifications against ${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}:"
      echo "$core_diff"
    else
      echo "OK: core/ has 0 diff against ${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH} (100% clean copy-paste)."
    fi
    ;;

  git)
    echo "Fetching ${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}..."
    git fetch "$UPSTREAM_REMOTE" "$UPSTREAM_BRANCH"
    echo "Merging ${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH} (no-rebase)..."
    git merge --no-edit "${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}"
    echo "Updating saved patch..."
    mkdir -p "$(dirname "$PATCH_FILE")"
    git diff "${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}" -- gui/ > "$PATCH_FILE"
    echo "Merge complete. Run: bash selfhost/ops/smoke-test.sh"
    ;;

  copy)
    [ -n "$COPY_FROM" ] || fail "--copy-from requires a directory path"
    [ -d "$COPY_FROM/core" ] || fail "$COPY_FROM/core not found"
    [ -d "$COPY_FROM/gui" ] || fail "$COPY_FROM/gui not found"
    [ -s "$PATCH_FILE" ] || fail "patch file missing: $PATCH_FILE"

    echo "Replacing core/, gui/, and skills/ from $COPY_FROM (preserving selfhost/)..."
    rm -rf "$REPO_ROOT/core" "$REPO_ROOT/gui"
    cp -a "$COPY_FROM/core" "$REPO_ROOT/core"
    cp -a "$COPY_FROM/gui" "$REPO_ROOT/gui"
    if [ -d "$COPY_FROM/skills" ]; then
      rm -rf "$REPO_ROOT/skills"
      cp -a "$COPY_FROM/skills" "$REPO_ROOT/skills"
    fi

    echo "Re-applying $PATCH_FILE..."
    git apply --3way "$PATCH_FILE"
    echo "Copy-paste sync complete! selfhost/ untouched. Run: bash selfhost/ops/smoke-test.sh"
    ;;
esac
