# Sorbet authentication and local control

Status: implemented
Translation: current

[中文](2026-11-02-sorbet-acp-authentication.zh.md)

## Abstract

Builtin Sorbet uses `@sorbetai/control` directly for interactive sign-in, credential metadata, custom Provider reads, model refresh, and model catalog reads. Prompts and progress still use the existing protected Machine RPC or signed E2EE owned-execution boundary, keeping secrets on the target machine. Sorbet owns the shared data directory, locking, atomic replacement, migration, and reference checks; Lody supplies the directory and does not parse its files.

## Decision and evidence

Sorbet sign-in calls `control.authentication.methods()` and `control.authentication.login()` instead of starting an ACP process. The existing Machine RPC interaction stream carries text, secret, and single-select prompts plus authorization progress. Remote replies are encrypted to the target machine and bound to the request and interaction; secret defaults do not enter retained progress. The behavior tests cover negotiation, form replies, and stale-interaction rejection. Arbitrary forms and terminal authentication methods remain unsupported.

Credential descriptors, logout, custom Provider reads, provider refresh, available-model reads, and machine-wide Host settings (`sandboxMode`, `network`, `approvalReviewer`, `defaultChildModel`, `harnessFeedback`) use the public `@sorbetai/control` package directly. Each operation opens control for `<LodyDataDir>/sorbet`, performs the requested call, and closes the handle. After credential, Provider, or model mutations, the daemon mirrors sanitized descriptors (`sorbetStore`) into the Machine Flock for read-only visibility when direct RPC is unavailable. Lody retains the existing Machine RPC `configId` validation and E2EE authorization, but does not duplicate the control API behind another internal interface and no longer starts a temporary ACP process for these management calls.

`credentials.list()` returns only provider IDs and credential types. Login persistence and logout remain inside Sorbet, so raw API keys and OAuth credentials do not cross the Host boundary. Sorbet also owns the Provider definitions and reference checks; Lody does not read or rewrite `providers.json`.

Every process that opens control first evaluates `apps/cli/src/agent/sorbet-oauth-flows.ts`, which calls pi-ai's `registerLazyOAuthFlows()`. pi-ai lazy-loads OAuth flows through a variable `import(new URL(spec, import.meta.url))` that bundlers cannot follow; without registration the fallback import resolves against the vite vendor chunk at runtime and fails `MODULE_NOT_FOUND` on `chunks/github-copilot.js` and friends (pi-ai 1.6.0, packaged desktop evidence). `@sorbetai/acp` avoids this because its production composition registers the statically-imported bun flows instead. The published-bundle smoke asserts the registration survives tree-shaking in the pi-ai vendor chunk.

Lody pins the bundled ACP runtime (`@sorbetai/acp`) and Control package (`@sorbetai/control`) to the same release (`0.1.0-alpha.56`).

The Sorbet state directory remains owned by Sorbet and lives at Sorbet's own user-level location (`SORBET_DATA_DIR`, then `~/.sorbet`) for every Lody workspace and standalone Sorbet. Lody never sets `SORBET_DATA_DIR` or passes a custom `dataDirectory`; Sorbet owns its format, cross-process mutation leases, atomicity, migration, and cleanup. A temporary one-release migration moves an existing `<LodyDataDir>/sorbet` store into that directory only when the destination has no content; remove the migration in the next release. Lody blocks file-preview reads into `<LodyDataDir>/sorbet` (legacy) and `~/.sorbet`, and never parses, exports, previews, or claims reset coverage for those files.

## Consequences

A running Node Agent keeps its Provider registry in memory. Saving a gateway through an independent Control process leaves an older shared service unaware of it unless mutated through the service or reloaded. Lody sends custom Provider create, update and delete to the shared service over one sessionless ACP connection, without replay on an ambiguous reply. This keeps corrections and removals visible to the same service as creation. The connector closes by EOF and uses single-process teardown (`singleProcessOnly`) so closing a short-lived `stdio-cli.js` connector on Windows never kills the detached `acp-service.js` daemon or active sessions. Sorbet retains responsibility for cross-process reference checks and mutation leases.

The Rust daemon keeps the same ownership. `NodeSorbetControl` (`apps/cli-rs/crates/lody-agent/src/sorbet_control.rs`) runs a one-shot Node helper, [`sorbet-control-entry.ts`](../../../../apps/cli/src/sorbet-control-entry.ts), over the same control calls, and sends custom Provider writes to the shared service through its own ACP connector. A Rust reimplementation of the store was rejected: Sorbet owns its format, leases and migration, and a second writer could lose Providers or keys when the user switches engines. The cost is one short Node process per request. The helper replies with an error class name only, and both daemons return the same fixed messages. The store mirror runs in the background, so a slow helper never delays startup; a workspace attached later is mirrored at the next five-minute read or change.

## Verification

[`apps/cli/src/lib/sorbet-credentials.test.ts`](../../../../apps/cli/src/lib/sorbet-credentials.test.ts) verifies trusted local Sorbet identity validation, direct control calls, Provider operations, and handle closure after success or failure. ACP authentication coverage remains in [`apps/cli/src/agent/acp-authentication.test.ts`](../../../../apps/cli/src/agent/acp-authentication.test.ts). [`acp-runner.test.ts`](../../../../apps/cli/src/agent/acp-runner.test.ts) exercises the endpoint write through a negotiated connector, including a lost reply and an unsupported extension. Separately, an isolated run with the bundled runtime and a loopback gateway verified that a service started with no credentials could open a new session and select the newly configured model without restarting. This did not test real OAuth or inference. [`10-sorbet-settings.test.mts`](../../../../apps/cli-rs/parity-e2e/10-sorbet-settings.test.mts) runs one Settings journey against either daemon: create a Provider, sign in with a key, list models, answer a turn from a local model endpoint, then switch engines and compare the stored data.
