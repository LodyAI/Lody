# Notification source integration

`CLAUDE.md` symlinks here. Edit `AGENTS.md` only.

- `turn-notification-audience.ts` interprets exact input provenance, not Session
  parent/opened-by metadata. `turnNotificationAudience(authorInput)` strictly
  reflects causal sender provenance (`'agent'` vs `'user'`) and never overrides
  causal sender for `_lodyStandaloneCreate`; `resolveEffectiveTurnAudience` and
  `notificationOrigins` elevate `_lodyStandaloneCreate` to human alerting so
  `getActiveInvocationContext().sender` stays accurate for `REVERSE_CHAT_FORBIDDEN`
  and plugin telemetry. Provenance is not authorization; requester identity stays
  frozen in the execution invocation. Missing RPC history is unknown.
- Completion and in-turn upload activity updates pass `{ alertUser, settleIfLatest }`
  through `SessionDocument.setLastMessageAt` via `computeActivityWatermarkPatch`
  inside `activityWrites`: quiet Agent-consumed turns preserve any prior human
  `unreadMessageAt` watermark (`shouldAlertUserForActiveTurn` gates in-turn upload
  timestamps), and end-of-turn `settleIfLatest` never runs a second unserialized
  `upsertDocMeta` that could lower `settledAt` or clobber a newer `snoozedUntil`.
- Recognize a Bot watchdog by its matching queue receipt, never prompt text.
  Freeze its assistant ID before release. Only a successful, unmixed wake with a
  finished private reply skips both terminal alerts and new unread. Still sync
  Live Activity. Cards, attachments, notices, failures, interruptions and uncertain
  reads retain alerts. Check late chunks against their enqueue-time input inside
  the serialized activity write. Never infer visibility from an empty preview.
- Execution freezes one terminal fact after resource/Inbox settlement and the final
  Stop check. Release the prompt slot before awaiting `onTurnOutcome`; the existing Host
  work drain owns delivery through shutdown, independently of Inbox launch. Never retry the callback
  or re-run Agent work to notify.
- `session/turn-completion.ts` gates successful completion publication after release:
  persist the actual history backend, then confirm its history/control sync for an
  attached remote generation. Local-only needs local durability, not cloud sync.
  Only confirmation retries, for at most 30s; unconfirmed completion logs a warning
  and publishes neither unread nor success. Failure attention stays independent.
  Freeze activity time before waking successors; never lower activity metadata.
  Shutdown cancels confirmation before the Host drain; begun writes remain owned.
- A Turn whose agent still reports native work at release publishes success only
  after that work settles; if the process ends first (including ACP child exit or
  reaching Antigravity's cap unsettled), it awaits an interruption notice on a live
  document before flushing completion and alerts an `unknown` result. That wait
  holds no write and is not owned bookkeeping; a newer Turn, Stop, archive/delete,
  or shutdown withdraws it
  ([decision](../../../../../.agents/notes/implemented/bug-fix/2026-10-18-gc-respects-native-agent-work.md#completion-signals)).
- MessageHandler consumes the actual AttentionItem (source, scope, outcome) and
  `notifyTurnOutcome` submits mobile through the legacy-named cloud adapter. It
  projects user terminal outcomes into a latest control-document
  notification and independently submits mobile via the optional cloud port.
  `SessionMeta.notificationId` is a 36-byte low-frequency activation index; the
  payload belongs in the control document, never metadata or history scans.
- `terminalNotifications: 1` selects the desktop terminal consumer. Older CLI
  peers retain the legacy idle observer; never run both for the same peer.
- New producers require the outcome/versioned-permission protocol and always send
  bounded display context. No capability probe, legacy fallback, or transport retry.
  Deploy the compatible backend first; old server actions remain for old clients.
- User result origins travel through the Host invocation and frozen Operation config.
  Execution inherits the full scoped Inbox membership, not the inline preview or
  synthetic author. Origin ids are not authorization and never leave local orchestration.
  Success waits for related active Operations/unconsumed results; failed/unknown
  work alerts immediately. Bind inherited origins to their recipient across steer.
  RPC/steer can precede history sync: resolve pending provenance from the exact
  input before accepting an Operation, or reject retryably without persisting it.
- Permission push and silent Live Activity sync are independent. Provider
  acceptance cannot suppress an ordinary permission alert.
- A fresh `desktop-foreground` presence entry for the recipient (published while a
  Lody desktop app is open and awake), found in any workspace this daemon hosts,
  skips the terminal-outcome and permission/question mobile pushes. Live Activity
  sync, the permission Inbox record and the desktop projection are unchanged.
  Suppress only on positive evidence: an unreadable, unjoined or stale presence
  sends. [Decision](../../../../../.agents/notes/implemented/architecture/2026-10-13-agent-native-attention.md#open-desktop-mobile-suppression-2026-11-17-widened-2026-12-22).
- Best-effort delivery is intentional. No notification database, outbox, pending
  TTL, notification-send retry, reconnect replay, lock-to-mobile handoff or exactly-once
  protocol. Existing execution/Operation persistence and recovery are unchanged.
- Never await notification work before the provider prompt. Outcomes belong at
  finalization; errors, cancellations and unknown results are not success/idle.
- Tests: `../../../tests/turn-notification-audience.test.ts` and the owning
  session-execution suite cover provenance, outcomes and failed one-shot submission.

- Presentation reads at most 32 exact originating inputs after execution release,
  under a document lease; larger/mixed batches use the conversation name. Resolve
  project display names locally, never GitHub or full filesystem paths. Mobile
  display names and optional reply excerpts cross the cloud/provider boundary.
  `TurnOutcomeFact.assistantTurnId` freezes the actual output entry before release;
  `MessageHandler.buildNotificationPresentation` reads that one entry for the excerpt,
  never the latest reply or the original delegated input. Missing/unreadable output
  preserves existing context. Bot excerpts come only from explicit chat bubbles.
  Raw tool inputs/errors are not separately attached.
- Scheduled prepared user turns use ordinary result policy; do not special-case
  `SessionMeta.scheduleId` or parse prompt text to choose whether to notify.
- Public `notifySessionCompleted` cloud/IPC names remain compatibility boundaries.
  Do not rename deployed methods or provider logical keys during internal cleanup.
