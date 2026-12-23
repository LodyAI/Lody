#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLI_RS_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

cd "$CLI_RS_DIR"

echo "==> Checking lody-mobile-uniffi formatting, clippy, and unit/arch tests..."
cargo fmt -p lody-mobile-uniffi -- --check
cargo clippy -p lody-mobile-uniffi --all-targets -- -D warnings
cargo test -p lody-arch-check -p lody-mobile-uniffi -p lody-client

echo "==> Checking iOS cross-compilation targets..."
cargo check -p lody-mobile-uniffi --target aarch64-apple-ios
cargo check -p lody-mobile-uniffi --target aarch64-apple-ios-sim

assert_absent_in_tree() {
  local target="$1"
  local forbidden="$2"
  local output
  if output="$(cargo tree -p lody-mobile-uniffi --target "$target" -i "$forbidden" 2>&1)"; then
    echo "ERROR: forbidden dependency '$forbidden' found in $target tree:" >&2
    echo "$output" >&2
    exit 1
  fi
  if ! echo "$output" | grep -q "did not match any packages"; then
    echo "ERROR: unexpected cargo tree output for '$forbidden' on $target:" >&2
    echo "$output" >&2
    exit 1
  fi
  echo "    OK: $target tree contains zero '$forbidden'"
}

echo "==> Verifying zero forbidden TLS/OpenSSL crates on aarch64-apple-ios..."
assert_absent_in_tree aarch64-apple-ios native-tls
assert_absent_in_tree aarch64-apple-ios openssl-sys

echo "==> Generating and verifying UniFFI Swift & Kotlin bindings..."
"$SCRIPT_DIR/generate-bindings.sh"

echo "==> All mobile uniffi verification checks passed."
