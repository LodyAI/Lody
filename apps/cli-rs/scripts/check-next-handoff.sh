#!/usr/bin/env bash
# Fast local Rust -> Node -> Rust -> Node check, using the ordinary conformance test.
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
artifacts=$(mktemp)
trap 'rm -f "$artifacts"' EXIT
pnpm --dir ../cli run dev:build &
node_build=$!
handoff_cargo bin build --locked -p lody --message-format=json-render-diagnostics >"$artifacts" &
rust_build=$!
(
  handoff_cargo test build --locked -p lody-scripted-acp
  handoff_cargo test "${probe[@]}" --no-run
) &
test_build=$!

failed=0
for pid in "$node_build" "$rust_build" "$test_build"; do
  wait "$pid" || failed=1
done
if ((failed)); then exit 1; fi

export LODY_CONFORMANCE_BASELINE_BIN="node $PWD/../cli/dist-dev/index.js"
# A configured host target can change the output path. Only run the
# executable Cargo identified in this build, including on a cache hit.
LODY_CONFORMANCE_CANDIDATE_BIN=$(node -e '
  const bins = require("node:fs").readFileSync(0, "utf8").trim().split("\n")
    .map(line => JSON.parse(line))
    .filter(x => x.reason === "compiler-artifact" && x.target.name === "lody" && x.executable);
  if (bins.length !== 1) throw Error("Expected one local CLI from Cargo");
  console.log(bins[0].executable);
' <"$artifacts")
export LODY_CONFORMANCE_CANDIDATE_BIN
result=$(handoff_cargo test "${probe[@]}" rust_first_shared_data_dir_handoff -- --ignored --exact) || {
  echo "$result" >&2
  exit 1
}
echo "$result"
grep -q '^test result: ok. 1 passed' <<<"$result"
