#!/usr/bin/env bash
# Build and run the isolated Next cloud E2E suite (desktop-next-cloud.spec.ts)
# against the offline loopback self-host fixture with temporary synthetic accounts.
#
# Usage:
#   bash apps/cli-rs/scripts/check-next-cloud.sh [playwright args...]
#
# Optional overrides (all binary/main paths must be absolute existing files):
#   CARGO_TARGET_DIR           Default: apps/cli-rs/target/next-cloud (reused across runs)
#   LODY_APP_SERVER_BIN        Reuse pre-built connected,desktop-next,dev-custody lody-app-server
#   LODY_RUST_CLI_BIN          Reuse pre-built connected,dev-custody lody (alias: LODY_PARITY_RUST_BIN)
#   LODY_SCRIPTED_ACP_BIN      Reuse pre-built lody-scripted-acp
#   LODY_STANDARD_CLOUD_MAIN   Reuse pre-built standard cloud Electron out/main/index.js
#   LODY_NEXT_CLOUD_MAIN       Reuse pre-built Next cloud Electron out/main/index.js
#   LODY_E2E_SELFHOST_URL      Loopback http:// URL only (default: http://127.0.0.1:18443)
#   LODY_SKIP_WASM_BUILD=1     Reuse existing generated Next Wasm SDK files
#   LODY_NEXT_CLOUD_ALLOW_OUT=1 Allow building through an existing apps/electron/out directory
#   LODY_E2E_KEEP_TMP=1        Preserve the temporary directory after exit
set -euo pipefail
umask 077

orig_pwd="$PWD"
cli_dir="$(cd "$(dirname "$0")/.." && pwd)"
electron_dir="$(cd "$cli_dir/../electron" && pwd)"
spec_rel="e2e/desktop-next-cloud.spec.ts"
spec_path="$electron_dir/$spec_rel"
stamp_path="$electron_dir/.cache/e2e-build-stamp.json"

# Capture only explicit audited overrides before stripping ambient credentials.
ext_target="${CARGO_TARGET_DIR:-}"
ext_app_server="${LODY_APP_SERVER_BIN:-}"
ext_rust_cli="${LODY_RUST_CLI_BIN:-${LODY_PARITY_RUST_BIN:-}}"
ext_scripted_acp="${LODY_SCRIPTED_ACP_BIN:-}"
ext_std_main="${LODY_STANDARD_CLOUD_MAIN:-}"
ext_next_main="${LODY_NEXT_CLOUD_MAIN:-}"
ext_selfhost_url="${LODY_E2E_SELFHOST_URL:-}"
keep_tmp="${LODY_E2E_KEEP_TMP:-0}"
skip_wasm="${LODY_SKIP_WASM_BUILD:-0}"
allow_out="${LODY_NEXT_CLOUD_ALLOW_OUT:-0}"

# Strip repository/developer credentials, deploy endpoints, and proxies.
for name in $(compgen -e); do
  case "$name" in
    LODY_*|VITE_*|CONVEX_*|BETTER_AUTH_*|POSTHOG_*|GITHUB_*|GITLAB_*|OPENAI_*|ANTHROPIC_*|AWS_*|GOOGLE_*|AZURE_*|HF_*|NPM_TOKEN|PNPM_TOKEN|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|http_proxy|https_proxy|all_proxy)
      unset "$name"
      ;;
  esac
done

require_abs_file() {
  local label="$1"
  local value="$2"
  case "$value" in
    /*) ;;
    *)
      echo "check-next-cloud: $label must be an absolute path: $value" >&2
      exit 1
      ;;
  esac
  if [[ ! -f "$value" ]]; then
    echo "check-next-cloud: $label does not exist: $value" >&2
    exit 1
  fi
}

require_abs_exec() {
  local label="$1"
  local value="$2"
  require_abs_file "$label" "$value"
  if [[ ! -x "$value" ]]; then
    echo "check-next-cloud: $label is not executable: $value" >&2
    exit 1
  fi
}

selfhost_url="${ext_selfhost_url:-http://127.0.0.1:18443}"
case "$selfhost_url" in
  http://127.0.0.1:*|http://\[::1\]:*) ;;
  *)
    echo "check-next-cloud: LODY_E2E_SELFHOST_URL must be an http:// loopback URL: $selfhost_url" >&2
    exit 1
    ;;
esac

if [[ ! -f "$spec_path" ]]; then
  echo "check-next-cloud: missing companion E2E spec: $spec_path" >&2
  exit 1
fi

if [[ -n "$ext_target" ]]; then
  case "$ext_target" in
    /*) target="$ext_target" ;;
    *) target="$orig_pwd/$ext_target" ;;
  esac
else
  target="$cli_dir/target/next-cloud"
fi

app_server_bin="$target/debug/lody-app-server"
rust_cli_bin="$target/debug/lody"
scripted_acp_bin="$target/debug/lody-scripted-acp"
build_app_server=1
build_rust_cli=1
build_scripted_acp=1

if [[ -n "$ext_app_server" ]]; then
  require_abs_exec "LODY_APP_SERVER_BIN" "$ext_app_server"
  app_server_bin="$ext_app_server"
  build_app_server=0
fi
if [[ -n "$ext_rust_cli" ]]; then
  require_abs_exec "LODY_RUST_CLI_BIN" "$ext_rust_cli"
  rust_cli_bin="$ext_rust_cli"
  build_rust_cli=0
fi
if [[ -n "$ext_scripted_acp" ]]; then
  require_abs_exec "LODY_SCRIPTED_ACP_BIN" "$ext_scripted_acp"
  scripted_acp_bin="$ext_scripted_acp"
  build_scripted_acp=0
fi

build_std_electron=1
build_next_electron=1
std_cloud_main=""
next_cloud_main=""

if [[ -n "$ext_std_main" ]]; then
  require_abs_file "LODY_STANDARD_CLOUD_MAIN" "$ext_std_main"
  std_cloud_main="$ext_std_main"
  build_std_electron=0
fi
if [[ -n "$ext_next_main" ]]; then
  require_abs_file "LODY_NEXT_CLOUD_MAIN" "$ext_next_main"
  next_cloud_main="$ext_next_main"
  build_next_electron=0
fi

created_out=0
created_stamp=0
if [[ "$build_std_electron" == "1" || "$build_next_electron" == "1" ]]; then
  if [[ -e "$electron_dir/out" && "$allow_out" != "1" ]]; then
    echo "check-next-cloud: refusing to overwrite existing $electron_dir/out" >&2
    echo "  Provide LODY_STANDARD_CLOUD_MAIN and LODY_NEXT_CLOUD_MAIN, remove out/, or set LODY_NEXT_CLOUD_ALLOW_OUT=1." >&2
    exit 1
  fi
fi

tmp_root="$(mktemp -d "${TMPDIR:-/tmp}/lody-next-cloud.XXXXXX")"
cleanup() {
  if [[ "$keep_tmp" == "1" ]]; then
    echo "check-next-cloud: preserved temp root: $tmp_root" >&2
    return
  fi
  if [[ "$created_out" == "1" ]]; then
    rm -rf "$electron_dir/out"
  fi
  if [[ "$created_stamp" == "1" ]]; then
    rm -f "$stamp_path"
  fi
  rm -rf "$tmp_root"
}
trap cleanup EXIT
# Keep the built entry points next to the same external modules they resolve in out/.
ln -s "$electron_dir/node_modules" "$tmp_root/node_modules"

mkdir -p \
  "$tmp_root/home" \
  "$tmp_root/data" \
  "$tmp_root/profile" \
  "$tmp_root/tmp" \
  "$tmp_root/xdg-config" \
  "$tmp_root/xdg-data" \
  "$tmp_root/xdg-cache"

# Build Rust artifacts with the caller's toolchain home/caches intact, reusing
# the persistent connected target directory across repeated runs.
cd "$cli_dir"
export CARGO_TARGET_DIR="$target"
export CARGO_BUILD_BUILD_DIR="$target"
export CARGO_PROFILE_DEV_DEBUG=0
export CARGO_PROFILE_TEST_DEBUG=0
export CARGO_INCREMENTAL=1

cargo_quick() {
  cargo \
    --config 'profile.dev.opt-level=0' \
    --config 'profile.dev.package."*".opt-level=0' \
    "$@"
}

if [[ "$build_app_server" == "1" ]]; then
  cargo_quick build --locked \
    -p lody-app-server \
    --features connected,desktop-next,dev-custody
fi
if [[ "$build_rust_cli" == "1" ]]; then
  cargo_quick build --locked \
    -p lody \
    --features connected,dev-custody
fi
if [[ "$build_scripted_acp" == "1" ]]; then
  cargo_quick build --locked \
    -p lody-scripted-acp
fi

require_abs_exec "lody-app-server" "$app_server_bin"
require_abs_exec "lody" "$rust_cli_bin"
require_abs_exec "lody-scripted-acp" "$scripted_acp_bin"

# Build Wasm SDK when building the Next cloud Electron bundle.
if [[ "$build_next_electron" == "1" ]]; then
  wasm_out="$electron_dir/src/renderer/src/next/generated"
  if [[ "$skip_wasm" == "1" && -f "$wasm_out/lody_next_wasm.js" && -f "$wasm_out/lody_next_wasm_bg.wasm" ]]; then
    echo "check-next-cloud: reusing existing Next Wasm SDK in $wasm_out"
  else
    cargo_quick build --locked \
      -p lody-next-wasm \
      --target wasm32-unknown-unknown
    mkdir -p "$wasm_out"
    wasm-bindgen \
      "$target/wasm32-unknown-unknown/debug/lody_next_wasm.wasm" \
      --out-dir "$wasm_out" \
      --target web
  fi
fi

# Build only missing Electron cloud bundles into isolated snapshots under tmp_root.
# electron.cloud.config.ts currently writes to apps/electron/out and build-e2e-fast.mjs
# tracks .cache/e2e-build-stamp.json; temporary files created here are removed on exit.
if [[ "$build_std_electron" == "1" || "$build_next_electron" == "1" ]]; then
  if [[ ! -e "$electron_dir/out" ]]; then
    created_out=1
  fi
  if [[ ! -f "$stamp_path" ]]; then
    created_stamp=1
  fi
fi

export VITE_LODY_PLATFORM=cloud
export LODY_E2E_SELFHOST_URL="$selfhost_url"
export LODY_E2E_RENDERER_URL=""

if [[ "$build_std_electron" == "1" ]]; then
  env LODY_NEXT="" pnpm --dir "$electron_dir" run build:e2e
  cp -R "$electron_dir/out" "$tmp_root/out-standard-cloud"
  std_cloud_main="$tmp_root/out-standard-cloud/main/index.js"
fi

if [[ "$build_next_electron" == "1" ]]; then
  env LODY_NEXT=1 pnpm --dir "$electron_dir" run build:e2e
  cp -R "$electron_dir/out" "$tmp_root/out-next-cloud"
  next_cloud_main="$tmp_root/out-next-cloud/main/index.js"
fi

require_abs_file "LODY_STANDARD_CLOUD_MAIN" "$std_cloud_main"
require_abs_file "LODY_NEXT_CLOUD_MAIN" "$next_cloud_main"
require_abs_file "cloud E2E build stamp" "$stamp_path"

# Run Playwright with fully isolated personal/storage/network env.
cd "$electron_dir"
playwright_cmd=(
  ../../e2e/node_modules/.bin/playwright
  test
  "$spec_rel"
  --workers=1
  --retries=0
  --forbid-only
  --reporter=line,json
  "$@"
)
runner_env=(
  "HOME=$tmp_root/home"
  "TMPDIR=$tmp_root/tmp"
  "XDG_CONFIG_HOME=$tmp_root/xdg-config"
  "XDG_DATA_HOME=$tmp_root/xdg-data"
  "XDG_CACHE_HOME=$tmp_root/xdg-cache"
  "LODY_PLATFORM=cloud"
  "VITE_LODY_PLATFORM=cloud"
  "LODY_NEXT=1"
  "LODY_E2E=1"
  "LODY_E2E_DEV_CUSTODY=1"
  "LODY_E2E_SELFHOST_URL=$selfhost_url"
  "LODY_E2E_RENDERER_URL="
  "LODY_DISABLE_SHELL_ENV=1"
  "LODY_ELECTRON_DISABLE_SHELL_ENV=1"
  "LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV=1"
  "LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE=1"
  "NO_PROXY=127.0.0.1,localhost,::1"
  "LODY_DATA_DIR=$tmp_root/data"
  "LODY_ELECTRON_USER_DATA_DIR=$tmp_root/profile"
  "LODY_E2E_TMP_ROOT=$tmp_root"
  "LODY_APP_SERVER_BIN=$app_server_bin"
  "LODY_RUST_CLI_BIN=$rust_cli_bin"
  "LODY_PARITY_RUST_BIN=$rust_cli_bin"
  "LODY_SCRIPTED_ACP_BIN=$scripted_acp_bin"
  "LODY_STANDARD_CLOUD_MAIN=$std_cloud_main"
  "LODY_NEXT_CLOUD_MAIN=$next_cloud_main"
  "PLAYWRIGHT_JSON_OUTPUT_FILE=$tmp_root/report.json"
  "RUST_LOG=warn,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_engine::session_loro::roost=debug"
)

if [[ "$(uname -s)" == "Linux" && -z "${DISPLAY:-}" ]]; then
  env "${runner_env[@]}" xvfb-run -a "${playwright_cmd[@]}"
else
  env "${runner_env[@]}" "${playwright_cmd[@]}"
fi
