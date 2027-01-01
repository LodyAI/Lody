#!/usr/bin/env bash
# Build real main Desktop (NO LODY_NEXT=1) in cloud mode with canonical
# lody-app-server (desktop-next,connected,dev-custody) + Wasm SDK + Electron E2E
# bundle, and run e2e/main-desktop-cloud.spec.ts.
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
  target="$PWD/target/main-desktop-cloud"
fi

export CARGO_TARGET_DIR="$target"
export CARGO_BUILD_BUILD_DIR="$target"
export CARGO_PROFILE_DEV_DEBUG="${CARGO_PROFILE_DEV_DEBUG:-0}"
export CARGO_PROFILE_TEST_DEBUG="${CARGO_PROFILE_TEST_DEBUG:-0}"
export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-0}"

cargo_lock="${LODY_CARGO_LOCK:-/tmp/lody-next-cargo.lock}"

run_cargo_build() {
  cargo \
    --config 'profile.dev.opt-level=0' \
    --config 'profile.dev.package."*".opt-level=0' \
    build --locked \
    -p lody-scripted-acp \
    -p lody \
    -p lody-app-server \
    --features lody-app-server/desktop-next,lody-app-server/connected,lody-app-server/dev-custody

  cargo \
    --config 'profile.dev.opt-level=0' \
    --config 'profile.dev.package."*".opt-level=0' \
    build --locked \
    -p lody-next-wasm \
    --target wasm32-unknown-unknown
}

if command -v flock >/dev/null 2>&1; then
  flock "$cargo_lock" bash -c "$(declare -f run_cargo_build); run_cargo_build"
else
  run_cargo_build
fi

wasm_out="$PWD/../electron/src/renderer/src/generated/lody-next-wasm"
mkdir -p "$wasm_out"
wasm-bindgen \
  "$target/wasm32-unknown-unknown/debug/lody_next_wasm.wasm" \
  --out-dir "$wasm_out" \
  --target web

unset LODY_NEXT
export VITE_LODY_PLATFORM=cloud LODY_PLATFORM=cloud
export LODY_REQUIRE_CANONICAL_WASM=1
export LODY_E2E_SELFHOST_URL="${LODY_E2E_SELFHOST_URL:-http://127.0.0.1:18443}"
export LODY_DISABLE_SHELL_ENV=1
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
  e2e/main-desktop-cloud.spec.ts
  --workers=1
  --reporter=line
  "$@"
)
if [[ "$(uname -s)" == "Linux" && -z "${DISPLAY:-}" ]]; then
  exec xvfb-run -a "${playwright_cmd[@]}"
fi
exec "${playwright_cmd[@]}"
