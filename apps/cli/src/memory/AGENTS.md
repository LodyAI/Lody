# Lody Memory (`apps/cli/src/memory`)

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root and [CLI](../../AGENTS.md) rules apply. Design intent lives in
[Lody Memory Spec](../../../../specs/lody-memory.md).

## Ownership and layout

- Each Bot mounts at most one `MemoryBinding` pointing at a `memoryId` (Lody
  Memory is Bot-only; ordinary Agent Role sessions do not mount it). Repository metadata lives in the Workspace Flock at
  `['memoryRepo', memoryId]`, and storage migration preserves `memoryId` so
  existing bindings remain valid.
- Local repositories reside strictly under
  `<LODY_DATA_DIR>/memories/<workspaceId>/<memoryId>/` resolved via
  `getLodyDataDir()`, validated workspace ID, and `isValidMemoryRepoId`. Never
  construct paths from a literal `~/.lody`.
- The local and cloud implementations share `CloudMemoryRepoBackend` through
  `MemoryRepoBackend`. Cloud access crosses only the vendor-neutral
  `CloudMemoryStoragePort`; keep vendor names, URLs, and SDK imports out of this
  directory and treat `cloudMemory === null` as strictly local with zero cloud
  requests.

## Filesystem and Git invariants

- Validate every relative path with `validateMemoryRelativePath` and every prefix
  with `validateMemoryPrefix` before touching disk or dispatching to a backend.
  Reject traversal segments, backslashes, leading or trailing slashes, control
  characters, any `.git` or `.history` segment (case-insensitive), and any
  symbolic link along an ancestor or target segment. Directory listings and
  searches must skip `.git`, `.history`, symbolic links, and `.lody-tmp-*`
  scratch files.
- `MEMORY.md` (`MEMORY_INDEX_FILE`) cannot be moved or deleted; enforce that rule
  in both `LocalFsMemoryBackend` and `MemoryRepoService` so cloud backends follow
  the same guarantee.
- Initialize `.git` automatically when creating or writing a local repository.
  Invoke `git` exclusively through `runCommandTextLegacy` from
  `@lody/shared/node/process` with `toShared()` from `@/platform/process-options`,
  never `node:child_process`.
- Pass `user.name = 'Lody Memory'`, `user.email = 'memory@lody.local'`,
  `init.defaultBranch = 'main'`, and `commit.gpgsign = 'false'` through
  `appendGitConfigEnvOverlay` with `GIT_TERMINAL_PROMPT = '0'`, stripping
  inherited `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`,
  object-directory, and author/committer identity overrides so Lody neither reads
  nor modifies `~/.gitconfig` and never commits into a parent repository.
- Serialize all mutating local operations and Git commands behind the
  module-level per-repository mutex keyed by `path.resolve(repoDir)` so multiple
  instances targeting the same directory cannot collide on `.git/index.lock`.
- Stage and commit strictly the paths touched by Lody using per-path staging and
  `git commit --only -- <stagedPaths...>`, skipping commits when nothing staged
  changed. Unrelated untracked, modified, or staged files in the directory must
  neither block Lody writes nor be swept into Lody commits.
- History restores (`revertCommit`) must never run destructive `git reset` or
  `git checkout`; validate the target commit SHA, reject non-blob or symlink
  (`120000`) tree entries and oversized blobs before mutating disk, preserve
  `MEMORY.md`, apply restored files through the safe unlocked write/delete
  helpers, and record one new forward commit.
- Persist compare-and-swap revision state in `.git/lody-memory-revisions.json`
  with atomic write-and-rename and Zod decoding on read. Because it lives inside
  `.git/`, it stays excluded from `list`, `search`, Git commits, and cloud
  migration. When a file exists on disk without a matching entry or its SHA-256
  differs from the recorded entry, treat its effective revision as
  `(entry?.revision ?? 0) + 1` so existing files always have revision at least 1
  and `expectedRevision: 0` remains strictly create-only.

## Access control and RPC

- `MemoryRepoService` authorizes content reads, writes, moves, deletions, and
  searches with `isMemoryRepoAccessibleToUser` (rejecting archived repositories
  and private repositories owned by other users).
- `updateRepo`, `migrateStorage`, and `deleteRepo` are owner-only (including
  archived repositories for `deleteRepo`) and share one per-`memoryId` in-flight
  control-op guard that rejects concurrent control ops and file mutations. Cloud
  repositories isolate content and immutable history by `resolveMemoryRepoScope(doc)`
  and `ownerUserId`; changing visibility or archive state moves the cloud scope
  before updating Flock and compensates by moving the scope back if the Flock
  commit fails or detects concurrent drift. When `deleteRepo` targets a cloud
  repository, remove the cloud content and history prefixes before deleting the
  Workspace Flock row (fail closed with `unavailable` when cloud storage is
  unavailable). `migrateStorage` requires `MEMORY.md` in source, refuses
  unexpected leftover files on destination, migrates only validated content
  files (excluding `.git` and `.history`), verifies unchanged source plus
  destination file set, byte size, and SHA-256, and checks unchanged Flock
  metadata revision before cutting over Flock. Cloud -> Local migration moves
  shared cloud copies to `private` before Flock cutover and deletes the old
  cloud copy after cutover so stale shared access cannot outlive migration.
  Cloud `listHistory` and `revertCommit` delegate to the cloud backend (backed
  by CAS-ordered immutable snapshots), accepting `MEMORY_REPO_COMMIT_ID_PATTERN`
  snapshot IDs.
- Require `expectedRevision` in Bot [memory tools](../mcp/memory-tools.ts). Use zero only for creation and a positive source revision for edits, moves and deletes. Never allow a Bot to move over an existing file. See [concurrent edits](../../../../.agents/notes/implemented/feature/2026-12-17-bot-memory-standing-guidance.md).
- Both `LocalFsMemoryBackend` and cloud backends reject `delete` with
  `expectedRevision === 0` (or negative values other than `-1`) as `conflict`.
- When `deleteLocalFiles` is `true` on a local repository, require the host
  machine and remove the validated local directory before deleting the
  Workspace Flock row so a failed deletion cannot orphan files on disk.
- `handleRpc` rejects workspace ID mismatches with `access_denied`, validates
  requests with `MachineMemoryRepoRequestSchema`, and maps backend and flock
  failures into `MemoryStorageErrorCode` replies without throwing.
- `searchAll` and `readBootstrapContext` skip repositories that are unreachable
  on this host (stored on another machine or in cloud while `cloudMemory` is
  `null`) instead of failing unrelated lookups or session startup.
