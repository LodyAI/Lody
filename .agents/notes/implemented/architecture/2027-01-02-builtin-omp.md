# Lody ships the Oh My Pi adapter

Status: implemented
Translation: current

[中文](2027-01-02-builtin-omp.zh.md) · [Lody #5701](https://github.com/LodyAI/Lody/pull/5701) · [Pinned adapter](https://github.com/LodyAI/acp-extension-omp/tree/88e7557e0e42cb3b96b24e389b0c1125fbfcfa74)

## Abstract

Oh My Pi (OMP) exposes its native session state over RPC. Lody ships a pinned ACP adapter in both CLI distributions and the execution machine supplies the `omp` executable. This lets Lody update the protocol translation with the product while users control their OMP installation, credentials and models. Compatibility with a newly installed OMP version needs a live check.

## Decision

The builtin launches the bundled adapter through Node. Only the adapter starts `omp --mode rpc`. Direct `omp acp` would bypass the adapter's Core contracts for turn identity, history and acknowledged steering. A separately downloaded adapter would need its own published artifact and release verification path. Packaging the upstream source at a gitlink keeps the reviewed code and its launch contract in one Lody release.

The Provider is opt-in. Setup checks for the executable in the launch environment, then probes an actual session. The adapter can answer `initialize` without OMP, so a handshake alone cannot establish readiness. The cache key identifies the adapter version. Users refresh capabilities after changing their OMP installation.

## History compatibility

The [workspace Zod update](2026-11-21-daemon-memory-footprint.md) remains in effect for the daemon. The OMP adapter uses its own declared Zod 4.3.6. With 4.6.7, a required `z.unknown()` field rejects native journal entries without a `message`, including non-message records. Initial title generation and a fork from a live source both failed with that override. Restore the shared version only after the adapter accepts those journal records and both packaged paths pass the real history probes.

## Verification

The [CLI bundle check](../../../../apps/cli/scripts/check-published-bundle-imports.js) verifies the adapter's Zod version and identity with an empty PATH. The [launch tests](../../../../apps/cli/src/agent/acp-runner.test.ts) cover missing OMP and retry after installation. The [adapter probes](https://github.com/LodyAI/acp-extension-omp/blob/88e7557e0e42cb3b96b24e389b0c1125fbfcfa74/TESTING.md) cover sessions and history in both the CLI bundle and the decompressed Rust asset. Live checks cover OMP 19.9.0 through 19.9.2 on macOS arm64. Other platforms, external providers and later OMP releases remain unverified.
