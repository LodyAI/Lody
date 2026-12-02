# apps/cli/src/agent/runtime

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

Native Effect v4 L3 ACP session runtime (`session-runtime.ts`) and its temporary Promise bridge (`legacy-facade.ts`).

## Boundary invariants

- Modules in `runtime/` (`session-runtime.ts`, `legacy-facade.ts`) must never import `@agentclientprotocol/sdk`, `@agentclientprotocol/sdk/*`, or `acp-extension-core`. Consume only protocol-neutral `@lody/shared` and `@lody/shared/agent-domain` contracts.
- `session-runtime.ts` is a pure Effect v4 kernel: never call `Effect.run*`, `ManagedRuntime.run*`, `new Promise`, `setTimeout`, or `setInterval` inside it. All waiting, deadlines, periodic warnings, and transport retries must use Effect `Clock`, `Deferred`, `SubscriptionRef`, `Ref`, `Scope`, and `Schedule` so `TestClock` drives every workflow deterministically.
- `lifecycleRef` (`Ref<RuntimeLifecycleState>`: `Open -> Closing -> Closed`) is the single atomic owner of shutdown and raw-execution admission. `shutdown` must preserve unblock-before-join ordering: transition to `Closing` so new `trackRawExecution` admissions fail with `AgentRuntimeClosedError`, bound initial drain by `drainBudgetMs`, invoke `closeProtocolSession` then `closeWireTransport` to unblock wedged I/O, and memoize concurrent `shutdown` calls on one `Deferred` receipt.
- `foregroundTurnRef` (`Ref<ForegroundTurnState>`: `Idle | Active`) enforces at-most-one active foreground turn per session (`AgentTurnAlreadyActiveError`), wraps the entire turn inside `trackRawExecution`, keeps a closed `ForegroundTurnError` union without `unknown` erasure, and wakes an active waiter with `AgentTurnAbortedError` on `abortActiveTurns`.
- `legacy-facade.ts` (`AgentSessionRuntimeLegacy`) is the single `@deprecated` Promise compatibility entry for unmigrated `AgentClient`, `Session`, and `SessionExecutionService` callers; delete it once L4/L5 compose `AgentSessionRuntime` directly. Its `shutdown()` is memoized and idempotent, guards post-dispose calls, and must be awaited by `Session.terminateOnce()`, `createAcpClient` startup-error cleanup, and `shutdownLocalAcpAgent`.
- Classify submission failures via `getSubmissionOutcomeFromError(error)` from typed `AgentSubmissionRejectedError` / `AgentSubmissionTransportAmbiguousError` causes rather than mutable state on `AgentClient`.
