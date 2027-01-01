# Reconciliation feedback

Binding constraints live in [AGENTS.md](AGENTS.md). This page explains why
connection lifetime and change notifications matter to the coordinator.

`operation-store.ts` uses SQLite WAL. Closing the last connection checkpoints
and removes WAL/SHM sidecars. Opening and closing for each reconciliation makes
`operation-coordinator.ts` observe its own filesystem churn. Multiple workspace
coordinators share the machine store and can amplify those notifications.
Per-call MCP opens can also perform maintenance writes and trigger lock contention;
the coordinator owns maintenance, while MCP keeps a read-only schema probe before
any required migration.

The coordinator treats both a failed `fs.watch` call and an asynchronous watcher
error as a lost wake hint. It checks the same open database immediately and every
five seconds. The first retry waits 30 seconds. Each subsequent delay doubles
up to ten minutes until a filesystem event resets it. A fresh subscription
triggers a check for writes during the gap. Stop interrupts the watch and its
retry before closing the database.

`operation-progress-history.ts` projects target execution into a requester card.
With nested A -> B -> C sessions, A observes B, while B contains a card for C.
Mirror notifies subscribers even when a state updater returns unchanged history.
Writing the same card can therefore schedule another reconciliation indefinitely.
The preflight comparison avoids entering Mirror; real writes recompute against
current history so a preflight snapshot cannot overwrite an intervening update.

The real-Mirror regression is in
[operation-progress-feedback.test.ts](../../tests/operation-progress-feedback.test.ts).

## Database startup degradation

Synchronous Inbox startup failure leaves ordinary human dispatch available without Inbox. Dependent MCP tools return retryable `INBOX_UNAVAILABLE` before accessing even cached storage; the local runtime warning clears after recovery or stop.
Temporary failures retry from 30 seconds, doubling to a 10-minute cap; incompatible schema/protocol does not auto-retry. `stop` and `recoverStop` cancel retry.
Partial startup detaches Inbox and drains its resources through the stop owner before replacement, without canceling or waiting for ordinary turns. Unknown input is never replayed; the [Inbox decision record](../../../../.agents/notes/implemented/architecture/2026-10-12-operation-inbox.md#database-startup-degradation) explains the remaining adapter scope.

## Effect and transaction ownership

The native coordinator lives in `coordinator-workflow.ts`; `coordinator-model.ts`
contains pure decisions. `coordinator-activity.ts` owns the scoped queue, coalesced
wake tickets and retry fibers. The old coordinator class is a registered application
entry point, not a second reconciliation loop. Concrete Session/history/OS effects
are in `platform/`; these upstream Promise adapters still require their own migration.

Ordinary coordinator steps compose directly with `yield*`. Deadline,
materialization retry, best-effort progress, per-batch receipt projection and
per-operation reconciliation boundaries inspect failure Causes so one unreadable
Session document cannot block unrelated Operations or Inbox wakes.
Interruption propagates instead of becoming a completed Operation or a warning;
recoverable failures keep the complete Cause. Activity/epoch admission
remains authoritative; immutable repository aliases need no replacement checks.

`OrchestrationDatabase` owns one scoped SQLite connection. Disk and `:memory:` Layers
use the same schema, SQL and repositories. In-memory SQLite is still mutable I/O,
not a pure function; it makes isolated tests reproducible without changing semantics.
Operation and Inbox repositories borrow the same connection. A semantic repository
operation runs one synchronous `BEGIN IMMEDIATE` transaction: reads, conditions and
writes commit together. Transaction callbacks reject Promise and Effect returns;
transport, history writes and waits happen outside the transaction. SQL failures keep
the original cause and a busy/storage/invariant classification. Reopen and multi-Worker
behavior still require disk tests. Session configuration is frozen in intents/batches;
the unused session-row configuration read/write is removed without a schema migration.

`inbox/execution-owner.ts` hides input/batch identity, cleanup terminate handles, raw
requests, submission, settlement and release recovery. Session callers use this
handle rather than SQL. Its `submit` starts transport and records the submitted
receipt; callers cannot manually interleave begin/prepare/submit/settle through the
Legacy facade. Read queries use a plain Effect-valued port interface; concrete SQL
remains in platform, without an unused Service/Layer. `inbox/close-owner.ts` retains the original close receipt and
a raw disposal fiber; independent recovery repairs receipts without repeating requests.
Fleet startup and normal stop use the same phased cleanup owner. Automatic startup
retry first recovers retained resources, then starts a replacement.

## Completion consumption

`inbox/sqlite.ts` indexes results in the existing completion transaction, fixes release
watermarks and persists input/batch/release receipts. `inbox/service.ts` owns coalesced
signals, scoped workers and the shared admission gate. `inbox/legacy.ts` registers the
single host runtime and the unfinished Session adapter. Interrupted executions retire without replay.
The Session layer checks the published claim and the Inbox retains the evidence
for an interrupted Steer until [settlement](#roost-turn-settlement). Startup retires old active inputs and clears legacy
blocks; `blocked` and `inbox_resources` are otherwise neither read nor written. Restart retirement
currently emits a warning rather than a history notice because activation owns SQLite only.

Unconfirmed release returns the slot and detaches the old
Agent before waking a successor. Cleanup gets one background attempt with a five-second
budget; cleanup failure is logged and cannot gate input or shutdown. Cleanup completion
always retries the old execution's release write. Admission retries retirement once for a
slot absent from the service's live execution ID set; a persistent write failure emits a disk-space chat notice instead
of leaving the session dependent on restart. IDs stay live until successful release or
detached retirement, independently of the replaceable turn runtime index. Preparation failure
always drops its matching runtime/current-turn registration and any owned live execution ID,
even if the compensating release rolls back; later admission can retry that stale database slot.
Cleanup addresses only the
retired execution, so it cannot clear a successor's slot. Failed exits grant no automatic
intent, but later wakeable receipts can proceed. Process identities are not journaled;
restart orphan-process cleanup is deferred. The offline recovery command and startup PID
proof are removed. See the [availability decision](../../../../.agents/notes/implemented/bug-fix/2026-10-29-inbox-no-durable-block.md).

Shared SQLite `busy` failures stop the current retry/prepare pass: another receipt cannot acquire the same writer lock, and repeating its synchronous five-second wait would freeze the daemon repeatedly. One interruptible scope-owned retry starts after 250 ms, doubles to a two-second cap, and coalesces scan wakes during backoff. Explicit admission, Stop and submit do not depend on that flag. Successful scanning resets the delay; scope closure cancels the retry. Row-local errors and `SQLITE_FULL` still attempt independent work, retaining failed receipts and full Causes. The native five-second wait for an individual SQL call remains unchanged.

Session admission locks retain waiters and holders until zero references. Projected
receipt caches follow SQLite identities/statuses; release retries own a private receipt.

`session-execution-service.ts` calls the actual prompt primitive while holding admission.
A batch is one system history item plus one model input, even when details require pages.
Inline context intentionally previews at most 50 members and 64 KiB; batch_get reads all fixed members.
`batch-page.ts` returns complete large members in bounded JSON fragments. The execution
owner retains raw requests and full failures; `recoverInboxExecution` retries cleanup.
Coordinator `stop()` now has a shared awaited drain receipt; `recoverStop()` is its
independent retry entry. Old coordinator handoff and per-result execution APIs are removed.
`recoverStop()` invokes the bridge's `recoverClose()` for failed close receipts, using
an independent connection to retry only settlement/release/pause writes. The original
failed close receipt remains unchanged; requests are never resubmitted.

A wakeable receipt grants an automatic intent when idle; normal release grants one for queued wakeable receipts. Inbox-aware Stop cancels queued
human execution eligibility and pauses automatic work. Fresh human or Agent-chat input
clears that pause and carries saved results, and a failed/unreleased execution cannot manufacture another wake. See the
[contract](../../../../specs/session-orchestration.md#idempotent-message-consumption).

#### Roost turn settlement

For local Roost turns, `inbox_turn_history` binds each input, reply and
history generation to a stable execution ID. An accepted Steer transfers
ownership, binds the next pair and records the source's `continued_by`
in one transaction under Session admission. After admission the old output
can flush before the handle exposes the new reply. An accepted Stop follows
the captured execution across that switch. A later stale Stop cannot.

If a failed or delayed open lets ACP create the reply, the first output
commits its captured `userTurnId`. For older local replies with a missing link,
repair requires a retained binding in the same generation. An explicit
conflicting link or a reply owned by another writer cannot be relinked.

Stop pauses the queue and preserves any earlier decision. The final input can
succeed only after its ACP output drains. Uncertain delivery stays
`delivery_unknown`. A restart can retire a submitted Steer linked to the
last released pair, without another Stop. For a published handoff, the same
transaction stores the earlier activation in `resume_after`. This distinguishes
a process interruption from a user cancellation after the claim is gone.
An ordinary prompt keeps its claim until the continuation is durable or
ineligible. It uses the same released binding to close the input and reply
together. Repair acknowledges the binding after both records, the matching
claim, Steer state and any failure notice agree. Once the pair and claim
settle, cleanup retries allow fresh work.
A superseded binding cannot change the new history.

The [restart input](../../../../specs/interrupted-turn-continuation.md) cannot
unpause the Inbox. Its source receipt orders it against fresh human and task
inputs across requesters, including requests that already finished. Admission
and submission both check that order. The original Stop target remains valid
for this direct continuation until the new prompt starts.

Operation results and progress follow the same Steer handoffs. A reply's
`workEnd` starts as `pending`. A targeted finish or repair writes
`continued:<inputId>` or `final`. Closing output alone leaves the disposition
pending. Each completed Roost hop requires a handled input and a terminal
reply. The reader detects repeated input IDs within one execution. Only
legacy replies without this field use the delivery ledger.
The local coordinator reads the pair at one history cursor. It prefers the first linked reply following the
input. When a peer's input sorts after its reply, it checks the Node and Rust
reply IDs and verifies the input link and execution authority. Progress updates use authoritative members to include legacy duplicate cards during
index repair.

`inbox_turn_control` retains the Node release target even if the diagnostic
receipt fails. A different release inserted by Rust or an older owner clears
that override in the same transaction. Stop then checks the newest shared
receipt. A matching receipt preserves the actual steered reply ID. Neither
case changes the Stop observation boundary.

Stop snapshots known inputs under Session admission. For an unfamiliar
input, the caller checks membership at the saved cursor outside admission.
SQLite rechecks the Stop ID before accepting it, even after fresh input has
cleared the pause. A missing primary or a changed Stop ID leaves RPC admission
unconfirmed so the sender can report a failed activation. The boundary
describes history observed on this owner.
See [Roost turn control](../../../../.agents/notes/implemented/architecture/2026-12-30-roost-turn-control-isolation.md).

#### Stop compatibility

New Stop producers negotiate Inbox v2 with the target machine before adding `cancelId`
and `pauseInbox` or publishing a control-request marker. Without that capability they
send the released cancel RPC fields and write the exact assistant Turn ID. The new
CLI accepts that legacy Stop as execution cancellation, without a persistent Inbox
pause that the old client cannot resume. No missing receipt is guessed to be human.
Explicit no-pause cancellation and Operation cancellation remain supported.

### Batch transactions

Batch membership is immutable. History projection is an idempotent stable-ID write outside the transaction and grants no dispatch permission. Enforce unique release records, intent-to-automatic-batch binding, human-input-to-submittable-batch binding, and at most one live claim per result. Superseded batches retain member history; only current claims/bindings grant eligibility. Automatic batches require `memberCount > 0`, consistent with actual membership; both batch creation and submission fencing validate this condition.

| Transition                                            | Atomic write set and conditions                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Completion → queued receipt/pending intent            | Persist result and wake eligibility in the completion transaction. If idle, unpaused, unblocked, without accepted input or an existing live intent, record one pending intent. Busy/paused results stay queued                                                                                                                                                                                                            |
| First normal release → boundary record/pending intent | Atomically save the unique release record. Create one pending intent only if wakeable results remain and no queued input takes priority. Duplicate releases never grant another intent                                                                                                                                                                                                                                    |
| Pending intent → prepared/settled_empty               | Conditionally claim intent, snapshot the current queue watermark, require a wakeable result and include all unconsumed/unclaimed results through that watermark. Only nonempty results atomically create fixed batch/members, live claims and input binding. Empty results atomically settle intent as terminal settled_empty without batch/execution or reactivation. Pending human input prevents this automatic branch |
| Human input → prepared/original batch-free path       | With results, bind trusted input receipt to a nonempty batch; without results, create no batch and retain the ordinary human-input path. Freeze original prompt/attachments/configuration                                                                                                                                                                                                                                 |
| Unsubmitted automatic batch → yield to human          | Require old batch still prepared; supersede old intent/batch, transfer all live claims, create new fixed membership and human-input binding in one transaction. Failure rolls everything back; never release and bind in separate transactions                                                                                                                                                                            |
| Prepared → submitting                                 | Under the shared gate, conditionally update owner/pause/acceptance sequence/execution identity/claim/binding, also verify automatic batch memberCount > 0, and persist unique submission token; immediately start transport afterward                                                                                                                                                                                     |
| Begun, unsubmitted → withdrawn                        | Only the active execution with no release receipt, journaled resource, or fenced/submitted batch for its input may clear the active slot. Write no receipt and leave the input unfinished, so the same execution ID may begin it again and its prepared batch keeps its claims. A turn that stays pending after an unverified machine-access check uses this instead of release                                           |
| Prepared → paused/invalid                             | Require no submission fence; invalidate intent/binding and release claims as passive queued data, with pause in the same transaction; do not restore automatic eligibility                                                                                                                                                                                                                                                |
| Submitting → submitted/unknown                        | Persist receipt and retain non-resubmittable members. Unknown never returns to prepared/queued. Proven non-invocation records not_submitted for the recovery entry, without automatic replay                                                                                                                                                                                                                              |
| Submitted/unknown → settled                           | Update settlement/consumption and Cause only; duplicate settlement is idempotent and invokes no provider. Settled uncertainty is not confirmed model success                                                                                                                                                                                                                                                              |

Use `BEGIN IMMEDIATE` for claims. All batches snapshot the current watermark at claim. Wake eligibility grants admission, not a membership filter. The replacement batch may include newly available results; old membership history stays unchanged. Post-claim arrivals remain queued. History failure is pre-submission; uncertainty beyond the fence remains unknown and rebuilding history cannot restore submission eligibility.

### Storage and retirement

Operation completion writes directly into `inbox_results` in the same transaction;
there is no Delivery table, insert trigger or separate per-result execution claim.
A persistent sequence counter survives deletion so post-claim results cannot enter a fixed batch.
Settlement records consumption time; consumed payloads expire after seven days, while
unfinished operation progress keeps its Operation until projection is settled. An
idempotent one-time `chat_progress_settlements_backfilled` flag settles pre-existing
finished `session_chat*` rows without bumping `schema_version` above 2, so upgrading
does not retroactively publish progress cards for old chats. Retired
Operation IDs still prevent replay. Pending result data is passive, not busy work;
automation admission observes active Operations, executions and runnable intents.

Schema v2 deletes only `deliveries` and `delivery_execution_state`. Released Operation
rows, author/input snapshots, materialization/progress state and retired IDs survive
the upgrade; active Operations continue normal reconciliation. Finished legacy
Delivery backlog is not imported or replayed. Previously imported, unclaimed
compatibility results are discarded; current batches, pause and resource ownership remain.
The cleanup is transactional and is retried after storage failure. Inbox protocol v2
requires supervisor contract v3; earlier supervised workers are rejected before storage access.
No old binary downgrade or same-process Delivery scheduler handoff is supported.

`inbox/legacy.ts` remains the registered Promise-to-Effect bridge for the current
Session/ACP consumers. It is not an old Delivery scheduler or data compatibility layer.
`operation_completion` and its stable `deliveryId` remain the batch member's display
format; old per-member continuation statuses and notices are removed.

Unclaimed `inbox_results` rows are also surfaced mid-turn: `lody_session_status_many`
attaches `unreadCompletedOperations` per target Session, and non-error Session MCP tool
replies append a compact `[Lody Inbox]` text block naming unread operations. Reading a
finished Operation with `lody_operation` (`action: "get"`), or reading all succeeded
assistant turns of an unclaimed Operation in full via `lody_session_history`, marks that
unclaimed `inbox_results` row consumed without disturbing already-claimed batches or
removing the durable `operations` row. `batchPreview` formats standard completions with
structured operation/item headers and unescaped output text.

## Output previews

A succeeded item's `output` previews the target's visible assistant text: every text item,
joined by blank lines. Up to 8,000 estimated tokens (`estimateTextTokens`, capped at 48 KiB
UTF-8) it is the whole text; beyond that `output-preview.ts` keeps ~45% from the start and
~55% from the end and records `totalChars`, the omitted `[from, to)` range and
`continue {sessionId, turnId, offset}`, written before `text` so a reader that keeps only
the start of the JSON still has them. Offsets count Unicode code points, like
`lody_session_history` `maxChars`, and a history read by `turnId` pages the same joined text,
so `continue` with `maxChars = to - from` (at most 100,000 per read, then `nextOffset`)
returns exactly the omitted range. When the store bounds a whole completion to 128 KiB it
re-cuts each preview from its own head and tail, keeping the range exact; previews stored
before ranges keep their byte-only `omittedBytes` treatment. The copy written into Session
history (`operation_completion`) stays bounded to 8 KiB per item (64 KiB total) and keeps
only `text`/`truncated`/`omittedBytes`, because older desktop and mobile readers parse that
shape strictly
([decision](../../../../.agents/notes/implemented/feature/2026-12-01-operation-output-continuation.md)).

## Chain depth cap

Automatic receipt continuations keep
`Math.max(current, sessionChainDepth, ...depths)` without adding a hop, so
receiving a delegated target's completion receipt does not accumulate hops across
back-and-forth exchanges while chained dispatches (`A -> B -> C -> ...`) still advance
by one per hop and an older idle receipt cannot regress a Session below an intervening
agent turn's depth (until a fresh human input resets `last_chain_depth`). An automatic
batch at `LODY_MAX_CHAIN_DEPTH` still runs: that Turn can read its results and report,
but the MCP guard stops it from delegating. A deeper batch marks its intent
`depth_limited`, wakes reconciliation via `onDepthLimited`, and leaves its results
queued so the next human input claims them (and supersedes any unreported
`depth_limited` intent for that user). `CoordinatorWorkflow.reportDepthLimitedResults`
upserts one `agent_warning` notice (`source: delegationChainResultsHeld`) per such
intent with a positive user-scoped pending count, retiring zero-count intents silently,
then marks it `depth_limited_reported`. A failed write warns and is retried on the next
reconciliation; it never blocks other reconciliation. Rationale:
[bound agent message chains](../../../../.agents/notes/implemented/bug-fix/2026-10-11-bound-agent-message-chains.md).

## Message-author snapshots

`operation_authors` stores source identity and per-target Role display snapshots in
the Operation acceptance transaction, with cascading cleanup. Separate storage
keeps Operation records separate from display snapshots. A missing author snapshot
on a delegated Operation retains its frozen requester Session and source Turn as
minimal Agent provenance, with the generic label `Agent` and no Role/model details.
Create/chat reject delegation without source identity rather than defaulting to human.
Never reconstruct historical display details from current catalogs. See the [contract](../../../../specs/message-author-identity.md).

Decision rationale, verification limits and future steer conditions are maintained in
the [implementation record](../../../../.agents/notes/implemented/architecture/2026-10-12-operation-inbox.md).

## Silent target Stop

Inbox records `user_stop` on the exact canceled input in the Stop transaction.
Coordinator checks this local record before stale history or deadlines; remote
requesters read its history projection. Cancellation history projects the same cause through HistoryWriter, including
queued/late history recovery and shallow Loro/Roost reads. This is a turn field,
not Session metadata, so remote requesters can reconcile the frozen target input.
The pure `operationInboxCompletion` filter omits these canceled targets from
model receipts. Finalization rechecks local Stop under the writer lock and normalizes the stored
items/completion, so a precomputed success cannot overtake a committed Stop.
The complete Operation remains queryable. Fully omitted results
have a consumed Inbox tombstone in the finish transaction: no intent, no future
human batch, and no duplicate/restart replay, while normal retention still works.
Partial batches deliver the remaining targets. Requester cancellation, failed
turns and timeouts do not acquire a user-stop cause.

## Standalone fire-and-forget creates

When a single or batch `lody_session_create` item specifies `standalone: true`, the
coordinator marks the item terminal (`status: 'succeeded', standalone: true`, without
`assistantTurnId` per the XOR schema) as soon as its target input is durable, without
waiting for an assistant reply or inserting an Inbox wake-up receipt. `LodyOperationStore.finish`
atomically persists the terminal `items_json` snapshot alongside `completion_json` so
reconciliation stops polling, and `operation_progress` maps standalone terminal items to
`'created'` (settled once published) rather than prematurely reporting `'succeeded'`.
