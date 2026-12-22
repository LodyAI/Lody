# Scheduled messages from the composer

Status: implemented
Translation: current

[中文](2026-10-27-scheduled-messages.zh.md)

## Abstract

An existing conversation offers **Schedule send…** inside its single `+` menu.
The user chooses a future instant, edits the message in the current composer, then
confirms. Machine-owned Schedules deliver it once, durably, with complete message blocks
and the selected execution configuration. New-chat scheduling is excluded. Edits and
cancellations converge through replication; owner-acknowledged requests are not
implemented.

## Decisions

- The composer owns the pre-send draft: one secondary action beside Send reads
  "Scheduled · <time>"; clicking it edits the time or removes the schedule, and
  removing the time preserves the message. The info bar has no scheduled-message
  item. An info-bar icon was rejected in UI review.
- The time editor is a slider beside an exact date/time field: ten-minute stops from
  10 minutes to an hour, hourly stops to a day, daily stops to a week, anything else
  from the field or its calendar (2026-12-22, replacing the 30-minute, 1-hour and
  5-hour presets). Day stops keep wall time across DST.
- Repeat (2026-12-22) sends the same text at a fixed interval, first at the chosen
  time. It is a prompt-only `interval` Schedule bound to the chat, not a complete
  message, whose payload is consumed by its one dispatch. Attachments and references
  are therefore refused with the draft kept (owner-approved), and an existing
  reservation cannot be turned into a repeating one.
- The selected machine owns the clock. The slider and typed input use its IANA zone
  (device zone for legacy metadata). A sleeping/offline machine sends one catch-up;
  existing retry limits apply. A busy conversation waits without interruption.
- The composer persists its time and reservation identity per account/workspace/chat.
  Message drafts keep their existing in-memory lifetime. Removing the time preserves
  the draft; the persisted time alone is not an accepted reservation.
- Complete messages carry `message.payload` to the Schedule document and
  `messageVersion: 1` in its strict definition. They freeze ordinary input blocks, MCP
  selection, Role provenance/prefix and selected agent/model/mode/options. Registry
  rows contain only a message marker, never message content. Legacy prompt tasks
  retain their fingerprints and schedules v2 support; full messages require v3.
  The strict marker prevents old peers from editing/executing a text-only projection.
- Reuse the [Schedule owner](2026-09-24-machine-owned-scheduled-tasks.md),
  execution fingerprint and SQLite ledger. Transfer attachments through existing
  workspace `sendResources` before publishing a reservation; retain ready receipts
  on failed saves and recheck the time afterwards. A published reservation retains
  local attachment bytes even before a history entry exists. Incomplete reservation
  reads do not authorize reclamation.
- Navigation cancels preparation. An already-started durable write may still land,
  so retries reuse reservation/activity identities. Clear only the captured composer
  draft after acceptance. At the due time, the existing prepared-input handoff takes
  frozen blocks/configuration and stable Session/Turn IDs through retries/restarts.
- The queue's dedicated Scheduled section edits a reservation's time in place,
  opens the full message editor in the conversation, or cancels from the row;
  reservations never enter executable `mq`. The in-chat editor retains the
  once/current-chat target and edits the full payload without leaving the chat;
  generic manual-run/resume controls are hidden. Ownership, machine capabilities
  and workspace content gates remain required. Cancellation disables the reservation; show waiting-for-machine
  until the engine reconciles dispatch. A committed dispatch wins and shows sent;
  otherwise acknowledge cancellation after skipping prehandoff work. Agent outcome
  remains separate from handing a message to the conversation.

## Why reservations stay out of the queue

Scheduled rows reuse the queue presentation and body editor, but reservations stay out
of Session `mq`. Ordinary queue consumers select the head without a deadline check, so
an unknown time field would let older CLIs send immediately. A separate view model
combines both sources without copying reservations into the executable queue.
Scheduled row callbacks save/cancel Schedule operations rather than mutating `mq`;
ordinary drag order and steer actions do not apply to scheduled rows.

Complete content/configuration lives in the Schedule Loro document, discovery and
execution publication in the workspace Schedule Registry Flock, and execution
recovery in the owning machine's SQLite ledger, over the existing Repo transport and
workspace capability gates. A registry row without its matching full payload is not
executable. Attachments are ready before publication and retained throughout pending
delivery. Times persist as absolute instants; the picker uses the execution machine's
zone.

The repository flushes the definition before publishing its fingerprint.
This is local persistence, not proof that the owner has received or accepted it.
The engine checks fingerprints and connection-generation readiness and uses stable
prepared input identities, but there is no acknowledged, serial edit/cancel protocol.

At the due time the prepared-input handoff waits for a busy Session; it does not insert
into `mq` merely to reuse its UI. Future reservations never block ordinary messages.

## Not implemented: acknowledged edits and cancellation

The original design also proposed durable create/edit/cancel requests that only the owning
machine accepts. None of it exists in code: no request IDs, expected accepted revision,
conflict result, owner receipt, or separate synchronization and delivery status. The
rationale still applies to any future work:

- `save` has no expected-revision check, and CRDT convergence alone is not an execution
  decision. Two devices can edit one version and neither learns of the conflict.
- An offline client can save a cancellation or a new time but cannot promise it took
  effect; the version the owner last observed may still send.
- Old writers would have to be kept off the accepted-revision path by an explicit
  capability gate. It would extend Schedule ownership, not add a second scheduler.
- Ordering between due reservations and ordinary queued work has no defined fairness rule.

## Terminal retention

The owner worker runs a retention sweep on every ready evaluation. When a
complete one-time message's runtime row is terminal (`sent`, `cancelled`, or
`failed`) and its `updatedAt` is at least `SCHEDULED_MESSAGE_RETENTION_MS`
(seven days) old, the owner purges the `schedule-<id>` document, removes the
Registry schedule/runtime/manual rows, and leaves a tombstone. The timer starts
at the terminal projection, not at creation. A busy document (open detail view or
in-flight sync) is left for the next pass.

Pending or active reservations and non-message Schedules are not swept. This is
owner-local cleanup: the tombstone rejects stale offline writes, but it does not
claim physical compaction of Loro history or remote replicas.

## Synchronization limits

The promise is replication convergence plus the owner's 15-second wake
loop, not an acknowledgement. A daemon that was stopped at the due instant plans
when it returns: `run_once` catches up and `plannedAt` is then, so there is no
expiry measured from the scheduled time. A daemon that is running but not synced
waits at the sync gate and plans after reconnect. A run that was already planned
and then cannot dispatch expires after 24 hours or five attempts from `plannedAt`;
a chat that stays busy retries every 30 seconds against the same 24-hour window.

The two hard gaps are structural: the registry row is the only discovery and
execution gate, with no owner-side repair scan from Schedule documents; and the
client has no owner receipt or retry after its local flush. A missing registry row
therefore makes a reservation invisible and unexecutable, while a locally saved
row that never reaches the owner can stay Pending forever.

## Queue presentation

Scheduled rows reuse the queued row layout instead of a separate design. The send
time leads the text inline (muted, tabular, capitalized relative label) and is the
row's direct control for the time editor; a failed send turns it destructive with
an alert glyph and a "Not sent" accessible label, never a status column. Actions
always end the row, matching queued rows; a design with the time at the end and
hover-revealed actions between title and time was rejected in review.

Rows are inset tiles without hairline dividers or a header divider. Desktop rows
share a 16px gutter (index, or empty for a reservation) aligned with the chevron and
Scheduled label; phones keep #1989's index-free single line. When the sheet is
narrower than 520px, or on phones, every row folds its actions into one More
button: queued rows keep Steer, move-to-top, edit and delete; scheduled rows offer
Edit scheduled time, Edit message and Cancel. The row shows the message's own
text, never its Schedule title. Phone rows are dense: 32px header,
13/18 text, 36px rows and a real 40 × 36px More box (the touch-actions Spec was
revised from 44 × 44 at the owner's request; WCAG 2.2 AA asks for 24 × 24).

List and queue text read the scheduled-message document locally first. A missing
body is pulled with one bounded batch of one-shot document syncs
(`retainLoadedDocs: false`), never a room join or continuing subscription; a
fingerprint-keyed cache avoids re-reading on Registry runtime updates. Failures
keep the stored title and retry on reconnect.

Ordinary rows retain manual order, local attachment-preparation rows follow them, and scheduled rows always form the final section sorted by ascending send instant (ties retain input order). A time edit re-sorts the view. Scheduled rows are excluded from sortable IDs, drag sources/targets, move-to-top and steer. The display uses an explicit scheduled-time accessor; it does not infer scheduling from rendered text or add reservations to durable mq. Component tests cover sorting, changed times and the absence of scheduled drag handles.

## Lifecycle and Effect assessment

Trigger: explicit scheduled submission, then the machine's existing clock wake.
Owner: workspace send-resource scope during preparation; Schedule repository/ledger
once accepted. Cancellation: navigation stops preparation, explicit cancellation
revokes a future handoff, and an accepted dispatch retains ordinary Session ownership.
Recovery: stable reservation/activity IDs, ready attachment receipts, frozen ledger
payload and durable dispatch evidence. Runtime projections restore sent/failure state.

There is no additional scheduler, history writer or Effect runtime. A native
migration of Schedule planning is deferred because its Repo/session orchestration
is an unfinished Promise dependency chain; transfers reuse the existing native scope.

## Verification and limits

Tests use synthetic documents, injected clocks and temporary SQLite ledgers. They
cover real composer admission/failure/cancel-mode behavior, references, machine-zone
presets, Schedule replica persistence/idempotency, payload fingerprints, attachment-only
messages, catch-up, restart recovery and cancellation racing committed dispatch.
Production cloud reservations, live provider execution and packaged Electron are
unverified.

## Delivery identity and concurrent creation

A complete message consumes its Schedule ID on durable dispatch, across all later
activations. The owning machine checks the SQLite dispatch history both before
planning and before processing pending work; after a stale-client edit it projects
the consumed message as sent rather than scheduling another delivery. Runtime
publication may inherit a prior dispatch only within the same activation; the
message's cross-activation sent result comes from the ledger, not a stale Flock row.
This does not implement owner-acknowledged edits: a locally saved edit can still
be superseded by the owner's already-sent receipt. Machine transfer and destructive
ledger loss are outside this guarantee.

For complete messages, atomic input blocks are the canonical prompt source. The
legacy LoroText prompt remains a compatibility projection, so concurrent creation
cannot concatenate the executed text. The once trigger instant supplies the
activation floor, independent of each writer's clock; cosmetic creation/update
timestamps remain local. Duplicate activity IDs are collapsed on read for complete
messages only. Ordinary prompt-only Schedule semantics remain unchanged.

Real two-peer tests cover different creation clocks, matching publication
fingerprints and uncertain-save replay. SQLite engine tests cover a sent message
followed by a stale activation edit and an engine restart.

## Admission isolation

Due runs do not wait for other runs of the same Schedule or Agent configuration, so a
long-running message or generic task in another chat cannot delay a message until dispatch
expiry. A message waits for its own destination chat, and any pending run can be deferred
while the provider reports exhausted capacity. Ownership, fingerprint, activation,
per-message ledger consumption and SESSION_BUSY checks stay in place. A message whose own
target stays busy keeps the same expiry budget.
