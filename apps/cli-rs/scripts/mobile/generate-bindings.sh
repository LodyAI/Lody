#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLI_RS_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

OUT_DIR=""
KEEP_OUT_DIR=0
TARGET=""

usage() {
  cat <<'EOF'
Usage: generate-bindings.sh [--out-dir <dir>] [--keep-out-dir] [--target <rust-triple>]

Generates UniFFI 0.32.2 Swift and Kotlin bindings for lody-mobile-uniffi,
verifies generated files are non-empty and contain expected exported symbols,
and runs a Swift typecheck + FFI smoke test when swiftc is available.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out-dir)
      OUT_DIR="$2"
      KEEP_OUT_DIR=1
      shift 2
      ;;
    --keep-out-dir)
      KEEP_OUT_DIR=1
      shift
      ;;
    --target)
      TARGET="$2"
      shift 2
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

if [[ -z "$OUT_DIR" ]]; then
  OUT_DIR="$(mktemp -d)"
fi

cleanup() {
  if [[ "$KEEP_OUT_DIR" -eq 0 && -d "$OUT_DIR" ]]; then
    rm -rf "$OUT_DIR"
  fi
}
trap cleanup EXIT

SWIFT_DIR="$OUT_DIR/swift"
KOTLIN_DIR="$OUT_DIR/kotlin"
mkdir -p "$SWIFT_DIR" "$KOTLIN_DIR"

cd "$CLI_RS_DIR"

BUILD_ARGS=(-p lody-mobile-uniffi)
LIB_DIR="target/debug"
if [[ -n "$TARGET" ]]; then
  BUILD_ARGS+=(--target "$TARGET")
  LIB_DIR="target/$TARGET/debug"
fi

echo "==> Building lody-mobile-uniffi (${TARGET:-host})..."
cargo build "${BUILD_ARGS[@]}"

LIB_PATH=""
for candidate in \
  "$LIB_DIR/liblody_mobile_uniffi.dylib" \
  "$LIB_DIR/liblody_mobile_uniffi.so" \
  "$LIB_DIR/lody_mobile_uniffi.dll" \
  "$LIB_DIR/liblody_mobile_uniffi.a"; do
  if [[ -f "$candidate" ]]; then
    LIB_PATH="$candidate"
    break
  fi
done

if [[ -z "$LIB_PATH" ]]; then
  echo "ERROR: could not find built lody_mobile_uniffi library in $LIB_DIR" >&2
  exit 1
fi

echo "==> Generating Swift bindings into $SWIFT_DIR..."
cargo run -p lody-mobile-uniffi --features bindgen-cli --bin uniffi-bindgen -- \
  generate \
  --library "$LIB_PATH" \
  --language swift \
  --out-dir "$SWIFT_DIR" \
  --no-format

echo "==> Generating Kotlin bindings into $KOTLIN_DIR..."
cargo run -p lody-mobile-uniffi --features bindgen-cli --bin uniffi-bindgen -- \
  generate \
  --library "$LIB_PATH" \
  --language kotlin \
  --out-dir "$KOTLIN_DIR" \
  --no-format

SWIFT_FILE="$SWIFT_DIR/lody_mobile_uniffi.swift"
HEADER_FILE="$SWIFT_DIR/lody_mobile_uniffiFFI.h"
MODULEMAP_FILE="$SWIFT_DIR/lody_mobile_uniffiFFI.modulemap"
KOTLIN_FILE="$KOTLIN_DIR/uniffi/lody_mobile_uniffi/lody_mobile_uniffi.kt"

for f in "$SWIFT_FILE" "$HEADER_FILE" "$MODULEMAP_FILE" "$KOTLIN_FILE"; do
  if [[ ! -s "$f" ]]; then
    echo "ERROR: expected non-empty binding artifact missing: $f" >&2
    exit 1
  fi
done

REQUIRED_SYMBOLS=(
  "MobileLodyClient"
  "MobileClientConfig"
  "MobileClientStatus"
  "MobileE2eeState"
  "MobileCatalogEvent"
  "MobileSessionEvent"
  "MobileClientEvent"
  "MobileClientEventKind"
  "MobileOpenedDoc"
  "MobileExternalDocUpdate"
  "MobileAuthBridge"
  "MobileKekCustodyBridge"
  "MobilePasskeyBridge"
  "MobileEventListener"
  "createMobileLodyClient"
  "executeJson"
  "openExternalDoc"
  "applyExternalDocUpdate"
  "closeExternalDoc"
  "suspend"
  "resume"
  "trimMemory"
  "setActive"
)

for sym in "${REQUIRED_SYMBOLS[@]}"; do
  if ! grep -q "$sym" "$SWIFT_FILE"; then
    echo "ERROR: missing symbol '$sym' in $SWIFT_FILE" >&2
    exit 1
  fi
  if ! grep -q "$sym" "$KOTLIN_FILE"; then
    echo "ERROR: missing symbol '$sym' in $KOTLIN_FILE" >&2
    exit 1
  fi
done

if ! grep -q "MobileClientError" "$SWIFT_FILE"; then
  echo "ERROR: missing MobileClientError in $SWIFT_FILE" >&2
  exit 1
fi
if ! grep -q "MobileClientException" "$KOTLIN_FILE"; then
  echo "ERROR: missing MobileClientException in $KOTLIN_FILE" >&2
  exit 1
fi

echo "==> Verified Swift and Kotlin bindings contain all required decision-2A symbols."

if command -v swiftc >/dev/null 2>&1; then
  echo "==> Running swiftc -typecheck on generated Swift bindings..."
  swiftc -typecheck \
    -I "$SWIFT_DIR" \
    -Xcc -fmodule-map-file="$MODULEMAP_FILE" \
    "$SWIFT_FILE"

  if [[ -z "$TARGET" && "$LIB_PATH" == *.dylib ]]; then
    SMOKE_SRC="$OUT_DIR/smoke.swift"
    SMOKE_BIN="$OUT_DIR/smoke_bin"
    cat <<'EOF' > "$SMOKE_SRC"
import Foundation

final class SmokeAuth: MobileAuthBridge, @unchecked Sendable {
    func currentAuthToken(serverId: String) throws -> String? { "smoke-tok" }
}
final class SmokeKek: MobileKekCustodyBridge, @unchecked Sendable {
    func wrapKek(namespace: String, keyId: String, plaintextKek: Data) throws -> Data { plaintextKek }
    func unwrapKek(namespace: String, keyId: String, wrappedKek: Data) throws -> Data { wrappedKek }
    func deleteKek(namespace: String, keyId: String) throws {}
}
final class SmokeListener: MobileEventListener, @unchecked Sendable {
    var seqs: [UInt64] = []
    func onClientEvent(event: MobileClientEvent) { seqs.append(event.seq) }
    func onExternalDocUpdate(update: MobileExternalDocUpdate) {}
}

@main
struct SmokeRunner {
    static func main() throws {
        let listener = SmokeListener()
        let client = try createMobileLodyClient(
            config: MobileClientConfig(serverId: "", baseDataDir: "/tmp/lody-mobile-smoke")
        )
        try client.start(
            authBridge: SmokeAuth(),
            kekCustody: SmokeKek(),
            passkeyBridge: nil,
            eventListener: listener
        )
        try client.verifyPlaintextWorkspace(workspaceId: "ws-smoke")
        let doc = try client.openExternalDoc(
            workspaceId: "ws-smoke",
            docId: "today-u1-2026-12-11"
        )
        try client.applyExternalDocUpdate(
            handleId: doc.handleId,
            updateBytes: Data([0x00, 0xFF, 0x13, 0x37])
        )
        try client.closeExternalDoc(handleId: doc.handleId)
        let reply = try client.executeJson(
            commandJson: "{\"schemaVersion\":1,\"command\":{\"domain\":\"auth\",\"action\":\"current_token_status\",\"payload\":{}}}"
        )
        precondition(reply.contains("\"authenticated\":true"), "unexpected reply: \(reply)")
        try client.suspend(drainTimeoutMs: 100)
        try client.resume()
        try client.trimMemory()
        try client.stop()
        precondition(listener.seqs == [1, 2, 3, 4], "expected monotonic seqs [1, 2, 3, 4], got \(listener.seqs)")
        print("Swift FFI smoke test passed (seqs=\(listener.seqs))")
    }
}
EOF
    echo "==> Compiling and executing Swift FFI runtime smoke test..."
    swiftc -parse-as-library \
      -I "$SWIFT_DIR" \
      -Xcc -fmodule-map-file="$MODULEMAP_FILE" \
      -L "$CLI_RS_DIR/$LIB_DIR" \
      -llody_mobile_uniffi \
      -Xlinker -rpath -Xlinker "$CLI_RS_DIR/$LIB_DIR" \
      "$SWIFT_FILE" \
      "$SMOKE_SRC" \
      -o "$SMOKE_BIN"
    "$SMOKE_BIN"
  fi
else
  echo "==> swiftc not found; skipping Swift syntax/runtime check."
fi

if [[ "$KEEP_OUT_DIR" -eq 1 ]]; then
  echo "==> Generated bindings retained at: $OUT_DIR"
fi
