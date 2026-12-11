#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLI_RS_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

OUT_DIR=""
KEEP_OUT_DIR=0
TARGET=""
LIBRARY_PATH=""
LANGUAGE="all"
RELEASE_MODE=0
LOCKED_MODE=0
SKIP_SMOKE=0
KOTLIN_CONFIG="$SCRIPT_DIR/uniffi-android.toml"

usage() {
  cat <<'EOF'
Usage: generate-bindings.sh [options]

Options:
  --out-dir <dir>         Output directory for generated Swift and Kotlin bindings
  --keep-out-dir          Keep generated temporary output directory
  --target <rust-triple>  Target triple passed to cargo build
  --library <path>        Use an existing compiled library instead of building
  --language <lang>       Bindings language: all (default), swift, or kotlin
  --release               Build lody-mobile-uniffi in --release profile
  --locked                Pass --locked to cargo commands
  --kotlin-config <path>  Optional UniFFI TOML config for Kotlin bindings
  --skip-smoke            Skip host .dylib Swift runtime smoke test
  -h, --help              Show this help message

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
    --library)
      LIBRARY_PATH="$2"
      shift 2
      ;;
    --language)
      LANGUAGE="$2"
      shift 2
      ;;
    --release)
      RELEASE_MODE=1
      shift
      ;;
    --locked)
      LOCKED_MODE=1
      shift
      ;;
    --kotlin-config)
      KOTLIN_CONFIG="$2"
      shift 2
      ;;
    --skip-smoke)
      SKIP_SMOKE=1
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

case "$LANGUAGE" in
  all|swift|kotlin) ;;
  *)
    echo "ERROR: unsupported --language '$LANGUAGE' (expected all, swift, or kotlin)" >&2
    exit 2
    ;;
esac

resolve_abs_path() {
  local target="$1"
  local dir
  dir="$(cd "$(dirname "$target")" && pwd)"
  echo "$dir/$(basename "$target")"
}

if [[ -z "$OUT_DIR" ]]; then
  OUT_DIR="$(mktemp -d)"
else
  mkdir -p "$OUT_DIR"
  OUT_DIR="$(cd "$OUT_DIR" && pwd)"
fi

if [[ -n "$LIBRARY_PATH" ]]; then
  if [[ ! -f "$LIBRARY_PATH" ]]; then
    echo "ERROR: provided --library does not exist: $LIBRARY_PATH" >&2
    exit 1
  fi
  LIBRARY_PATH="$(resolve_abs_path "$LIBRARY_PATH")"
fi

if [[ -n "$KOTLIN_CONFIG" && -f "$KOTLIN_CONFIG" ]]; then
  KOTLIN_CONFIG="$(resolve_abs_path "$KOTLIN_CONFIG")"
fi

cleanup() {
  if [[ "$KEEP_OUT_DIR" -eq 0 && -d "$OUT_DIR" ]]; then
    rm -rf "$OUT_DIR"
  fi
}
trap cleanup EXIT

SWIFT_DIR="$OUT_DIR/swift"
KOTLIN_DIR="$OUT_DIR/kotlin"
if [[ "$LANGUAGE" == "all" || "$LANGUAGE" == "swift" ]]; then
  mkdir -p "$SWIFT_DIR"
fi
if [[ "$LANGUAGE" == "all" || "$LANGUAGE" == "kotlin" ]]; then
  mkdir -p "$KOTLIN_DIR"
fi

cd "$CLI_RS_DIR"

CARGO_LOCKED_ARGS=()
if [[ "$LOCKED_MODE" -eq 1 ]]; then
  CARGO_LOCKED_ARGS+=(--locked)
fi

LIB_PATH="$LIBRARY_PATH"
LIB_DIR=""
if [[ -z "$LIB_PATH" ]]; then
  BUILD_ARGS=(-p lody-mobile-uniffi)
  if [[ "$LOCKED_MODE" -eq 1 ]]; then
    BUILD_ARGS+=(--locked)
  fi
  PROFILE_SUBDIR="debug"
  if [[ "$RELEASE_MODE" -eq 1 ]]; then
    BUILD_ARGS+=(--release)
    PROFILE_SUBDIR="release"
  fi
  LIB_DIR="target/$PROFILE_SUBDIR"
  if [[ -n "$TARGET" ]]; then
    BUILD_ARGS+=(--target "$TARGET")
    LIB_DIR="target/$TARGET/$PROFILE_SUBDIR"
  fi

  echo "==> Building lody-mobile-uniffi (${TARGET:-host}, $PROFILE_SUBDIR)..."
  cargo build "${BUILD_ARGS[@]}"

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
else
  if [[ ! -f "$LIB_PATH" ]]; then
    echo "ERROR: provided --library does not exist: $LIB_PATH" >&2
    exit 1
  fi
  LIB_DIR="$(cd "$(dirname "$LIB_PATH")" && pwd)"
fi

if [[ -z "$LIB_PATH" ]]; then
  echo "ERROR: could not find built lody_mobile_uniffi library in $LIB_DIR" >&2
  exit 1
fi

if [[ "$LANGUAGE" == "all" || "$LANGUAGE" == "swift" ]]; then
  echo "==> Generating Swift bindings into $SWIFT_DIR..."
  cargo run ${CARGO_LOCKED_ARGS[@]+"${CARGO_LOCKED_ARGS[@]}"} -p lody-mobile-uniffi --features bindgen-cli --bin uniffi-bindgen -- \
    generate \
    --library "$LIB_PATH" \
    --language swift \
    --out-dir "$SWIFT_DIR" \
    --no-format
fi

if [[ "$LANGUAGE" == "all" || "$LANGUAGE" == "kotlin" ]]; then
  echo "==> Generating Kotlin bindings into $KOTLIN_DIR..."
  KOTLIN_CONFIG_ARGS=()
  if [[ -n "$KOTLIN_CONFIG" && -f "$KOTLIN_CONFIG" ]]; then
    KOTLIN_CONFIG_ARGS+=(--config "$KOTLIN_CONFIG")
  fi
  cargo run ${CARGO_LOCKED_ARGS[@]+"${CARGO_LOCKED_ARGS[@]}"} -p lody-mobile-uniffi --features bindgen-cli --bin uniffi-bindgen -- \
    generate \
    --library "$LIB_PATH" \
    --language kotlin \
    ${KOTLIN_CONFIG_ARGS[@]+"${KOTLIN_CONFIG_ARGS[@]}"} \
    --out-dir "$KOTLIN_DIR" \
    --no-format
fi

SWIFT_FILE="$SWIFT_DIR/lody_mobile_uniffi.swift"
HEADER_FILE="$SWIFT_DIR/lody_mobile_uniffiFFI.h"
MODULEMAP_FILE="$SWIFT_DIR/lody_mobile_uniffiFFI.modulemap"
KOTLIN_FILE="$KOTLIN_DIR/uniffi/lody_mobile_uniffi/lody_mobile_uniffi.kt"

if [[ "$LANGUAGE" == "all" || "$LANGUAGE" == "swift" ]]; then
  for f in "$SWIFT_FILE" "$HEADER_FILE" "$MODULEMAP_FILE"; do
    if [[ ! -s "$f" ]]; then
      echo "ERROR: expected non-empty binding artifact missing: $f" >&2
      exit 1
    fi
  done
fi

if [[ "$LANGUAGE" == "all" || "$LANGUAGE" == "kotlin" ]]; then
  if [[ ! -s "$KOTLIN_FILE" ]]; then
    echo "ERROR: expected non-empty binding artifact missing: $KOTLIN_FILE" >&2
    exit 1
  fi
fi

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
  if [[ "$LANGUAGE" == "all" || "$LANGUAGE" == "swift" ]]; then
    if ! grep -q "$sym" "$SWIFT_FILE"; then
      echo "ERROR: missing symbol '$sym' in $SWIFT_FILE" >&2
      exit 1
    fi
  fi
  if [[ "$LANGUAGE" == "all" || "$LANGUAGE" == "kotlin" ]]; then
    if ! grep -q "$sym" "$KOTLIN_FILE"; then
      echo "ERROR: missing symbol '$sym' in $KOTLIN_FILE" >&2
      exit 1
    fi
  fi
done

if [[ "$LANGUAGE" == "all" || "$LANGUAGE" == "swift" ]]; then
  if ! grep -q "MobileClientError" "$SWIFT_FILE"; then
    echo "ERROR: missing MobileClientError in $SWIFT_FILE" >&2
    exit 1
  fi
fi
if [[ "$LANGUAGE" == "all" || "$LANGUAGE" == "kotlin" ]]; then
  if ! grep -q "MobileClientException" "$KOTLIN_FILE"; then
    echo "ERROR: missing MobileClientException in $KOTLIN_FILE" >&2
    exit 1
  fi
fi

echo "==> Verified generated bindings contain all required decision-2A symbols ($LANGUAGE)."

if [[ "$LANGUAGE" == "all" || "$LANGUAGE" == "swift" ]]; then
  if command -v swiftc >/dev/null 2>&1; then
    echo "==> Running swiftc -typecheck on generated Swift bindings..."
    swiftc -typecheck \
      -I "$SWIFT_DIR" \
      -Xcc -fmodule-map-file="$MODULEMAP_FILE" \
      "$SWIFT_FILE"

    if [[ "$SKIP_SMOKE" -eq 0 && -z "$TARGET" && "$LIB_PATH" == *.dylib ]]; then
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

func expectUpstreamUnavailable(_ op: () throws -> Void, label: String) {
    do {
        try op()
        fatalError("expected upstream_unavailable for \(label), but call succeeded")
    } catch let err as MobileClientError {
        switch err {
        case let .Failed(code, _):
            precondition(
                code == "upstream_unavailable",
                "expected upstream_unavailable for \(label), got \(code)"
            )
        }
    } catch {
        fatalError("unexpected error type for \(label): \(error)")
    }
}

@main
struct SmokeRunner {
    static func main() throws {
        // 1. Bare V1 createMobileLodyClient without host bridges / storage must fail closed.
        let bareListener = SmokeListener()
        let bareClient = try createMobileLodyClient(
            config: MobileClientConfig(serverId: "", baseDataDir: "/tmp/lody-mobile-smoke")
        )
        try bareClient.start(
            authBridge: SmokeAuth(),
            kekCustody: SmokeKek(),
            passkeyBridge: nil,
            eventListener: bareListener
        )
        expectUpstreamUnavailable(
            { try bareClient.verifyPlaintextWorkspace(workspaceId: "ws-smoke") },
            label: "verifyPlaintextWorkspace"
        )
        expectUpstreamUnavailable(
            {
                _ = try bareClient.executeJson(
                    commandJson: "{\"schemaVersion\":1,\"command\":{\"domain\":\"auth\",\"action\":\"current_token_status\",\"payload\":{}}}"
                )
            },
            label: "executeJson"
        )
        expectUpstreamUnavailable(
            {
                _ = try bareClient.openExternalDoc(
                    workspaceId: "ws-smoke",
                    docId: "today-u1-2026-12-11"
                )
            },
            label: "openExternalDoc"
        )
        expectUpstreamUnavailable(
            { try bareClient.suspend(drainTimeoutMs: 100) },
            label: "suspend"
        )
        expectUpstreamUnavailable(
            { try bareClient.trimMemory() },
            label: "trimMemory"
        )
        try bareClient.stop()

        // 2. Real production factory openMobileLodyClientProduction exercises full SQLite + RepoEngine FFI flow.
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("lody-mobile-smoke-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let listener = SmokeListener()
        let client = try openMobileLodyClientProduction(
            config: MobileProductionConfig(
                serverId: "",
                baseDataDir: tempDir.path,
                initialWorkspaceId: "ws-smoke",
                readOnlyOffline: false,
                instanceId: "inst-swift-smoke",
                controlApiUrl: "https://api.lody.ai/api",
                authIssuerUrl: "https://lody.ai",
                streamsSyncUrl: nil,
                userId: "u-swift-smoke"
            )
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
            updateBytes: doc.snapshotBytes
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
        precondition(
            listener.seqs.count == 4
                && zip(listener.seqs, listener.seqs.dropFirst()).allSatisfy(<),
            "expected 4 strictly increasing seqs, got \(listener.seqs)"
        )
        print("Swift FFI smoke test passed (seqs=\(listener.seqs))")
    }
}
EOF
      echo "==> Compiling and executing Swift FFI runtime smoke test..."
      swiftc -parse-as-library \
        -I "$SWIFT_DIR" \
        -Xcc -fmodule-map-file="$MODULEMAP_FILE" \
        -L "$LIB_DIR" \
        -llody_mobile_uniffi \
        -Xlinker -rpath -Xlinker "$LIB_DIR" \
        "$SWIFT_FILE" \
        "$SMOKE_SRC" \
        -o "$SMOKE_BIN"
      "$SMOKE_BIN"
    fi
  else
    echo "==> swiftc not found; skipping Swift syntax/runtime check."
  fi
fi

if [[ "$KEEP_OUT_DIR" -eq 1 ]]; then
  echo "==> Generated bindings retained at: $OUT_DIR"
fi
