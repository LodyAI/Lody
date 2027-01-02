# Reject pre-send ACP disconnects and replay undelivered turns across resume

Status: implemented
Translation: current

[中文](2026-12-31-pre-submit-disconnect-and-undelivered-turn-replay.zh.md)

## Abstract

An ACP connector killed between `createSession` and `AgentClient.prompt()` (observed
during 2.5-second image preparation when `sorbet-acp-connector` exited on
`service_updated_versions`) caused `AgentClient.prompt()` to resolve `undefined`
instead of rejecting. `SessionExecutionService` treated that return as a normal
silent completion (`agent_no_output`), settled Inbox batches as delivered or
`unknown`, skipped stale-ACP recovery, and left `meta.acpSessionId` pointing at an
empty provider session that `continueSession` later resumed without history replay.
`AgentClient.prompt()` now throws `AgentPromptDisconnectedBeforeSendError` whenever
the transport is already disconnected or V1 `connection.prompt` returns `undefined`,
`startSession` applies the same bounded one-shot stale-ACP recovery as
`continueSession`, and `continueSession` folds durable history when metadata shows
prior failed or unfinished turns so empty ACP sessions receive full replay and
established ACP sessions receive a delta replay of trailing undelivered failed user
turns. Replay remains best-effort text reconstruction bounded by the replay prompt
budget.

## Problem and TLA-ts findings

Model checking the turn submission, handover, Inbox, and multi-turn `continue`
state machine with TLA-ts exposed four coupled defects:

1. **Silent `undefined` return on dead transport**: `AgentClient.prompt()` returned
   `undefined` when `this.transport.kind === 'disconnected'` or V1
   `connection.prompt()` returned `undefined`. `SessionExecutionService` walked its
   normal completion branch, misreporting an unsent prompt as `agent_no_output` (or
   settling an Inbox batch when no content observer was wired).
2. **Pre-call `promptStarted` ambiguity**: `SessionExecutionService` set
   `runtime.promptStarted = true` before entering `agentClient.prompt()`. Throwing a
   plain transport error without pre-send non-insertion proof caused
   `classifyTurnSubmissionFailure` to report `provablyNotInserted: false` and
   `isAmbiguousTransport: true`, stranding `pendingAgentSwitchHandover.stage =
'prompt_submitted'` without `notSubmittedAcpSessionIds` and projecting unsent
   Inbox batches as `'unknown'` rather than `'not_submitted'`.
3. **Missing Turn-1 stale-ACP recovery**: `continueSession` wrapped ordinary prompts
   in `promptWithStaleACPRecovery`, whereas `startSession` invoked raw `prompt()`.
   A connector exit during initial attachment materialization failed Turn 1 even
   after `AgentClient.prompt()` rejected.
4. **Undelivered turn amnesia across `resume` and mounted reuse**: Once
   `meta.acpSessionId` was persisted, `restoreMissingSession` took
   `restorePlan.kind === 'resume'` and skipped `buildHistoryReplay`, even when zero
   turns had ever reached that ACP session or when Turn $N \ge 2$ failed before
   reaching an ACP session that already held Turn 1.

## Decision and rejected alternatives

- **Typed pre-send disconnect error (`AgentPromptDisconnectedBeforeSendError`)**:
  Uses an `ACP connection closed: …` diagnostic message so
  `isAgentDisconnectedError` and `shouldRecoverStaleACPConnectionPrompt` recognize
  it as a transport disconnect, while `classifyTurnSubmissionFailure` marks
  `{ disconnectedTransport: true, provablyNotInserted: true, isAmbiguousTransport: false }`.
  In-flight wire disconnects after `submitPrompt` / `connection.prompt` begins keep
  their existing ambiguous-transport classification.
- **Bounded Turn-1 stale-ACP recovery**: `startSession` retries once via
  `retireSessionForReconfiguration` and `{ ...sessionConfig, resume: true }` (reusing
  the prepared workdir without re-running worktree setup) under the same guards as
  `continueSession`: ordinary turns only, never encrypted execution, Inbox batches,
  owner-change replacements, active handovers, `transport_ambiguous`, or turns that
  already emitted ACP events.
- **Durable history delivery derivation over `deferAcpSessionIdPersistence`
  (rejected Option A)**: Deferring `meta.acpSessionId` persistence on Turn 1 until
  submission confirmation was model-checked and rejected for four reasons:
  1. When Turn 1 fails with a non-terminating pre-insert error (such as
     `rejected_before_insert` or quota exhaustion), `SessionManager` keeps the live
     instance mounted; Turn 2 reuses `readySession` directly without entering
     `restoreMissingSession`, still sending `"continue"` to an empty ACP session.
  2. Persisting `meta.acpSessionId` on V2 `transport_ambiguous` or synchronous V1
     `Promise` return still persists an empty session when the pipe drops before the
     provider ingests the request.
  3. Deferring Turn-1 persistence leaves Turn $N \ge 2$ pre-delivery failures
     unaddressed because `meta.acpSessionId` is already persisted from Turn 1, and
     breaks active-turn fork origin reads before Turn 1 settles.
  4. Deriving delivery from durable history (fast-pathed in $O(1)$ whenever
     `meta.lastHandledUserMsgId` is set and `meta.lastFailedUserMsgId` is absent,
     supplemented by a bounded $256 \times 64$ in-memory V2 `inserted` set for
     zero-event post-insert crashes) requires zero schema changes and retroactively
     repairs already-persisted empty ACP sessions whose prior failure was
     non-`agent_no_output` (such as `acp_quota_exhausted` or `agent_disconnected`).
     Historical `agent_no_output` notices remain treated as delivered because
     durable history cannot distinguish pre-fix silent `undefined` returns from
     genuine upstream silent completions.

This complements the [expired-credential context decision](2026-09-09-oauth-expiry-context-loss.md),
[stale-ACP turn ownership](2026-10-17-stale-acp-recovery-turn-ownership.md), and
[silent-turn content observation](2026-10-26-silent-turn-content-observation.md).

## Containment and blast radius

- **Trigger & spread**: Reached only when an ACP child exits or closes its pipe
  before `AgentClient.prompt()` writes a request, or when a prior turn recorded a
  failure before provider delivery. `SessionExecutionService` is the sole production
  caller of `AgentClient.prompt()`.
- **Recovery & bounds**: Stale-ACP retry is capped at one attempt per turn and uses
  `retireSessionForReconfiguration` so failed cleanup remains with the turn's
  disconnected-execution finalizer. Persistent disconnects fail on the second
  attempt, record `agent_disconnected`, and release the turn slot through
  `releaseVisibleTurn`.
- **Gate & memory bounds**: `buildUndeliveredHistoryReplay` adds no network or sync
  wait, skips healthy turns in $O(1)$ from `SessionMeta`, retains only trailing
  failed user entries after the last delivered turn during `foldHistory`, logs and
  returns `null` on storage read errors, and caps `confirmedInsertedUserTurns` at
  256 sessions and 64 turn IDs per session.

## Verification

- `apps/cli/tests/agent-client-plan-mode.test.ts` verifies `AgentClient.prompt()`
  rejects with an `ACP connection closed` diagnostic after `handleUnexpectedProcessExit`
  and when V1 `connection.prompt()` returns `undefined`.
- `apps/cli/src/session/turn-prompt-lifecycle.test.ts`,
  `apps/cli/src/session/session-agent-switch.test.ts`, and
  `apps/cli/tests/session-execution-service-turns-part-2.test.ts` verify
  `AgentPromptDisconnectedBeforeSendError` classifies as `provablyNotInserted`,
  settles Inbox batches as `not_submitted` with `agent_disconnected` outcome, and
  reverts handover `stage = 'prompt_submitted'` while recording
  `notSubmittedAcpSessionIds`.
- `apps/cli/tests/session-execution-service-startup-part-2.test.ts` verifies
  `startSession` recovers Turn 1 in place when the ACP process exits during
  `buildAcpPromptBlocks`, replays Turn 1 onto a still-mounted or resumed empty ACP
  session on Turn 2, replays only the missed Turn 3 delta onto an established ACP
  session on Turn 4 without duplicating earlier turns, and stops replaying once
  Turn 4 is handled.

Not verified: live `sorbet-acp-connector` hot-update races in a packaged desktop
build, and zero-event V2 crashes across a full CLI daemon restart (where the
in-memory `confirmedInsertedUserTurns` cache is absent and a zero-output `inserted`
turn cannot be distinguished from a pre-insert disconnect in durable history).
