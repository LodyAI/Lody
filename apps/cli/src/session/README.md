# apps/cli/src/session

Session lifecycle on the daemon side: watching for user turns, running them through an ACP
agent, and the sagas around them (fork, edit-and-resend, worktrees). Binding
rules live in [AGENTS.md](AGENTS.md) and [worktree/AGENTS.md](worktree/AGENTS.md); this file
is the responsibility index and background.

Dispatch architecture: user turns arrive by being written into the
session doc (meta pointers), not via a message bus. The WS/DO path is DEPRECATED. The
CLI/MCP orchestration contract is specs/session-orchestration.md.

| Boundary         | Owner                                             | Responsibility                                                                       |
| ---------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Admission        | [Dispatch watcher](session-dispatch-watcher.ts)   | Resolves metadata activation against history, queue, and RPC offers.                 |
| Execution        | [Execution service](session-execution-service.ts) | Owns turns, steer results, cancellation, and raw-request drain.                      |
| Process lifetime | [Session](session.ts)                             | Owns ACP resources, confirmed termination, and bounded Codex refresh-start recovery. |

## Queue promotion

The queue item records when the sender enqueued it. When the watcher promotes the
item, it timestamps the new user history entry with the current server-adjusted
time. Recovery reuses an existing history entry with its original timestamp.

Selection may wait on the dispatch index, so it runs before the watcher acquires
the rewrite lease. Under the lease it checks the live queue head, operation ID,
Inbox cancellation and the selected input against its primary record.
A changed observation defers promotion. The current draft supplies the payload.
The watcher restores missing pause markers from Stop receipts and discards
queue duplicates with unknown delivery to prevent automatic replay.

An encrypted human draft can also arrive by dispatch RPC. Withdrawal removes the
matching row, drops its RPC offer and retry, and retires its ID in the execution
journal under the promotion lease. A selected offer rechecks retirement after
requester verification, before claiming the turn. A fresh watcher can reject a
retried delivery from the journal even though withdrawal created no history row.

## MCP selection between turns

Session records the MCP ids mounted at startup. Execution compares them with the
next turn's frozen selection as sets. Adding, removing or replacing a selection
retires the idle Agent through the existing reconfiguration path, then restores
the conversation with the new MCP configuration through normal resume/replay. Unchanged selections,
including a different order, keep the current Agent. A steer with changed MCP ids
returns to dispatch as pending input so it runs after the active turn ends.

## Machine identity recovery admission

Fleet checks both active presence and registered execution owners before accepting
identity recovery. It then synchronously seals every execution service. A queued
request or preparation that resumes after the seal returns without starting a
Turn, consuming its Inbox input or advancing history/dispatch status. The final
check and Turn registration have no intervening await: registration makes Fleet
refuse recovery, while a preceding seal prevents registration. Ordinary Stop and
cleanup retain their existing cancellation/release behavior. The session rule
budget allows 50 extra words for this cross-entry safety contract so existing
binding rules remain complete.

## Automation ownership

Agent archive and restore observations synchronize the exact saved native session after runtime release through optional Core capabilities. The Codex and Claude adapters preserve native history. Kimi and Sorbet require runtime versions that advertise the same native capability. A cold resume waits for an observed transition on the same Session. Unsupported agents, title marking and native failures have distinct notices. Account ownership, ordering and limits are recorded in the [native archive decision](../../../../.agents/notes/implemented/feature/2026-11-03-agent-session-archive.md).

[Session authority](session-automation-authority.ts) admits actions requested by
[Automations](../automations/README.md). Execution stages typed outcomes before
Inbox release; the durable source reconciles release without replaying requests.
Native recovery preserves the exact conversation and launch binding. Archive uses
existing admission/rewrite barriers, including parent admission held by child
executions; it never treats an idle metadata label as release proof.

## Context after startup failure

A new send after failed first startup still uses create dispatch when no native
ACP session id exists. Create preserves workspace preparation and includes earlier
history as prompt context, excluding the current user turn and its assistant entry.
When metadata or imported history proves earlier turns exist, it waits briefly for
the local mirror to sync, then proceeds without replay if no replayable content
arrives. A genuinely new turn skips that history read. The
[context recovery decision](../../../../.agents/notes/implemented/bug-fix/2026-09-09-oauth-expiry-context-loss.md)
explains why missing native state does not imply an empty conversation.

## ACP command exit

`terminal-manager.ts` records the direct process's `exit` status immediately.
`terminal/wait_for_exit` drains stdout/stderr until `close` or 100 ms after exit,
then runs the existing resource-limit inspection before completing waiters.
`terminal/output` can expose the status during drain; new waiters still join the
same drain. Output remains readable, with the existing byte cap, until release.
A background descendant holding inherited pipes cannot extend the drain budget.

Release settles pending waiters, clears the timer and detaches subscriptions.
Kill/release do not terminate a tree once its direct command has exited. Active
commands retain sandbox termination semantics; session sandbox shutdown still owns
its processes. Resource inspection and its callback retain their existing async
contract and can delay completion independently of stdio. See the
[exit/drain decision](../../../../.agents/notes/implemented/bug-fix/2026-10-26-acp-terminal-exit-drain.md).

## Terminal notification facts

Execution freezes the invocation requester and input and assistant IDs before
releasing the turn. The input author determines the result audience. For a
standalone Bot watchdog wake, completion checks that exact reply for visible
output. A confirmed private success advances activity and refreshes Live Activity
without adding unread or sending a notification. For eligible results,
`onTurnOutcome` is attempted once, even on failure. Its consumer
publishes the latest desktop projection and submits mobile independently (skipped while the
recipient has a Lody desktop app open). Installing
this consumer disables the legacy execution completion sender. Older embedders retain
that callback. No notification journal, retry or replay. See [notification ownership rules](../lib/notifications/AGENTS.md).
A notification failure cannot replay Agent execution.

## Files

- `session-dispatch-watcher.ts` — the current dispatch entry: watches
  `repo.watch('doc-metadata')` plus a per-session mirror subscribe and dispatches when
  the shared pending-activation predicate identifies work. Also accepts `session/dispatch-turn`
  Machine RPC pushes via `offerRpcTurn`, which stash the payload as a third turn source
  (history → queue → stash) and wake the per-session check chain. That RPC ack means delivered, not
  authorized or executed. Its extensive header comment
  is the authoritative doc for edge cases (stale pointers, history/meta sync races).
- `session-dispatch-logic.ts` — pure decision functions for the watcher (testable).
- `roost-node-session.ts` — owns Roost history reads/writes and its bounded active-branch
  page cache; `roost-session-backend.ts` joins it to the existing Loro control plane.
- `roost-streams-sync.ts` — workspace-scoped Native Effect `@loro-dev/streams-crdt/effect`
  (`makeDurableStream`, explicit mode) bidirectional sync over `roost-node` (`explicit-sync-v1`,
  `any-owner-v1`, `purge-stream-v1`) on `{workspaceId}:sh:{sessionId}` sharing the workspace
  Streams token and WebSocket multiplexer (`NO_ECHO`, `ACK.prev_offset`), with SQLite cursor
  persistence, idle room eviction, and bounded full-replica hole repair.
- `roost-remote-read-sync.ts` — workspace-scoped Native Effect read-only partial replica sync
  for remote-owned plaintext Roost sessions over `makeDurableStream` (`tail-join`,
  `allowMissingStream: true`, on-demand backward paging, same-turn sequence-gap backfill, LRU
  room cap, idle sweep, terminal 401/403/410 cache purge) in an isolated disposable SQLite cache
  (`roost-remote-cache.sqlite3`, canonical stream ID `{workspaceId}:sh:{sessionId}`) so
  remote partial cursors never collide with owned full replicas while verifying peer seals.
- `roost-remote-session.ts` — hybrid Stage 1 daemon backend for remote-owned plaintext Roost
  sessions: routes all reads and live `observe()` through `RoostRemoteReadSync` (working even
  when the executing machine is offline) while lazily delegating writes to owner Machine RPC.
- `roost-content-patches.ts` preserves an existing text node through a verified
  tail-item split; `roost-message-state.ts` preserves an unchanged large patch
  when its array position changes. Both stage and compare the exact final JSON
  before using cheaper existing ContentOps, otherwise retaining the ordinary diff.
- `roost-writer-identity.ts` — persists the replica's writer identity in private
  application data, independent of login credentials and the system credential store. It
  stores the seed that wire v1 signed with and returns only the public owner derived from it
  ([decision](../../../../.agents/notes/implemented/architecture/2026-12-22-roost-unsigned-writer-ids.md)).
- `roost-history-generation.ts` — stages structural replacements privately and
  atomically activates them, fencing writes through superseded handles.
- `roost-history-changes.ts` — durable semantic receipts over verified native event intervals;
  owner-scoped checkpoints recover missed logical edits without rereading unchanged bodies.
- `roost-history-change-codec.ts` — lossless v2 storage for those receipts, retaining complete
  identities, cursor intervals and structural/reset evidence.
- `roost-history-diagnostics.ts` — correlates local Worker causes and runtime details
  with the safe error reference returned by history RPC.
- `session-history-owner.ts` — native Effect readiness barrier for history RPC; waits
  for this session's owner/backend metadata and releases its observer on every exit.
- `roost-rpc-session.ts` — Cloud CLI history services backed by owner RPC;
  `lib/command-runtime.ts` supplies this composition for standalone commands in ordinary
  workspaces and for the lazy write fallback inside `roost-remote-session.ts` for plaintext
  daemon remote sessions. Encrypted workspaces never use it.
- `turn-history-gate.ts` — ordering barrier for RPC fast-path turns. Created in
  message-handler's `beginConversationTurn`, stored/disposed via `SessionTransientStore` turn
  state; it creates the assistant entry when it opens.
- `session-execution-service.ts` — runs one turn end-to-end: ACP prompt, turn ids,
  lifecycle/error handling, GitHub/local project setup, evidence-backed turn history,
  and post-turn workspace refresh.
- `acp-session-config-applier.ts` — resolves top-level and config-option selections,
  then applies mode, model, and dependent options in that order. This prevents model switches
  from resetting an already-applied effort. Reports rejected model selections through the GUI
  warning path, retaining the agent's actual model.
- `session-execution-helpers.ts` — composes first-task prompt context, with branch-naming
  guidance only after execution verifies this Session's temporary branch in an ordinary
  new independent GitHub/local worktree.
- `acp-error-classification.ts` — JSON-RPC/transport error string matching for the above.
- `session-manager.ts` / `session.ts` / `session-sandbox.ts` / `terminal-manager.ts` —
  session and process lifecycle, workdirs, worktrees, sandboxed spawning, ACP terminals.
  Managed GitHub credential preparation excludes local projects and their worktrees;
  each managed runtime owns a scoped credential lease, retained across adoption.
- `session-start-stage.ts` — start step names and the user-visible failure text
  ([start failures](#start-failures)).
- `session-fork-service.ts` / `session-fork-operation-store.ts` — the fork saga and its
  machine-local marker store.
- `session-edit-and-resend-service.ts` — same-session replacement of the last normal User turn.
- `session-launch-config-resolver.ts` — durable launch config resolution.
- `workspace-git-service.ts` — observes checkout branches for local folders and worktrees,
  serializes reads/writes per owner Session, and publishes the last named branch. Execution
  binds, terminal turns, and authorized Code Collab activation/refresh use this service;
  observation requires neither a running agent nor a GitHub remote. Its `publishDiffStats`
  serializes Code Collab's workspace totals and Member projections on that same owner queue.
- `turn-post-processing-service.ts` — post-turn PR discovery and the
  `workspaceDirty`/`workspaceUnpushed` probes that drive the Info Bar's
  Commit & Push action; both cancellation routes refresh the branch and run `syncWorkspaceGitState`,
  which self-gates on the session's GitHub binding. It never writes per-turn file summaries.
- `session-access-policy.ts` — local-first dispatch access precheck (optimistic-allow cache,
  D11). It may allow owner-cached turns from the catalog snapshot, allow a workspace member
  whose backend allow for the same local project is under one hour old, deny `remote_missing`
  workspaces, or return `remote` to preserve the existing Convex three-state path. Catalog read
  failures degrade to `remote`, never to an error.
- `session-access-retry.ts` — remote machine access verification: bounded retries at command
  validation boundaries and interruptible unbounded retries for an already-durable dispatch.
- `session-user-resolver.ts` + `git-identity.ts` — the requesting user's commit identity.
- `worktree/git-execution.ts` — native WorktreeGit service: command Scope,
  status/error distinction, environment/official filesystem and bounded helper probe.
  `git-execution-legacy.ts` executes that kernel for the Promise manager; remove its
  visible facade after the manager migrates. Infrastructure/release failure cannot
  authorize fallback or force removal. Setup/GC ownership remains separate.
- `worktree/` — repo checkouts, worktrees, branch allocation, setup scripts
  ([AGENTS.md](worktree/AGENTS.md)). `worktree-gc.ts` reconciles the Lody-managed
  worktree tree against Session state: archived or deleted root Sessions lose their
  directory (after a backup commit, branch kept); contract in
  [specs/session-worktree-lifecycle.md](../../../../specs/session-worktree-lifecycle.md).
  It also cleans `<data>/chats/<rootSessionId>`: deleted roots remove recursively,
  archived roots remove only empty directories, with no scripts or Git operations.
  `worktree-reclaim.ts` decides whether a long-settled worktree may go and removes it;
  `worktree-local-files.ts` carries the conversation's gitignored files across that, and
  across every setup rerun. Both state their invariants at the top of the file.

## Background

### Frozen execution input

Create, continue and steer resolve effective input through shared
`resolveSessionExecutionInputBlocks`: the accepted turn's `prompt` owns text,
while `inputBlocks` provide structured attachments and retain authored text for
editing. Dispatch preserves both fields and supplies legacy history fallback.
Execution never reconstructs instructions from the current Role catalog. Runtime
context and attachment materialization remain daemon responsibilities. See the
[decision and regression evidence](../../../../.agents/notes/implemented/architecture/2026-10-08-frozen-turn-execution-input.md).

### Why turn activation has its own predicate

For a late fast-path entry, a pending Inbox decision owns the exact input until
repair can write its verdict. The watcher checks again after reading history
because the input can arrive after the first repair attempt. It skips replay,
inferred failure and missing-history recovery for that ID. Other fast-path
entries use `maybeRepairAlreadyHandledTurn`. Missing-history recovery records
`lastMissingHistoryUserMsgId`, and a stale activation whose entry is already terminal is
retired into `settledActivationUserMsgId`. Both slots retire an activation while deliberately
leaving `latestUserMsgId` and `lastHandledUserMsgId` unequal, so a consumer that compares the
two pointers itself sees pending work forever: GC
never reclaims it, MCP reports a phantom queued turn. That is why
`hasPendingUserTurnActivation` in `@lody/shared` is the single answer.

There is no CAS against the LWW map, so rewriting `latestUserMsgId` to retire an activation
would let a send published between the read and the write lose its activation and go unwatched
and unrun. The `settledActivationUserMsgId` slot may be replaced freely because the turn it
names is terminal.

The host retains every negatively acknowledged input in `missingHistoryUserMsgIds`, alongside the
legacy `lastMissingHistoryUserMsgId` scalar. Only its serialized watcher appends entries; producers
publish fresh activation IDs without clearing these receipts. A timeout cannot mark a newer
activation that arrived during recovery. [The storage decision](../../../../.agents/notes/implemented/bug-fix/2026-11-10-missing-history-acknowledgements.md) explains compatibility, retention and the single-host assumption.

The renderer derives a visible "not delivered" label for a marked entry from these receipts plus
its non-terminal status, without a CLI history-repair write or history-schema migration. Recovery is a fresh send: the
label opens a confirmation dialog that re-sends the SAME content as a brand-new message
through the ordinary producer path. The renderer retains the marker as a tombstone and
supersedes the abandoned entry to `canceled`; it must never revive the old turn.

### Rust completion receipts

In ordinary workspaces, the dispatch watcher and execution service can see a
partial history after switching daemons. A finished, uncanceled human input with
a matching normal Rust release (`assistant-<userTurnId>`) proves the reply
succeeded even before the assistant row arrives. Repair the user row to
`handled` without moving a newer pointer. The input flag alone still follows
[interruption and failure recovery](../../../../.agents/notes/implemented/bug-fix/2026-10-15-access-pending-inbox-withdraw.md).

### Bootstrap scan cost

Owned-session startup and meta bootstrap scans may cover thousands of rooms, and the scan is
idempotent but costs seconds of main-thread work. `enqueueBootstrap` folds concurrent requests
into a single queued drain (`pendingBootstrapReasons` + `bootstrapChain`); none are dropped. A
per-trigger scan is not acceptable because `onMetaRoomSynced` fires on Streams recovery, so a
misread transport edge would turn into an O(rooms) scan every few seconds. Coalescing bounds
the work per trigger, not the trigger rate; keeping that rate sane is the connection recovery
boundary's job, and `onMetaRoomSynced` is rate-limited in `../lib/loro/connection-recovery.ts`
while the cheap "back online" edge moved to `onStreamsOnline`.

### Per-session check chain cost

The dispatch branch of a session check awaits the whole agent turn, and the session mirror
fires a check on every commit while the agent streams, so a long turn accumulates hundreds of
triggers behind the blocked chain. Each check re-reads the full history (about 130 ms on a
13 MB session doc) and settles every await on microtasks, so an uncoalesced drain pinned the
daemon for up to 42 s without ever reaching the timer phase. `enqueueSessionCheck` therefore
reuses a queued check that has not started yet — at most one follow-up per turn — and a check
that follows another one in the chain yields one macrotask first
([note](../../../../.agents/notes/implemented/bug-fix/2026-09-13-dispatch-check-coalescing.md)).

### Turn ordering

Turn-scoped history LIST writes (assistant entry, ACP flushes, finalization, failure notices)
wait until the user turn entry has synced into the CLI-local doc, because concurrent Loro list
inserts can otherwise permanently order the reply before the user message. Status and meta map
writes are never gated; some sit on the prompt critical path. The original one-minute gate deadline
also bounds its pre-open assistant-entry callback. Disposal releases existing waiters immediately.
The deadline keeps the live callback eligible to add author/model metadata. Only disposal aborts
later callback steps, even if timeout already opened the gate; already-issued writes remain
owned and observed, and a late completion cannot release a successor gate. Finalization disposes
its captured gate before persisting `finish-assistant`, closing the gap before turn-state cleanup.

### Why the pointer write is bundled with the history append

`latestUserMsgId` is the producer-owned metadata activation, separate from history transport.
`SessionDocument.appendUserTurn` bundles history acceptance with publication so idle watchers
and startup can discover an ordinary send. Durable create and edit-and-resend publish their
own producer activation; execution start, completion, and steer handoff never rewrite it.

Refused steers use daemon-owned `steerTurnStatuses[userTurnId] = 'pending'`. A history-only
status change would not wake an idle watcher, while reusing the latest pointer could erase a
newer send. The shared activation predicate includes these exact-id pending records; ordinary
claim and missing-history failure acknowledge only that record. The same map retains steer
status/provenance until the exact history row arrives. Terminal projections clear their
records. A provider ACK survives execution failure. Only an older reply without
an explicit work disposition or Inbox evidence allows recovery to infer a
handled input from an abandoned ACK. A repeated offer cannot reactivate
a retired input, even after the delivery ledger evicts it.

[Roost settlement](../orchestration/README.md#roost-turn-settlement) releases
`processingUserMsgId` and sets idle together. If an input arrives late, repair
can correct `lastFailedUserMsgId` only while that input remains the last
handled one and no execution holds a claim. This correction cannot set idle.
On Stop, an exact released legacy target can acquire a repair record under
the rewrite lease. An already canceled input still needs its claim retired.

The execution service does not decide that interruption means non-delivery. AgentClient returns
`applied`, `not-applied`, or `unknown`; only `not-applied` can move a steer back to ordinary
dispatch, and only when the cancellation boundary selected `pendingInput: 'promote'`. User Stop preserves history and retains queued drafts with `paused: true`, canceling their old execution eligibility; Edit & Resend and
access revocation also preserve pending input. Inbox recovery never revives pre-Stop input. `unknown` becomes `delivery_unknown` in history. The UI offers a
confirmed fresh send with a duplicate-work warning, never an automatic retry. RPC application
ACKs update presentation only; the execution service alone projects processing and terminal
steer status, so delayed ACKs cannot resurrect canceled or completed history.

Paused queue rows never promote automatically, including after fresh input or restart. An explicit
queue Send/Steer accepts only the selected draft under a stable fresh input id, preserving its
content and frozen configuration while leaving the old cancellation receipt final. The renderer
marks its observed queue paused before publishing Stop; the host repairs missing markers from
Inbox cancellation receipts. Legacy and degraded hosts persist the pause directly in the control doc.

Stop and target completion abort local steer waits before entering the serialized completion
lane. A submitted request keeps its late verdict outside that lane and its rewrite lease.
Raw prompt/steer requests and configuration work remain in the owner's five-second drain;
termination failure keeps ownership. Steer configuration checks the local signal before each
subsequent mutation. Already-applied handoff commits before queued completion can run.
A fiber interrupt bypasses that queue. Prompt teardown joins a local Roost transfer already
in progress before capturing the terminal input and reply. The cancellation signal and
the provider verdict wait are outside this join.

Workspace-reading diff/gap-fill, Git flags, branch/PR statistics and Code Collab scans finish before release under one 20-second budget shared by normal, error, cancellation and yielded finalization; Stop cannot restart it. Generated-image waits use this deadline and shutdown signal too; uploads continue as owned work and write only to their captured turn. Shutdown also skips error-path diff/usage. After six seconds, shutdown alone directly writes failed Inbox receipts for remaining owners and clears live IDs, without waiting for finalization or replaying input. Timeout or shutdown cancels the attempt and skips remaining steps; late results cannot publish into a successor.
Presentation, batch-history projection, completion analytics and owned image uploads may follow release; yielded bookkeeping retains its 30-second upper wait. Failed release detaches the old Agent and admits fresh input without replay.
The [availability decision](../../../../.agents/notes/implemented/bug-fix/2026-10-29-inbox-no-durable-block.md) owns the current policy; the [original release fix](../../../../.agents/notes/implemented/bug-fix/2026-10-17-turn-release-survives-failure-handling.md) explains unconditional release after failure classification.

Stop reports a rejected provider cancellation, expiration of that five-second drain, and
failed process termination through durable `agent_warning` notices. The execution runtime
deduplicates each phase for its assistant turn and ignores a cancellation rejection from
an already-released runtime. MessageHandler assigns a turn/phase notice identity rather
than deduplicating by error text across the whole conversation. Notice persistence never
delays escalation or raw-request release; the warning does not finalize history or change
dispatch ownership. See the [decision](../../../../.agents/notes/implemented/bug-fix/2026-10-29-session-stop-failure-notices.md).

Cancellation separately selects the pre-prompt process lifetime. Stop and access revocation
discard it; Edit & Resend keeps it because preparation has already created the replacement
inside that same ACP process. Creation/restoration retain their cancellation fences until
initialization completes; those fences must not override a later `keep` during configuration.
Binding a ready session alone does not authorize termination.

An ordinary user turn can retry a stale ACP prompt once before observing any ACP event; Inbox
submissions never retry. Exact-instance retirement detaches lifecycle listeners before
termination, preserving the assistant entry and output owner through resume. Until retirement
succeeds, the disconnected-execution release path retains the old Session for cleanup,
including missing-session errors and Stop. Success clears the old prompt's cancellation drain,
republishes running presence and status before the retry, and lets Stop reach the reusable
replacement.

History promotion and activation can fail independently. `promotion-failed` preserves proof
of non-delivery. `recoveryOwned` tells the renderer not to publish a conflicting activation;
it retries that proven failure once through the daemon and surfaces persistent failure.
Legacy replies retain ordinary dispatch repair for pending_apply/pending/seen. Active,
terminal, and removed entries are left alone; unknown delivery never takes this retry path.

Foreground ACP configuration runs with the owner Effect's `AbortSignal`. Each mutation checks
that signal before the next mutation, so an old turn whose first configuration call finishes
late cannot overwrite the configuration of the turn that started after Stop.

Completion notifications use the exact completed invocation's input author, including
steer handoffs. Agent-consumed results preserve prior human unread while advancing activity. Execution
finishes history, releases presence and settles Inbox ownership before handing a
frozen activity time to `turn-completion.ts`. Its Effect program persists the actual
history backend and confirms remote history/control sync when attached, retrying
only confirmation within 30 seconds. Local-only completion needs no remote receipt.
Unconfirmed success is withheld and logged; failures still notify independently.
The host drain owns publication through `publishTurnCompletionLegacy`; shutdown
cancels confirmation before draining begun writes. Notification sends remain one-shot,
with no outbox or reconnect replay. A receipt is not proof of client rendering.

`session show` summarizes a finished assistant entry using `endedAt`, falling back
to creation `timestamp` for active/legacy entries. Stored timestamps and ordering
are unchanged. Activity metadata advances monotonically even when an older
completion confirms after a newer turn; parent activity uses the same write queue.

### Why resume reopens the assistant entry

Teardown and cancel finalize (`message-handler.ts` `finalizeACPState`, no-turnId overload)
stamps `finished=true`/`endedAt` on the in-progress entry, and
`assistant-turn-finalize.ts` `markAssistantTurnFinished` is a no-op on an already-finished one
because those callers fire per live session at app close. Without the reopen reset, a
machine-death-then-resume turn streams new output into a `finished=true` entry: the web
renderer folds the still-streaming turn into a `Worked for …` summary and shared "active
assistant entry" logic (`@lody/shared` `schema.ts` terminal predicate) treats it as done.
Renderer side: [packages/components/src/components/ai-gui/AGENTS.md](../../../../packages/components/src/components/ai-gui/AGENTS.md).

### Dead turns

The latest unfinished assistant keeps Stop and queue controls available even after
live presence expires. The owning daemon checks for an execution under the rewrite
lease in `SessionExecutionService.closeDeadAssistantTurn` before closing that entry.

Live Roost writes, recovery and late input reconciliation use
[the same settlement rules](turn-settlement.ts).
The writer checks the primary input by ID. An existing terminal status wins a
conflict, including its cancellation reason. A competing failure cannot add a
notice or a late-write record. Live completion leaves the reply to ACP. Recovery
verifies the pair under the rewrite lease. A terminal input can still have an
unfinished reply. A missing reply keeps the receipt available for another wake.

Only a matching processing claim can retire a submitted turn. A refusal before
claiming checks that the handled pointer has not moved during the write. Cleanup
of an unclaimed orphan requires its own activation. A queued activation never
changes who owns the processing claim, and completion never publishes an activation.

- On Stop the owner pauses eligible Inbox work and also checks the exact dead
  reply. A recorded Roost outcome takes precedence over orphan detection. An
  explicit Stop can cancel the last interrupted binding even outside the recent
  history page. With no binding, the bounded tail check cancels an unsettled input
  and force-finishes its orphan reply. If the lease is busy, the watcher leaves
  Stop unacknowledged and retries the original reply ID. The durable cancel ID
  prevents the retry from pausing fresh inputs.
- On release and subsequent wakes the owner retries missing terminal writes by
  input and assistant ID under the rewrite lease, even while discovery is
  blocked. A decided turn never needs another prompt. Repair preserves newer
  pointers and already terminal history. Stop and repair use independent checks
  with the same backoff. Each keeps one follow-up read for changes that arrive
  during a check. Lease contention requests a retry. After an encrypted start
  with an uncertain outcome, recovery reads primary pages for evidence of an
  existing reply or failure notice. Other interruptions follow the rules below.
- A dispatch that settles its input before the prompt (interrupted Inbox input already ended)
  closes the entry a crashed run left open, at that failure point. A `processing` input is
  never closed this way: it still owes its crash-recovery run on the same entry. Dispatch
  checks skip idle scans. A promoted queue row triggers one bounded tail check for an
  orphaned assistant whose input has already settled.
- Interrupt & Send targets the observed assistant with `pauseInbox: false`.
  Stop and interrupt signal the same captured execution once cancellation commits,
  even if Steer publishes its next reply before the signal. An ownerless interrupt
  rechecks the queue immediately. A live owner rechecks on
  release even if the queue signal arrived while busy. The ACP cancellation and
  termination waits each use their own five-second budget. Termination success
  unwinds the owner even if the original prompt never returns. On failure the
  [availability rule](../../../../.agents/notes/implemented/bug-fix/2026-10-29-inbox-no-durable-block.md)
  detaches the failed instance before the next run. Cleanup uses only the old handles.
  CLI callers can use `lody session chat <id> <prompt> --delivery-mode interrupt`.
  The `interrupt_requested` receipt acknowledges the request only.
- A process end (crash, kill, or shutdown during a running prompt) leaves the input's
  `processingUserMsgId` claim in Session metadata; shutdown keeps it only when the prompt
  was still in flight and the user had not stopped it. When restart dispatch finds that
  claim on its own Machine for an ended Inbox input, it keeps the claim until it
  has saved the Lody-authored `continue` input with the interrupted Agent configuration
  or confirmed that continuation is unnecessary. A matching Roost release lets
  the Inbox close both the input and its reply. Creation is skipped if the
  Session is archived or deleted, newer or queued input exists, a continuation already
  exists, or the input was itself a continuation (id prefix `lody-continue-`). For a
  published Steer, [Inbox settlement](../orchestration/README.md#roost-turn-settlement)
  retains the interrupted owner across a failed write or late input. A saved continuation
  checks for a pending Stop on that owner before admission. Encrypted workspaces keep
  the failure. See the [spec](../../../../specs/interrupted-turn-continuation.md).
- Queue acknowledgement requires an empty local queue **and** observation of the control
  frontier carried by that exact `messageQueueUpdatedAt` signal. Renderer queue mutations
  capture `messageQueueUpdateVersion` before releasing their store. Metadata arriving first
  therefore keeps the session watched until content arrives. Unversioned signals from older
  renderers remain unacknowledged; their watch is released by a versioned queue update,
  archive/deletion/reassignment or watcher shutdown. No polling or extra retry owner is added.
  See the [causal acknowledgement decision](../../../../.agents/notes/implemented/bug-fix/2026-10-27-queue-signal-before-content.md).

Observed cause: a restart's recovery dispatch was rejected by Inbox admission before its
prompt, failing the user input while the entry stayed open. See the
[decision](../../../../.agents/notes/implemented/bug-fix/2026-10-26-dead-turns-and-orphaned-queue.md).

### Why a resolved prompt is not proof of success

Nothing reads `PromptResponse.stopReason`, and an adapter may swallow an upstream failure and
resolve normally — observed: an over-context request answered with HTTP 400, kept only in the
agent's own session file — so `handleTurnError` never sees it. The no-output guard is the
backstop. It awaits the existing image upload owner before reading the current
turn's content observation, while that epoch still owns finalization:
metadata and checklist/status updates cannot make a silent turn successful.
The ACP v1 driver delivers the already-received update prefix before returning a
successful prompt response, so an answer queued behind an in-flight notification
is attributed to the turn before the guard runs.
Any ACP event still prevents replay. Unobservable state refuses replay and lets
content settlement fail open; the [ACP contract](../lib/acp/AGENTS.md) owns the
classification.

### Why output capture is mandatory for result-bearing spawns

`spawn()` does async post-spawn work (pid wait, resource profile, cgroup attach), and under a
stalled event loop a short command exits and its stdio is destroyed — dropping buffered output
— before the caller subscribes. `exec()` then resolves `''` and also ignores the exit code, so
a failed command is indistinguishable from an empty one. This is what made a session that had
just opened a PR report "detached HEAD" and never associate it. Long-lived ACP stdio
deliberately does not capture: it streams and would grow unbounded.

### Why an unsplit terminal command line falls back to `sh -c`

ACP `terminal/create` carries the executable in `command` and its argv in `args`, and that pair
is spawned directly. Some agents instead send the whole shell line in `command` with empty `args`
(a bare `ls -al`, or a relayed `bash -lc …`). Spawned literally, no such executable exists: on
Linux the cgroup sandbox awaits the child's pid and the agent sees an untyped errno `-2`, while
on the darwin fallback the handle resolves first, so `terminal/create` returns an id whose
`wait_for_exit` never completes.

The fallback is deliberately narrow — empty `args`, whitespace in `command`, and no file at
that path — so a spec-conformant call is untouched and an executable whose path contains a
space is still spawned directly. The shell is non-interactive and non-login (`sh -c`, not
`bash -lc`): the agent asked for one command, not for the user's login profile to run and
change its environment. A spawn that still fails answers with a JSON-RPC code instead of a bare
errno, and its error is recorded as an exit status so no waiter is left pending.

### Imported and deferred-fork ACP identity

`resolveSessionAcpIdentity` establishes strict precedence: `owned` > `pending-fork` >
`imported` (unless `sync_conflict`) > `none`. Resume, dispatch `resume`, and native
archive use `resolveSessionAcpTargetId`, which returns ONLY `owned` or `imported`
identities and NEVER a `pendingAcpFork.sourceAcpSessionId` — otherwise the child
session's first turn or archive would mutate the parent's native provider thread.
Dispatch mode (`create` vs `continue`) checks `resolveSessionAcpIdentity(meta).kind !== 'none'`,
so a deferred fork still routes into `SessionExecutionService.restoreMissingSession`,
where `resolveRestoreAcpPlan` materializes `pendingAcpFork` via `forkSessionId` +
`forkSessionTurnId`. Once ACP returns the child's own id, `setACPSessionId` writes
`{ acpSessionId, pendingAcpFork: undefined }` atomically. Auth failures preserve
`pendingAcpFork` without fallback, and empty local history refuses context-free
replay fallback.

Native fork uses `resolveForkableAcpOrigin`, which accepts `owned`, `imported`, and
unmaterialized `pending-fork` sources (clamping `forkSessionTurnId` to `floorTurnId`
so re-forking an unmaterialized child cannot cross past the original fork boundary).
When an exact `acpTurnId` boundary exists and any live source runtime confirms
`supportsActiveTurnFork()`, `SessionForkService` defers cold ACP spawn via
`pendingAcpFork` (both shared and worktree forks, using `prepareForkWorktree` for
worktrees). When eager ACP fork is required on a shared workspace, `createSession`
overlaps with `importForkHistory` and cancels ACP creation immediately via
`requestSessionTerminate` if local history import fails first. Fork copies an ACP
runtime configuration baseline only when it belongs to the copied last user turn and
source ACP identity.

### Fork saga recovery

Because a preparing target publishes no Session meta until its final commit, the repo meta
index cannot name interrupted operations; `prepareSessionWorkdir` also suppresses
`setRepoFullName` while `deferWorktreeMetaPersistence` is set so failed worktrees leave no
partial meta. Recovery discovers interrupted operations from the machine-local marker store
(`session-fork-operation-store.ts`), recorded fail-closed at accept and cleared only after
the final commit or rollback persists. The marker carries the worktree-cleanup payload (and
`pendingAcpFork` when deferred), so recovery never opens the source doc. A marker surviving
startup is by construction an anomaly, so recovery opens the named target doc and judges
from it with the client's own terminal criteria — never the meta record, whose write is not
flush-atomic with the doc's. The saga commits doc writes first (history BEFORE the flag
clear) and publishes meta last, so a durable `acpSessionId` or `pendingAcpFork` implies
the doc writes landed. A stale preparing flag with landed history must be cleared, or the
client's fork observer can reach neither terminal branch and waits forever.
Doc-landed-but-meta-missing is repaired by republishing meta from the marker payload
(republishing `pendingAcpFork` when present, otherwise leaving `acpSessionId` absent).

Recovery must never enumerate session rooms or open docs to find candidates: each open joins
the room and pulls its stream, so a full scan is O(all historical sessions) of Streams
subscriptions at every daemon start (see [../lib/loro/AGENTS.md](../lib/loro/AGENTS.md)).

### GitHub credential broker

Managed GitHub sessions receive a trusted conversation-owner snapshot and workspace
Git/gh adapters from `session-manager.ts`. The shared credential iterator tries
personal, eligible machine and repository App sources once, without a cloud policy
lookup. The broker supplies optional managed tokens; owner-local credentials remain
available during token-service failure. Native Git helpers use `GIT_EXEC_PATH`;
standard URLs remain standard. Host operations pin the same owner snapshot through
checkout. Managed credential helpers also cover checkout filters and LFS; non-owner
host children scrub inherited GitHub tokens. `session-credentials.ts` bridges the
broker's Effect-scoped acquisition into the existing Promise Session lifecycle.
Each acquisition has its own token and pinned file; neither enrollment nor release
uses a Session ID lookup. `SessionConfig` carries no credential policy. Session
creation owns the lease and a failed creation releases it. Validation on create,
continue, recovery and steer checks that runtime's lease and trusted owner. Owner
changes revoke it and retire the old runtime, since children retain their old
environments. An unsubmitted prompt can continue on one freshly validated replacement
within its turn. Active steers remain bound to their original process.

See [the contract](../../../../specs/github-identity-fallback.md) and
[worktree rules](worktree/AGENTS.md) for ownership, write non-replay and isolation.

### Commit identity

Git commit identity is decoupled from GitHub's "Act as you" credential policy and driven by
each member's per-workspace preference stored in WorkspaceFlock (`['gitId', userId]`, read
synchronously via `workspace-git-identity-store.ts`).

- On the requester's own machine (`requesterUserId === machineOwnerUserId`):
  - `overrideMyMachine: false` (default): prefers native repository/worktree and host Git
    config (replacing untrusted Lody shared-clone `bare.git` repo config with the owner's
    user-level config), then falls back to the member's configured Lody identity (default
    `auto`: GitHub noreply → Lody account; or explicit `github_noreply`, `account`, `custom`),
    then neutral `LodyAI <agent@lody.ai>`.
  - `overrideMyMachine: true`: always exports the member's configured Lody identity over both
    host and repository Git config, falling back to native machine config then LodyAI only if
    the chosen identity is unavailable.
- On another member's or shared machine (`requesterUserId !== machineOwnerUserId`): never
  reads or inherits machine Git config; always exports the requester's configured Lody
  identity (default `auto`: GitHub noreply → Lody account) or LodyAI.

Only an explicit decision is exported as `GIT_AUTHOR_*`/`GIT_COMMITTER_*`; otherwise the
owner's native Git setup is left to Git (`session.ts` `updateGitIdentity`, re-applied per
turn via `session-execution-service.ts`, reusing a single `inspectMachineGitIdentity` probe).
`git-identity-policy.ts` bounds both the WorkspaceFlock preference read and on-demand cloud
account profile lookups to 3 seconds each (cloud lookup skipped on `custom` mode or when an
owner machine with `overrideMyMachine: false` already has usable Git config), backed by a
5-minute TTL cache with stale-while-error fallback. Startup publishes `Resolving Git identity`;
cancellation interrupts waiting lookups without side effects. Identity changes update the host
Session environment without restarting ACP or its sandbox; existing ACP children retain their
launch environment.

### Start failures

`SessionManager.createSession` reports each start step through `onStartStage` as it
begins: credentials, working directory, worktree, worktree setup script (reported only when a
script actually starts), agent sandbox, Git identity, agent runtime, then agent start. The execution service keeps the last step on the turn and clears it once a Session
is bound. A failure is recorded as `<step> failed: <message>`, using
`session-start-stage.ts`, so the user sees where start-up stopped. Authentication failures
keep their own message. The error itself is never wrapped: the restore and create paths
classify it by identity to choose sign-in, the history-replay fallback or a generic failure.
During ACP startup, a plain transport-close error retains the monitor's observed
process failure, or its already buffered stderr when stdout closes before the exit
event. Typed startup failures bypass generic disconnect classification, so the
start-step notice carries their diagnostics. Protocol errors and cancellation keep
their original identity; no extra wait or retry is introduced.
When a start fails, cleanup terminates the partial Session and releases its credentials.
Each cleanup failure is logged, and the original error is rethrown. These are rules:
never wrap the start error, and never let cleanup replace it. Failure text uses
`formatReportedError`, which names the type and cause of an error whose message is empty,
which a `Data.TaggedError` without a message getter produces. Only Error and string causes
are described. Classifiers keep using `formatErrorMessage`, whose output does not change.
See the
[decision](../../../../.agents/notes/implemented/bug-fix/2026-10-16-session-start-failure-attribution.md).

A resume never stops on its repositories. When the working directory of an existing
conversation cannot be prepared (a missing branch, submodule, project folder or failed setup
script) or no longer exists, `prepareSessionWorkdir` emits a `sessionWorkspaceResumeDegraded`
agent warning and continues in a directory the conversation verifiably owned: its Project
group or worktree directory only while it still resolves to exactly its managed path under
`<data dir>/repos`, and the user's project folder only for a conversation that worked there
directly, never for a worktree conversation. Otherwise it uses the Session's default
directory. A local project no longer registered on this machine reaches the same path instead
of halting the turn. Credential preparation tolerates the same unresolved Project group members
on a resume and enrolls managed credentials, ACP initialization skips (with the same warning)
a Project group directory Member that is unavailable, and the optional `worktreeProject`
identity is omitted when the local project folder is gone, so the native thread keeps the
identity it recorded. Group observation skips a member directory whose Git
top level is not that directory, so an unmaterialized member never records its parent's
branch. Authorization failures, cancellation and temporary OS errors still fail the start,
and a new Session still fails on any preparation error.

`startWithTransientRetry` in the execution service starts again after a temporary OS
failure (`EAGAIN`, `EMFILE`, `ENFILE` or `ENOMEM` anywhere in the cause chain), up to three
attempts with 1- and 3-second delays from `SESSION_START_RETRY_DELAYS_MS`, each jittered
over its upper half. Before each delay it publishes `Retrying after a temporary system error`
as presence detail, and after the delay it checks for Stop. Each attempt is a fresh
`createSession`. A failed attempt whose cleanup could not terminate its agent or release its
credentials is marked (`recordIncompleteStartCleanup`) and never retried. The whole
service shares `SESSION_START_RETRY_BUDGET` (6 retries per minute), because a temporary OS
failure usually hits every Session at once. `sessionStartRetryMode` decides how to repeat.
A new Session repeats unchanged if it failed before its worktree setup script. If it got past
the script, it repeats as a resume, which skips the script. It never repeats if it failed
while the script was running. A restore always repeats unchanged, because its existing
worktree already skips setup. Authentication, resume and every other error fail on the first
attempt. See the
[retry decision](../../../../.agents/notes/implemented/feature/2026-10-16-session-start-transient-retry.md).

After a session opens, `openSessionWithRecovery` checks live ACP capabilities via
`classifyDegradedAcpStartup` (empty `model` select option, missing model catalog compared
with cached capabilities for the same agent with matching `sourceVersion` for custom agents,
including degraded empty-select rows so a cached failure never masks recovery, or non-empty
non-model capabilities without any model catalog when the turn explicitly requested a model
and no trusted non-empty model-less baseline exists), reading Machine Flock only when the
live response lacks a usable model catalog. Each `createSession` attempt receives a shallow
clone of `config` because `SessionManager` mutates `config.env` in place. A degraded startup
retires attempt 1 (bounded by `TURN_BUDGETS.agentCleanupMs`) before retrying once (sharing
`SESSION_START_RETRY_BUDGET`, skipped on deferred-fork materialization and replay fallbacks,
and never spawning an overlapping replacement if retiring attempt 1 fails or times out); on a
new Session the retry forces `resume: true` so worktree setup never runs twice. If
degradation persists or retry is skipped, the session is quarantined in
`SessionExecutionService`, never publishes capabilities, and is retired with
`TURN_BUDGETS.agentCleanupMs` (falling back to `detachSession` and bounded release recovery
on failure or timeout) once the turn exits — or after active native background work settles
when a completed turn still has `running` / `requires_action` / `background` work (with
`background` publishing turn completion immediately while retaining the non-reusable process
until native work ends or GC caps apply) — while remaining ineligible for reuse. Both TypeScript and Rust `cli-rs` enforce the same capability
regression guard and retirement contract.

### No draft preparation

Every Session starts its ACP process and worktree when its first turn is dispatched.
Draft preparation, which started both while the user typed, was removed: its runtime was
almost never adopted, and discarding it cost more than a cold start
([decision](../../../../.agents/notes/implemented/simplification/2026-10-16-remove-draft-session-preparation.md)).
The `session/prepare` and `session/prepare-cancel` requests and the speculative-worktree
markers older daemons left are no longer recognized
([decision](../../../../.agents/notes/implemented/simplification/2026-11-16-drop-pre-october-compatibility.md)).

Memory identity references travel with turn configuration. `Session.createAgent` maps
them through `../lib/memory-providers.ts` at spawn; the execution service restarts a
resident ACP process when the next turn changes identity. See the
[memory Spec](../../../../specs/agent-role-memory.md).

## Encrypted Roost history

The owner keeps SQLite history (`history.sqlite3`), its remote-read replica
(`remote-read.sqlite3`), sidecars, and writer identity in the retained device's content
directory under `roost/`. Owned and remote-read Roost streams sync over bucket `lody-ec`
using `LSCE v2` (`roost-update`, purpose code `10`, update batches only — never snapshots),
with independent Roost writer identities. Member removal and device revocation drain the
owner and erase `roost/`. A durable identity receipt retries cleanup before reopen. Other
devices and workspaces keep their own files.

Encrypted daemons advertise `e2eeRoostStreams: 1`. Remote browsers and desktops
sync directly over `lody-ec` via `RoostHistoryReplica` and write signed user turns
carrying `entry.e2eeIntent`. Daemon-hosted cross-machine writes sync over `lody-ec`
from isolated ephemeral `remote-write-*.sqlite3` stores under `roost/`. Online standalone
CLI commands also read and write over `lody-ec`. Offline commands and exports use the
local `history.sqlite3`, only for sessions owned by the current machine. Trusted same-machine IPC supports
`session/history-read` for those sessions. The owner verifies stored input and
`e2eeIntent` against the workspace ledger at execution. Fork, steer, and
edit-and-resend remain on encrypted feature RPC. Attachment manifests retain
their original storage session.

A failed native close releases ownership once the Roost Worker has exited.
Failures with unconfirmed release continue to fence reuse and erasure.

## Roost history paging

The CLI uses the pinned `@loro-dev/roost-node` npm runtime for SQLite history in a
Worker. Electron stages that complete package with one target native binding.
The desktop renderer uses local IPC; remote browsers sync an IndexedDB
[`RoostHistoryReplica`](../../../../.agents/docs/components-package.md#published-roost-history)
over workspace Streams and need neither a Node addon nor the owning machine to read.
Runtime packaging and verification: [native runtime note](../../../../.agents/notes/implemented/architecture/2026-10-09-roost-native-runtime.md).

The owner retains decoded bodies for its installed physical message snapshots.
Content refresh converts changed rows and reuses unchanged snapshots; identity
index construction needs no body conversion. Patch planning may reuse decoded
content only for the exact installed physical row. Native authoritative reads,
generation/cursor checks and checkpoint publication still govern updates and
recovery. Private semantic mutation plans share untouched values and carry text
append intent into Native. Owned path copies still pass through the same logical
projection; public reads return detached values. Incremental text analysis retains
bounded suffix context, and complex tags keep the established full parser.
Confirmed SDK directory transitions advance local tail membership without reloading
unchanged rows. Foreign work and uncertain results retain authoritative recovery.
See the [incremental projection investigation](../../../../.agents/notes/implemented/architecture/2026-10-22-roost-owner-incremental-projection.md).

Guarded batch writes compare the bound generation pointer/epoch in the same
transaction as content and receipts. Exact locally certified content checkpoints
can install staged overlays, including a proven absent overlay, and carry their
settled cursor into the next chunk. Publication still polls for later events and
reloads foreign work. A retained goal value is reusable only for the same host
and freshly observed cursor. See the
[append CPU investigation](../../../../.agents/notes/proposed/architecture/2026-10-23-roost-append-cpu-structure.md).

GC inspects goals through synchronous Loro fields or Roost's certified projection
and reverse logical pages. See the
[goal-query decision and measurements](../../../../.agents/notes/implemented/architecture/2026-10-30-application-memory-attribution.md).

Owners advertising `sessionHistoryInspection` v2 serve metadata, goals, limited
transcripts and replay in one owner task. General selection validates a digest of
query fields rather than requiring unrelated body revisions to remain unchanged.
Older owners retain the single-`readAll` compatibility path; v2 failures propagate
without that fallback. Certified goals and recovery replay avoid preparing unrelated
query fields; replay formats ordered members individually on the owner. Transcript
queries reuse visibility flags for unchanged records. A structural edit can invalidate a
checkpoint. The next indexed query repairs it from coherent member pages. The [selected-history decision](../../../../.agents/notes/implemented/architecture/2026-10-31-roost-selective-history-reads.md)
records the affected paths and memory measurements.

Roost progress retains cursor, revision, count and change hints. Operation identities
are verified by Native receipts; the control notification does not repeat an
unused operation ID. Publication order, per-action persistence and the existing
control schema/readers are retained. See the
[control storage investigation](../../../../.agents/notes/rejected/architecture/2026-10-23-roost-control-storage.md).

Dispatch reads pending identities, requested turns and completion evidence, then
hydrates the selected input. Loro takes a synchronous shallow snapshot. Roost
keeps separate [dispatch](../../../../.agents/notes/implemented/architecture/2026-10-22-roost-dispatch-scalar-projection.md)
and inspection indexes. Inspection owns tool, task, permission and transcript
lookups. Each version-3 checkpoint certifies its own rows against the Native
event cursor and logical count. A reader repairs a missing checkpoint from
bounded member pages. A build token guards each physical batch, including the
last batch that publishes the checkpoint. Batch limits count expanded key
changes including markers. One message may contribute thousands of keys.

Index reads and rebuilds release the writer queue. Consumers revalidate the
generation and cursor on reentry. A write can include an already prepared,
bounded dispatch update in its Native transaction. Further index maintenance
is asynchronous and bounded. A missed update leaves an older cursor for the
next reader to detect. Stop and terminal writes use the execution binding.
When ACP finalization needs additional context, it reads authoritative members.
This includes the goal snapshot for a pending goal clear. A stalled goal cache
read cannot hold the finalization queue. Edit and resend can wait for inspection
before taking the rewrite barrier. Inside it, the service reads the latest user
and provider boundary through primary pages. The writer revalidates eligibility,
the boundary and active goals against authoritative membership at commit.
See [turn control during index failure](../../../../.agents/notes/implemented/architecture/2026-12-30-roost-turn-control-isolation.md).

Positional range reads use the same certified projection's position-to-business-ID
mapping and hydrate only the selected rows' ordered physical segments. The version-3
checkpoint certifies the mapping only after all index writes succeed.
Before caching bodies, the reader rechecks the index marker,
event cursor and resolved history generation, including index-only activation.
An absent or damaged projection retains existing page traversal and diagnostics;
a range read never initiates a full index rebuild or fills a partial replica.
The body cache remains bounded. See the
[position paging experiment](../../../../.agents/notes/implemented/architecture/2026-10-24-roost-position-paging.md).

Latest-turn queries share `readLatestTurn` from session-data. It scans the latest
40-row page first and reads older pages only when no readable match is present.
The `accept_input_and_dispatch` activation guard uses this path too: a newly
accepted tail input must not wait for unrelated old history bodies before its
receipt. The [input acceptance lookup note](../../../../.agents/notes/implemented/bug-fix/2026-10-19-roost-input-acceptance-paging.md)
records the cold-reopen native regression and its separate rollout from browser recovery.
The manual [first-input benchmark](../../benchmarks/roost-first-input.mts) reopens
identical synthetic snapshots, records acceptance timings and page reads, and
keeps native SQLite durability distinct from the in-memory Loro reference.

### Incremental replica recovery

`sessionHistoryIncremental` v1 is negotiated separately from existing history paging.
Checkpoint-bearing pages opt in with `withCheckpoint`; legacy page replies remain unchanged.
`readChanges` verifies the previous checkpoint and returns complete changed identities plus
any affected structural suffix, or an explicit reset. The native owner attaches semantic
metadata to the final event of a content transaction. Complex SDK operations annotate
their final event only after verifying the whole interval, or record a reset. Receipts
contain no history body, signing material or executable command, and emit no outgoing event.
A crash or foreign mutation that leaves an uncovered interval requires reset. A checkpoint
cannot claim acceptance or execution, and must not be copied between unrelated owner views.

Renderer v3 payloads retain full nonces, compact UUID lists, exact JSON for other IDs and
optional structural positions. Native stores the full scope once per stream and owns
the interval cursors. Reads scan bounded event pages and require complete interval coverage;
an unannotated event is never skipped as evidence. Agent v2 identities/digests keep their
direct index and compare absence inside the content transaction, including receipt-only
operations with no event advance. Checkpoint tokens and RPC replies are unchanged.
Session history protocol v5 uses a current Native published head and owner checkpoint
observation. The head binds scope, cursor, revision, count and the latest logical change;
eligible body edits commit it with content, compact receipts and derived indexes. RPC
reads compare scoped checkpoints before and after reading, including across generations.
Prepared generations have a durable head before activation and continue the prior revision
under a head CAS. The owner requires `commit-metadata-v1`, `derived-indexes-v1`,
`receipt-checks-v1` and `commit-observation-v1`; use matching coordinated Native/SDK/CLI
and renderer builds. This boundary does not change the Native container or wire frames.
The retired Loro history cursor is neither written nor read for publication. Existing
experimental control-cursor sessions are refused without migration or deletion.

For eligible published-body edits, the SDK plans its own binding/publication progress
under settled cursor, identity/member and waiting-dependency comparisons. Native installs
these conditional indexes, application receipts and a staged known goal projection in the
content transaction only after proving the entire nonempty event interval is local and
ends at the planned cursor. Only a confirmed `derivedIndexesApplied` result for the same
host/cursor/value can suppress the later goal index write. Ordinary metadata is not that
proof. Pending remote events, unknown goals, seals, other commands and lost replies retain
full catch-up and recovery. No private SDK index formats are copied into Lody.
See the [atomic metadata decision](../../../../.agents/notes/implemented/architecture/2026-10-21-roost-atomic-commit-metadata.md)
and the [content checkpoint decision](../../../../.agents/notes/implemented/architecture/2026-10-22-roost-atomic-content-checkpoints.md).

Normal repairs request affected bodies with the change interval in one reply, bounded at
500 changed/suffix bodies. The owner verifies receipts for a fixed checkpoint outside
the writer queue and stops reading new receipt pages on cancellation. The serialized
body read can add up to 128 newer events to the verified interval. A larger advance
triggers another scan outside the queue.

For a larger repair, the owner retains the needed bodies at the verified checkpoint.
It releases the writer queue between body pages. A final receipt scan identifies any
changed IDs and structural suffix that need to be reread at the new published head.
The final serialized repair batches the remaining body reads within one page's limit.
When more changed bodies need repair, the verified interval still supports current-head
paging. Inline-only subscription reads never reserve catch-up pages.
Requests for that exact checkpoint page through the retained bodies while the Agent
commits later updates. A capture holds at most 4,000 bodies and 16 MiB of encoded data
and expires after two minutes or owner disposal. The daemon budgets 16 concurrent
captures and 64 MiB across retained and in-progress captures. Requests from the same
applied checkpoint and retained window share preparation through caller timeouts
and newer publications. Each caller can cancel its own wait. The owner cancels
unfinished preparation after two minutes, on generation retirement, or on disposal.
In-progress work keeps its quota until it settles.
When a capture cannot fit those bounds, the verified interval still permits paging
against the matching current head. Superseded pages preserve the cache and retry
from the last applied checkpoint. A reset requires missing or invalid change coverage.
The renderer atomically commits bodies, positions, revision and checkpoint against its original
cache head. Exact-checkpoint pages are validated against the repair's revision and
count. If a body read times out, the reader can retry that request once at the
same checkpoint and keep its verified pages. A newer observation schedules the
next repair while this checkpoint can still be committed.
Body-only edits retain cached directory cursor validity.
A successful delta repair finishes even for a partial tail cache, without rereading
the unchanged latest page.

`sessionHistoryPatches` v1 additionally negotiates `withPatches` on changes/watches.
For a verified interval of at most 256 native edits to unsealed primary messages
without successor segments or state/permission overlays, replies carry content operations instead of accumulated
bodies. Operations use Unicode scalar offsets and name their exact base checkpoint.
Structural edits, seals, state/permission records, projection-only defaults and
unavailable evidence retain complete-body reads. The renderer prepares detached
replacements; an unusable patch recovers its body at the target checkpoint before
the existing atomic cache transaction. Old requests and database formats are unchanged.
See [content patch decision](../../../../.agents/notes/implemented/bug-fix/2026-10-20-roost-history-rpc-patches.md).

Unprotected body writes invalidate patch eligibility while retaining a recovery cursor for
complete changed bodies. That repair commits before relative patches resume; a partial page
cannot certify an untouched prefix at a different checkpoint. The previous durable projection
survives failed repair. Supersession retries immediately; storage and transport failures
retain recovery backoff. Local control reads have a separate bounded pool from writes;
remote RPC reserves write/control pools and rejects excess ordinary work without blocking
send intake. Detailed decision and verification:
[Roost incremental recovery](../../../../.agents/notes/implemented/bug-fix/2026-10-16-roost-incremental-history.md).

Initial population and missing or rejected coverage read only the latest coherent window.
An explicit reset atomically replaces the active cache in the other slot even when its
Native publication revision is equal or lower after an explicit reset, provided the
captured head has not changed.
Last-change hints cannot repair unknown coverage. Older pages load on demand, using a
checkpoint-protected absolute range where supported; ordinary refresh never sweeps the
whole history. Genuine reset invalidates old pages until fetched again, including for
offline use; ordinary complete-change repair preserves the retained prefix.
See [bounded cache recovery](../../../../.agents/notes/implemented/bug-fix/2026-10-21-roost-cache-recovery-network-cost.md).

Cold readers observe backend metadata before composition; provisional absence remains
pending until explicit identity or the session's selected metadata source restores.
An empty history list is not legacy evidence. Owner capabilities remain live.
Restoration is a finite identity barrier; a still-missing owner or a known Roost
cursor waits for metadata changes rather than selecting legacy history.
Independently negotiated `sessionHistorySubscription` sends committed checkpoints
over local `session/history-subscription` and remote `session/history-subscribe`.
The owner wakes subscriptions on Native publication. A write failure also wakes
them to reconcile a potentially committed result. Bounded leases release parked
observers and renew from the reader's applied checkpoint. An exact-base delta can
travel with the checkpoint. Subscription reads only prepare inline deltas. The
reader's incremental request repairs larger intervals and resets lost coverage.
After a body read times out, the reader can retry that request once at the same
checkpoint and keep the pages it already verified. It commits the window
atomically against its starting cache head. Readers sharing that cache can apply
the recorded invalidation when it starts at their displayed checkpoint. A reset
or a gap without a matching invalidation rebuilds the displayed range.
One viewer's lease does not retain Native worker or writer capacity. Local IPC
remains usable offline.
[Peer-reader readiness and observation](../../../../.agents/notes/implemented/bug-fix/2026-10-16-roost-peer-reader-readiness.md)
records the lifecycle and limits.

### Immutable input acceptance

Ready renderer input uses `SessionData.inputAcceptance`: `accept_input` writes
one immutable operation receipt with its history mutation, and the
`inputAcceptance` history query reads that original outcome. It is advertised
separately as `sessionInputAcceptance` version 1. Older targets require an update;
ordinary history capability alone does not imply support.

Ordinary ready input additionally negotiates `sessionInputDispatch` v1 and uses
`accept_input_and_dispatch`. Its native writer queue records trusted human provenance,
accepts immutable history and publishes activation for the latest awaiting user
input before replying. Removed/settled input, archived/deleted metadata and the
missing-history tombstone never reactivate; retry does not move a newer pointer back.
The RPC host wakes its existing history dispatcher without awaiting execution or
transport sync. The sender can show delivery from the owner receipt without reading
history back or offering another dispatch RPC. A lost reply still queries the
original receipt and repeats only the same immutable combined operation.

The operation freezes user, turn ID and prepared content. Its digest excludes
mutable parent/head placement. The owner checks current and retired history
receipts before a write, so a retry converges with a delayed original after later
appends or generation replacement. A removed accepted turn returns `active:false`
and is never recreated. These receipts confirm owner history only; dispatch and
guide application retain their existing execution boundaries.

### Roost writer identity

Each Node history database has a separate host-private identity database at
`<history path>.identity.sqlite3`. Its versioned seed/public-key pair is created once
inside an immediate SQLite transaction, committed with `synchronous=FULL`, and read
back before the history Worker starts. Independent processes reuse the winning
identity. On POSIX the identity file is private (`0600`); Windows relies on the
application data directory's account ACL. Neither seed nor identity metadata enters
history streams, exports, RPC or diagnostics. Back up the history database and its
identity database together, using a consistent SQLite backup while writers are stopped.

The execution replica writes physical Turns under its owner ID, while each input retains the actual
human `userId` and `author`. Multiple users and devices access a shared execution
machine through the existing authorized history RPC; clients do not copy its seed.
An independently writable local machine gets its own identity, and a browser replica
writes under its own device identity. Writers are not enrolled or revoked individually. See the
[writer identity decision](../../../../.agents/notes/implemented/architecture/2026-10-11-roost-writer-identity.md).

Roost never opens the system keyring or reads `LODY_ROOST_SEED_HEX`. Login credentials
keep their existing protection. Normal logout and renderer cache clearing do not
delete the Node writer identity. Missing, invalid or conflicting identity data
rejects initialization without replacing the key, changing backend or replaying work.

Nightly keyring migration is deliberately unsupported. An existing history database
without the paired identity database is refused before the history Worker starts;
its bytes and keychain entries remain untouched. To test the new format, stop the
daemon and select a new, unused `LODY_ROOST_DB_PATH` on the execution machine. Do not
expect old keyring-backed conversations to become available in the fresh database.
Failures carry `identityMissing`, `identityInvalid`, `identityConflict` or
`identityStorage` and the existing diagnostic reference. The native identity service
owns a short-lived SQLite handle; its deprecated `loadRoostOwnerLegacy` facade
remains until the Promise owner pool receives the service from the daemon runtime.

### Paging and observations

History RPC requires matching session ID, owning machine and persisted Roost backend
before opening a cold store. Local creation commits do not establish arrival at the
target daemon: metadata and RPC use independent streams. The scoped, session-specific
readiness barrier waits at most ten seconds; confirmed foreign/deleted identities
still refuse access, and a readiness deadline never starts a history operation.
Server stop/MessageHandler cleanup cancel the wait without stopping shared sync.
Pending/ready diagnostics record ownership/backend state and elapsed wait time;
RPC rejections correlate that context with the request ID. Transport failures retain
client-side provenance and do not establish an owner storage fault or authorize replay.
Compose the readiness Effect directly; only the MessageHandler entry executes it.

An explicit history precondition refusal must remain terminal when the RPC stream
replays an unexpired request after daemon restart. `session-history-rpc-rejections.ts`
owns a separate SQLite file in the application data directory, with one scoped handle
per operation and a FULL synchronous transaction before the refusal reply. It stores
only the request namespace, fingerprint, expiry, code and safe message. It never stores
history bodies or credentials. Expired records are removed on the next refusal write.
The MessageHandler RPC callbacks execute these Effects; the transport requires this
capability for history writes and refuses unavailable or conflicting request state.
Storage handoff and uncertain write outcomes retain their existing owners.

Initialization, Worker exit and failed writes retain their original error and outcome
classification. The owner's local log records causes, exit status and runtime/build
details under a diagnostic ID. For these failures, history RPC returns only the ID,
stage and error code in its existing error string; the shared renderer explains the failure in the
selected language. Failures neither change the stored backend nor replay a write whose
outcome is unknown.

Renderer read replies bind logical page bodies, count and history revision to
one durable observation. The RPC waits for local writes before and after the
read and retries a moving revision; neither barrier waits for remote sync.
This lets the renderer persist bounded pages as a coherent offline read replica
without exposing physical segments or introducing another history writer.

Display bootstrap and ordinary directory/body reads use active-branch pages and
a bounded body cache. Published-message pages cannot establish branch membership.
Resolve an off-window physical head before sealing or appending; a late successor
must not turn the next append into a new root. Full snapshots belong to explicit
export/copy/edit operations, not renderer hydration or missing-new-ID lookup.

The owner starts with 40 logical turns and keeps up to 500 page bodies for subsequent
hydration. Reverse pages carry their own total count and absolute positions. Cursor
rejection after a branch rewrite is recoverable by refreshing the loaded window;
it never authorizes switching back to Loro or reading a superseded published suffix.

ACP batch appliers can mutate item arrays. The Roost adapter plans them on private
copy-on-write drafts, preserving the before-image used to decide what to persist.
Content changes refresh only affected primary bodies. Sealed-turn corrections
use `lody-message-state` version 1 records: field, Unicode-text and array operations
relative to the exact immutable primary Turn ID. The owner reconstructs logical
entries for existing RPC readers. Whole-entry state records remain readable in a
supported container and convert on their next mutation; sealed primary bytes stay
unchanged. Reopening delta states requires this adapter or newer. SDK fallback
batches use owner-local recovery: the compact pending
receipt and private journal commit together, then effects, publication, seal and
journal retirement commit together. Moving unfinished work requires the whole
owner database and its paired host identity; Turn exports carry committed history.
The [message-copy repair](../../../../.agents/notes/implemented/bug-fix/2026-10-20-roost-message-storage-copies.md)
records the format, release dependency and measured storage reduction. Permission responses
remain independent SDK records projected onto the matching tool. Responding does
not seal the assistant or interrupt its output.
Existing eligible unsealed primary/state records use guarded native field/text edits,
with compact publication digests in `lody_agent_operation_receipts_v2`, committed in
the same `writeBatch`. Canonical UUID agent identities use 49 key bytes and 33 value
bytes, retaining the full operation and content digests; other identities use a
disjoint canonical JSON key tag. This experimental format has no v1 reader or
migration: a bounded presence check rejects generations containing v1 receipts
before recovery or writes. Start a new session; existing data is not deleted.
This owner-local journal has no command/body/baseline snapshots; lookup retains
SDK receipts from structural writes and generation ancestors. Creation, stitched or
sealed targets, permissions, immutable human input and branch contracts retain their
SDK path. A failed native write never falls through to a second write path.
The [receipt encoding change](../../../../.agents/notes/implemented/bug-fix/2026-10-21-roost-agent-receipt-encoding.md)
records the format break and whole-session validation.
Native inserted items/fields use the same JSON encoding as SDK content: absent object
fields are omitted and absent array values become `null`. Normalize only changed
subtrees; unchanged message bodies are not serialized for each delta. The semantic
change receipt starts at the command's initial cursor, even when its bounded ACP
batches advance the native write guard between chunks.
The [write-amplification repair](../../../../.agents/notes/implemented/bug-fix/2026-10-16-roost-storage-write-amplification.md)
records storage budgets and the unchanged existing-data/outbox retention limits.
Ordinary Edit & Resend reuses the sealed prefix through the SDK's branch activation
inside the same stream/view. The Lody session id and owner saga do not change.
An application-owned signed epoch commits in that native transaction and fences
older handles. Immediate rollback restores the old SDK head; rollback with later
appends retains the existing whole-generation compensation. General structural
copy/import edits still stage a complete SDK-managed generation and publish one
signed application-owned activation with a native event-cursor CAS. Failed staging
retains the old stream; sealed envelopes and SDK indexes are never rewritten.

The local goal projection is an optional derived index tied to an exact native
event cursor. Incremental page coverage or a complete read establishes its value;
commands advance it only across their own signed write receipts and index events.
Unknown, damaged or externally invalidated projections require an authoritative
read before the active-goal guard. This cache never accepts commands or weakens
eligibility. Its failed CAS affects reuse only. Historical state/permission reads
use eight concurrent lanes; a lane issues at most one native request at a time.
Per-item ACP receipts commit with their output and remain discoverable through
prior generations, so a lost reply or overlapping retry cannot replay a prefix.
Count and position reads refresh after a lost activation reply. The local write
barrier republishes the committed projection before RPC binds its Native publication checkpoint;
it never retries an indeterminate history action.
External Native commit refreshes share the local write queue so an earlier branch read
cannot overwrite a later mutation's projection; disposal rejects pending reads.
Cloud one-shot managers inject owner RPC services and never open a caller-local
Roost database. The cloud daemon routes per Session: another machine's Sessions use
owner RPC, its own (or not-yet-known owners) use the installed local owner, and the
routing leaves its execution documents' auto-read policy unchanged. Open-ended directory reads clip to the owner count and use at most
500 rows per RPC, restarting when the durable revision moves. Fork and Edit & Resend
retain their owner sagas; process-local snapshot/rollback handles do not cross RPC.
The [Roost validation workflow](../../../../.agents/docs/roost-validation.md) owns
repeatable dependency preparation, suite selection, fixed performance workloads
and failure diagnosis across Lody and Roost.
The production SQLite regressions live in
[`roost-session-backend-contract.test.ts`](../../tests/roost-session-backend-contract.test.ts).
The synthetic [history benchmark](../../benchmarks/roost-history.mts) exercises
these production backends and the shared view; `BENCH_STRUCTURAL=1` also measures
the complete directory and a guarded last-user edit. Its timing excludes renderer
transport, IndexedDB and paint.
The synthetic [send benchmark](../../benchmarks/roost-send.mts) compares a first
input and three follow-ups through production owner backends, recording acceptance
and the observer's `seen` status separately. Run it from `apps/cli` with
`TSX_TSCONFIG_PATH=tsconfig.json node --import ./node_modules/tsx/dist/loader.mjs benchmarks/roost-send.mts`;
`BENCH_SAMPLES`, `BENCH_WARMUPS` and `BENCH_OUTPUT` control the run and JSON report.
`BENCH_DISPATCH=1` selects combined Roost acceptance/activation and verifies the
resulting activation pointer; dispatcher and Agent startup remain excluded.
Roost includes SQLite/signing; Loro uses an in-memory Repo, so the result compares
current owner paths with different durability costs, not equivalent storage engines.
It excludes transport, source IndexedDB, dispatch, rendering and execution startup.

Worktree observations use the native `WorktreeObservations` service: official
filesystem, WorktreeGit and the existing FileLocks coordinator. The Promise manager
executes them through `runObservationLegacy`; list/inspect own repo leases, while
mutation information reads reuse the caller's lock. Missing and unborn state remain
distinct from repository/infrastructure failures. See the
[decision](../../../../.agents/notes/implemented/architecture/2026-10-10-effect-worktree-observations.md).

Local-shared `ensureRepo`/creation consumes `LocalWorktreePreparation`: source
validation, directories and complete metadata publication use native FileSystem,
WorktreeGit and Clock under the caller's existing repo lease. `runWorktreeLegacy`
executes this and observation programs through the same FileLocks runtime; a failed
metadata scratch release retains its path and bounded retry capability. Bare
clone/fetch, full mutations and long-lived GC still require their own native owners.

The semantic reducer and history-action planner record authored paths while
sharing untouched private values. Persistence compiles only the affected validated
top-level fields; actual text rewrites still use compact scalar-indexed splices.
The owner stages all supported content operations on private SDK/application
snapshots, including an existing state overlay. It may install them only when the
atomic commit certifies the complete event interval and the window is unchanged;
state reuse also requires the derived-index group to have applied. A simultaneous
seal reads its authoritative header/hash. Unknown operations, uncertain replies and
external changes retain authoritative refresh. Checkpoint publication still verifies ownership. Sealed window rows may reuse
private decoded content only within the same SDK handle, with the complete
physical identity, sequence, seal hash and parents unchanged. SDK-owned branch
selection and current state/permission overlays still run. New windows share
one decode between projection and installation. Sealing an installed primary
refreshes that row's authoritative sequence/hash; publication still reloads the
branch if its event interval includes foreign or unaccounted work.
Resumed state composes verified text appends and rebuilds only affected fields'
baseline-relative deltas for other changes. Projection uses private path copies
instead of deep-copying the primary; public reads remain detached.

## Conversation-tree stop

The related-conversations action persists `collaborationStopped` on the creation tree.
Execution reads inherited flags before setup and ACP dispatch. Metadata updates
cancel exact active turns with pending input preserved, while late completions are
recorded without continuation. Users must explicitly restore collaboration; offline
machines enforce the state after sync. See the [orchestration contract](../../../../specs/session-orchestration.md#user-controlled-conversation-tree-stop).

## Operation result input

The independent Inbox supplies one batch reference beside an intact ordinary input.
All visible turns share its admission, including existing goal turns with their own
synthetic input identity; goal controls/configuration are otherwise preserved. Stop
persists pause and cancels pre-Stop queued eligibility. Unconfirmed release detaches
the old Agent so fresh input can use a new ACP while bounded cleanup continues.
Runtime ownership lasts through release and settlement, so a Stop during final
release can veto the automatic intent. Post-fence human-plus-batch input cannot
use stale-ACP replay.

Human send authorization also lives in the Session control document's
`humanInputReceipts` map. UI and non-delegated CLI entry points stamp it before
activation; execution restores the matching receipt through ordinary history dispatch.
RPC is redundant, including for large inputs. Generic history imports and Agent chat
do not stamp this map, and canceled/terminal input IDs cannot clear a later pause.

Cancellation details (Stop and `pauseInbox: false` interrupt-and-send) occupy one
replaceable `cancelRequest` slot in the Session control doc. The existing
`lastCanceledTurn` metadata field carries only `cancel-request:<id>`; legacy values
still directly name a turn. Persist `cancelRequest` before publishing the marker, and
never await whole-Repo `flush()`. Stop writes `pauseInbox: undefined` (which
`loro-mirror` treats as absent, preserving legacy Stop semantics for older peers),
while interrupt writes `pauseInbox: false` only when the target machine advertises
`sessionCancelPolicy`; daemons lacking `sessionCancelPolicy` receive only the immediate interrupt RPC and never a raw `lastCanceledTurn` marker
that could pause queued input. The watcher waits for matching control data and checks
control arrivals on its separate cancellation chain. After success the watcher
acknowledges that exact marker in `lastAppliedCancelRequest`, leaving a concurrent
request intact. RPC uses the same ID, so a late fallback cannot pause fresh input
again. A second click gets a new ID even for the same target. Unconfirmed Stops
and failed terminal writes retry independently with delays from 250 ms to five
seconds while the watcher owns the Session.

Execution retains a terminate handle for every attached Session owner, including
replacements within one turn, so bounded background cleanup can reach the old process
trees. Process identities are not journaled; cleanup never gates the next input.

Native commit observation has one acknowledged callback in flight per pooled client;
stream identities and changed index keys coalesce with bounded memory. The owner watches
body events plus generation/epoch keys, so its own index-only publication/repair writes do
not trigger a reload loop. A fresh bootstrap hint closes the private-load/admission gap.
Observers wait outside the serial Native request lane and never retain a SQLite transaction.
Unsubscribe does not stop writers. These wakes cover the shared Store owner, not independent
processes opening the same file. The command RPC reader and renderer resume from their
persisted scoped checkpoints through the owner subscription.

### Project worktree preparation

`WorktreeManagerConfig.projectMember` places a root Member under the frozen Project
root while retaining the source repository's storage and lock. Placement-aware managers
are not cached by repo ID alone. `worktree/project-submodules.ts` provides native Git
validation, gitlink checkout and persistent backup/restore primitives.
`project-worktrees.ts` materializes the frozen group in parent-first order and publishes
each successful member branch before continuing. `WorkspaceGitService` shares one queue
per document manager and owner Session for materialization receipts and observations;
`projectRun` is one atomic metadata value, never a nested merge. Client writes stop at
the creation snapshot. `project-worktree-archive.ts` backs up children before parents, persists submodule refs,
then deinitializes submodules and removes root worktrees. Unresolvable members retain
the directory for GC retry. See the
[single-writer decision](../../../../.agents/notes/implemented/architecture/2026-10-16-multi-repo-projects.md#runtime-storage-finding-and-worktree-primitives).

Non-Git Project group members are registry-backed extra roots. Member probing treats Git
exit 128 with either parent-directory or mount-boundary discovery exhaustion as non-Git;
other failures remain errors. `project-member-access.ts`
resolves authority, reconciles links and prevents archive traversal into original directories.
ACP startup negotiates access after initialize; per-root file state shares the session owner
and physical-file save queues. See the multi-root integration section of the Project group Note.

Repository Members (`github` with `preferLocal`) resolve against the executing
machine's local-project catalog and re-observe each candidate's remote. The owner
persists `repositoryCheckout` before creating branches, pinning credentials and
archive/restore storage. Local copies use native auth, including in mixed managed
groups; PR polling keeps native and managed targets in separate batches. Missing
copies fail with `project_repository_not_on_machine` when managed cloning is absent.

Project preparation reports the existing `git-clone` presence stage during repository
resolution, member checkout (including configured submodule Members), and setup
(without a trailing unselected-submodule pass; `{ step: 'submodules' }` remains in
`ProjectPreparationProgress` for compatibility with older daemons). These are actual
milestones, not periodic keepalives. Up to four independent checkouts run together;
selected submodules wait for their parent, and siblings sharing parent Git config
are serialized. Branch receipts publish serially, and failures drain started work
before releasing the Project owner. Configured submodule Members initialize
non-recursively under their own credentials against actual index gitlinks, borrowing
objects (`--reference` + `--dissociate`) only from complete, standalone, non-shallow
local copies without promisor config or worktree links. Preparation never hydrates or
changes the source, and existing checkouts keep their HEAD and local edits.
Unselected submodules remain uninitialized during preparation so agents can fetch them
on demand. Archive skips unmaterialized empty selected submodules, verifies that
populated members are independent checkouts before backup, refuses to discard unsaved
commits in any agent-initialized unselected submodule, deinitializes materialized
members deepest-first, and retains unknown local content. Setup retains the prior
serial traversal order, including parents before children.
The [lazy unselected-submodule decision](../../../../.agents/notes/implemented/simplification/2026-12-17-lazy-project-unselected-submodules.md)
and [submodule preparation decision](../../../../.agents/notes/implemented/bug-fix/2026-10-26-project-submodule-preparation.md)
record the on-demand boundary, source-layout checks, and incomplete-startup recovery guarantees.

Failed release detaches the old Agent and returns its slot; see the [Inbox availability decision](../../../../.agents/notes/implemented/bug-fix/2026-10-29-inbox-no-durable-block.md).

## Mid-session agent switch handover

In-place mid-session agent switching runs through the Effect v4 handover workflow in
`session-agent-switch.ts` (`prepareTurnHandover`, `runPromptWithHandover`,
`makeHandoverWriteFence`), invoked uniformly by both `startSession` and `continueSession`:

- **Pre-retire validation & automation native-session lock**: `continueSession` validates the
  target config, verifies prior history sync, and checks
  `canRestorePreserveRequiredNativeSession` (rejecting any active `switch`/`recover` plan when
  `requiredNativeSessionId` is bound) **before** calling `retireSessionForReconfiguration`, so
  validation or lock failures never tear down a live mounted agent runtime. Missing target
  configs, missing/foreign `machineId`, missing/mismatched `cliType`/`agentType`, or missing
  turn IDs reject with `AgentSwitchValidationError`.
- **Sync guard & recovery (`prepareTurnHandover`, `classifyPendingHandoverRecovery`)**: Before
  switching or recovering when prior history is expected (`expectedPriorHistory`), execution
  waits for pre-boundary history and rejects context-free switches with
  `AgentSwitchHistorySyncError` (`CONTEXT_FREE_RESTORE_MESSAGE`). On recovery of
  `pendingAgentSwitchHandover`, `readTurn` loads the full notice turn (including when directory
  index rows omit `items`), checks `notSubmittedAcpSessionIds` for crash proof when
  `stage === 'prompt_submitted'` and no positive delivery evidence exists, and classifies
  consumed or `delivery_unknown` turns into `{ kind: 'clear_stale_marker' }`.
- **Unified fenced prompt execution (`runPromptWithHandover`, `makeHandoverWriteFence`)**: Acquires
  a per-session `AbortController` lease (`HandoverWriteFence`) composed with each step's timeout
  and Stop signal via `AbortSignal.any([leaseSignal, stepSignal])`:
  1. **Commit**: `commitSwitchedAgentMeta` and scoped `persistPendingChanges` (both interruptible
     inside `restore(...)` with 10-second timeouts) run **first** before best-effort 5-second
     `clearAcpRuntimeConfig` (guarded by `AbortSignal` inside `acpRuntimeConfigPatchSerial`),
     10-second `upsertNoticeTurn`, and the post-notice `persistPendingChanges` flush, so an orphan
     `agent_switched` notice is never written without committed switched metadata. `persistPendingChanges`
     delegates to `SessionDocument.persistScopedWrites` (`persistMetaNow` / `persistDocNow`) rather
     than workspace-wide `repo.flush()` so unrelated document write failures never block an agent
     switch. During any window where committed `pendingAgentSwitchHandover` is persisted before the
     notice lands, Fork and Edit & Resend treat that pending switch boundary as switching too.
  2. **Prompt fence & durable non-submission revert**: Marks `stage = 'prompt_submitted'` and
     flushes (both interruptible, 10-second bounded) before `runPrompt`, disabling stale-ACP
     auto-retry on active handovers and `transport_ambiguous` outcomes. On pre-start failure or
     first-attempt `rejected_before_insert`, `onExit` runs three independent 2-second bounded
     best-effort steps (without skipping Loro durability after a forward flush failure/timeout):
     revert `stage = 'committed'`, append `acpSessionId` to `notSubmittedAcpSessionIds` on
     `agent-switched:<turnId>`, and flush scoped `persistPendingChanges` (`meta` or `all`).
  3. **Completion**: Strictly after `runPrompt` succeeds, clears `pendingAgentSwitchHandover` in a
     bounded 5-second `Effect<void, never>` step.
- **Runtime retirement (`shouldRetireMountedSessionForAgentIdentity`)**: Retires any mounted ACP
  session whenever a pending handover's committed `acpSessionId` diverges from `mounted.acpSessionId`,
  mounted identity differs symmetrically from committed `SessionMeta`, or incoming turn identity
  differs. When identity and ACP session ID match and a stale `pendingAgentSwitchHandover`
  classifies as `clear_stale_marker`, the live process is reused and the marker clears after the
  completed prompt rather than retiring unnecessarily.
