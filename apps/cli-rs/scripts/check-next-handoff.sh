#!/usr/bin/env bash
# Verify Rust/Node handoff and each daemon's round trip through Next.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$PWD" =~ [[:space:]] ]]; then
  echo "The conformance harness requires a checkout path without whitespace." >&2
  exit 1
fi

export VITE_LODY_PLATFORM=local LODY_E2E=1
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-6}"
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
export CARGO_INCREMENTAL=1

# Keep the two Cargo locks and output trees separate, even when the parent
# shell sets a shared target or build directory. Cargo still checks freshness.
handoff_cargo() {
  local dir="$PWD/target/handoff-$1"
  shift
  CARGO_TARGET_DIR="$dir" CARGO_BUILD_BUILD_DIR="$dir" \
    cargo --config 'profile.dev.package."*".opt-level=0' "$@"
}

probe=(test --locked -p lody-conformance --test conformance)
bin_artifacts=$(mktemp)
acp_artifacts=$(mktemp)
trap 'rm -f "$bin_artifacts" "$acp_artifacts"' EXIT
pnpm --dir ../cli run dev:build &
node_build=$!
handoff_cargo bin build --locked -p lody -p lody-app-server \
  --features lody-app-server/desktop-next \
  --message-format=json-render-diagnostics >"$bin_artifacts" &
rust_build=$!
(
  handoff_cargo test build --locked -p lody-scripted-acp \
    --message-format=json-render-diagnostics >"$acp_artifacts"
  handoff_cargo test "${probe[@]}" --no-run
) &
test_build=$!

failed=0
for pid in "$node_build" "$rust_build" "$test_build"; do
  wait "$pid" || failed=1
done
if ((failed)); then exit 1; fi

# A configured host target can change the output path. Only run the
# executables Cargo identified in this build, including on a cache hit.
cargo_bin() {
  local target_name="$1" artifact_file="$2"
  node -e '
    const name = process.argv[1];
    const bins = require("node:fs").readFileSync(0, "utf8").trim().split("\n")
      .filter(Boolean)
      .map(line => JSON.parse(line))
      .filter(x => x.reason === "compiler-artifact" && x.target?.name === name && x.executable);
    if (bins.length !== 1) throw Error(`Expected one ${name} binary from Cargo, got ${bins.length}`);
    console.log(bins[0].executable);
  ' "$target_name" <"$artifact_file"
}

export LODY_CONFORMANCE_BASELINE_BIN="node $PWD/../cli/dist-dev/index.js"
LODY_CONFORMANCE_CANDIDATE_BIN=$(cargo_bin lody "$bin_artifacts")
LODY_APP_SERVER_BIN=$(cargo_bin lody-app-server "$bin_artifacts")
LODY_SCRIPTED_ACP_BIN=$(cargo_bin lody-scripted-acp "$acp_artifacts")
export LODY_CONFORMANCE_CANDIDATE_BIN
result=$(handoff_cargo test "${probe[@]}" rust_first_shared_data_dir_handoff -- --ignored --exact) || {
  echo "$result" >&2
  exit 1
}
echo "$result"
grep -q '^test result: ok. 1 passed' <<<"$result"

export LODY_PARITY_RUST_BIN="$LODY_CONFORMANCE_CANDIDATE_BIN"
export LODY_APP_SERVER_BIN LODY_SCRIPTED_ACP_BIN
node --import ../electron/scripts/node-test-ts-resolve.mjs parity-e2e/next-legacy-downgrade.mts
node --import ../electron/scripts/node-test-ts-resolve.mjs parity-e2e/next-node-handoff.mts
