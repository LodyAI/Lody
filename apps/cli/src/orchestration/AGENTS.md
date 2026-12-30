# MCP Session orchestration

Root/CLI rules apply; `specs/session-orchestration.md` owns behavior.

- `operation-store.ts` is the shared machine-local WAL SQLite source of truth.
  Key: `(requesterSessionId, operationId)`; foreign Session lookup must be
  indistinguishable from absence. Operation finalization and Inbox result insertion
  are one transaction. Manual target Stop stays queryable but never queues a receipt; persist its cause atomically. Cleanup retains retired ids; accepting them again is forbidden.
  Result/system-Turn ids include both key parts, never the Session-scoped
  `operationId` alone.
- Target input creation is fenced by the SQLite item-materialization claim.
  Acceptance owns new claims; the lease Worker adopts absent or expired claims,
  and clean pre-dispatch transient failures may release their own claim token.
  Loro history clears claims, and `updateItems` monotonically preserves
  `inputDurable`. Before replaying a missing Turn, confirm authority: OSS and
  Cloud same-machine daemon targets flush the authoritative daemon repo
  ([availability trade-off](../../../../.agents/notes/implemented/architecture/2026-11-21-cloud-same-machine-recovery-authority.md)); remote
  or cold Cloud targets require Streams catch-up. Materialization runs in scoped
  `FiberMap` fibers with Effect Clock timeout and bounded concurrency so slow
  syncs never block unrelated reconciliation; retries arm bounded backoff and
  recheck the fixed user Turn id first.
- Successful item completion copies visible assistant text into an 8,000-token (48 KiB cap)
  `output` preview; the store bounds completions to 128 KiB and keeps the synced history copy
  at 8 KiB per item in the legacy strict shape ([previews](README.md#output-previews)).
- Operation files hold prompts and assistant output; keep them account-private
  (0700/0600 on Unix).
- Create Operations freeze each target's effective dispatch config at
  acceptance; recovery must not re-read mutable requester history defaults.
  Full content stays in the target Session history.
- Accepted Operations freeze `requesterUserId`, `sourceTurnId` and notification origins; `requesterSessionId` names
  its source. Recovery uses that user for attribution/authorization and the current owner
  Machine credential to execute. Completion preserves userId. Matching includes both ids, kind,
  and fingerprint; reuse from another Turn is `OPERATION_ID_REUSED`, not a retry. A same-Turn
  identical single create under a new id adopts the active original.
  Author/attachment snapshots in `operation_authors` / `operation_inputs` freeze atomically.
  Missing authors retain frozen Session/Turn provenance, never human identity.
- `operation-coordinator.ts` is owned only by the local Host-lease Worker. MCP
  subprocesses may accept Operations but never schedule completion Turns.
- Loro and SQLite watches only signal changes. Scan active Operations, durable Inbox
  intents and unsettled progress once on startup/lease acquisition.
  [Watch failures](README.md) keep Inbox available. Poll every five seconds,
  retry watches with capped backoff and rescan on replacement. Only events reset
  backoff. Stop cancels both.
- Synchronous Inbox startup failure disables only Inbox orchestration. Keep ordinary
  dispatch available, reject Inbox-dependent tools before storage access, report no
  Inbox turn work (schedules must not wait on it), and report a runtime warning. Coordinator owns capped startup retry and cancels it on stop;
  incompatible schema/protocol never auto-retries or receives degraded writes.
- Coordinator owns ONE connection from start to stop. Watch wakes are
  leading-edge coalesced; never do store work per raw fs event.
- The MCP server holds ONE lazy store connection with `maintenance: false`.
  Current-schema detection is read-only; migration locks only when needed.
  The daemon owns open-time repair/cleanup. Never reopen per call.
  See [README](README.md).
- One scoped connection is shared by repositories. Transactions are synchronous; never await
  or return Effect/Promise inside them. WAL has one writer; writes use `BEGIN IMMEDIATE`. Subprocess
  boundaries wrap store calls in `runWithOperationStoreBusyRetry` (bounded
  async backoff; exhausted retries surface as retryable `STORE_BUSY`). Daemon
  paths must not add blocking waits on top of the driver's `busy_timeout`.
- `operation-model.ts` is the reduced executable race model. Update its bounded
  exploration and concrete traces whenever scheduling semantics change.
- Receipts coalesce into one intent when idle, unpaused and released; busy Sessions wait
  for normal release. Claim requires a wakeable result and freezes all available members.
  Later arrivals wait; pause, empty queues and duplicates cannot wake. Read acknowledgement
  consumes only unclaimed rows (`claim IS NULL`), keeping claimed batches and `operations` intact.
- Automatic batches deeper than `LODY_MAX_CHAIN_DEPTH` keep their results queued and
  are reported to the human once ([chain cap](README.md#chain-depth-cap)).
- The Inbox continuation prompt and `batchPreview` header only describe the delegated
  results: what they are, that they are reference data, and where omitted ones are read.
  They must not tell the agent to review, verify or re-dispatch them, nor to skip doing
  so: any such instruction steers every batch, and a review request starts another pass.
- `inbox/service.ts` is native Effect v4. Scope owns its signal/fibers and repository connection;
  one per-Session admission covers Stop, fresh input acceptance and actual transport start.
  Preserve [Roost outcomes](README.md#roost-turn-settlement) across retries.
  Core imports no platform/consumers; registered bridges execute. Submit/settle through execution owners.
  Retry independent receipts and prepare independent batches even after another fails; retain failed
  receipts and report the combined Cause without making it a prerequisite for workspace scanning.
  Shared SQLite BUSY ends that pass and arms one scope-owned asynchronous retry; it never fences explicit admission.
  A launch that returns while its intent is still pending arms a scope-owned relaunch backoff
  (1 s doubling to 30 s); other wakes skip that intent, and a release in the same Session retries it at once.
- Stop pauses queues; legacy Stop cancels execution. Fresh human/
  Agent-chat clears pause; Host `automation` cannot and yields to humans. Never
  revive canceled execution or discard prepared input. Automation release proof
  requires an execution receipt, not input-ended.
- Fixed batch claims and submission fence precede synchronous transport start under the
  same gate, with no await between. Post-fence uncertainty never replays, including
  human-plus-batch stale-ACP recovery. Retry failed settlement only, never the request.
- Physical resource release differs from waiter exit. Keep immutable execution IDs,
  shared close receipts and full Cause. Unconfirmed release must
  not block successors or shutdown: detach the failed Agent before returning the slot,
  report it and attempt bounded background cleanup using only the old handles.
  Startup retires interrupted input as unknown without replay and clears legacy blocks.
  Coordinator recovery calls `recoverClose`, not cached failed `close`. Release finishes
  input; a still-pending turn `withdraw`s before submit/acquisition. An encrypted continuation
  may `narrow` its own prepared, unfenced batch; removed results return to the queue unconsumed.
- Inbox v2 removes Delivery APIs/data, not Operations/retired IDs. Preserve queued
  input/results, pause, unknown evidence and monotonic sequences. Host v3
  rejects old workers before storage; end prior Workers before handoff. Passive
  results are not busy. Never journal process identities or let cleanup state gate admission.
- Create and chat Operations may maintain one stable `role: system` `operation_progress`
  Turn in the requester Session, written only by the Host-lease Worker, never by MCP
  replicas. It is durable UI state, never agent input/dispatch. Merge duplicate rows through
  HistoryWriter without raw alias writes. Publish cards only from materialized Session/UserTurn evidence or an existing
  target, and merge status monotonically by exact target.
  Progress failures must not fail acceptance, materialization, cancellation, finalization,
  result persistence, or target cancellation. Set `progressMessageId` only on covered create Operations;
  chat completions keep reply cards and uncovered creates retain fallbacks. Root cancellation,
  errors, and deadlines do not terminate targets. Result consumption does not end reconciliation:
  retain it through target terminal state and local Loro flush, and preserve it through SQLite
  cleanup/restart. Missing evidence or writes retain an owned retry and never wake the agent.
  Unchanged progress must return before `updateHistory` / `Mirror.setState` to prevent
  self-waking loops. Test with real Mirror subscriptions.
- Missing Session metadata, a recoverable tombstone, or an unsynchronized
  Machine Flock document is uncertainty, not permanent absence. Keep the item/result pending until positive evidence or deadline.
- Deadlines finish the root with item `TARGET_TIMEOUT` results but never cancel
  target Turns. Operation cancel is the only best-effort remote-cancel path.
- Store paths require explicit machineId (`getLodyOperationStorePath` has no default),
  resolved by MCP from trusted Session context, never its environment or a fallback.
- `session_create_many` and `session_chat_many` target writes bypass cooperative
  Session/Turn quotas. Preserve the bypass in both MCP-process materialization
  and daemon recovery replay; otherwise quota rejection degrades into a false
  `TARGET_TIMEOUT`.
- `standalone: true` create Operations persist terminal item state into `items_json` inside
  `LodyOperationStore.finish` once target input is durable, skip Inbox wake-ups, and settle
  `operation_progress` cards at `'created'` rather than `'succeeded'`.
- Tests use injected clocks and explicit reconciliation/idle barriers.
