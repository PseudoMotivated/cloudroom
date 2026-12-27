#!/usr/bin/env bash
# Build all self-hosted Cloudroom artifacts cleanly (automatically uses `heavy` when installed).
#   - selfhost/target/release/cloudroom-stdb-bridge
#   - selfhost/target/wasm32-unknown-unknown/release/cloudroom_stdb_module.wasm
#   - selfhost/stdb-plugin unit tests
#   - Optional: --with-core (Rust core binary) and --with-gui (headless Linux gui server + app, no Electron)
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
WITH_CORE=0
WITH_GUI=0
RUST_TOOLCHAIN=""

usage() {
  cat <<'EOF'
Usage: build-all.sh [options]

Options:
  --with-core                Also build core/target/release/cloudroom
  --with-gui                 Also build headless Linux gui/apps/server + gui/apps/app (no Electron)
  --rust-toolchain NAME      Force rustup toolchain (auto-selects >= 1.97 if installed)
  -h, --help                 Show this help
EOF
}

fail() { echo "build-all failed: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --with-core) WITH_CORE=1; shift ;;
    --with-gui) WITH_GUI=1; shift ;;
    --rust-toolchain) RUST_TOOLCHAIN=${2:-}; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown option: $1" ;;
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
  fail "spacetimedb 2.19 requires rustc >= 1.97 (install via rustup or pass --rust-toolchain)"
}

read -r -a CARGO_CMD <<< "$(pick_cargo)"
echo "Using Cargo command: ${CARGO_CMD[*]}"

echo "=== 1/3 Building cloudroom-stdb-bridge (release) ==="
(cd "$REPO_ROOT/selfhost" && run_heavy "${CARGO_CMD[@]}" build --release -p cloudroom-stdb-bridge --bin cloudroom-stdb-bridge)

echo "=== 2/3 Building cloudroom-stdb-module (wasm32-unknown-unknown release) ==="
(cd "$REPO_ROOT/selfhost" && run_heavy "${CARGO_CMD[@]}" build --release -p cloudroom-stdb-module --target wasm32-unknown-unknown)

echo "=== 3/3 Verifying selfhost/stdb-plugin ==="
(cd "$REPO_ROOT/selfhost/stdb-plugin" && node --experimental-strip-types --test test/sync.test.ts)

if [ "$WITH_CORE" = 1 ]; then
  echo "=== Building core/ (release) ==="
  (cd "$REPO_ROOT/core" && run_heavy "${CARGO_CMD[@]}" build --locked --release --jobs 2)
fi

if [ "$WITH_GUI" = 1 ]; then
  echo "=== Building headless GUI server + web app (no Electron) ==="
  command -v pnpm >/dev/null 2>&1 || fail "pnpm is required for --with-gui"
  (
    cd "$REPO_ROOT/gui"
    run_heavy pnpm install --frozen-lockfile
    run_heavy pnpm exec turbo run build \
      --filter=@cloudroom/bundled-plugins \
      --filter=@cloudroom/plugin-sdk \
      --filter=@cloudroom/app \
      --filter=@cloudroom/server \
      --filter=@cloudroom/host-daemon \
      --concurrency=2
  )
fi

echo ""
echo "Build artifacts ready:"
ls -lh \
  "$REPO_ROOT/selfhost/target/release/cloudroom-stdb-bridge" \
  "$REPO_ROOT/selfhost/target/wasm32-unknown-unknown/release/cloudroom_stdb_module.wasm"
