# Scheduled automation

`CLAUDE.md` is a symlink to this file.

- Encrypted workspaces sync definitions and Registry through the existing protected
  Repo. Generated turns use the ordinary verified-signer execution gate and shared
  userTurnId journal claim. Both handoff and actual start require the definition's
  verified original signer, and manual runs also require the request signer.
  Schedule ownership fields and machine-derived turn signatures never grant that
  authority by themselves. Local human CLI commands may sign declarations with the
  admitted machine key only for that same machine; cross-machine edits require a
  personal device. Pause preserves declarations without signing; resume signs the
  current definition again. Pause rotates activation to revoke older queued runs.
  Disabled definitions block automatic execution; a later human Run now retains
  the paused state and requires matching definition and manual-request signatures. [Origin contract](../../../../../.agents/notes/implemented/bug-fix/2026-10-28-e2ee-schedule-origin-authorization.md).
- Schedule definitions live in `schedule-<id>` Loro docs. The workspace `:sr`
  Flock Registry is the execution gate. A definition must match its published
  fingerprint; existence discovery must never republish or enable an orphan.
- `schedule-workspace.ts` owns subscriptions, clock wakeups and target facts;
  `schedule-engine.ts` owns serialized planning and handoff; `schedule-store.ts`
  owns the Host-local SQLite ledger. Cursor advancement and a run intent share
  an IMMEDIATE transaction. Preserve cursor/run ids across restarts.
- Session history goes through `sessionData` (`readSessionHistory` reads,
  `commands.appendTurn` appends missing entries); there is no whole-list rewrite.
- Freeze the task name in `userTurn.scheduleRun`, bound to the exact input id,
  for notification presentation; never infer scheduled execution from Session metadata.
- Freeze JSON `PreparedSessionInput` before Session mutation. Its fixed user turn
  uses `prepared`, inert until `latestUserMsgId` is committed. After this pointer,
  the ordinary watcher owns execution. Never retry with another Session or Turn,
  reset Session status/title, or unwind a committed dispatch.
- A disconnected cloud Registry blocks new handoffs. `schedule-sync-gate.ts`
  requires the initial and current connection sync; a previously resolved
  first-sync promise is insufficient after reconnect. Pure local bypasses only
  this cloud gate, never ownership/config validation.
- Due runs do not wait for other runs of the same Schedule or Agent configuration.
  Session dispatch owns conversation ordering; complete messages still defer while
  their destination chat's own Turns are busy. Delegated Operations the chat still
  awaits block run completion, never message admission, so a manager chat waiting on
  its children still receives the message. Preserve ledger completion and recovery tracking.
- Configuration unavailability is recoverable without consuming an attempt.
  Infrastructure failures use bounded backoff; all prehandoff work expires after
  its fixed dispatch age. Only unprepared pending automatic runs may be superseded.
- The command service is transport-neutral. Local CLI/MCP uses the authenticated
  user's private daemon socket; cloud one-shot commands use their workspace repo.
  Official MCP has list/show/propose/propose_edit/pause only and is registered for every
  Agent session; the service re-checks that the caller owns the invoking
  Session on this machine. A proposal takes effect only after the person
  confirms its card. Only the command client resolves `LODY_AGENT_SESSION_ID`
  from Agent/script children; human desktop terminals clear that marker. The
  service uses only the explicit requester and waits for workspace metadata before
  cloud Session-owner checks. Daemon environment never supplies request identity.
  These restrictions do not isolate arbitrary shell access.
  `propose` takes a NAMED rule (`ScheduleProposalRuleSchema`), never cron, and
  validates it as a trigger before writing; it publishes one idempotent
  `schedule_proposal` system notice per `requestId` through
  `schedule-proposal.ts` and reports the person's outcome on a repeated call.
  The tool description tells the agent to ask rather than guess when the
  prompt, rule or destination is unclear — that guidance is the product
  behaviour, so keep it in step with what the card can resolve.
  `propose_edit` publishes a `schedule_edit_proposal` notice for an owned,
  prompt-only Schedule. It carries only the proposed title, prompt or rule and
  the content revision it read (`scheduleContentRevision`), never a copy of the
  Schedule; a repeated call matches on Schedule id and patch alone. [Decision](../../../../../.agents/notes/implemented/feature/2026-09-24-machine-owned-scheduled-tasks.md).
- Schedule v2 preserves ACP string/boolean values. At handoff, exact legacy
  boolean literals are projected for declared boolean options and for the
  semantic Fast IDs `fast`/`fast-mode` only when the probe omits those IDs;
  an explicit select declaration keeps its string. Definitions and ledger rows
  are never migrated because their fingerprints authorize execution. See the
  [Fast compatibility decision](../../../../../.agents/notes/implemented/bug-fix/2026-10-26-schedule-fast-compatibility.md).
- Schedules use ordinary Session run-config defaults and validation; do not add
  a schedule-specific explicit-permission or capability-cache gate. No credentials
  or provider exception content may enter Registry runtime rows or Schedule logs.
- `definition.project` is OPTIONAL. Absent means a chat-only run: no local-project
  ledger lookup, no `project` on the resolved target, and `buildProjectOptions`
  contributes nothing to the prepared Session. A project that IS set is still
  validated against the owning machine's Flock before handoff. Never substitute a
  default project for an absent one. `schedule-session-preparation.test.ts` calls
  the PRODUCTION `prepareSessionInput` for this — an `ownerTarget` bypasses
  project resolution, so only that path proves the resulting `SessionMeta`
  carries no `project`, `repoFullName` or `baseBranch`.
- A `manual` trigger is never due and has no next slot; only a Registry manual
  request plans it. `definition.destination` chooses the Session: `new_session`
  derives one per run, `own_session` derives ONE from schedule id + epoch, and
  `existing_session` is the person's chosen chat. `scheduleRunIds` is the single
  place that decides this; turn and source ids stay unique per run. Before
  handoff, `destinationSessionProblem` requires a shared chat to be absent (owned
  only) or the owner's, on this machine, driven by this Agent — the exact fields
  `materializePreparedSessionInput` refuses to change — and reports
  `SESSION_UNAVAILABLE` as a recoverable configuration problem. The command
  service applies the same rule on create/edit and rejects a project on a
  schedule that sends into a chat.
- Notifications follow ordinary Session outcomes after handoff: success/failure/unknown
  may notify the owner, cancellation stays silent. No schedule-specific condition
  evaluation or aggregation yet; prehandoff failures remain Schedule runtime state.
- Dispose Schedule workers before tearing down a workspace's Lody runtime.
  Timers and active evaluations must not survive workspace revocation.
- Deterministic tests use injected clocks, explicit sync barriers and temporary
  SQLite files. Do not add wall-clock sleep or live-provider timing assertions.

- Complete-message reservations require schedules v3 and `messageVersion: 1`.
  Explicit per-schedule `definition.mcpServerIds` requires schedules v4 (omitted
  inherits defaults: existing destination chat selection, else project/workspace
  default after confirming the catalog baseline; `[]` disables external MCPs).
  Preserve their payload in the fingerprint and frozen ledger; never dispatch a
  prompt-only projection. Published reservations retain staged local attachment
  bytes. Cancellation is acknowledged only after durable dispatch reconciliation;
  a committed dispatch wins. Busy destination chats defer handoff without interruption.
- Skip unprepared legacy Claude quota-shortcut runs without a Turn association;
  preserve prepared or dispatched work and ordinary or changed-message schedules. [Decision](../../../../../.agents/notes/implemented/bug-fix/2026-10-30-discard-unassociated-quota-reservations.md).
- Terminal one-time messages keep their document and Registry row for seven days
  from the terminal runtime projection, then the owner purges the document, removes
  schedule/runtime/manual rows and leaves a tombstone. A busy doc retries next pass;
  pending/active messages and generic Schedules are never swept. Remote/CRDT history
  compaction is separate.
- A complete-message Schedule ID is consumed by durable dispatch across all later
  activations. Consult the persistent ledger before planning/processing another run;
  derive cross-activation sent state from that ledger, never a cached runtime row.
  Complete-message prompt reads derive from atomic input blocks, and their activation
  floor is the once instant so concurrent same-reservation creates share a fingerprint.
