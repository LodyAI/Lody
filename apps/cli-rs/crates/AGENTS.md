# Rust crates

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

## Session inputs

- Interrupt & Send binds the observed assistant before admission, then cancels with
  `pauseInbox: false`. Preserve ordinary queue IDs. Give paused drafts fresh IDs when
  reissuing them. Reserve `queue-resend:` for queue destinations. Keep legacy `mq`
  transfers on their original delivery path before freezing a request.
- For [owned inputs](../README.md#versioned-queue-operations), claim the revision and target
  before writing history. Retire the source only after matching history and publication.
  Keep activation and processing for owned inputs separate from legacy pointers.
  Use the receipt types from `lody-ports` for both owner and mobile reads. Projection
  and recovery must verify the same claim, current head and delivery record.
- Persist the execution binding and recheck ownership at the Agent call. Keep an unknown
  delivery unresolved without replay. Settle every applied input with the outcome of its
  execution. Test SDK projections against the [shared
  events](../../../packages/shared/src/session-input-vectors.json) on both backends.
- Record legacy plaintext Steer attempts before calling the Agent. Honor the same receipt
  during replay, history dispatch and queue promotion. Only confirmed non-delivery permits
  ordinary fallback.
- [Queued RPCs](../README.md#queued-turns-and-stop) wake stored drafts. Never replay RPC
  copies. After Stop, match IDs during promotion.
- Resolve an existing Session before admission. Bind the caller to each candidate
  workspace and continue only on a missing Session. CLI history shares MCP read
  authorization and applies its own transcript limit.
- Recheck missing Sessions before releasing ownership. A stale Meta scan must preserve newly
  accepted work on the current owner.
- Cross-machine MCP writes the follow-up to the shared queue first. Only the initial
  submission may publish a matching `cancelRequest` and `lastCanceledTurn` after successful
  sync, and only on machines supporting `sessionCancelPolicy`. Recovery never targets a
  later turn. An `interrupt_requested` receipt confirms publication. Completion requires
  separate evidence.
- Pending permission and question prompts wait indefinitely for an explicit user reply,
  session cancellation, shutdown, or agent exit; never add deadlines, timers, or
  `AdvanceClock` expiry paths to `PendingPermissionRequest`.
