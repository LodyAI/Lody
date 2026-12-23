# Session render-cost and subscription invariants

Subscription scope, session-switch reset, restored side-panel state, and branch labelling.

Scope: `packages/components/src/components/sessions`. Binding rules and the
pointer to this page live in
[that directory's AGENTS.md](../../packages/components/src/components/sessions/AGENTS.md);
this page is the full text of the rules summarised there.

- `session-detail.tsx` must not subscribe page-level `activeSession` to Code Collab
  file-index Flock state. That state can update from file watchers and should only
  invalidate file surfaces, not the whole chat/message list.
- Message rows must not subscribe to full `sessionMetaAtomFamily`. Select only
  the fields needed by row UI (for example avatar `cliType`/`agentType`/`env`) so
  Code Collab shared-state metadata does not wake idle markdown rows.
- Treat Code Collab file-index Flock state as large/path-keyed state. Keep it out
  of repo meta and subscribe from file provider hooks only.
- The desktop toolbar is a portal from the root conversation controller, not a
  second `SessionChatInterface`. Root identity supplies header metadata; selected
  tab actions supply search, copy, rename, fork, archive and share targets.
- Desktop child chat bodies mount on first selection and remain mounted until
  their shared close or leaving the root session. The root controller also owns
  the toolbar; a pending fork target can mount before selection to report readiness.
  URL selection remains synchronous and is never mirrored in an Effect.
- Retained chat surfaces release optional history-fact and complete-directory leases
  when hidden, including document visibility changes. Reopening reuses unchanged facts;
  deferred backfill yields before its first hydration batch. Hidden edits invalidate
  facts without deriving bodies. Disabled directory hooks retain their snapshot without
  scanning on incidental renders. Independent visible consumers retain their own leases.
- Loro display projections reuse unchanged item arrays and item values through weak,
  bounded caches. Content events refresh reported item positions. Append-only deltas
  extend cached membership; other list edits rebuild membership while reusing unchanged
  item values. Changed container ancestry invalidates values even when items move.
  Pending local operations invalidate the cached projection. Complete stored
  reads and writes never use these display caches.
- Hydration and live replacement yield between body reads after an elapsed work budget
  of 4 ms, in addition to turn/item limits. Asynchronous reads still launch concurrently;
  a single synchronous Loro import or body conversion remains indivisible.
- Each mounted chat surface keeps a stable imperative ref. Event wrappers for
  browser, simulator, fork, annotation submission, comments, PR/changes and session
  navigation read the latest committed handlers. Toolbar objects and slots retain
  identity until their actual inputs change.
- Desktop conversation surfaces have absolute inset bounds and strict CSS
  containment. Their contents do not participate in the shell's intrinsic sizing;
  inactive surfaces still use `display: none` and pause their scroll engine.
- Edit-and-resend owns mention sources and expansion while its editor is mounted.
  Closed editors do not borrow file resources or subscribe the stream to catalogs.
  Saving expands before trimming and reanchors transcript spans once.
- Semantic close cues refresh on action-scope/layer mutations, including ancestor
  visibility. Ordinary message content updates do not trigger geometry reads;
  command dispatch still checks current visibility and modal ownership.
- Each conversation surface is keyed by its session id, so a switch remounts it and no
  local state crosses sessions
  ([key boundary](../notes/implemented/architecture/2026-09-23-session-surface-key-boundary.md)).
- `session-detail.tsx` owns session-switch local UI reset. Keep the reset in the
  render-phase `localStateSessionId !== sessionId` branch; do not add a second
  `useEffect([sessionId])` reset that replays the same state updates.
- **A RESTORED side-panel state must not animate.** The desktop panel animates
  `flex-grow`/`min-width`, so one 220ms expand runs style → layout → paint →
  compositing for the whole detail tree every frame — measured at ~400ms of
  near-saturated main thread per session switch. Any code path that sets
  `isSidebarOpen` from persisted/URL state rather than from a user action must
  bump `sidebarRestoreSeq` in the same commit (today: the session-switch reset
  branch and the `?pr=` deep-link RENDER-PHASE adjustment — the restore is
  deliberately not an effect, so the `?pr` clear effect can never observe
  pre-restore sidebar state); `DesktopSessionDetailLayout` then
  applies it in one frame and re-arms the transition on the next rAF. User
  toggles (`handleToggleSidebar`, `handleOpenPrTab`, viewer/browser opens) still
  animate and must NOT bump it.
- Branch UI shortcut: "current branch" copy uses `SessionMeta.branchName` only.
  `SessionMeta.baseBranch` / `project.branch` are start/base refs; they may be
  shown as base fallback, but must not be copied or labeled as current. The
  mobile bottom `SessionInfoBar` omits branch information; desktop keeps it.

Roost initialization pairs a directory page with its observation epoch. A
validated owner page already includes the version advancement announced by its
own reply, so that announcement must not require another foreground RPC before
the page becomes readable
([switch-cost measurements](../notes/implemented/architecture/2026-10-17-session-switch-rendering-cost.md)). An ordinary page overtaken by a newer owner/control
revision cannot borrow that observation's epoch; later structural notifications
still force a retry. Negotiated coherent checkpoints retain their ability to
progress behind newer hints. Cached reads retain their pre-read epoch fence. The bridge persists accepted
pages before returning them and retains the previous coherent disk snapshot
during replacement. This does not make complete cache rebuilding a first-window
readiness requirement.

## Desktop windows

`MainLayout` uses one Web Lock per workspace for completion notifications, the
dock badge and Agent Role schema reconciliation. The lock releases on renderer
exit. Sidebar hiding unmounts the sidebar subtree and disables the
runtime eager-sync environment until it is shown again. Current Session sync is
independent of that prefetch gate. See [window behavior](../../specs/desktop-windows.zh.md).

Background prefetch does not materialize UI stores. The workspace runtime sends
room identity and transport configuration to `eager-sync-worker-client.ts`; one
disposable worker at a time imports/syncs a raw Loro Doc and persists a snapshot.
The Worker entry registers its message handler before lazily importing the WASM task, so an immediate start message survives initialization. The worker sends only completion status back, and retains no warm Doc or Mirror.
The independent IndexedDB cache holds at most 128 MiB / 64 snapshots; each row
atomically stores binary state, its activity checkpoint and, for cloud downloads, a versioned stream cursor with the snapshot version vector. Older rows without a cursor remain snapshot-only inputs. The database schema stays at version 1; adding the optional field requires no blocked upgrade. Before constructing a
worker (and its Loro WASM), the parent checks that checkpoint and skips already
covered activity; the worker checks it again for cross-window races. Cache keys
use workspace plus room, so auxiliary windows reuse rather than duplicate rows.
The coordinator also loads a bounded timestamp-only high-water index before it
seeds candidates. This keeps snapshots evicted by the 64-row LRU from causing
repeat worker creation at every startup, without reading Doc or history data.
Foreground store creation cancels that room's prefetch, reads a completed
snapshot, and merges it into the renderer's own document before creating its
Mirror. Existing cached UI stores are excluded from prefetch so a background
result cannot silently leave their in-memory state stale. The main repo and its
unsent writes remain separate. Cloud workers use one-shot `catchup()` with a task-local
cursor store and never append or upload snapshots. A failed or interrupted task keeps
the previous complete cache row. Unresolved imports cannot advance activity progress.

Cold foreground loads can copy a covered cloud checkpoint after the merged document
is durable, including when disk already contains the cached snapshot. Scope, room,
plaintext mode, snapshot version and the mounted transport's exact stream URL must
agree. Web Locks serialize conditional insertion with regular cursor writes across
tabs sharing a database; an existing UI cursor is never replaced. Missing Web Locks,
cache errors or failed adoption leave normal bootstrap available. Live documents
never adopt cached progress. The cursor stores remain independent: the worker never
opens a foreground database. See the [ownership decision](../notes/implemented/architecture/2026-09-12-session-prefetch-worker.md).

The coordinator uses concurrency/batch size 1, with 1.5-second batch cooldowns on
desktop/web and 3 seconds on mobile. A renderer-wide queue also serializes runtime
instances across workspace transitions; separate windows each have their own slot
but share workspace cache rows. A twenty-second task deadline reports failure and releases the serial slot; dependency-incomplete catch-up also fails without updating the cache. Cancellation kills the worker even during
synchronous WASM work, and the parent withdraws its local peer. Local targets use
the existing local readiness plane; remote targets use the same configured Streams
endpoint as the mounted foreground transport. This isolates background
materialization from UI execution, but does not remove foreground document import,
history projection cost or daemon-side document loading. The control-plane Mirror
excludes history.

Intent: [background prefetch](../../specs/session-background-prefetch.zh.md).

The owning machine publishes branch observations independently of GitHub/PR support.
See the [checkout branch contract](../../specs/workspace-branch-state.md) for ownership,
activation/explicit refresh and turn triggers, and last-known-branch semantics.
