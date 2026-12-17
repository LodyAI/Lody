# apps/cli/src/lib/code-collab — file responsibilities

Binding rules live in [AGENTS.md](AGENTS.md); this file is the navigation index.
Current behavior and protocol references: [file surfaces](../../../../../.agents/docs/sessions-file-surfaces.md). The old v1
host/runtime/CRDT capture implementation has been removed from this directory.

Turn completion, error and Stop await shared-state refresh before Turn release,
within the execution owner's statistics budget.
The service owns cancellation and per-attempt deadlines: `taskTimeoutMs` for embedded
callers, or `LODY_CODE_COLLAB_TASK_TIMEOUT_MS` (default 30,000 ms; invalid/nonpositive
values use the default). Refreshes coalesce by owner and settle waiters per batch.
Disposal and explicit owner release abort attempts. `code-collab-task.ts` observes
late Promise failures and blocks cancelled continuations from subsequent writes.
A private MessagePort lets the scan worker reap cancelled Git children before returning.
Bun's child-process runtime uses an equivalent task-scoped IPC handshake.
The shared Repo/Streams owner retains raw I/O that outlives a cancelled waiter.
See the [decision](../../../../../.agents/notes/implemented/bug-fix/2026-10-21-code-collab-turn-finalization-wait.md).

- `code-collab-v2-service.ts` — the unified CLI Code Collab v2 service. It resolves
  owner/child workspace roots through `message-handler.ts`, treats relative paths as
  file ids, enforces path/text/payload limits, handles open/refresh/save conflicts,
  publishes file tree/current All Changes, and opens current or turn-scoped diffs.
  Project groups scan each Member with Git, prefix paths by Member placement, and pin
  each Member merge base for All Changes snapshots. The main directory is not a Git repository.
  Current diff readers verify equal-content candidates against that same Git base
  so binary replacements and mode-only changes remain visible. Failed comparisons
  stay retryable per file; turn evidence never queries current Git state.
  Whole-list manifests return descriptors and statistics. Remote patches are prepared
  by single-file reads when a viewer opens that file.
  Ordinary Git All Changes uses the workspace `CodeCollabAllChangesPolicy`; non-Git and
  unborn repositories use local diff evidence only when a trustworthy base exists. It owns
  in-memory file-index state replacement and Flock publish even when the scan itself ran in
  a worker. Local `code-collab/get-file-index` scans/builds the initial tree and All Changes
  snapshot without awaiting Flock publication, then queues a force-reconcile of that fresh
  in-memory state so a stale durable file-index Flock repairs in the background while Flock
  remains the replication and renderer-invalidation path. Full comparison totals, before
  index trimming, feed `WorkspaceGitService.publishDiffStats` for all Sessions and
  Project Members; identical indexes do not suppress requested statistics reconciliation.
  [Statistics ownership](../../../../../.agents/notes/implemented/architecture/2026-11-14-workspace-diff-stat-ownership.md)
  explains the shared workspace meaning and why Git finalization cannot replace it.
- `file-index-scan-core.ts` — shared scan, `CodeCollabAllChangesPolicy`, and Git diff-base
  resolution (`resolveGitDiffBase` and `resolveGitDiffBaseVersion`). Worktree Sessions
  receive `{ scope: 'branch', baseBranch? }` and resolve `merge-base(baseRef, HEAD)` via
  `git/git-diff-base.ts` (falling back to `origin/HEAD` before `main`/`master` when no base
  is recorded). Non-worktree Sessions (direct local checkouts, plain chats, and extra
  `additional`/`link` roots) receive `{ scope: 'uncommitted' }` from `message-handler.ts`
  and compare directly against `HEAD` (still falling back to `diff-store` outside Git or
  before the first commit), so committed branch history never appears as session changes.
  Batch diffs and manifests pin the resolved commit once for their list and inline snapshots;
  refreshed refs take effect on the next read.
- `code-collab-v2-diff-store.ts` / `turn-diff-store-worker.ts` — CLI adapter and the
  mandatory production Worker for local ACP turn evidence. The adapter returns
  per-turn `FileDiff` and `getLatestText` heads; `message-handler.ts` passes the
  associated user-history timestamp/order key for turn/GC order and the calibrated
  recorded time separately. Storage/FastCDC/GC invariants live in
  [packages/turn-diff-store/AGENTS.md](../../../../../packages/turn-diff-store/AGENTS.md).
  Per-turn cards use the summaries returned by this same evidence write. Missing
  evidence produces no new card; Git workspace statistics never fill turn history.
  Terminal-only edits remain visible in current All Changes. See the
  [turn evidence decision](../../../../../.agents/notes/implemented/architecture/2026-10-31-remote-diff-transport.md#sources-and-authority).
- `file-index-scan-worker.ts` / `file-index-scan-pool.ts` — off-main-thread directory
  scanning and full file-index state refresh. For Git worktrees with a resolved commit the
  worker computes Git-backed All Changes; for non-Git or unborn workspaces it requests
  service-provided All Changes, then `code-collab-v2-service.ts` supplies diff-store
  state for the second worker call.
- `workspace-watch-coordinator.ts` / `workspace-watch-worker.ts` /
  `workspace-watch-worker-core.ts` — Fleet-level best-effort invalidation: the
  coordinator shares one child and one recursive watcher per canonical root, and
  the child core owns the native `fs.watch` handles. The coordinator tracks
  `activeWatchedRoots` so adding a sibling root emits `'coverage'` dirt only for
  newly covered roots, while clearing `activeWatchedRoots` on worker crash/exit so
  the restarted worker re-emits `'coverage'` for every root. Inside the child core,
  `plannedTargetKeys` records only roots whose `watchFactory` succeeded; `'change'`
  events skip redundant rebuilds when targets are unchanged, whereas `'rename'`
  events always force a watcher rebuild so unlinked/recreated inodes never go deaf.
- `git-batch-reader.ts` — batched Git base-blob reads (`git ls-tree -r -l -z` + bounded
  `git cat-file --batch` via `@lody/shared/node/process` with timeout) used by
  `openDiffManifest` and `openAllChangesDiff` to avoid per-file Git process spawns.
  Each extracted blob is copied out of the stdout slab (`Buffer.from(subarray)`) so
  long-lived caches never pin multi-MB process output buffers; batch failures degrade
  to `null` so callers fall back to per-file isolation rather than failing the page.
- `workspace-file-query.ts` — capability-gated pure-read on-demand query helpers
  (`WorkspaceFileSearchCache`, `listWorkspaceDirectoryOnDemand`,
  `checkWorkspacePathsOnDemand`) backing `code-collab/search-files`,
  `code-collab/list-dir`, and `code-collab/check-paths`. All three resolve a
  canonical workspace root (`CanonicalWorkspaceRoot`), verify symlink containment
  against that root, and exclude `.git` (including symlinks pointing into `.git`).
  `git ls-files` distinguishes non-Git repos (`code === 128`/`ENOENT`, which fall
  back to bounded directory walking) from transient timeouts/errors (which surface
  `transient_io` rather than triggering an untimed full-tree walk). Keep
  `WorkspaceFileSearchCache` and `getPublishedDiffGeneration` shared between the
  read-only and read-write `CodeCollabV2Service` instances in `message-handler.ts`
  so saves/watches invalidate cached search lists and read-only manifests tag the
  live published generation.
- `code-collab-v2-service.test.ts` — path validation, digest conflicts, refresh
  behavior, compression limits, shared state publishing, current diff opening, and
  unsupported LSP responses.
- `code-collab-publish-repair.test.ts` — file-index initial reconcile and
  owner-scoped publication repair/backoff. Readers observe FI rows and generation changes directly. The daemon no longer opens a second FIS room for revision bumps.
- `code-collab-v2-diff-store.test.ts` — adapter tests for exact snapshots, path
  scoping, chaining, and retention GC. Package-level dedup/refcount/size-GC tests
  live in `packages/turn-diff-store/tests`.

Checkout branch observation is injected via `observeWorkspaceGit` on initial local
activation and explicit root refresh. Watcher and terminal diff refreshes do not repeat
this work. MessageHandler connects the authorized workspace to
[WorkspaceGitService](../../session/workspace-git-service.ts); see its
[contract](../../../../../specs/workspace-branch-state.md).

File-index paths containing U+FFFD are corrupted LWW keys from a byte stream
that was decoded across a chunk boundary. A correct republish uses a different
key and cannot overwrite them, so reads hide them and the next publication deletes
them. Filesystem scanners do not produce these keys.
