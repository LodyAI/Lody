# Memory pressure on the CLI daemon

Why `session-gc-manager.ts` and `utils/memory.ts` measure what they measure. Binding
rules live in [`apps/cli/src/lib/AGENTS.md`](../../apps/cli/src/lib/AGENTS.md).

`evaluateMemoryPressure` returns TWO independent verdicts, `evict` and `block`, and
they are deliberately not the same threshold: reclaiming an idle session is invisible
(it is restored on its next turn), while refusing a turn is a user-visible failure.
Every platform below therefore has a wider reclaim condition than its refuse condition.

## macOS

The signal is `kern.memorystatus_vm_pressure_level`, not bytes. WARNING reclaims, only
CRITICAL refuses, and an unreadable level fails open. A byte-threshold fallback would
be wrong: byte estimates cannot see compressor headroom, which is where a Mac's
reclaimable memory lives, so they report pressure on healthy machines.

## Linux

Under a cgroup, `memory.max - memory.current` is NOT headroom. `memory.current` counts
page cache, so a tree scan parks tens of GB of clean cache in it and the cgroup reads
as full while resident memory is a fraction of that. Headroom therefore credits
reclaimable cache and slab (`computeCgroupReclaimableBytes`). Because that estimate
deliberately excludes `active_file`, it is allowed to RECLAIM on its own but refusing a
turn additionally requires a real stall — `memory.pressure` some avg10, or a hard
headroom floor on kernels without PSI. Host `MemAvailable` needs no such corroboration;
it is already reclaim-aware.

## Windows

The commit limit is NOT a hard ceiling. With the default system-managed page file it is
`RAM + current page file size`, and Microsoft documents that Windows grows the page file
once commit charge reaches 90% of the limit, so a healthy machine sits permanently a few
hundred MB under its CURRENT limit. `utils/memory.ts` therefore also measures the page
file configuration (`computeWindowsCommitGrowthBytes`, pure and testable) and refuses
only when `effectiveAvailableCommitBytes = availableCommit + growth` is below a fixed
200 MB floor. The percentage threshold (10% of RAM, clamped to 512 MB-2 GB), raw commit
headroom and low `AvailableBytes` may only RECLAIM.

The floor is Firefox's `browser.low_commit_space_threshold_mb` default
([bug 1711610](https://bugzilla.mozilla.org/show_bug.cgi?id=1711610)); its crash telemetry
put most commit-exhaustion OOMs below 100-300 MB free. Firefox and Chromium both respond to
memory pressure by shedding background work, never by refusing the user's action, and
Chromium's allocator retries a failed commit because page file growth often clears it.
The earlier percentage refusal blocked a 16 GB machine with a fixed page file, 4 GB of
physical memory free and 824 MB of commit left.

The documented system-managed ceiling is `min(max(3 x RAM, 4GB), volume size / 8)`, and
the volume/8 term is load-bearing: it binds on small disks, which are exactly the
machines that do run out of commit. Growth is `number | null`, where `null` means
UNDETERMINED (an unreported volume, or an empty page file enumeration on a machine whose
commit limit exceeds RAM) and drops `effectiveAvailableCommitBytes` so the check fails
open. Collapsing `null` to `0` would manufacture a hard ceiling out of a failed probe.

Physical availability never refuses on Windows at all: the Memory Manager trims working
sets and pages out rather than failing, which is why Chromium, .NET and SQL Server all
treat physical pressure as a shed-caches signal only. `os.freemem()` is already the
physical number (libuv returns `ullAvailPhys`, i.e. free + zero + standby).

Commit numbers come from `powershell.exe`, preferring the documented
`\Memory\Commit Limit` and `\Memory\Committed Bytes` performance counters and falling
back to `Win32_OperatingSystem` (`TotalVirtualMemorySize`/`FreeVirtualMemory` are
`ullTotalPageFile`/`ullAvailPageFile` in practice, but the CIM documentation does not
say so — hence a fallback, not the primary). The timeout is 5s because a 1s budget
expired exactly on the loaded machines the probe exists to measure, and a failed probe
fails open as on macOS. That probe is a process spawn, so it is cached for 30s: at the
monitor's 5s sweep cadence, forcing it would mean roughly 17k `powershell.exe` launches
a day on an idle daemon.

## Loro's WebAssembly heap

Loro runs in one 32-bit WebAssembly instance, and every Session doc the daemon caches lives
there. None of the host signals above see it: a 128 GiB Linux host filled it with no host or
cgroup pressure. Renderer and eager-sync workers use `configureLoroWasmBudget`
(`packages/shared/src/loro-wasm-budget.ts`) with 512 MiB of live heap (`LORO_WASM_MAX_HEAP_BYTES`)
and 2 GiB of linear memory (`LORO_WASM_MAX_LINEAR_BYTES`), reclaiming at 200 / 160 MiB. The CLI
daemon calls `configureCliLoroWasmBudget` (`lib/loro/wasm-runtime-health.ts`), scaling the live
heap limit to 25% of effective host/cgroup memory in `[512 MiB, 2.5 GiB]` and the linear ceiling
in `[2 GiB, 3 GiB]` (leaving 1 GiB below WASM32's 4 GiB trap ceiling for the 5-minute drain),
with `LODY_LORO_WASM_MAX_HEAP_MB` and `LODY_LORO_WASM_MAX_LINEAR_MB` operator overrides and
proportional Loro reclaim watermarks.

The two metrics behave differently, so each is compared only with its own active limit. Live heap
(`globalMemoryStats().allocatedHeapBytes`) shrinks when docs unload. Linear memory
(`wasmLinearMemoryBytes`) is a high-water mark that never shrinks, and Loro rejects a growing
operation once it is past its ceiling. The idle sweep reads both through
`readLoroWasmMemoryStats`. When live heap reaches `wasmPressureHeapBytes` (75% of the active heap
limit) or linear memory reaches `wasmPressureLinearBytes` (75% of the active linear limit), the
sweep hands over to the process-wide recovery in `lib/loro/wasm-memory-recovery.ts`. Routine
pressure passes run `evictIdleForWasmPressure('pressure')` on every hosted workspace, which
collects sessions idle for `wasmPressureIdleTimeoutMs` (2 minutes) with the idle sweep's
eligibility rules, then calls `reclaimGlobalMemory`. A global-budget `MemoryLimitExceeded` from a
doc open or an ACP flush starts `recover('memory_limit')` immediately: it drops the idle delay to
0 seconds and uses `memory_pressure` eligibility (still protecting active turns, running native
work, active goals, pending updates/work, archive-in-flight, and brand-new sessions without an
activity record) before running `tryReclaimGlobalToBudget`. Background SQLite doc compaction
(`lib/loro/sqlite-repo-maintenance.ts`) keeps its per-doc cap at 256 MiB and defers remaining
compactions while either Loro metric is at or above 75% of its active limit. None of this refuses
a turn.

Two states cannot recover inside the process: linear memory past its ceiling, and a live heap still
over its limit after the pass. Either one requests a restart, once per process. When a supervisor
will relaunch the Worker (daemon runner, which systemd and launchd start, or Electron),
`start.ts` stops admitting turns, waits for running turns (5 minutes past the linear ceiling,
30 seconds over the heap limit), and then runs the ordinary shutdown with exit code 1. A
foreground `lody start` has nothing to relaunch it, so it records the
`loro_wasm_memory_degraded` warning and keeps running on later passes. Passes continue after a
restart request in both cases. The idle clock for a doc that only a
reader cached is its last hand-out from `getOrCreateSessionDoc`. Rationale:
[the heap-exhaustion note](../notes/implemented/bug-fix/2026-11-09-loro-wasm-heap-exhaustion.md)
and [the budget recovery note](../notes/implemented/bug-fix/2026-11-30-loro-wasm-budget-recovery.md).

## Two rules learned from a false refusal

Never act on the cached sample — force a refresh once anything looks like pressure —
and re-check with a short delay before failing a turn (`pressureRecheckAttempts`),
because reclaim returns cache within milliseconds. Eviction is bounded per call
(`maxEvictionsPerCall`) because the caller awaits it on the prompt hot path.

The threshold is a safety MARGIN, never "what a turn needs"; do not phrase it that way
to users.

Eligibility read failures retain the affected session and are retried by later collections.
Foreground reclamation waits at most ten seconds; the manager retains one shared operation
until completion. A timed-out caller re-samples pressure before deciding whether to refuse a turn.
