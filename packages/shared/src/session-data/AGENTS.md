# Session history

`CLAUDE.md` is a symlink to this file. Parent guidelines apply.

- `HistoryWriter` is the only history writer. Reuse its validation, changed-field
  diff, legacy representation, stored-copy and conditional rollback rules.
  Shared business rules live in the planners, not in UI or CLI copies.
- A native renderer holds no Session replica: `remote-document.ts` reads the engine
  and writes checked patches under the Mirror-derived schema, using the writer's
  planners and validation. Edits are `cas`, appends `rebase`; an unknown outcome is
  never a non-write.
- Directory reads contain identities, scalars and input configuration, never
  bodies. Model summary reads use the narrow scalar/count reader, including legacy
  rows; never serialize items, plans, or provider extension metadata. Input configuration projects on first read and memoizes: the
  projection is a schema parse per user turn. Latest-turn queries use reverse
  directory pages when available, visiting older pages only until a readable match;
  non-paged readers scan directory scalars. Display reads project child runs to a bounded latest-step preview; only an opened run
  reads its transcript via `readSubagentRun`. Authoritative `readTurn`/`readAll` stay complete. Status queries use
  the directory; explicit export/replay uses one consistent `readAll` observation.
  `readTurnOutput` reads only linked output and failures together. Verify even known reply IDs against their input. Preserve sealed `workEnd` on repeated finalization.
- Display projection caches hold weak values and bounded container metadata. Invalidate
  affected items for local/import/checkout edits and bypass cached values after pending
  writes; list/parent edits invalidate membership. Authoritative reads stay detached.
- Repeated identity lookups reuse an unchanged pending transaction. Reads must not
  commit writes; uncommitted structural/ID edits and checkout still invalidate lookup.
- Opening reads the latest directory page; the Loro adapter computes a whole
  `initial` directory only for a consumer that reads it. It caches directory rows by
  position and finds turn ids through the shared id index; synchronous document
  events keep both exact, a stale committed-state stamp or pending transaction
  bypasses them, and a complete directory read seeds the index.
- Subscribe and capture the initial directory without a gap. Notifications carry
  structural ranges or changed turn ids. A content batch reports the EXACT
  positions it touched, never the span between the lowest and highest: one batch
  routinely carries an early status write plus the streaming tail. The display
  cache rejects stale async reads. Turn ID edits (including deletion) are structural:
  notify by position so readers can remove the old identity before re-keying. CLI reads in-process synchronously; auto-seen
  scans directory scalars only and permission checks have no await gap.
- Ordinary commands propagate writer errors; absence returns a boolean where the
  caller needs it. Only import and editable-tail replacement use phased results:
  `rejected` proves no write; `indeterminate` must not be retried automatically.
  The repo owns persistence and remote convergence barriers.
- A snapshot is the HistoryWriter's detached, unforgeable stored-copy handle.
  Its existing provenance WeakMap is authoritative. Source disposal does not
  invalidate a capture held by a fork. Do not add a second handle registry,
  backend capabilities, store tokens or source-lifetime coupling.
- Tail replacement rechecks the expected user/provider boundary and active goal
  inside the write. Await conditional rollback before persisting follow-up meta;
  rollback retains later appends and refuses to overwrite concurrent edits.
- Import inputs are explicit data. Recheck current history/cursor and bind the
  stored baseline and cursor in the same synchronous write, without an await gap.
  A cursor failure after history mutation is indeterminate.
- Canonical import hashes are versioned: v1 hashes `{role, items, plan}` verbatim;
  v2 hashes a canonical item form that excludes tool payload from identity. Cursor,
  metadata digest and stored baseline each carry their own version; absent means v1.
  Compare only same-version hashes, recomputing from the replay when versions differ;
  unknown versions or missing replay data refuse before any write. A metadata-only
  conflict marker never upgrades the stored cursor by implication.
- `user-status` writes every stored copy of a duplicated user turn through
  `updateCopies`: the last copy gates guarded writes, settled copies never regress,
  and any started or settled copy vetoes a requeue. `onlyAwaitingStart` settles only
  while every copy is still pending or seen.
  [Decision](../../../../.agents/notes/implemented/bug-fix/2026-09-27-duplicate-turn-copy-writes-and-queue-guard.md).
- Legacy inline rows and unchanged unknown fields survive updates. Never rewrite
  history while opening or reading. Auto-seen is a separately attached CLI policy
  with a commit-time guard against regressing an advanced execution status.
- Test the real Loro reader and writer. Delayed reads use small injected Promise
  gates; there is no test-only implementation of the complete command API.
- Roost projection shares pure `roost-message-state.ts` (v1 state patches and earliest-sealed multi-author `permission_response`) and ID/cursor-addressed pages (protocol v5). Content patches need independent capability negotiation and an exact cached checkpoint bound to retained bodies; unprotected writes invalidate patch eligibility, recovery cursors allow complete replies only, and older cache writers stay isolated. Commit bodies, membership and checkpoint atomically; never reinterpret raw edits as logical state/permission projection.
- Normalized subagent events persist inside `subagent_task.run`, keyed by root ACP
  session plus run id. Bind the initiating turn once; child output never changes root
  turn identity, plan, tools, or accounting. Ignore unregistered/terminal output,
  reject lineage cycles, and retain incomplete observation across snapshots. Declare
  nested transcript streaming fields in `schema.ts`; legacy rows stay unchanged.
- Root and normalized child ACP tools share `buildToolCallMessageForHistory` and
  `mergeToolCallMessage` in `acp/history-apply.ts`: omit read bodies/edit diff text,
  strip image/unused resource bytes, and bound terminal commands/output identically.
  Derive paths before filtering; preserve omitted vs explicitly cleared lists and
  monotonic status. Keep only displayed switch-mode plans and scheduling raw fields,
  not generic raw or provider metadata copies. Permission enrichment preserves stored
  content except unanswered switch-mode reviews, whose supplied review content replaces
  streamed argument previews; malformed new retained values reach writer validation.
  Permission targeting shares `permission-request.ts` predicates; finished entries require `finalized-continuation`. CLI edit evidence
  consumes enriched notifications with the original owning turn, not stored diff bodies.

- Submissions append on the live doc as local commits; transports upload only
  local events. Never author on a fork and import the export: it misses upload,
  copies the whole doc and adds a permanent peer.
- Optional `inputAcceptance` separates an immutable owner-history receipt from
  execution. Preserve its source identity and expose the bound target in renderer
  adapters. Missing receipt lookup never proves non-delivery. Accepted history
  removed from the active branch must not be resurrected by a repeated accept.
  Optional `acceptAndDispatch` requires independent `sessionInputDispatch` v1
  negotiation; it joins ordinary acceptance and owner activation without claiming
  execution. Plain acceptance and guide application retain their own boundaries.

- `operation_completion_batch` is one stable system item with fixed batch identity/member count.
  Receipt projections target its exact turn and batch, preserve user text/config and do not
  rewrite unchanged status. Full result bodies remain in the scoped orchestration repository.

- Native owns Roost history publication; control documents never publish its revisions.
  Roost incremental reads bind a complete logical change interval to one owner checkpoint.
  Missing or foreign checkpoint evidence requires explicit reset, never trusting the last hint.
  Persist repaired bodies, membership and checkpoint atomically; the cache grants no write receipt.
  Reset replaces the latest window atomically; invalidated older pages load on demand,
  never through an automatic whole-history sweep.
  Independently negotiated checkpoint observation covers admission gaps and missed hints.
  Park bounded waits outside foreground/native execution; resume the same catch-up flow.

- Coordinator `operation-progress` uses the writer's operation-local command, never
  `readStored`/whole-history `update`. Read each selected card at most once; unrelated
  transcript bodies stay unread. Preserve duplicate/legacy cards, validate before
  mutation, and compare content independent of object key order for no-op writes.
  Keep canonical metadata when merging aliases; repair an alias-only card's id in
  place even when its content is unchanged. Stored extensions must remain no-ops.
- Store `SessionEntry.threadRoots` as a newline-delimited primitive string (never a nested `LoroList`) bounded by `BOT_THREAD_ROOTS_MAX_CHARS`, updated via `parseThreadRootsScalar` and `mergeThreadRootsScalar` (`bot-threads.ts`) so shallow directory reads stay O(1).
