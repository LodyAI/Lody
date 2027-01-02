# Lody ships the Oh My Pi adapter

Status: implemented
Translation: current

[中文](2027-01-02-builtin-omp.zh.md) · [Lody #5701](https://github.com/LodyAI/Lody/pull/5701) · [Pinned adapter](https://github.com/LodyAI/acp-extension-omp/tree/aa4e4e779262c13cda11a421bdbc9d5326bee71b)

## Abstract

Oh My Pi (OMP) exposes its native session state over RPC. Lody ships a pinned ACP adapter in both CLI distributions and the execution machine supplies the `omp` executable. This lets Lody update the protocol translation with the product while users control their OMP installation, credentials and models. Compatibility with a newly installed OMP version needs a live check.

## Decision

The builtin launches the bundled adapter through Node. Only the adapter starts `omp --mode rpc`. Direct `omp acp` would bypass the adapter's Core contracts for turn identity, history and acknowledged steering. A separately downloaded adapter would need its own published artifact and release verification path. Packaging the upstream source at a gitlink keeps the reviewed code and its launch contract in one Lody release.

The Provider is opt-in. Setup checks for the executable in the launch environment, then probes an actual session. The adapter can answer `initialize` without OMP, so a handshake alone cannot establish readiness. The cache key identifies the adapter version. Users refresh capabilities after changing their OMP installation.

## History compatibility

The [workspace Zod update](2026-11-21-daemon-memory-footprint.md) remains in effect for the daemon. The OMP adapter uses its own declared Zod 4.3.6. With 4.6.7, a required `z.unknown()` field rejects native journal entries without a `message`, including non-message records. Initial title generation and a fork from a live source both failed with that override. Restore the shared version only after the adapter accepts those journal records and both packaged paths pass the real history probes.

## Verification

The published CLI smoke checks the adapter’s Zod dependency and verifies its identity with an empty PATH. In the desktop, adding the Provider without OMP showed the install guide. Retry discovered the configured model after installation. The standalone Rust daemon also completed a turn and read back its history. The adapter's `smoke`, `contract` and `capability-probe` runners exercised the CLI bundle and decompressed Rust asset against official OMP 19.9.1 and 19.9.2 on macOS arm64 with isolated profiles and a loopback model. This leaves other platforms, external model credentials and later OMP releases unverified.
