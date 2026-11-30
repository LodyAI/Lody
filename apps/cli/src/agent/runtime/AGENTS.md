# apps/cli/src/agent/runtime

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

Native Effect v4 L3 ACP session runtime and capability port assembly.

## Boundary invariants

- Modules in `runtime/` (`session-runtime.ts`, `port-assembler.ts`) must never import `@agentclientprotocol/sdk`, `@agentclientprotocol/sdk/*`, or `acp-extension-core`. Consume only protocol-neutral `@lody/shared` and `@lody/shared/agent-domain` contracts.
- `session-runtime.ts` is a pure Effect v4 kernel: never call `Effect.run*`, `ManagedRuntime.run*`, `new Promise`, `setTimeout`, or `setInterval` inside it. All waiting, deadlines, periodic warnings, and transport retries must use Effect `Clock`, `Deferred`, `SubscriptionRef`, and `Schedule` so `TestClock` drives every workflow deterministically.
- `legacy-facade.ts` (`AgentSessionRuntimeLegacy`) is the single `@deprecated` Promise compatibility entry for unmigrated `AgentClient`, `Session`, and `SessionExecutionService` callers; delete it once L4/L5 compose `AgentSessionRuntime` directly.
- `shutdown` must preserve unblock-before-join ordering: reject new `trackRawExecution` admissions with `AgentRuntimeClosedError`, bound initial drain by `drainBudgetMs`, invoke `closeProtocolSession` then `closeWireTransport` to unblock wedged I/O, and memoize concurrent `shutdown` calls on one `Deferred` receipt.
- `port-assembler.ts` resolves overlapping capabilities strictly in order: ACP v2 Stable (P1) ahead of capability-gated ACP v2 Unstable (P2) ahead of `acp-extension-core` fallback (P3), while composing Lody-unique extension ports (`goal`, `rateLimits`, `mcpApps`) alongside either protocol version.
