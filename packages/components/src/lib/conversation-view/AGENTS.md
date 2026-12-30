# ConversationView

`CLAUDE.md` is a symlink to this file. Parent guidelines apply.

- Use the paired optional display/run reader for Loro: turn hydration retains only
  child metadata/latest-step previews. A non-enumerable task `history` capability
  reads one owned run only inside its mounted detail. `readAll` remains complete;
  display turns are never export, copy or write inputs. Readers without the pair
  retain complete turns. Keep existing content-epoch fencing for display reads.
  Detail reads ignore late results after source changes/unmount and offer retry;
  full runs live only in the mounted detail, never in a global cache.
- The shipped implementation is `createConversationViewFromReader`. Its index
  comes from directory reads; bodies are acquired by window. Loro and Roost both
  open the latest directory page and load older pages at the viewport edge; Loro
  imports the whole document and allocates position-based sentinel holes (`loadedFrom`),
  while ID/cursor-addressed Roost pages hold loaded turns only with opaque cursors,
  no sentinels, and no global `count()`/`totalCount`. A structural change refreshes
  hydrated survivors from its reported position or re-keys loaded Roost ids cleanly.
  Complete index/fact/search consumers hold an `acquireDirectory` lease; saved-anchor
  restoration requests that turn before accepting the first viewport report. Unloaded
  slots are never messages, body-read targets, or proof of complete fact coverage.
- Preserve the cursor of a retained older prefix during live append. Rebase a
  stale branch cursor across the loaded window only; retries must not silently
  fetch the unloaded prefix. Page membership and positions must agree before merge.
  A Roost append can skip the prefix only when the affected ids are all new
  and the latest page confirms the old tail followed by exactly those ids.
  Share pending body reads only across matching membership and content epochs.
- Outline summaries are lazy: opening builds the directory and retained tail only.
  Hover reads the selected question and replies; released/evicted previews refresh
  on demand after content edits. Business fact derivation is a separate consumer.
- Cache identities and leases use turn ids, not positions. Release the ids
  captured at acquisition. Async reads are accepted only while membership and
  that turn's content epochs match. Retry invalidated reads while their lease
  remains active; release/dispose cancels them.
- View events are `structure` (affected positional range) or `changed` (explicit
  turn ids). Every body edit includes its id even when evicted. Derivations drop
  those cached facts before recomputing when evicted. A hydrated edit may reuse
  the previous small fact only after synchronously deriving and comparing its
  new semantic value. Empty `changed.ids` announces summary/cache bookkeeping;
  `indexIds` names changed metadata independently of body invalidation.
- Pending permission/question prompts use all hydrated bodies in their leased tail
  window; an unrelated unloaded body must not hide an available request. Readers
  that require contiguous history keep the contiguous prefix.
- Only the reported ids invalidate a body: a directory row cannot tell whether a
  body changed, and merging sparse targets into one span re-read the whole
  conversation. Refresh those rows in contiguous runs; escalate to a structural
  re-key if the length moved. A reported turn always takes the fresh index row;
  `rowChanged` compares only what it can, and a deferred send configuration
  cannot be diffed without forcing it. A turn nothing reported keeps its row
  object — placeholder caches key on that identity — so carry forward
  the counts a directory refresh does not supply before comparing them.
- A row's send configuration projects on first read and memoizes. Do not force
  it while collecting sources; the resolver reads the newest turn or two. `TurnIndexInputConfig` retains `agentConfigId`, `isLatestAssistantForkBlockedByAgentSwitch` derives post-switch fork blocking from index rows, and `resolveInFlightTurnAgentConfigId` reads pending/processing switch provenance without hydrating bodies.
- Derivations retain small facts and weak identity hints, not evicted bodies.
  Whole-directory business readers omit prose summaries and patch reported ids;
  token deltas still refresh visible bodies and live outline summaries. Adjacent
  reverse pages replace their sentinel slots, preserving retained rows and bodies.
  Structure updates prune deleted ids and restart incomplete coverage. Search
  refreshes membership/positions after structure changes. Directory leases and
  retry timers stop on release/dispose; a page failure is never complete coverage.
- Every whole-conversation consumer re-renders per view change, so work over a long
  history must not announce per chunk. A structure event starts where membership
  moved or the caller reported, never at 0 by default: consumers drop what they
  derived inside it. A content flush that finds the length changed re-keys from its
  lowest reported turn. Directory leases double their page size. The fact table's
  background pass reads bodies through `readDetached`, which never hydrates, retains
  or announces them; a fenced read is omitted and the pass reruns. Its background
  notifications are throttled; foreground changes and completion notify at once.
- Roost's browser replica (`roost-history-replica.ts`) runs Effect `makeDurableStream`
  (`mode: 'explicit'`, `tail-join`) on `{workspaceId}:sh:{sessionId}` with Web Locks
  leader election and `BroadcastChannel` coordination. Its fallback cache (`lody:roost-history-v4`)
  keys rows by message id scoped by account, workspace, machine and session, persisting
  bodies, ordered turn ids, revision and checkpoint atomically. Negotiate
  `sessionHistoryIncremental` (v2) and `sessionHistorySubscription` independently; verified
  catch-up patches changed ids at exact cached checkpoints and drops superseded `removedIds`.
  An in-flight older page joins only when the anchor and older ids stayed uninvalidated;
  unknown coverage swaps slots atomically. Never claim remote acceptance from the cache,
  and keep both `lody:roost-history-v4` and `lody-roost-replica-v2:` in cache-clear.
  Direct browser Roost writes (`acceptUserTurn`/`respondPermission`) gate fast-path
  `dispatch` RPC on Streams upload ACK, never rewrite steer status or auto-promote
  `guide` turns, and compare activation watermarks via `compareTurnOrder`.
- Send through the selected SessionData backend (the shared HistoryWriter for
  Loro, the owner bridge for Roost), with no optimistic display overlay;
  `readAll` is the authoritative export/hash read.
  The array adapter serves static shared pages, not a runtime fallback.
- Goal, permission, scheduling and diff consumers acquire the same fact table,
  keyed and subscribed on the conversation's own view. The final consumer
  release HOLDS the background scan and keeps the facts: deriving one needs the
  turn's body, so discarding them re-materialized the conversation on the next
  open. The table is collected with its view.
- Retained hidden chat surfaces release optional fact/directory leases. Reacquisition
  preserves unchanged facts and yields before history backfill; held edits invalidate
  stale facts without deriving bodies. Body batches yield by elapsed work as well as
  item/turn counts, retaining asynchronous read concurrency and epoch fencing.
- `lastUpdateAt` stamps backend change notifications only, never opening,
  hydration or paging. It stays in memory and never bumps `version`. Liveness UI
  must not persist it or move `endedAt` while a turn streams, and must count it
  only inside the current live-sync window, gated on presence.
  [Decision](../../../../../.agents/notes/implemented/feature/2026-10-15-turn-timing-liveness.md).
- Control-plane Mirror ignores history and does not enumerate its containers.
  Queue identity must retain non-enumerable `$cid` through Immer, not a
  `structuredClone` that drops it.
- `createForkPreviewConversationView` is a read-only prefix slice appending a synthetic
  `session-fork-origin:<targetId>` turn; callers hold a ref-counted source store handle,
  suppress post-boundary updates, and hand off only once the real target view contains
  `session-fork-origin:<targetId>`.
- Regressions and the benchmark run the shipped reader. Exercise evicted
  goal/file-diff edits, mixed structure/content batches, stale async reads and
  lease release with explicit signals. Library measurements are not device
  cold-open, frame-time or 3000-round memory acceptance.
