# Separate Loro's live-heap and linear-memory limits, and recover or restart on them

Status: implemented
Translation: current

[中文](2026-11-30-loro-wasm-budget-recovery.zh.md)

## Abstract

After the loro-crdt 1.19.1 upgrade, the daemon gave live heap and WebAssembly linear memory
the same 512 MiB limit. Linear memory never shrinks, so one spike or some fragmentation put it
at 613 MiB, and from then on Loro rejected operations with
`MemoryLimitExceeded:kind=global_budget`. Nothing in Lody reacted, and the daemon stayed broken
for hours ([#3570](https://github.com/LodyAI/Lody/issues/3570)). Linear memory now has its own
2 GiB limit. Pressure on either metric, and every global-budget rejection, unload idle docs and
reclaim at once. When linear memory passes 2 GiB, or the heap stays over 512 MiB after that
pass, a supervised daemon drains turns for a bounded time and restarts; a foreground
`lody start` keeps running degraded. Loro's own retention is
unchanged, so a single very large working set can still force restarts.

## Decision

`packages/shared/src/loro-wasm-budget.ts` exports `LORO_WASM_MAX_HEAP_BYTES` (512 MiB) and
`LORO_WASM_MAX_LINEAR_BYTES` (2 GiB). The soft watermarks stay at 200 and 160 MiB. Every
caller compares each metric with its own constant. The renderer's eager-sync worker uses the
same budget.

`readLoroWasmMemoryStats` (`apps/cli/src/lib/loro/wasm-runtime-health.ts`) reads
`globalMemoryStats()`. That replaces the daemon's read of `WebAssembly.Memory`, together with
the production-only `loro-crdt/bundler/loro_wasm_bg.wasm` import and the
`__LODY_BUNDLED_LORO_WASM__` flag, because the Loro export works in every entry. The
`[wasm-heap]` line logs both metrics, and each metric warns once per threshold against its own
limit.

`lib/loro/wasm-memory-recovery.ts` holds one recovery instance per process, because a process
has one Loro instance across all workspaces. Each `MachineRuntime` registers its
`SessionGCManager.evictIdleForWasmPressure`. A pass runs every evictor, then
`reclaimGlobalMemory(160 MiB)`. A pass started by a rejection, or one that leaves the heap over
512 MiB, also runs `tryReclaimGlobalToBudget`. A sweep becomes a pass when live heap reaches
75% of 512 MiB or linear memory reaches 75% of 2 GiB. Doc opens (`getOrCreateSessionDoc`), ACP
history flushes and unhandled rejections report global-budget errors through
`reportIfLoroMemoryLimit`. A pass waits at most 60 seconds for evictors, so a hung cleanup cannot block the restart decision. The pass is single-flight, and reports within 5 seconds of a finished
pass do not start another, so a burst of rejected writes costs one pass.

A restart is requested once per process: by a pass that finds the linear ceiling crossed, by
the 10-minute heap sampler, or by `tryReclaimGlobalToBudget` still throwing. Passes keep running
after the request. `handleLoroMemoryRestart` (`commands/start-shutdown.ts`) acts on it only when
a supervisor will relaunch the Worker, which `start.ts` knows from its supervisor identity
(daemon runner, which systemd and launchd start, or Electron). A foreground `lody start` has
nothing to relaunch it, and Loro still admits operations that fit in reserved pages, so it
records the `loro_wasm_memory_degraded` warning and keeps running. A supervised Worker records
the `loro_wasm_memory_restart` runtime issue, calls `drainMachineTurnsForRestart`, and then runs
the same `shutdownController.shutdown` as a trap, with exit code 1. The drain closes the process-wide turn admission gate
(`session/machine-turn-admission.ts`), so new turns stay pending for the next process, and
`resumeMachineTurns` cannot reopen it. It waits up to 5 minutes past the linear ceiling, where
operations that fit in reserved pages still succeed, and up to 30 seconds over the heap
limit, where every write is rejected. Shutdown stops whatever is still running.

The shutdown controller forces an immediate exit only for a repeated OS signal. A second internal
request joins the cleanup already in flight. Before this, a remote upgrade waiting for idle saw
the same last turn finish and called `shutdown` during the memory restart's cleanup. That second
call forced exit before `lody/managed-drained` was sent, and the managed daemon then marked the
upgrade `blocked`. A joining request's lifecycle exit code (for example the upgrade's 43) replaces
a generic 0 or 1 that the first request carried, because one drained cleanup serves both. The
exit code is read when the process exits, after the telemetry flush, so a request that joins
during the flush still counts.

## Discoveries

- loro-crdt 1.19.1 throws an `Error` named `MemoryLimitExceededError` with
  `code: 'MemoryLimitExceeded'` and `kind: 'GlobalBudget'`. Its message contains
  `MemoryLimitExceeded:kind=global_budget`, which survives wrappers that keep only the message.
  The rejection happens before allocation, so documents remain usable. This is pinned in
  `wasm-runtime-health.test.ts`.
- `wasmLinearMemoryExceeded` is a field of `globalMemoryStats()`, not a separate function. It
  stays true for the life of the instance.
- After a document is freed, `allocatedHeapBytes` does not reliably fall by that document's
  size. In a probe with a small budget, the heap rose after `free()` following a rejected
  import, and `tryReclaimGlobalToBudget` still threw. The recovery tests therefore use an
  injected reclaimer, and only the rejection contract is tested against the real instance.

## Alternatives

- **Raise only the shared 512 MiB limit.** Rejected: it keeps one constant for two metrics
  with different behavior, so warnings and GC pressure kept comparing never-shrinking linear
  memory with a live-data limit.
- **Treat `MemoryLimitExceeded` as a trap and restart immediately.** Rejected: documents stay
  intact and an eviction pass usually recovers. Restarting would also cut running turns that
  could still finish.
- **Exit a foreground `lody start` too.** Rejected: nothing relaunches it, so a machine that
  could still run most operations would go offline until someone restarts it by hand.
- **Restart without draining.** Rejected for the linear ceiling: operations that fit in
  reserved pages still succeed, so running turns usually complete within the bound.
- **Read `WebAssembly.Memory` as before.** Rejected: it reports only linear memory, which
  cannot show whether eviction helped.

## Verification

- `apps/cli/src/lib/loro/wasm-runtime-health.test.ts`: the configured budget, the recoverable
  global-budget rejection and its classification, live heap shrinking apart from linear memory,
  and per-metric warnings.
- `apps/cli/src/lib/loro/wasm-memory-recovery.test.ts`: eviction across workspaces before
  reclaim, failure isolation between evictors, the bounded wait for a hung evictor, a
  restart when the heap stays over budget with passes continuing afterwards, a restart past
  the linear ceiling, burst coalescing, and the bounded turn
  drain that resume cannot reopen.
- `apps/cli/src/commands/start.test.ts`: a waiting-for-idle upgrade joins the memory restart
  and exits once with 43 after cleanup (it fails with the earlier forced exit), also when it
  joins during the telemetry flush, and an
  unsupervised process keeps running and admitting turns.
- `apps/cli/src/lib/session-gc-manager.test.ts`: either metric triggers the 2-minute pass, and
  a pressured sweep is handed to process-wide recovery.
- Not verified: a real 2 GiB linear-memory crossing, and a full daemon drain, upgrade
  handoff and restart under load.
