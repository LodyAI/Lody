#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLI_RS_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
REPO_ROOT="$(cd "$CLI_RS_DIR/../.." && pwd)"

usage() {
  cat <<'EOF'
Usage: package-mobile-uniffi.sh <subcommand> [options]

Subcommands:
  ios       Build staticlib-only lody_mobile_uniffiFFI.xcframework + Swift bindings + dSYM archive
  android   Build NDK .so libraries + Kotlin bindings + unstripped symbols archive
  manifest  Generate immutable manifest.json from staged iOS/Android archives
  verify    Verify manifest.json SHA-256 checksums, cliRsTreeHash, and archive layouts

Run 'package-mobile-uniffi.sh <subcommand> --help' for subcommand options.
EOF
}

require_cmd() {
  local cmd="$1"
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "ERROR: Required command '$cmd' not found on PATH." >&2
    exit 1
  }
}

resolve_default_tag() {
  local short_sha
  short_sha="$(git -C "$REPO_ROOT" rev-parse --short=12 HEAD)"
  echo "mobile-uniffi-${short_sha}"
}

validate_tag() {
  local tag="$1"
  if [[ ! "$tag" =~ ^mobile-uniffi-[A-Za-z0-9._-]+$ ]]; then
    echo "ERROR: Invalid mobile-uniffi tag '$tag' (expected ^mobile-uniffi-[A-Za-z0-9._-]+$)." >&2
    exit 2
  fi
}

find_android_llvm_strip() {
  if command -v llvm-strip >/dev/null 2>&1; then
    command -v llvm-strip
    return 0
  fi

  local ndk_candidates=()
  if [[ -n "${ANDROID_NDK_HOME:-}" ]]; then
    ndk_candidates+=("$ANDROID_NDK_HOME")
  fi
  if [[ -n "${ANDROID_NDK_ROOT:-}" ]]; then
    ndk_candidates+=("$ANDROID_NDK_ROOT")
  fi
  if [[ -n "${ANDROID_NDK_LATEST_HOME:-}" ]]; then
    ndk_candidates+=("$ANDROID_NDK_LATEST_HOME")
  fi
  if [[ -n "${ANDROID_HOME:-}" && -d "${ANDROID_HOME}/ndk" ]]; then
    while IFS= read -r dir; do
      ndk_candidates+=("$dir")
    done < <(find "${ANDROID_HOME}/ndk" -mindepth 1 -maxdepth 1 -type d | sort -r)
  fi

  local ndk_dir
  for ndk_dir in "${ndk_candidates[@]}"; do
    [[ -d "$ndk_dir" ]] || continue
    local direct_hit
    for direct_hit in "$ndk_dir"/toolchains/llvm/prebuilt/*/bin/llvm-strip; do
      if [[ -x "$direct_hit" ]]; then
        echo "$direct_hit"
        return 0
      fi
    done
    local hit=""
    hit="$(find "$ndk_dir/toolchains/llvm/prebuilt" \( -type f -o -type l \) -name llvm-strip 2>/dev/null | head -n 1 || true)"
    if [[ -n "$hit" && -x "$hit" ]]; then
      echo "$hit"
      return 0
    fi
  done

  return 1
}

cmd_ios() {
  local tag=""
  local out_dir="$CLI_RS_DIR/dist/mobile-uniffi"
  local deployment_target="${IPHONEOS_DEPLOYMENT_TARGET:-16.4}"
  local skip_build=0
  local sim_only=0
  local profile="release"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --tag)
        tag="$2"
        shift 2
        ;;
      --out-dir)
        out_dir="$2"
        shift 2
        ;;
      --deployment-target)
        deployment_target="$2"
        shift 2
        ;;
      --sim-only)
        sim_only=1
        shift
        ;;
      --profile)
        profile="$2"
        shift 2
        ;;
      --skip-build)
        skip_build=1
        shift
        ;;
      -h|--help)
        cat <<'EOF'
Usage: package-mobile-uniffi.sh ios [--tag <tag>] [--out-dir <dir>] [--deployment-target <ver>] [--sim-only] [--profile <release|dev-sim|dev>] [--skip-build]
EOF
        return 0
        ;;
      *)
        echo "Unknown option for ios: $1" >&2
        exit 2
        ;;
    esac
  done

  local cargo_profile_args=()
  local profile_subdir=""
  case "$profile" in
    release)
      cargo_profile_args=(--release)
      profile_subdir="release"
      ;;
    dev)
      profile_subdir="debug"
      ;;
    dev-sim)
      cargo_profile_args=(--profile dev-sim)
      profile_subdir="dev-sim"
      ;;
    *)
      echo "ERROR: Unsupported --profile '$profile' (expected release, dev-sim, or dev)." >&2
      exit 2
      ;;
  esac

  if [[ -z "$tag" ]]; then
    tag="$(resolve_default_tag)"
  fi
  validate_tag "$tag"

  if [[ -z "${RUSTC_WRAPPER:-}" ]] && command -v sccache >/dev/null 2>&1; then
    export RUSTC_WRAPPER="sccache"
    echo "==> Using RUSTC_WRAPPER=$RUSTC_WRAPPER"
  fi

  for cmd in cargo rustup lipo xcodebuild dsymutil strip tar plutil; do
    require_cmd "$cmd"
  done

  mkdir -p "$out_dir"
  out_dir="$(cd "$out_dir" && pwd)"

  local ios_targets=()
  if [[ "$sim_only" -eq 1 ]]; then
    ios_targets=("aarch64-apple-ios-sim")
  else
    ios_targets=(
      "aarch64-apple-ios"
      "aarch64-apple-ios-sim"
      "x86_64-apple-ios"
    )
  fi

  cd "$CLI_RS_DIR"
  export IPHONEOS_DEPLOYMENT_TARGET="$deployment_target"

  if [[ "$skip_build" -eq 0 ]]; then
    local installed_targets
    installed_targets="$(rustup target list --installed)"
    for target in "${ios_targets[@]}"; do
      if ! grep -qx "$target" <<<"$installed_targets"; then
        echo "ERROR: Rust target '$target' is not installed. Run: rustup target add $target" >&2
        exit 1
      fi
    done
    for target in "${ios_targets[@]}"; do
      echo "==> Building lody-mobile-uniffi (--profile $profile, $target, iOS $deployment_target)..."
      cargo build --locked ${cargo_profile_args[@]+"${cargo_profile_args[@]}"} -p lody-mobile-uniffi --target "$target"
    done
  fi

  local target_dir="${CARGO_TARGET_DIR:-$CLI_RS_DIR/target}"
  local dev_a="$target_dir/aarch64-apple-ios/$profile_subdir/liblody_mobile_uniffi.a"
  local sim_arm_a="$target_dir/aarch64-apple-ios-sim/$profile_subdir/liblody_mobile_uniffi.a"
  local sim_x64_a="$target_dir/x86_64-apple-ios/$profile_subdir/liblody_mobile_uniffi.a"
  local dev_dylib="$target_dir/aarch64-apple-ios/$profile_subdir/liblody_mobile_uniffi.dylib"
  local sim_arm_dylib="$target_dir/aarch64-apple-ios-sim/$profile_subdir/liblody_mobile_uniffi.dylib"
  local sim_x64_dylib="$target_dir/x86_64-apple-ios/$profile_subdir/liblody_mobile_uniffi.dylib"

  local required_artifacts=()
  if [[ "$sim_only" -eq 1 ]]; then
    required_artifacts=("$sim_arm_a" "$sim_arm_dylib")
  else
    required_artifacts=("$dev_a" "$sim_arm_a" "$sim_x64_a" "$dev_dylib" "$sim_arm_dylib" "$sim_x64_dylib")
  fi
  for artifact in "${required_artifacts[@]}"; do
    if [[ ! -s "$artifact" ]]; then
      echo "ERROR: Expected iOS $profile build output missing: $artifact" >&2
      exit 1
    fi
  done

  local work_dir
  work_dir="$(mktemp -d "${TMPDIR:-/tmp}/lody-mobile-uniffi-ios.XXXXXX")"
  trap "rm -rf '$work_dir'" RETURN

  local bindgen_lib="$dev_a"
  if [[ "$sim_only" -eq 1 ]]; then
    bindgen_lib="$sim_arm_dylib"
  fi
  local bindings_dir="$work_dir/bindings"
  "$SCRIPT_DIR/generate-bindings.sh" \
    --library "$bindgen_lib" \
    --language swift \
    --locked \
    --skip-smoke \
    --out-dir "$bindings_dir"

  local swift_file="$bindings_dir/swift/lody_mobile_uniffi.swift"
  local header_file="$bindings_dir/swift/lody_mobile_uniffiFFI.h"
  local modulemap_file="$bindings_dir/swift/lody_mobile_uniffiFFI.modulemap"

  mkdir -p \
    "$work_dir/sim" \
    "$work_dir/headers" \
    "$work_dir/ios-pkg"

  cp "$header_file" "$work_dir/headers/lody_mobile_uniffiFFI.h"
  cp "$modulemap_file" "$work_dir/headers/module.modulemap"

  local dsym_slices=()
  if [[ "$sim_only" -eq 1 ]]; then
    echo "==> Generating simulator-only iOS dSYM bundle (--sim-only)..."
    mkdir -p "$work_dir/dsym/ios-arm64-simulator"
    dsymutil "$sim_arm_dylib" \
      -o "$work_dir/dsym/ios-arm64-simulator/liblody_mobile_uniffi.dylib.dSYM"
    dsym_slices=("ios-arm64-simulator")

    if [[ "$profile" == "release" ]]; then
      echo "==> Stripping debug symbols for simulator staticlib (--sim-only release)..."
      strip -S -o "$work_dir/sim/liblody_mobile_uniffi.a" "$sim_arm_a"
    else
      # Xcode 27.2+ rejects s2n assembly objects inside dev-sim staticlibs after `strip -S`.
      echo "==> Preserving simulator staticlib symbols for --profile $profile (--sim-only)..."
      cp "$sim_arm_a" "$work_dir/sim/liblody_mobile_uniffi.a"
    fi
    lipo "$work_dir/sim/liblody_mobile_uniffi.a" -verify_arch arm64

    echo "==> Creating simulator-only staticlib lody_mobile_uniffiFFI.xcframework..."
    xcodebuild -create-xcframework \
      -library "$work_dir/sim/liblody_mobile_uniffi.a" \
      -headers "$work_dir/headers" \
      -output "$work_dir/ios-pkg/lody_mobile_uniffiFFI.xcframework" >/dev/null
  else
    mkdir -p \
      "$work_dir/dsym/ios-arm64" \
      "$work_dir/dsym/ios-arm64_x86_64-simulator" \
      "$work_dir/device"

    echo "==> Generating standalone iOS dSYM bundles..."
    mkdir -p "$work_dir/sim_dylib"
    dsymutil "$dev_dylib" -o "$work_dir/dsym/ios-arm64/liblody_mobile_uniffi.dylib.dSYM"
    lipo -create "$sim_arm_dylib" "$sim_x64_dylib" -output "$work_dir/sim_dylib/liblody_mobile_uniffi.dylib"
    dsymutil "$work_dir/sim_dylib/liblody_mobile_uniffi.dylib" \
      -o "$work_dir/dsym/ios-arm64_x86_64-simulator/liblody_mobile_uniffi.dylib.dSYM"
    rm -rf "$work_dir/sim_dylib"
    dsym_slices=("ios-arm64" "ios-arm64_x86_64-simulator")

    echo "==> Stripping debug symbols and creating universal simulator staticlib..."
    strip -S -o "$work_dir/device/liblody_mobile_uniffi.a" "$dev_a"
    strip -S -o "$work_dir/sim_arm64.a" "$sim_arm_a"
    strip -S -o "$work_dir/sim_x86_64.a" "$sim_x64_a"
    lipo -create "$work_dir/sim_arm64.a" "$work_dir/sim_x86_64.a" \
      -output "$work_dir/sim/liblody_mobile_uniffi.a"
    rm -f "$work_dir/sim_arm64.a" "$work_dir/sim_x86_64.a"

    lipo "$work_dir/device/liblody_mobile_uniffi.a" -verify_arch arm64
    lipo "$work_dir/sim/liblody_mobile_uniffi.a" -verify_arch arm64
    lipo "$work_dir/sim/liblody_mobile_uniffi.a" -verify_arch x86_64

    echo "==> Creating staticlib-only lody_mobile_uniffiFFI.xcframework..."
    xcodebuild -create-xcframework \
      -library "$work_dir/device/liblody_mobile_uniffi.a" \
      -headers "$work_dir/headers" \
      -library "$work_dir/sim/liblody_mobile_uniffi.a" \
      -headers "$work_dir/headers" \
      -output "$work_dir/ios-pkg/lody_mobile_uniffiFFI.xcframework" >/dev/null
  fi

  local xcframework_plist="$work_dir/ios-pkg/lody_mobile_uniffiFFI.xcframework/Info.plist"
  if ! grep -q "liblody_mobile_uniffi.a" "$xcframework_plist"; then
    echo "ERROR: XCFramework Info.plist does not reference liblody_mobile_uniffi.a" >&2
    exit 1
  fi
  if find "$work_dir/ios-pkg/lody_mobile_uniffiFFI.xcframework" \( -name "*.dSYM" -o -name "*.dylib" -o -name "*.framework" \) | grep -q .; then
    echo "ERROR: XCFramework contains unexpected non-staticlib or debug artifacts." >&2
    exit 1
  fi

  cp "$swift_file" "$work_dir/ios-pkg/lody_mobile_uniffi.swift"

  mkdir -p "$out_dir"
  local ios_archive="$out_dir/lody-mobile-uniffi-ios-${tag}.tar.gz"
  local dsym_archive="$out_dir/lody-mobile-uniffi-ios-dsym-${tag}.tar.gz"

  COPYFILE_DISABLE=1 tar -C "$work_dir/ios-pkg" -czf "$ios_archive" \
    lody_mobile_uniffiFFI.xcframework \
    lody_mobile_uniffi.swift
  COPYFILE_DISABLE=1 tar -C "$work_dir/dsym" -czf "$dsym_archive" \
    "${dsym_slices[@]}"

  echo "==> Packaged $ios_archive"
  echo "==> Packaged $dsym_archive"
}

cmd_android() {
  local tag=""
  local out_dir="$CLI_RS_DIR/dist/mobile-uniffi"
  local min_sdk="${ANDROID_API:-26}"
  local skip_build=0

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --tag)
        tag="$2"
        shift 2
        ;;
      --out-dir)
        out_dir="$2"
        shift 2
        ;;
      --min-sdk)
        min_sdk="$2"
        shift 2
        ;;
      --skip-build)
        skip_build=1
        shift
        ;;
      -h|--help)
        cat <<'EOF'
Usage: package-mobile-uniffi.sh android [--tag <tag>] [--out-dir <dir>] [--min-sdk <api>] [--skip-build]
EOF
        return 0
        ;;
      *)
        echo "Unknown option for android: $1" >&2
        exit 2
        ;;
    esac
  done

  if [[ -z "$tag" ]]; then
    tag="$(resolve_default_tag)"
  fi
  validate_tag "$tag"

  for cmd in cargo rustup tar; do
    require_cmd "$cmd"
  done

  local llvm_strip_bin=""
  llvm_strip_bin="$(find_android_llvm_strip || true)"
  if [[ -z "$llvm_strip_bin" ]]; then
    echo "ERROR: Could not locate Android NDK llvm-strip (check ANDROID_NDK_HOME / ANDROID_NDK_ROOT / PATH)." >&2
    exit 1
  fi

  local abis=("arm64-v8a" "armeabi-v7a" "x86_64")
  local rust_targets=(
    "aarch64-linux-android"
    "armv7-linux-androideabi"
    "x86_64-linux-android"
  )

  local work_dir
  work_dir="$(mktemp -d "${TMPDIR:-/tmp}/lody-mobile-uniffi-android.XXXXXX")"
  trap "rm -rf '$work_dir'" RETURN

  local unstripped_dir="$work_dir/unstripped"
  local android_pkg_dir="$work_dir/android-pkg"
  mkdir -p "$unstripped_dir/jniLibs" "$android_pkg_dir/jniLibs" "$out_dir"
  out_dir="$(cd "$out_dir" && pwd)"

  cd "$CLI_RS_DIR"

  if [[ "$skip_build" -eq 0 ]]; then
    if ! cargo ndk --version >/dev/null 2>&1; then
      echo "ERROR: cargo-ndk is required to build Android .so targets." >&2
      exit 1
    fi
    local installed_targets
    installed_targets="$(rustup target list --installed)"
    for target in "${rust_targets[@]}"; do
      if ! grep -qx "$target" <<<"$installed_targets"; then
        echo "ERROR: Rust target '$target' is not installed. Run: rustup target add $target" >&2
        exit 1
      fi
    done

    echo "==> Building lody-mobile-uniffi Android libraries (--release, minSdk=$min_sdk)..."
    cargo ndk \
      -t arm64-v8a \
      -t armeabi-v7a \
      -t x86_64 \
      --platform "$min_sdk" \
      -o "$unstripped_dir/jniLibs" \
      build --locked --release --package lody-mobile-uniffi
  else
    local target_dir="${CARGO_TARGET_DIR:-$CLI_RS_DIR/target}"
    local abi_map=(
      "arm64-v8a:aarch64-linux-android"
      "armeabi-v7a:armv7-linux-androideabi"
      "x86_64:x86_64-linux-android"
    )
    for entry in "${abi_map[@]}"; do
      local abi="${entry%%:*}"
      local triple="${entry#*:}"
      mkdir -p "$unstripped_dir/jniLibs/$abi"
      cp "$target_dir/$triple/release/liblody_mobile_uniffi.so" \
        "$unstripped_dir/jniLibs/$abi/liblody_mobile_uniffi.so"
    done
  fi

  for abi in "${abis[@]}"; do
    local so_path="$unstripped_dir/jniLibs/$abi/liblody_mobile_uniffi.so"
    if [[ ! -s "$so_path" ]]; then
      echo "ERROR: Expected Android unstripped .so missing: $so_path" >&2
      exit 1
    fi
  done

  local symbols_archive="$out_dir/lody-mobile-uniffi-android-symbols-${tag}.tar.gz"
  echo "==> Archiving unstripped Android symbols to $symbols_archive..."
  tar -C "$unstripped_dir" -czf "$symbols_archive" jniLibs

  local bindings_dir="$work_dir/bindings"
  "$SCRIPT_DIR/generate-bindings.sh" \
    --library "$unstripped_dir/jniLibs/arm64-v8a/liblody_mobile_uniffi.so" \
    --language kotlin \
    --locked \
    --kotlin-config "$SCRIPT_DIR/uniffi-android.toml" \
    --out-dir "$bindings_dir"

  echo "==> Stripping Android .so libraries with $llvm_strip_bin..."
  for abi in "${abis[@]}"; do
    mkdir -p "$android_pkg_dir/jniLibs/$abi"
    cp "$unstripped_dir/jniLibs/$abi/liblody_mobile_uniffi.so" \
      "$android_pkg_dir/jniLibs/$abi/liblody_mobile_uniffi.so"
    "$llvm_strip_bin" --strip-unneeded "$android_pkg_dir/jniLibs/$abi/liblody_mobile_uniffi.so"
  done

  mkdir -p "$android_pkg_dir/uniffi/lody_mobile_uniffi"
  cp "$bindings_dir/kotlin/uniffi/lody_mobile_uniffi/lody_mobile_uniffi.kt" \
    "$android_pkg_dir/uniffi/lody_mobile_uniffi/lody_mobile_uniffi.kt"

  local android_archive="$out_dir/lody-mobile-uniffi-android-${tag}.tar.gz"
  tar -C "$android_pkg_dir" -czf "$android_archive" \
    jniLibs \
    uniffi

  echo "==> Packaged $android_archive"
  echo "==> Packaged $symbols_archive"
}

if [[ $# -eq 0 ]]; then
  usage >&2
  exit 2
fi

SUBCOMMAND="$1"
shift

case "$SUBCOMMAND" in
  ios)
    cmd_ios "$@"
    ;;
  android)
    cmd_android "$@"
    ;;
  manifest)
    exec node "$SCRIPT_DIR/manifest.mjs" generate "$@"
    ;;
  verify)
    exec node "$SCRIPT_DIR/manifest.mjs" verify "$@"
    ;;
  -h|--help)
    usage
    ;;
  *)
    echo "ERROR: Unknown subcommand '$SUBCOMMAND'" >&2
    usage >&2
    exit 2
    ;;
esac
