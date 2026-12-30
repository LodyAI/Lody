# Session Inbox proof obligations

These obligations implement the availability request under the existing [Session orchestration Spec](../../../specs/session-orchestration.md#idempotent-message-consumption). They do not change execution authorization or allow unknown work to replay.

## Boundary and assumptions

Clients publish immutable input identities. History, full-payload RPC, activation metadata and user receipts can reach one execution host in different orders. Inbox SQLite belongs to that host; clients do not each own an executable Inbox replica. Each of two concurrent clients publishes one message; ID 2 is the fixed metadata LWW winner. This abstracts independent document/channel arrivals, not arbitrary reordering within a causal CRDT import. Receipt presence does not prove cryptographic authorization; the existing verified access/signature guards remain required and are outside these models.

The serialized host watcher owns the append-only negative-ack map. A host-lease/process-exit barrier excludes concurrent execution hosts before epoch handoff. SQL fixtures assume that barrier; they do not produce it. An old input may remain unknown or explicitly failed without affecting independent input. A permanent partition cannot guarantee its remote execution. A wholly unwritable store cannot safely authorize unrecorded execution.

## Obligations and current evidence

| ID | Expected result | Evidence |
| --- | --- | --- |
| R01 | Duplicate input, release or Stop cannot restart old work or pause a successor. | Native SQLite in all 336 command timelines, plus submission safety and duplicate-finish source traces. |
| R02 | A usable body and verified execution authority precede actual start. | Delivery model checks body/receipt presence; production start fences remain. Cryptographic authority itself is not proved here. |
| R03 | Stop metadata waits for its matching control request and targets exactly its named input. | 140 decision snapshots cover legacy IDs, Stop vs Interrupt, matching requests, seen markers and durable acknowledgements. Removing the identity or acknowledgement guard is caught. |
| R04 | Stop before final admission prevents start; cancellation after start never proves non-delivery. | Real Effect/SQLite Stop trace, final-fence mutation, native timeline enumeration and unknown-outcome trace. |
| R05 | An old epoch/release cannot start or clear a successor; fresh explicit input and future results remain eligible. | All 336 native SQL timelines include old-owner refusal, delayed duplicate Stop/release and future-input/result checks. |
| R06 | A local receipt failure must not skip independent retries or workspace scanning. Failed records and causes remain. | Current scheduling safety/progress pass; real trigger and native capacity faults allow B to start while A remains failed, and a fresh input in A itself can submit during that failure. A failed pause callback does not skip B release/C settlement. Failed prepare/diagnostics/launch cannot poison later Inbox use. Old blocking scan is caught. |
| R07 | A reported failed identity stays excluded after another timeout or a new producer activation, while a fresh ID remains eligible. | Current delivery safety/progress pass. Actual recovery, history and RPC selection retain both failures; scalar removal does not revive them. An old timeout cannot mark a newer activation. Deleting the map write is caught. Source witness stops at selection, not actual Agent execution. |
| R08 | The original reply-gate deadline or disposal releases existing waiters even if pre-open I/O never returns. Timeout preserves live assistant metadata; disposal cancels late callback steps before finalization marks the entry finished. | Gate safety/temporal profiles pass without disposal fairness. Real gate source checks and owning Vitest cases cover deadline, disposal, late completion, successor isolation and broken diagnostic/cleanup sinks. Old blocking behavior and missing late-write fence are caught. |
| R09 | Under eventual delivery and fair local steps each modeled input completes or has an explicit failure. Permanent loss of input 1 cannot prevent input 2 reaching such an outcome. | Full BFS temporal checks pass. Fairness is per enabled arrival/processing step; output progress does not assume a future Stop. The first permanently lost input may remain deferred; frontend draft visibility is not proved. |
| R10 | Recovery must not poison future Inbox input or silently replay unknown work. | Native fresh-input/result checks, retained settlement repair, scope-local Stop veto and unknown non-replay. Full database outage/draft retention/device reconnect are outside acceptance scope. |
| R11 | A shared SQLite lock bounds each scan to one blocking attempt and retains other work until unlock. | `BusyScan.tla`, native contention replay and TestClock. |
| R12 | An unavailable Roost projection cannot prevent a requested Stop or a committed outcome from settling. The first decision wins and an older repair preserves a newer processing claim. | `TurnSettlement.tla` checks safety and progress with no index or provider fairness. The source replay exercises 18 callback, Stop and pointer combinations with a failed history write and SQLite reopen. |

## Slices and interpretation

`Model.tla` keeps the two-session scheduling slice: one submitted A batch, retained failed settlement, B worker/slot/batch, one B Stop, at most two B starts and coalesced wakes. `IsolateRetries=TRUE` now describes production. The legacy progress config restores the former scan failure. Fair wake opportunities abstract the per-intent relaunch delay. Progress assumes one eligible automatic batch with no narrowing or depth limit.

`Delivery.tla` adds two inputs and distinct host observations. `DurableFailures=TRUE` now describes the retained per-ID acknowledgement. Arrival set membership abstracts duplicate transport delivery; actual duplicate admission is checked separately. Expire abstracts the deadline for its own activation, and the source replay checks stale-timeout identity.

`OutputGate.tla` separates waiting/opening/open, callback completion, original deadline, disposal, output and cancellation. The deadline (60 seconds by default) remains live during opening and does not abort metadata creation. Disposal after opening still aborts the pending callback. Late-write safety models the cooperative MessageHandler signal guard, not rollback of an already-issued write. The optional catch-up trigger can make history arrive sooner. The model does not rely on it.

`replay.mjs` runs actual service, execution owner, repository and native SQLite with injected provider starts and a logger port. It includes trigger rejection and native `max_page_count` capacity rejection of a synthetic approximately 1 MiB A diagnostic while B's small writes fit. This is not real OS disk exhaustion. `sync-replay.mjs` enumerates every order of A accept < begin < submit < settle < release interleaved with B acceptance, Stop and lease-safe epoch change: 336 SQL command timelines, not full watcher schedules. `decision-replay.mjs` compiles complete unchanged declarations and recovery/selection method bodies with synthetic document ports and actual policy helpers.

Default verification checks finite safety and weak-fairness progress. A restricted chart or a source-only/safety-only run is not a complete proof. Current failures remain FAIL, infrastructure failures remain incomplete, and broken variants must fail behaviorally. The map grows with failed identities and follows Session retention; arbitrary eviction would authorize an old failed input again. No payloads are retained in it.

No actual Loro/Roost replication, E2EE/device revocation, host-lease producer, native provider process, full UI/mobile/device acceptance, or unbounded implementation refinement is claimed. Full workspace checks require repository dependencies; a focused external tool tree does not replace those checks.

## Shared writer contention

A typed SQLite BUSY failure ends the current connection's pass after its first blocking attempt, retaining untouched records and all original failures. One scope-owned asynchronous retry coalesces wakes, with 250/500/1000/2000 ms delays and a 2000 ms cap. Scope closure cancels it. Explicit new input is not gated by scanner backoff; after unlock it can submit before the next scheduled scan. Row-local faults and small writes during a large row's SQLITE_FULL remain independent.

`BusyScan.tla` models two queued records, a shared writer lock, deferred retry, unlock, explicit admission and scope closure. Its liveness assumes the lock is eventually released and enabled local steps run; it does not prove the disappearance of the native five-second wait. Source replay uses a real second SQLite connection with busy_timeout=0 and TestClock to check attempt count, retained rows and automatic post-unlock consumption without timing luck. Owning Inbox tests additionally cover repeated capped delays, disposal and retained settlement recovery. Restoring scan continuation on shared BUSY is a required failing model/source control.

## Turn settlement during projection failure

[TurnSettlement.tla](TurnSettlement.tla) starts after the execution host has bound one input to its reply. The projection stays ready, failed or blocked. A Stop and a provider callback may race. Neither is required to arrive. Pause and the conditional cancellation decision share one SQLite transaction. Signaling the execution, physical release, exact-ID history repair, metadata cleanup and acknowledgment are separate actions. `first` records the earliest decision for comparison. Only local steps have weak fairness.

The progress claims assume usable control storage, a live matching history generation with both records available, bounded teardown after a Stop signal and an eventually writable primary history lane. The model permits one failed write. Its release state also covers a safe handoff after a decision. It excludes a crash before the decision, an unavailable native process, missing encrypted authority and a permanently missing record.

[turn-replay.mjs](../../verification/state-machines/turn-replay.mjs) compiles the actual Stop, binding, decision and repair methods with TurnControl and the Inbox bridge. It exercises Stop before or after a callback, or no Stop, for three callback outcomes and two processing pointers. Each case fails the first write, reopens SQLite under a new owner, retries repair and rejects a duplicate execution. The dispatch port never returns. Observing an attempt to wait on it fails the witness immediately. The [native regression suite](../../../apps/cli/tests/roost-session-backend-contract-queries-part-2.test.ts) separately exercises the Roost port replaced by a synthetic history port here.

The negative controls connect Stop or repair to index availability, overwrite the first verdict or clear an unrelated claim. Each must violate its own progress or safety property. The complete application, physical provider cancellation and collection of delayed records require separate evidence.
