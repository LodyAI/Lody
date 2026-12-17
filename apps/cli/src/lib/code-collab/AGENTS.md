# CLI Code Collab — Index

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

Current behavior and protocol references: [file surfaces](../../../../../.agents/docs/sessions-file-surfaces.md).
File-by-file responsibilities: [README.md](README.md).

## Invariants

- Turn-end filesystem refresh runs before Turn release within the execution owner's statistics budget.
  Refresh/publication attempts have configurable deadlines and cancellation;
  worker cancellation drains Git children. Late results cannot resume snapshot writes.
  Cancelling an attempt never destroys the shared Repo or its rooms.

- Do not reintroduce per-session Code Collab host runtimes, host handles, bootstrap
  secrets, or synced text CRDT documents here. Turn diff support is CLI-local:
  standard ACP diff blocks are written to `code-collab-v2-diff-store.ts`, and Web
  reads them back through Machine RPC.
- Turn-diff evidence unifies 3 ACP sources at turn end (`message-handler.ts`
  `persistCodeCollabTurnDiffs`): `fs/write_text_file`, standard `diff` blocks, and
  chronological edit-tool batches reverse-walked from post-turn disk text. Verify
  `contentDiff`/`replacement` pairs against disk before trusting them; query
  `getLatestText` only when direct evidence fails. ACP-covered paths skip gap-fill;
  missing pre-images fail loudly. Badge and content derive solely from these events.
- The mandatory production Worker `turn-diff-store-worker.ts` must exist: missing
  emitted workers are fatal. The diff-store adapter injects `getServerNow()` so
  worker startup, retention reads, and background/manual GC stay on the same
  calibrated clock as persisted turn timestamps; it allocates one durable
  attempt-start head proof and advances a path only when its `newText` matches
  current disk.
- Shared file tree/All Changes uses owner-session Flock stream
  `<workspace-id>:fi:<master-session-id>` (one file row plus an optional opaque generation row per changed path); successful changes or
  targeted repairs advance signal stream `<workspace-id>:fis:<master-session-id>`,
  and the named Flock bridge in `apps/cli/src/lib/loro/doc.ts` lets Electron
  invalidate and refresh its Machine RPC snapshot. Both streams have 180-day TTL and
  must not enter repo meta. Root activation and terminal turn refresh may mirror only
  compact aggregate file counts and text add/del `diffStats` from the complete All Changes set before index
  trimming, including uncommitted work even with an associated PR. Statistics reconciliation
  must run when requested even if the index is unchanged. Unknown line counts preserve prior line totals while complete path counts still update; confirmed binary files contribute no text lines.
  File/diff watcher refreshes publish the file index to Flock and reconcile the
  aggregate statistics through `WorkspaceGitService.publishDiffStats`; its unchanged-total
  short circuit means only a changed aggregate writes session metadata
  ([decision](../../../../../.agents/notes/implemented/architecture/2026-11-21-watch-refresh-diff-stats.md)). The injected
  `observeWorkspaceGit` observer
  runs only on activation/explicit root refresh, never file watcher or terminal diff refresh;
  it must not gate file snapshots.
- The whole published file index stays within `CODE_COLLAB_FILE_INDEX_LIMITS`
  (1,000 rows, 100 KiB of estimated Flock JSON), applied after the tree and All
  Changes are merged, never per input. Over-budget paths stay unloaded behind lazy
  parents; only a change recording `del: true` may publish `deleted`. Publication
  commits batches within that byte budget, separated by flush/sync. Package-manager
  caches in `CODE_COLLAB_IGNORED_DIRECTORY_NAMES` filter watcher, FS and untracked
  Git paths before any read, never tracked files. Filesystem scans prune
  `.gitignore`d entries in-process (`createGitIgnoreScanFilter`, the `ignore`
  package) before counting or descending; inside a worktree they keep entries that
  hold tracked files. Watcher batches confined to `git check-ignore`d paths skip
  the rescan; pathless dirt always rescans. Local Flock exports rely on the
  coalescing streams-crdt patch.
  [Decision](../../../../../.agents/notes/implemented/bug-fix/2026-11-05-code-collab-file-index-budget.md).
- Hide file-index paths containing U+FFFD on read and delete them on the next
  write. They are corrupted keys, never valid scan paths; never restore them.
- Only Code Collab RPC use extends `WorkspaceWatchCoordinator` idle ownership.
  Startup/restart/coverage gaps trigger authoritative full refresh; there is no
  per-directory fallback. Verify worker changes with the emitted
  `dist/code-collab-watch-worker.js` handshake/shutdown smoke. Its credential-safe env
  allowlist must preserve `ELECTRON_RUN_AS_NODE`: packaged Electron uses `Lody Helper`
  as Node, and dropping the flag launches a second GUI app instead of the worker.
- `save-text` never throws on a changed file: if the disk content is too large,
  binary, or invalid UTF-8 it returns a `digest_mismatch` conflict (with the disk
  digest via streaming when the file is too large to read) instead of an error, so
  the guest's unsaved edits survive. See `readDiskStateForSave`.
- Use `git ls-files` for recursive Git scans and synthesize lazy parents.
  Non-recursive refreshes scan the filesystem. Classification stays path-only;
  never read file contents. Root init/full/turn refreshes use the worker
  `full-state` path when available to keep listing and index building off-thread.
- Machine RPC is the integration boundary; local/Electron direct transport routes
  to the same CLI service, and local `code-collab/get-file-index` returns the fresh
  in-memory snapshot without awaiting Flock publication while queuing background
  reconciliation (see `README.md`).
- Non-Git All Changes bounds SQLite decompression: at most four concurrent paths
  and 8 MiB of cached raw snapshots per request by default. Over-limit paths stay
  deferred for single-file loading. Never collect unbounded candidates or
  reconstruct deferred paths twice.
- Default All Changes uses `CodeCollabAllChangesPolicy` (`{ scope: 'branch', baseBranch? }`
  for worktree Sessions, `{ scope: 'uncommitted' }` for non-worktree Sessions and extra
  roots) and falls back to `diff-store` outside Git or before the first commit; explicit
  `scope: 'uncommitted'` stays strictly Git `HEAD` and reports explicit unavailability
  (`not_a_git_worktree` / `no_commits`).
- Git-backed current diffs must check file state against the same resolved repository and
  pinned base before declaring equal text or binary placeholders unchanged. Content
  equality does not rule out mode changes. Comparison failures stay retryable per file;
  historical turn diffs use only stored evidence.
- File RPCs convert absolute paths to workspace-relative paths only inside the
  target's registered session roots. Reject other paths as `invalid_path`;
  frontend path stripping never grants filesystem access.
- Native `fs.watch` handles must stay in `workspace-watch-worker-core.ts`; the main CLI
  Worker owns only subscriptions, refresh timers, scans, file-index/All Changes state,
  and Flock publication. The child receives canonical roots over private IPC only and
  exits on IPC disconnect. Do not restore direct or per-directory watches in the service.
- Child sessions resolve file operations against the parent session host/worktree when
  the session metadata has a parent.
- Shared file-index publishing is content-deduped. Do not publish full rows or advance the
  `<workspace-id>:fis:<master-session-id>` signal only to bump `updatedAtMs`; unchanged
  rows must not wake file surfaces. Transport/Meta reconnects are not dirty signals and
  must not rescan known owners. Initial activation reconciles only that owner. A failed
  write/flush/post-sync/signal transaction schedules bounded exponential-backoff repair
  only for the affected owner, serialized with its local refresh publication and using
  the latest in-memory state. Keep a failed signal pending even when the FI repair already
  landed so the targeted repair cannot mistake the transaction for complete.
- Machine RPC handlers run concurrently ([contract](../../../../../packages/loro-streams-rpc/AGENTS.md)).
  `save-text` uses `serializeByAbsolutePath` for an atomic read-check-write per file;
  different files stay parallel. Pure reads (open/refresh/diff) stay lock-free.

- Root-scoped file state shares the owner publication and physical-file save chains. Watch subscriptions include root identity; wire keys must be decoded before filesystem access.

- Diff blob handlers and on-demand workspace queries (`code-collab/search-files`,
  `code-collab/list-dir`, `code-collab/check-paths`, gated on `codeCollabOnDemandQueries`)
  are capability-gated pure reads. They do not start watches, publish Flock, initialize
  a snapshot database or migrate it. Encrypted manifest/blob/query calls are session reads: a Guest needs a
  current read grant for the Session, and saves stay refused; no execution claims or write-operation logs. Reauthorize each page and serve only session-issued handles;
  never resolve a caller's hash as global authority.
  Whole-list manifests omit patches; single-file requests prepare bounded remote hunks.
  Generation rows contain no content hashes. Disk identity and non-Git base metadata
  stay daemon-local and invalidate generations even when line counts are unchanged.
  Read-only readers share the writer's `WorkspaceFileSearchCache` and
  `getPublishedDiffGeneration` lookup.
  [Decision](../../../../../.agents/notes/implemented/architecture/2026-10-31-remote-diff-transport.md).
