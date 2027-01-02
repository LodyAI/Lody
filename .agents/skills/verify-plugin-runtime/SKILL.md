---
name: verify-plugin-runtime
description: Model-check Lody plugin runtime state-machine refinement, temporal liveness, production TypeScript --trace replays, and negative controls across ClientPluginHost, reactive reads, workflow sharing, and daemon plugin lifecycle/vault boundaries.
---

# Verify Lody Plugin Runtime State Machines

Use when changing client extension lifecycle reconciliation (`ClientPluginHost`, `WorkspaceClientPlugins`, `PluginRoute`), reactive workspace reads (`raw-snapshots.ts`, `workspace-client.ts`, `queries/plugins.ts`, `identity.ts`), portable workflow sharing (`lib/workflow-sharing/{model,workspace}.ts`), or daemon plugin settings/vault boundaries (`plugin-catalog-card.tsx`, `plugin-machine-config.ts`, `plugin-registry.ts`, `identity-plugin-vault.ts`).

## Run

From the repository root, pass an external `--tools` directory outside the repository worktree so `package.json` and `pnpm-lock.yaml` never take verifier-only dependencies:

```sh
TOOLS_DIR="$(mktemp -d)" && node .agents/skills/verify-plugin-runtime/scripts/verify.mjs --tools "$TOOLS_DIR" && rm -rf "$TOOLS_DIR"
```

Add `--require-all-subjects` once all sibling PR stacks (`#5689` and `#5695`) are merged into the target branch to require live `--trace` execution for every subject without `SKIP_SIBLING_STACK` notices.

Exit `0` means all three verification stages passed:

1. **Stage 1 — Exhaustive TLC Refinement & Temporal Liveness**: Copies `models/*.tla.ts` into a disposable `os.tmpdir()` scratch folder linked to `--tools/node_modules` and runs `tla-ts` (`TLA.refines`, `TLA.fair`, `TLA.leadsTo`) across all four implementation-to-abstract pairs.
2. **Stage 2 — Production TypeScript `--trace` Replay**: Bundles the real production TypeScript/TSX modules with `esbuild` into the scratch folder, executes multi-step lifecycle and fault scenarios, records observed state transitions as JSON traces, and validates each trace with `tla <ImplModel.tla.ts> --trace <trace.json>`.
3. **Stage 3 — Negative Controls**: Injects the 11 historical state-machine and liveness mutations across the models and live `esbuild` production bundles, asserting that `tla` exits non-zero with a counterexample or trace mismatch on every mutation.

## Covered Models and Contracts

- `AbstractClientHost.tla.ts` / `ImplClientHost.tla.ts` ([Spec](../../../specs/plugin-system.md), [failure containment](../../docs/failure-containment.md)):
  - Independent `Promise.allSettled` sibling teardown when a peer cleanup throws (`closingAlwaysReleasesHealthySiblingB`).
  - Value-identity `hasActiveInstallation(sourceKey, pluginId, digest)` surviving catalog record allocation refreshes.
  - `PluginRoute` distinguishing `'resolving'` (`revision === 0`) from settled `'not_installed'`.
- `AbstractReactiveRead.tla.ts` / `ImplReactiveRead.tla.ts` ([plugins README](../../../packages/components/src/plugins/README.md)):
  - Stale-while-revalidate monotonicity (`noReadyToLoadingRegression`) under recurring 2s background polls.
  - Referentially memoized synchronous slice reads without redundant `structuredClone` churn.
  - `raw-snapshots.ts` `closeEpoch` fencing and mid-flight `dirty` re-triggering (`activeReadEventuallySettlesLatestRevision`).
  - `canonicalJsonKey(target)` lease deduplication across key insertion orders (`singleSharedLeaseForCanonicalTargets`).
- `AbstractWorkflowSharing.tla.ts` / `ImplWorkflowSharing.tla.ts` ([workflow update identity](../../notes/implemented/feature/2026-12-09-workflow-update-identity.md)):
  - Interrupted `pending` update recovery requiring both `local === row.baseline` and `remote === row.baseline` before marking `'unchanged'`.
  - `'adopted'` provenance preservation across fast-forward updates and non-destructive workflow removal, plus non-throwing preservation of foreign-owned prompt shortcuts during multi-row removal.
- `AbstractDaemonPlugin.tla.ts` / `ImplDaemonPlugin.tla.ts`:
  - Host enablement switch (`isPluginRowEnabled`) remaining checked and actionable (`'disable'`) in `pending_configuration`, `start_failed`, and `faulted` phases (`turnOffAlwaysReachesDisabled`).
  - Non-secret `scope: 'machine'` configuration readback via `machineConfig.readNonSecretMachineValues()` without exposing `type: 'secret'` fields.
  - `identityPluginVault` isolating `read()` (`create = false`) from concurrent `write()` (`create = true`) while converging concurrent writers onto one wrapping key (`concurrentVaultWriteAlwaysSucceeds`).

## Boundaries and Limits

This verifier performs finite-state model checking and targeted `esbuild` production boundary trace replay in Node.js (`tla-ts` embeds its own TypeScript TLC engine and writes all scratch artifacts outside the repository). It does not replace full multi-process Electron/Rust daemon E2E tests, real IndexedDB browser quota tests, or Loro network sync proofs.
