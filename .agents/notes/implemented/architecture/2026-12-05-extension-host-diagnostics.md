# Structured lifecycle and fence diagnostics for internal machine extensions

Status: implemented
Translation: current

[中文](2026-12-05-extension-host-diagnostics.zh.md)

## Abstract

`PluginHost` already separates unfinished callbacks, in-progress cleanup and failed cleanup behind a process-owned generation fence, yet `inspect` previously collapsed every non-running host state into `Faulted` and returned empty `logs`. Operators and users could not tell whether an extension failed during startup, was still draining a callback, hung in cleanup, or remained fenced after a cleanup error. `PluginHost`, `Registry`, the machine RPC inspection schema, and `PluginInspector` now project bounded lifecycle phases, sanitized last errors, active work labels, restart blockers, recovery actions, and bounded per-extension logs without changing execution authority or adding a monitoring subsystem.

## Decision and evidence

- **Separate unfinished teardown from failed completion across host, registry and UI.** [`plugin-host.ts`](../../../../apps/cli/src/plugins/workflow/plugin-host.ts) tracks labeled in-flight work (`start`, `service`, `event: <type>`, `<kind>: <descriptorId>`, `uninstall`, `cleanup`) and reports `Stopping` (`draining` or `closing`) while teardown is still running without recording a synthetic error. Only settled failures (`start_failed`, `cleanup_failed`, runtime `faulted`) enter `Faulted` and populate `lastError`.
- **Carry owner liveness on the retiring generation fence.** `retiringGenerations` retains a read-only stage snapshot and an `isOwnerAlive` predicate alongside the completion promise. When cleanup throws on a live host, `restartBlocker` is `cleanup_failed` and explicit `reload` or `disable` retries `runtime.close()`. Once the owning host has been disposed, no live handle can retry that cleanup, so a successor host reports `retired_cleanup_failed` and directs recovery to restarting the daemon.
- **Revoke persisted catalog enablement and grants before awaiting `disable`, and run sibling teardown independently.** In [`plugin-registry.ts`](../../../../apps/cli/src/plugins/workflow/plugin-registry.ts), `disable` commits `enabled: false` and clears `declaredGrant` before awaiting teardown, runs `workflow.remove` and `host.disable` independently so an MCP release failure never leaves host authority active, and still propagates incomplete shutdown to the caller. Failed `reload` or fenced replacements skip redundant automatic `launch(old)` retries.
- **Bounded, secret-free diagnostic buffers.** `PluginHost` keeps at most 200 single-line log entries per extension across at most 128 tracked extension keys, evicting inactive entries first and clearing removed extensions. Missing-configuration blockers expose field names (`missingFields`) derived from `configured`, never secret or machine-scoped values.

## Blast-radius contract

| Question      | Contract                                                                                                                                                                                                                                                                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trigger       | Startup throws, background `service` rejects, an event/tool exceeds the 2 s teardown wait, or `cleanup` / MCP subprocess termination throws.                                                                                                                                                                                                    |
| Spread        | Scoped to the single `(workspaceId, machineId, pluginId, dataDir)` generation; sibling extensions and unrelated hosts continue starting and stopping independently.                                                                                                                                                                             |
| Recovery      | `draining` and `closing` clear their fence automatically when the underlying promise settles; `cleanup_failed` on an active host clears when explicit `reload` or `disable` succeeds; `retired_cleanup_failed` ends at daemon exit.                                                                                                             |
| Base behavior | Previously `host.inspect` returned `Faulted` whenever `!g \|\| g.faulted` with `logs: []`, `disable` left `enabled: true` and `declaredGrant` on disk if teardown timed out, and `reload` re-ran `launch(old)` on failure.                                                                                                                      |
| Hazard        | `internal-machine-runtime.ts` clears `uninstall` once it succeeds and retains `cleanup` on throw so explicit retry never duplicates `onUninstall` while retrying failed `cleanup`.                                                                                                                                                              |
| Results       | Diagnostic fields on [`pluginInspectionSchema`](../../../../packages/shared/src/plugins/machine-rpc.ts) are optional so older daemons and newer renderers remain wire-compatible; failed control calls in [`plugin-inspector.tsx`](../../../../packages/components/src/components/settings/plugin-inspector.tsx) immediately re-read `inspect`. |

## Rejected alternatives

- **Treating the 2 s teardown timeout as a cleanup error.** Recording a timeout as `cleanup_failed` blurs an in-flight callback that will finish cleanly a second later with a thrown cleanup handler that will never clear by waiting.
- **Force-clearing a retired host's failed cleanup fence on replacement.** A failed `cleanup` in a disposed host did not confirm release of external handles or storage locks; bypassing the fence risks overlapping writers in the same daemon process.
- **Streaming unbounded stdout/event traces.** Internal extensions execute in-process callbacks; a bounded ring buffer of lifecycle transitions and sanitized failures answers why an extension stopped or cannot restart without log-volume amplification.

## Verification and limits

- Host phase transitions, retiring-fence projection across successor hosts, bounded logs, and retryable versus retired-host cleanup failures are pinned in [`plugin-host.test.ts`](../../../../apps/cli/src/plugins/workflow/plugin-host.test.ts).
- Registry synthesis for missing configuration fields, startup failures, grant/enablement clearing during stalled `disable`, and retryable cleanup failures is pinned in [`plugin-daemon.test.ts`](../../../../apps/cli/src/plugins/plugin-daemon.test.ts).
- Wire schema compatibility is pinned in [`plugins.test.ts`](../../../../packages/shared/tests/plugins.test.ts), and `PluginInspector` action gating and recovery controls are pinned in [`plugin-transcript.test.tsx`](../../../../packages/components/tests/plugin-transcript.test.tsx) and [`PluginInspector.stories.tsx`](../../../../packages/components/src/stories/PluginInspector.stories.tsx).
- [`internal/index.ts`](../../../../apps/cli/src/plugins/internal/index.ts) ships bundled `instabox` and `feedback-triage` machine definitions; stalled-teardown and retired-host cleanup fault injection remain covered through synthetic machine definitions so deterministic failure triggers stay independent of external sandbox or SQLite setup.
