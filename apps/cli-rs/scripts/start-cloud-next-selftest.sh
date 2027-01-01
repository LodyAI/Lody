#!/usr/bin/env bash
# One-click self-test launcher for Lody Next plaintext cloud workspaces (macOS first).
# Builds lody-app-server (desktop-next,connected), lody, lody-next-wasm, and the
# cloud Electron app bundle, then launches Electron against a REAL cloud backend
# using strictly isolated data/profile/state directories without touching ~/.lody*.
#
# Cloud endpoints are read from the current environment or an uncommitted local
# env file (never committed to git):
#   1. $LODY_CLOUD_ENV_FILE (if set)
#   2. <repo>/.lody-cloud-selftest.env
#   3. $HOME/.config/lody/cloud-next-selftest.env
#
# Required variables:
#   VITE_CONVEX_DEPLOY_URL
#   VITE_CONVEX_SITE_URL
#   VITE_SERVER_URL
#   VITE_SITE_URL
#
# Optional variables:
#   VITE_LORO_STREAMS_BASE_URL, VITE_SESSION_SHARE_ORIGIN,
#   VITE_LORO_STREAMS_WS_ENABLED, LODY_ENV (production|staging, default production),
#   LODY_RELEASE_CHANNEL, LODY_SELFTEST_ROOT, CARGO_TARGET_DIR, LODY_CARGO_LOCK,
#   LODY_SELFTEST_PROFILE (release|debug, default release),
#   LODY_SKIP_BUILD=1 (relaunch without rebuilding; validates profile stamp),
#   LODY_SELFTEST_BUILD_ONLY=1 (build and stamp artifacts, then exit without launching),
#   LODY_RESET_SELFTEST_STATE=1.
set -euo pipefail

orig_pwd="$PWD"
cli_rs_dir="$(cd "$(dirname "$0")/.." && pwd)"
repo_root="$(cd "$cli_rs_dir/../.." && pwd)"
electron_dir="$repo_root/apps/electron"

# 1. Load uncommitted local cloud env file without overwriting explicit env vars.
load_env_file() {
  local env_file="$1"
  local line key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    case "$line" in
      ''|'#'*) continue ;;
    esac
    line="${line#export }"
    if [[ "$line" != *=* ]]; then
      echo "ERROR: Invalid line in $env_file (expected KEY=VALUE): $line" >&2
      exit 1
    fi
    key="${line%%=*}"
    val="${line#*=}"
    # Strip optional matching single/double quotes.
    if [[ "$val" == \"*\" && "$val" == *\" && ${#val} -ge 2 ]]; then
      val="${val:1:${#val}-2}"
    elif [[ "$val" == \'*\' && "$val" == *\' && ${#val} -ge 2 ]]; then
      val="${val:1:${#val}-2}"
    fi
    if [[ -z "${!key+x}" ]]; then
      export "$key=$val"
    fi
  done < "$env_file"
}

env_file_used=""
if [[ -n "${LODY_CLOUD_ENV_FILE:-}" ]]; then
  if [[ ! -f "$LODY_CLOUD_ENV_FILE" ]]; then
    echo "ERROR: LODY_CLOUD_ENV_FILE does not exist: $LODY_CLOUD_ENV_FILE" >&2
    exit 1
  fi
  env_file_used="$LODY_CLOUD_ENV_FILE"
else
  for candidate in \
    "$repo_root/.lody-cloud-selftest.env" \
    "$HOME/.config/lody/cloud-next-selftest.env"; do
    if [[ -f "$candidate" ]]; then
      env_file_used="$candidate"
      break
    fi
  done
fi

if [[ -n "$env_file_used" ]]; then
  echo "[selftest] Loading cloud config from: $env_file_used"
  load_env_file "$env_file_used"
fi

required_vars=(
  VITE_CONVEX_DEPLOY_URL
  VITE_CONVEX_SITE_URL
  VITE_SERVER_URL
  VITE_SITE_URL
)
missing_vars=()
for var in "${required_vars[@]}"; do
  if [[ -z "${!var:-}" ]]; then
    missing_vars+=("$var")
  fi
done

if [[ ${#missing_vars[@]} -gt 0 ]]; then
  cat >&2 <<EOF
ERROR: Missing required cloud endpoint variables: ${missing_vars[*]}

Provide them either in your environment or in an uncommitted local file:
  $HOME/.config/lody/cloud-next-selftest.env
  (or $repo_root/.lody-cloud-selftest.env, or set LODY_CLOUD_ENV_FILE=/path/to/file)

Example file contents (do NOT commit real URLs or secrets):
  VITE_CONVEX_DEPLOY_URL=https://<your-convex-deploy-host>
  VITE_CONVEX_SITE_URL=https://<your-convex-site-host>
  VITE_SERVER_URL=https://<your-server-host>
  VITE_SITE_URL=https://<your-site-host>
  # Optional:
  # VITE_LORO_STREAMS_BASE_URL=https://<your-streams-host>
  # VITE_SESSION_SHARE_ORIGIN=https://<your-share-host>
  # LODY_ENV=production
EOF
  exit 1
fi

# Never allow loopback selfhost or inherited desktop/daemon host-lease overrides
# to shadow real cloud endpoints or hijack a running daily Lody installation.
unset LODY_E2E_SELFHOST_URL LODY_E2E_SELFHOST_SITE_URL LODY_E2E_SELFHOST_WORKER_URL LODY_E2E_SELFHOST_STREAMS_URL LODY_E2EE_DEV_CUSTODY LODY_NEXT LODY_E2E_LOCAL_CLI_HOST_PORT LODY_E2E_LOCAL_CLI_HOST_PIPE LODY_HOST_LEASE_INSTANCE_ID LODY_HOST_LEASE_PID LODY_DAEMON_SUPERVISED LODY_ELECTRON_BOOTSTRAP LODY_SUPERVISOR_CONTRACT LODY_SUPERVISOR_INSTANCE_ID LODY_SUPERVISOR_PID LODY_SUPERVISOR_TOKEN

selftest_profile="${LODY_SELFTEST_PROFILE:-release}"
case "$selftest_profile" in
  debug|release) ;;
  *)
    echo "ERROR: Invalid LODY_SELFTEST_PROFILE='$selftest_profile' (expected 'debug' or 'release')." >&2
    exit 1
    ;;
esac

if [[ "${LODY_SKIP_BUILD:-0}" != "1" ]]; then
  if command -v rustup >/dev/null 2>&1 && ! rustup target list --installed 2>/dev/null | grep -qx 'wasm32-unknown-unknown'; then
    echo "ERROR: Rust target wasm32-unknown-unknown is required." >&2
    echo "  rustup target add wasm32-unknown-unknown" >&2
    exit 1
  fi
fi

required_bindgen="$(awk '/^name = "wasm-bindgen"$/ { getline; gsub(/"/, "", $3); print $3; exit }' "$cli_rs_dir/Cargo.lock")"
installed_bindgen="$(wasm-bindgen --version 2>/dev/null | awk '{ print $2 }' || true)"
if [[ "${LODY_SKIP_BUILD:-0}" != "1" && "$installed_bindgen" != "$required_bindgen" ]]; then
  echo "ERROR: wasm-bindgen $required_bindgen is required (found: ${installed_bindgen:-none})." >&2
  echo "  cargo install wasm-bindgen-cli --version $required_bindgen --locked" >&2
  exit 1
fi

# 2. Pick strictly isolated data / profile / state directories outside ~/.lody*.
if [[ -n "${LODY_SELFTEST_ROOT:-}" ]]; then
  selftest_root="$LODY_SELFTEST_ROOT"
elif [[ "$(uname -s)" == "Darwin" ]]; then
  selftest_root="$HOME/Library/Application Support/Lody Next Cloud Selftest"
else
  selftest_root="${XDG_DATA_HOME:-$HOME/.local/share}/lody-next-cloud-selftest"
fi

data_dir="$selftest_root/data"
profile_dir="$selftest_root/profile"
xdg_state_dir="$selftest_root/xdg-state"

for forbidden in \
  "$HOME/.lody" \
  "$HOME/.lody-oss" \
  "$HOME/.lody-staging" \
  "$HOME/.lody-nightly" \
  "$HOME/.lody-canary" \
  "$HOME/Library/Application Support/Lody" \
  "$HOME/Library/Application Support/Lody OSS" \
  "$HOME/Library/Application Support/Lody Nightly"; do
  for chosen in "$selftest_root" "$data_dir" "$profile_dir" "$xdg_state_dir"; do
    if [[ "$chosen" == "$forbidden" || "$chosen" == "$forbidden/"* ]]; then
      echo "ERROR: Refusing to run with directory overlapping default Lody path: $chosen" >&2
      exit 1
    fi
  done
done

if [[ "${LODY_RESET_SELFTEST_STATE:-0}" == "1" ]]; then
  echo "[selftest] Resetting isolated state: $data_dir, $profile_dir, $xdg_state_dir"
  rm -rf "$data_dir" "$profile_dir" "$xdg_state_dir"
fi

mkdir -p "$data_dir" "$profile_dir" "$xdg_state_dir"

# 3. Resolve isolated CARGO_TARGET_DIR and build Rust binaries + Wasm + Electron cloud bundle.
if [[ -n "${CARGO_TARGET_DIR:-}" ]]; then
  case "$CARGO_TARGET_DIR" in
    /*) target="$CARGO_TARGET_DIR" ;;
    *) target="$orig_pwd/$CARGO_TARGET_DIR" ;;
  esac
else
  target="$cli_rs_dir/target/cloud-next-selftest-$selftest_profile"
fi

export CARGO_TARGET_DIR="$target"
export CARGO_BUILD_BUILD_DIR="$target"
export CARGO_PROFILE_DEV_DEBUG="${CARGO_PROFILE_DEV_DEBUG:-0}"
export CARGO_PROFILE_TEST_DEBUG="${CARGO_PROFILE_TEST_DEBUG:-0}"
export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-0}"

cargo_lock="${LODY_CARGO_LOCK:-/tmp/lody-next-cargo.lock}"
rust_features="lody-app-server/desktop-next,lody-app-server/connected"
wasm_out="$electron_dir/src/renderer/src/generated/lody-next-wasm"
app_server_bin="$target/$selftest_profile/lody-app-server"
rust_cli_bin="$target/$selftest_profile/lody"
wasm_source="$target/wasm32-unknown-unknown/$selftest_profile/lody_next_wasm.wasm"
profile_stamp="$electron_dir/.cache/cloud-next-selftest-profile.json"
stamp_helper="$cli_rs_dir/scripts/selftest-profile-stamp.mjs"

build_rust() {
  local profile="$1"
  local features="$2"
  if [[ "$profile" == "release" ]]; then
    cargo build --locked --release \
      -p lody \
      -p lody-app-server \
      --features "$features"

    cargo build --locked --release \
      -p lody-next-wasm \
      --target wasm32-unknown-unknown
  else
    cargo \
      --config 'profile.dev.opt-level=0' \
      --config 'profile.dev.package."*".opt-level=0' \
      build --locked \
      -p lody \
      -p lody-app-server \
      --features "$features"

    cargo \
      --config 'profile.dev.opt-level=0' \
      --config 'profile.dev.package."*".opt-level=0' \
      build --locked \
      -p lody-next-wasm \
      --target wasm32-unknown-unknown
  fi
}

export VITE_LODY_PLATFORM=cloud
export LODY_PLATFORM=cloud
export LODY_ENV="${LODY_ENV:-production}"
export LODY_REQUIRE_CANONICAL_WASM=1
if [[ "$selftest_profile" == "release" ]]; then
  export LODY_RELEASE_WASM=1
else
  export LODY_RELEASE_WASM=0
fi

# Unpackaged selftest builds never auto-update, but electron.cloud.config.ts
# requires a valid update URL/channel pair matching LODY_ENV and LODY_RELEASE_CHANNEL.
if [[ -z "${VITE_ELECTRON_UPDATE_URL:-}" ]]; then
  if [[ "$LODY_ENV" == "staging" ]]; then
    export VITE_ELECTRON_UPDATE_URL="http://127.0.0.1:0/staging"
  elif [[ "${LODY_RELEASE_CHANNEL:-}" == "nightly" ]]; then
    export VITE_ELECTRON_UPDATE_URL="http://127.0.0.1:0/production/nightly"
  else
    export VITE_ELECTRON_UPDATE_URL="http://127.0.0.1:0/production"
  fi
fi
if [[ -z "${VITE_ELECTRON_UPDATE_CHANNEL:-}" ]]; then
  if [[ "$LODY_ENV" == "staging" ]]; then
    export VITE_ELECTRON_UPDATE_CHANNEL="next"
  elif [[ "${LODY_RELEASE_CHANNEL:-}" == "nightly" ]]; then
    export VITE_ELECTRON_UPDATE_CHANNEL="nightly"
  else
    export VITE_ELECTRON_UPDATE_CHANNEL="latest"
  fi
fi

if [[ "${LODY_SKIP_BUILD:-0}" != "1" ]]; then
  # Invalidate any previous profile stamp before mutating shared Wasm/Electron outputs
  # so an interrupted build can never pass LODY_SKIP_BUILD=1 with mixed artifacts.
  rm -f "$profile_stamp"

  echo "[selftest] Building Rust binaries ($selftest_profile, desktop-next,connected) and Wasm SDK into $target"
  if command -v flock >/dev/null 2>&1; then
    flock "$cargo_lock" bash -c "set -euo pipefail; cd \"\$1\" && $(declare -f build_rust); build_rust \"\$2\" \"\$3\"" _ "$cli_rs_dir" "$selftest_profile" "$rust_features"
  else
    (cd "$cli_rs_dir" && build_rust "$selftest_profile" "$rust_features")
  fi

  rm -rf "$wasm_out"
  mkdir -p "$wasm_out"
  wasm-bindgen \
    "$wasm_source" \
    --out-dir "$wasm_out" \
    --target web

  echo "[selftest] Building Electron cloud desktop bundle (LODY_ENV=$LODY_ENV, profile=$selftest_profile)"
  pnpm --dir "$electron_dir" run build:e2e

  node "$stamp_helper" write \
    --stamp "$profile_stamp" \
    --profile "$selftest_profile" \
    --target "$target" \
    --electron-dir "$electron_dir"
fi

node "$stamp_helper" verify \
  --stamp "$profile_stamp" \
  --profile "$selftest_profile" \
  --target "$target" \
  --electron-dir "$electron_dir"

for bin in "$app_server_bin" "$rust_cli_bin"; do
  if [[ ! -x "$bin" ]]; then
    echo "ERROR: Expected built executable not found: $bin (unset LODY_SKIP_BUILD to build)" >&2
    exit 1
  fi
done

if [[ ! -f "$electron_dir/out/main/index.js" ]]; then
  echo "ERROR: Electron main bundle not found at $electron_dir/out/main/index.js" >&2
  exit 1
fi

if [[ "${LODY_SELFTEST_BUILD_ONLY:-0}" == "1" ]]; then
  echo "[selftest] Build complete (profile=$selftest_profile, build-only mode)"
  echo "  app-server:  $app_server_bin"
  echo "  rust cli:    $rust_cli_bin"
  echo "  wasm bundle: $wasm_out"
  exit 0
fi

# 4. Launch Electron in isolated coexistence mode:
#    - LODY_E2E=1 + LODY_E2E_SHOW_WINDOW=1 skips CLOUD_DESKTOP_LOCK (127.0.0.1:17790),
#      Electron's own host-lease acquisition, requestSingleInstanceLock, and lody://
#      protocol registration while keeping the window visible normally; lody-app-server
#      binds its host lease inside the isolated $data_dir/run socket.
#    - LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE=1 adds --use-mock-keychain so auth tokens
#      stay inside $profile_dir/config.json instead of the shared OS Keychain.
#    - LODY_ENABLE_ROOST_DEFAULT=1 turns on Developer Mode + Roost history on first boot
#      of this isolated profile (subsequent manual toggles in Settings are preserved).
#    - LODY_E2EE_DEV_CUSTODY and LODY_E2E_SELFHOST_URL remain unset.
electron_bin="$(node -e "process.stdout.write(require('$electron_dir/node_modules/electron'))")"

export LODY_DESKTOP_APP_SERVER=1
export LODY_CLI_RUNTIME=rust-strict
export LODY_APP_SERVER_BIN="$app_server_bin"
export LODY_RUST_CLI_BIN="$rust_cli_bin"
export LODY_DATA_DIR="$data_dir"
export LODY_ELECTRON_USER_DATA_DIR="$profile_dir"
export XDG_STATE_HOME="$xdg_state_dir"
export LODY_E2E=1
export LODY_E2E_SHOW_WINDOW=1
export LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE=1
export LODY_ENABLE_ROOST_DEFAULT=1
export LODY_SELFTEST_AUTH_CALLBACK_STDIN=1
export RUST_LOG="${RUST_LOG:-warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug}"

echo "[selftest] Launching Lody Next Cloud Selftest"
echo "  profile:     $selftest_profile"
echo "  data dir:    $data_dir"
echo "  profile dir: $profile_dir"
echo "  state dir:   $xdg_state_dir"
echo "  backend:     $VITE_CONVEX_DEPLOY_URL"
echo "  roost:       enabled by default on fresh profile"
echo "  sign-in:     keep this terminal open; after browser sign-in, right-click 'Open Lody Desktop' -> Copy Link and paste it here"

exec "$electron_bin" \
  "$electron_dir/out/main/index.js" \
  "--user-data-dir=$profile_dir" \
  --use-mock-keychain
