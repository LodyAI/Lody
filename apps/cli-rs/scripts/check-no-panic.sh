#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLI_RS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

run_clippy() {
  (
    cd "$CLI_RS_DIR"
    cargo clippy --locked -p lody-app-server --lib --bins --features desktop-next,connected,dev-custody -- -D warnings
    cargo clippy --locked -p lody-app-server --lib --bins -- -D warnings
    cargo clippy --locked -p lody-client --lib --features sqlite-store -- \
      -D clippy::unwrap_used \
      -D clippy::expect_used \
      -D clippy::panic \
      -D clippy::unreachable \
      -D clippy::todo \
      -D clippy::unimplemented \
      -D clippy::indexing_slicing \
      -D clippy::string_slice \
      -D clippy::get_unwrap \
      -D clippy::unwrap_in_result \
      -D clippy::panic_in_result_fn
  )
}

if [[ -n "${LODY_CARGO_LOCK:-}" ]]; then
  flock "$LODY_CARGO_LOCK" bash -c "$(declare -f run_clippy); CLI_RS_DIR=$(printf '%q' "$CLI_RS_DIR"); run_clippy"
else
  run_clippy
fi
