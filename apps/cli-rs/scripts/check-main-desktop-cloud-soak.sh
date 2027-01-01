#!/usr/bin/env bash
# Run the configurable-duration release desktop soak test (NOT in the default test set).
#
# Usage:
#   LODY_SOAK_MINUTES=60 LODY_SOAK_IDLE_MINUTES=10 \
#     CARGO_TARGET_DIR=/tmp/lody-next-b-release-target \
#     apps/cli-rs/scripts/check-main-desktop-cloud-soak.sh
set -euo pipefail

orig_pwd="$PWD"
cd "$(dirname "$0")/.."

if [[ -n "${CARGO_TARGET_DIR:-}" ]]; then
  case "$CARGO_TARGET_DIR" in
    /*) target="$CARGO_TARGET_DIR" ;;
    *) target="$orig_pwd/$CARGO_TARGET_DIR" ;;
  esac
else
  target="$PWD/target/main-desktop-cloud-soak"
fi

export CARGO_TARGET_DIR="$target"
export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-0}"
cargo_lock="${LODY_CARGO_LOCK:-/tmp/lody-next-cargo.lock}"

if [[ "${LODY_SOAK_SKIP_BUILD:-0}" != "1" ]]; then
  run_cargo_build() {
    cargo build --locked --release \
      -p lody-scripted-acp \
      -p lody \
      -p lody-app-server \
      --features lody-app-server/desktop-next,lody-app-server/connected
  }
  if command -v flock >/dev/null 2>&1; then
    flock "$cargo_lock" bash -c "$(declare -f run_cargo_build); run_cargo_build"
  else
    run_cargo_build
  fi
fi

unset LODY_NEXT
export VITE_LODY_PLATFORM=cloud LODY_PLATFORM=cloud
export LODY_REQUIRE_CANONICAL_WASM=1
export LODY_E2E_SELFHOST_URL="${LODY_E2E_SELFHOST_URL:-http://127.0.0.1:18443}"
export LODY_DISABLE_SHELL_ENV=1
export LODY_APP_SERVER_BIN="$target/release/lody-app-server"
export LODY_PARITY_RUST_BIN="$target/release/lody"
export LODY_RUST_CLI_BIN="$target/release/lody"
export LODY_SCRIPTED_ACP_BIN="$target/release/lody-scripted-acp"

cd "$PWD/../electron"
playwright_cmd=(
  ../../e2e/node_modules/.bin/playwright
  test
  e2e/soak/main-desktop-cloud-soak.spec.ts
  --workers=1
  --reporter=line
  "$@"
)
if [[ "$(uname -s)" == "Linux" && -z "${DISPLAY:-}" ]]; then
  exec xvfb-run -a "${playwright_cmd[@]}"
fi
exec "${playwright_cmd[@]}"
