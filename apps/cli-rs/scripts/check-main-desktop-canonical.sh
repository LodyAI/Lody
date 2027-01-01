#!/usr/bin/env bash
# Build real main Desktop (NO LODY_NEXT=1) Rust binaries, Wasm SDK, Electron E2E bundle,
# and run e2e/main-desktop-canonical.spec.ts.
set -euo pipefail

orig_pwd="$PWD"
cd "$(dirname "$0")/.."

# Preserve an explicit external CARGO_TARGET_DIR; otherwise isolate per worktree.
if [[ -n "${CARGO_TARGET_DIR:-}" ]]; then
  case "$CARGO_TARGET_DIR" in
    /*) target="$CARGO_TARGET_DIR" ;;
    *) target="$orig_pwd/$CARGO_TARGET_DIR" ;;
  esac
else
  target="$PWD/target/main-desktop-canonical"
fi

export CARGO_TARGET_DIR="$target"
export CARGO_BUILD_BUILD_DIR="$target"
export CARGO_PROFILE_DEV_DEBUG=0
export CARGO_PROFILE_TEST_DEBUG=0
export CARGO_INCREMENTAL=1

# Preserve Cargo.toml's `[profile.dev.package."*"] opt-level = 2` so CRDT
# seeding (`next-seed.mts --many-sessions`) stays within its batch budget.
cargo build --locked \
  -p lody-scripted-acp \
  -p lody \
  -p lody-app-server \
  --features lody-app-server/desktop-next

cargo build --locked \
  -p lody-next-wasm \
  --target wasm32-unknown-unknown

wasm_out="$PWD/../electron/src/renderer/src/generated/lody-next-wasm"
mkdir -p "$wasm_out"
wasm-bindgen \
  "$target/wasm32-unknown-unknown/debug/lody_next_wasm.wasm" \
  --out-dir "$wasm_out" \
  --target web

unset LODY_NEXT
export VITE_LODY_PLATFORM=local LODY_PLATFORM=local LODY_DISABLE_SHELL_ENV=1
export RUST_LOG='warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_engine::session_loro::roost=debug'
pnpm --dir "$PWD/../electron" run build:e2e

export LODY_APP_SERVER_BIN="$target/debug/lody-app-server"
export LODY_PARITY_RUST_BIN="$target/debug/lody"
export LODY_RUST_CLI_BIN="$target/debug/lody"
export LODY_SCRIPTED_ACP_BIN="$target/debug/lody-scripted-acp"

cd "$PWD/../electron"
playwright_cmd=(
  ../../e2e/node_modules/.bin/playwright
  test
  e2e/main-desktop-canonical.spec.ts
  --workers=1
  --reporter=line
  "$@"
)
if [[ "$(uname -s)" == "Linux" && -z "${DISPLAY:-}" ]]; then
  exec xvfb-run -a "${playwright_cmd[@]}"
fi
exec "${playwright_cmd[@]}"
