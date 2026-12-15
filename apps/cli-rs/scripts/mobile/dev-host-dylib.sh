#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLI_RS_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

TARGET="aarch64-apple-darwin"
PROFILE="dev"
OUT_DIR="$CLI_RS_DIR/dist/mobile-uniffi-dev-host"
SKIP_SMOKE=0
FORCE_BINDINGS=0

usage() {
  cat <<'EOF'
Usage: dev-host-dylib.sh [options]

Fast Tier-0 host dylib builder for macOS Swift/Xcode inner loop:
  - Auto-enables sccache via RUSTC_WRAPPER if available
  - Incrementally builds liblody_mobile_uniffi.dylib (default: aarch64-apple-darwin, dev profile)
  - Gates Swift binding updates with SHA-256 so unchanged FFI signatures keep .swift mtime intact

Options:
  --out-dir <dir>       Output directory (default: apps/cli-rs/dist/mobile-uniffi-dev-host)
  --profile <profile>   Cargo profile: dev (default), dev-sim, or release
  --target <triple>     Rust target triple (default: aarch64-apple-darwin)
  --skip-smoke          Skip swiftc -typecheck when bindings are updated
  --force-bindings      Regenerate and overwrite Swift bindings even if SHA-256 matches
  -h, --help            Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out-dir)
      OUT_DIR="$2"
      shift 2
      ;;
    --profile)
      PROFILE="$2"
      shift 2
      ;;
    --target)
      TARGET="$2"
      shift 2
      ;;
    --skip-smoke)
      SKIP_SMOKE=1
      shift
      ;;
    --force-bindings)
      FORCE_BINDINGS=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "${RUSTC_WRAPPER:-}" ]] && command -v sccache >/dev/null 2>&1; then
  export RUSTC_WRAPPER="sccache"
  echo "==> Using RUSTC_WRAPPER=$RUSTC_WRAPPER"
fi

BUILD_ARGS=(--locked -p lody-mobile-uniffi --target "$TARGET")
PROFILE_SUBDIR=""
case "$PROFILE" in
  dev)
    PROFILE_SUBDIR="debug"
    ;;
  release)
    BUILD_ARGS+=(--release)
    PROFILE_SUBDIR="release"
    ;;
  dev-sim)
    BUILD_ARGS+=(--profile dev-sim)
    PROFILE_SUBDIR="dev-sim"
    ;;
  *)
    echo "ERROR: unsupported --profile '$PROFILE' (expected dev, dev-sim, or release)" >&2
    exit 2
    ;;
esac

cd "$CLI_RS_DIR"

echo "==> Building liblody_mobile_uniffi.dylib ($TARGET, profile=$PROFILE)..."
cargo build "${BUILD_ARGS[@]}"

TARGET_DIR="${CARGO_TARGET_DIR:-$CLI_RS_DIR/target}"
DYLIB_PATH="$TARGET_DIR/$TARGET/$PROFILE_SUBDIR/liblody_mobile_uniffi.dylib"
if [[ ! -s "$DYLIB_PATH" ]]; then
  echo "ERROR: expected dylib missing: $DYLIB_PATH" >&2
  exit 1
fi

mkdir -p "$OUT_DIR/swift"
cp "$DYLIB_PATH" "$OUT_DIR/liblody_mobile_uniffi.dylib"

BINDGEN_BIN="$TARGET_DIR/debug/uniffi-bindgen"
if [[ ! -x "$BINDGEN_BIN" || "$CLI_RS_DIR/Cargo.lock" -nt "$BINDGEN_BIN" ]]; then
  echo "==> Building uniffi-bindgen helper binary..."
  cargo build --locked -p lody-mobile-uniffi --features bindgen-cli --bin uniffi-bindgen
fi

STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lody-dev-host-bindings.XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT

"$BINDGEN_BIN" generate \
  --library "$DYLIB_PATH" \
  --language swift \
  --out-dir "$STAGE_DIR" \
  --no-format

STAGE_SWIFT="$STAGE_DIR/lody_mobile_uniffi.swift"
STAGE_HEADER="$STAGE_DIR/lody_mobile_uniffiFFI.h"
STAGE_MODULEMAP="$STAGE_DIR/lody_mobile_uniffiFFI.modulemap"

for f in "$STAGE_SWIFT" "$STAGE_HEADER" "$STAGE_MODULEMAP"; do
  if [[ ! -s "$f" ]]; then
    echo "ERROR: expected generated binding file missing or empty: $f" >&2
    exit 1
  fi
done

compute_bindings_sha256() {
  local swift_f="$1"
  local header_f="$2"
  local map_f="$3"
  {
    shasum -a 256 "$swift_f" | awk '{print $1}'
    shasum -a 256 "$header_f" | awk '{print $1}'
    shasum -a 256 "$map_f" | awk '{print $1}'
  } | shasum -a 256 | awk '{print $1}'
}

NEW_HASH="$(compute_bindings_sha256 "$STAGE_SWIFT" "$STAGE_HEADER" "$STAGE_MODULEMAP")"
DEST_SWIFT="$OUT_DIR/swift/lody_mobile_uniffi.swift"
DEST_HEADER="$OUT_DIR/swift/lody_mobile_uniffiFFI.h"
DEST_MODULEMAP="$OUT_DIR/swift/module.modulemap"
STAMP_FILE="$OUT_DIR/.ffi-bindings.sha256"

PREV_HASH=""
if [[ -f "$STAMP_FILE" ]]; then
  PREV_HASH="$(tr -d '[:space:]' <"$STAMP_FILE")"
fi

DEST_PRESENT=0
if [[ -s "$DEST_SWIFT" && -s "$DEST_HEADER" && -s "$DEST_MODULEMAP" ]]; then
  ACTUAL_DEST_HASH="$(compute_bindings_sha256 "$DEST_SWIFT" "$DEST_HEADER" "$DEST_MODULEMAP")"
  if [[ "$ACTUAL_DEST_HASH" == "$NEW_HASH" ]]; then
    DEST_PRESENT=1
  fi
fi

if [[ "$FORCE_BINDINGS" -eq 0 && "$NEW_HASH" == "$PREV_HASH" && "$DEST_PRESENT" -eq 1 ]]; then
  echo "==> FFI signature unchanged (sha256=$NEW_HASH); skipping Swift binding regeneration."
else
  cp "$STAGE_SWIFT" "$DEST_SWIFT"
  cp "$STAGE_HEADER" "$DEST_HEADER"
  cp "$STAGE_MODULEMAP" "$DEST_MODULEMAP"
  printf '%s\n' "$NEW_HASH" >"$STAMP_FILE"
  echo "==> Updated Swift bindings in $OUT_DIR/swift (sha256=$NEW_HASH)."

  if [[ "$SKIP_SMOKE" -eq 0 ]] && command -v swiftc >/dev/null 2>&1; then
    echo "==> Typechecking updated Swift bindings..."
    swiftc -typecheck \
      -I "$OUT_DIR/swift" \
      -Xcc -fmodule-map-file="$DEST_MODULEMAP" \
      "$DEST_SWIFT"
  fi
fi

echo "==> Host dylib ready: $OUT_DIR/liblody_mobile_uniffi.dylib"
