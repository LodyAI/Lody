# Close dead turns and keep unpromoted queue rows watched

Status: implemented
Translation: current

PR: [#1919](https://github.com/LodyAI/Lody/pull/1919)

[中文](2026-10-26-dead-turns-and-orphaned-queue.zh.md)

## Abstract

After a machine restart, a session could stay "busy" forever: its last assistant entry was
never finished, so the composer queued every message, Stop was hidden, and the daemon, seeing
no pending work, never ran the queue. The fix makes one fact decide the user-visible state —
whether the last assistant turn is finished — and makes the owning daemon responsible for
finishing turns that no execution owns. Stop and dispatch that settles input before the
prompt can both trigger closure. A successful Inbox pause on an inactive Stop currently
skips closure and can leave the reply open. The daemon also stops acknowledging the queue signal while
rows remain. Sessions already stuck before this change still need one trigger (Stop or a queue
edit), because idle sessions are not opened at startup.

## Problem

Clients derive two decisions from history: Stop is shown, and new messages are queued rather
than sent, while the last assistant entry is unfinished. Live presence and several metadata
pointers were consulted as well, and they disagreed:

- A restart's crash-recovery dispatch was rejected by Inbox admission before its prompt (the
  earlier execution's release was still unconfirmed). The user input was marked `failed`, but
  the assistant entry the recovery would have reopened stayed unfinished.
- The composer therefore queued every message; Stop required live presence and was hidden;
  the daemon's Stop path only closed an ownerless turn stuck in context compaction.
- A dispatch check that could not promote a queued row still wrote `messageQueueCheckedAt`,
  so the session was unwatched and the row was never retried. Why the first check skipped the
  row was not determined from the logs (a lease conflict or the queue row not yet synced are
  both possible); the fix does not depend on which.

## Decision

- **Single criterion in the UI.** `canStopAgentEnabled` is "last assistant turn unfinished, or
  a pausable goal". Live activity no longer gates Stop, so a turn whose agent died stays
  stoppable. Queue-versus-send already used the same criterion.
- **The owning daemon closes dead turns.** `SessionExecutionService.closeDeadAssistantTurn`
  runs under the session rewrite lease and rechecks that no active, current or runtime turn
  exists.
  It checks [bound Roost outcomes](../architecture/2026-12-30-roost-turn-control-isolation.md)
  first, then reads the tail directory for orphan detection.
  - Stop checks for a dead reply even after a successful Inbox pause. It preserves
    a decided outcome, cancels a still-unsettled input and ends its reply without
    running the queue.
  - The pre-prompt exits that settle the input without running it (Inbox blocked, input
    already ended) close that turn's entry at the failure point. Only a settled input
    (`handled`, `failed`, `canceled`) qualifies; a `processing` input still owes its
    crash-recovery run, which reopens the same entry.
  - Once a queue row is promoted, check the previous assistant with the same
    settled-input guard. A lost terminal event can otherwise leave an orphan
    visible even after a successful dispatch.
- **Explicit interruption.** Queue admission alone cannot make a stalled prompt
  return. Clients bind Interrupt & Send to the observed assistant even without
  presence or native steering. The daemon leaves the queued input eligible and
  rechecks it after releasing that exact owner or closing an orphan. A cancellation
  acknowledgement cannot prove release. Waiting forever for a prompt callback
  after forced termination would recreate the original lockout. The
  [availability decision](2026-10-29-inbox-no-durable-block.md) applies even when
  termination times out. The failed instance loses its event subscriptions before
  a replacement runs. OS processes may survive, and the Stop notice reports this.
- **Queue signal.** `markMessageQueueSignalChecked` acknowledges only an empty local queue, so a
  row that could not be promoted keeps the session watched and later changes retry it.

## Alternatives considered

- **Infer dead turns from metadata at startup.** Rejected: an idle session's metadata carries no
  hint, and opening every session document at startup is forbidden by the bootstrap-scan rules.
- **Keep presence in the Stop gate and fix only the daemon.** Rejected: any future state where
  presence is absent but the turn is unfinished would hide the only exit again.
- **Close any ownerless unfinished turn automatically.** Rejected for `processing` inputs, which
  crash recovery must still run on the same entry.
- **Sweep for dead turns in every dispatch check.** Rejected: it reads history and takes the
  rewrite lease on each idle trigger, which the per-trigger scan rule forbids and which can make a
  concurrent queue promotion fail its lease. Closing at the failure point covers the observed
  cause. Queue handoff and explicit controls cover later recovery.

## Related, not implemented

The Claude adapter holds `session/prompt` open while background subagents it spawned are live,
which also makes Lody queue new input during that time. Settling the prompt at the answer and
treating background work as session activity (negotiated by capability) is a separate change in
the adapter repository. A longer-term direction — one daemon-owned execution state per session
read by the composer, MCP status and dispatch — was discussed and is not decided here.

## Verification and limits

- Execution-service tests: Stop closes an ordinary ownerless turn (input `canceled`, entry
  finished, pointers retired, status idle, Stop marker cleared); the settled-only mode skips a
  `processing` input and closes a `failed` one without rewriting it. The existing restart test
  now also starts with an open entry: after the Inbox rejection the input is `failed` and the
  entry finished. The existing compaction Stop test still passes.
- Watcher test over a real `SessionDocument`: a queued row blocked by a held lease keeps
  `messageQueueCheckedAt` unchanged and is promoted and dispatched on the next check.
- Removing the queue-length guard, the settled-input guard or the failure-point close makes the
  corresponding test fail.
- Not verified live: no desktop, web or daemon restart was exercised. The Stop button change
  reaches users only with a renderer release.
- Already-stuck sessions are not repaired automatically: with the new daemon, Stop closes a dead
  turn, and editing a queued row re-raises the queue signal.
