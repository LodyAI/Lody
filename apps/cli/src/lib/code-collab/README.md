# apps/cli/src/lib/code-collab — file responsibilities

Binding rules live in [AGENTS.md](AGENTS.md); this file is the navigation index.
Current behavior and protocol references: [file surfaces](../../../../../.agents/docs/sessions-file-surfaces.md). The old v1
host/runtime/CRDT capture implementation has been removed from this directory.

## Node v3 reads

With `LODY_CODE_COLLAB_V3_STREAMS_READ=1`, an ordinary Node Host offers a
local read handshake. With cloud composition, HTTPS authorization and Streams,
it also registers a read context. Restart with the flag unset to stop offering
it. Legacy methods remain separate. An already connected client can require
a fresh workspace connection after withdrawal.

- [Streams authorization](streams-v3-read.ts) verifies each signed request,
  shares pending authorizations and rechecks the resolved Session and expiry
  before sending an authenticated response. No proactive revocation is assumed.
- [Reader](v3-reader.ts) binds pages, file handles and comparisons to their
  original scope. It reads bounded files into memory, returns at most two raw
  blocks per reply and reuses isolated read-only Diff manifests. It has no
  Save, binary IPC framing, E2EE or remote proxy route.

## Turn lifecycle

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
  maintains the file tree and current All Changes, and opens current or turn-scoped diffs.
  Project groups scan each Member with Git, prefix paths by Member placement, and pin
  each Member merge base for All Changes snapshots. The main directory is not a Git repository.
  Current diff readers verify equal-content candidates against that same Git base
  so binary replacements and mode-only changes remain visible. Failed comparisons
  stay retryable per file; turn evidence never queries current Git state.
  Whole-list manifests return descriptors and statistics. Remote patches are prepared
  by single-file reads when a viewer opens that file.
  Ordinary Git All Changes uses the workspace `CodeCollabAllChangesPolicy`; non-Git and
  unborn repositories use local diff evidence only when a trustworthy base exists. It owns
  in-memory index replacement even when a worker scans. Local `code-collab/get-file-index`
  returns the snapshot before updating opaque per-path Diff generations. Saves,
  watcher updates and Turn completion never write FI or FIS. Full totals, before
  index trimming, feed `WorkspaceGitService.publishDiffStats` for all Sessions and
  Project Members; identical indexes do not suppress requested statistics reconciliation.
  Workspace watch refreshes request that reconciliation too, and the publisher skips an
  unchanged total.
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
  state for the second worker call. A scan waits for every `git ls-files` child to finish
  before it returns or falls back to the filesystem
  ([decision](../../../../../.agents/notes/implemented/bug-fix/2026-10-12-file-index-git-zombie.md)).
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
  current in-memory generation.
- `code-collab-v2-service.test.ts` — path validation, digest conflicts, refresh
  behavior, compression limits, shared state publishing, current diff opening, and
  unsupported LSP responses.
- `code-collab-publish-repair.test.ts` — cancellation and late snapshot exclusion.
  `tests/message-handler-file-preview.test.ts` exercises snapshot reads, saves
  and Turn statistics with FI and FIS unavailable.
- `code-collab-v2-diff-store.test.ts` — adapter tests for exact snapshots, path
  scoping, chaining, and retention GC. Package-level dedup/refcount/size-GC tests
  live in `packages/turn-diff-store/tests`.

Checkout branch observation is injected via `observeWorkspaceGit` on initial local
activation and explicit root refresh. Watcher and terminal diff refreshes do not repeat
this work. MessageHandler connects the authorized workspace to
[WorkspaceGitService](../../session/workspace-git-service.ts); see its
[contract](../../../../../specs/workspace-branch-state.md).

Readers hide legacy U+FFFD keys without rewriting historical rooms.
