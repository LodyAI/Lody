import type { CodeCollabFileGenerations } from '@lody/shared';
import { constants as fsConstants } from 'node:fs';
import { createTwoFilesPatch } from 'diff';
import { DiffBlobRegistry, type DiffBlobHandle, type DiffBlobSource } from './diff-blob-registry';
import {
  CODE_COLLAB_DIFF_BLOB_LIMITS,
  type CodeCollabDiffReadContext,
  type CodeCollabDiffBlob,
  type CodeCollabDiffBlobKey,
  type CodeCollabDiffManifestEntry,
  type CodeCollabOpenDiffManifestRequest,
  type CodeCollabOpenDiffManifestResponse,
  type CodeCollabReadBlobRequest,
  type CodeCollabReadBlobResponse,
} from '@lody/shared';
import { resolveProjectFileTarget } from '@/session/worktree/project-member-access';
import { encodeSessionFilePath, decodeSessionFilePath } from '@lody/shared';
import { resolveSessionFilePath, type SessionProjectRun, type SessionFileRoot } from '@lody/shared';
import { toShared } from '@/platform/process-options';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  opendir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import {
  CODE_COLLAB_V2_ALL_CHANGES_DIFF_LIMITS,
  CODE_COLLAB_V2_TEXT_LIMITS,
  getServerNow,
  buildBoundedCodeCollabFileIndexState,
  buildCodeCollabFileIndexState,
  CODE_COLLAB_FILE_INDEX_LIMITS,
  codeCollabFileIndexStatesEqual,
  codeCollabFileIndexValuesEqual,
  isSafeProjectPath,
  type CodeCollabAllChangesScope,
  type CodeCollabV2AllChangesDiffEntry,
  type CodeCollabV2AllChangesState,
  type CodeCollabV2AllChangesValue,
  type CodeCollabV2CheckPathsOk,
  type CodeCollabV2CheckPathsRequest,
  type CodeCollabV2DiffSnapshot,
  type CodeCollabV2EncodedTextPayload,
  type CodeCollabV2Error,
  type CodeCollabV2ErrorCode,
  type CodeCollabV2FileIndexRequest,
  type CodeCollabV2FileIndexSnapshot,
  type CodeCollabV2FileTreeState,
  type CodeCollabV2FileTreeValue,
  type CodeCollabV2FileIndexState,
  type CodeCollabV2FileDigest,
  type CodeCollabV2InitDirectoryOk,
  type CodeCollabV2InitDirectoryRequest,
  type CodeCollabV2ListDirOk,
  type CodeCollabV2ListDirRequest,
  type CodeCollabV2LspUnsupported,
  type CodeCollabV2OpenAllChangesDiffRequest,
  type CodeCollabV2OpenAllChangesDiffResponse,
  type CodeCollabV2OpenCurrentDiffRequest,
  type CodeCollabV2OpenCurrentDiffResponse,
  type CodeCollabV2OpenTextOk,
  type CodeCollabV2OpenTextRequest,
  type CodeCollabV2OpenTurnDiffRequest,
  type CodeCollabV2OpenTurnDiffResponse,
  type CodeCollabV2RefreshTextRequest,
  type CodeCollabV2RefreshTextResponse,
  type CodeCollabV2SaveTextRequest,
  type CodeCollabV2SaveTextResponse,
  type CodeCollabV2SearchFilesOk,
  type CodeCollabV2SearchFilesRequest,
  type CodeCollabV2TextFormat,
  type SessionId,
} from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';
import { getLogger } from '@/utils/logger';
import { runCommandOk } from '@lody/shared/node/process';
import { makeProcessRunnerLegacy, runCommandTextLegacy } from '@lody/shared/node/process';

import { mapWithConcurrency } from '@/lib/bounded-concurrency';
import { readTimeoutEnv } from '@/lib/loro/timeout-utils';
import {
  CodeCollabTaskTimeoutError,
  runCodeCollabTask,
  waitForCodeCollabTask,
} from './code-collab-task';
import type { CodeCollabV2DiffStore } from './code-collab-v2-diff-store';
import { computeLineCountsAsync } from './diff-line-count-pool';
import { countTextLines } from './diff-line-counts';
import {
  computeFullFileIndexStateInWorker,
  scanDirectoryEntriesInWorker,
} from './file-index-scan-pool';
import {
  computeAllChanges,
  computeProjectAllChangesSnapshot,
  DEFAULT_ALL_CHANGES_POLICY,
  resolveGitDiffBase,
  resolveGitDiffBaseVersion,
  resolveProjectGitDirectory,
  type CodeCollabAllChangesPolicy,
  scanGitDirectoryEntries,
  createGitIgnoreScanFilter,
  relativeScanDirectory,
  listGitIgnoredPaths,
  summarizeAllChanges,
  type WorkspaceDiffSummary,
} from './file-index-scan-core';
import { closeDirectoryQuietly } from './directory-handle';
import { batchReadGitBaseBlobs, type BatchedGitTreeEntry } from './git-batch-reader';
import {
  checkWorkspacePathsOnDemand,
  listWorkspaceDirectoryOnDemand,
  WorkspaceFileQueryError,
  WorkspaceFileSearchCache,
} from './workspace-file-query';
import { CODE_COLLAB_IGNORED_DIRECTORY_NAMES } from './workspace-watch-path-policy';
import type {
  WorkspaceWatchCoordinatorApi,
  WorkspaceWatchSubscription,
} from './workspace-watch-coordinator';

// gzip/gunzip on libuv's threadpool instead of the sync variants: a large file's
// (de)compression must not block the single Node event loop, which would stall every
// other concurrent Machine RPC handler (open-file/refresh/diff) and the request loop.
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const ROOT_DIRECTORY_REQUEST_PATH = '.';
// A scan never needs more rows than the published file index can hold.
const DEFAULT_FILE_TREE_SCAN_ENTRY_BUDGET = CODE_COLLAB_FILE_INDEX_LIMITS.maxEntries;
const MAX_TRACKED_EXPANDED_DIRECTORIES = 32;
// Past this many distinct event paths per debounce window, refresh without asking Git.
const MAX_GIT_IGNORE_CHECKED_DIRTY_PATHS = 256;
export const DEFAULT_CODE_COLLAB_WATCH_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

type WorkspaceResolution =
  | {
      readonly ok: true;
      readonly ownerSessionId: SessionId;
      readonly workspaceRoot: string;
      readonly allChanges?: CodeCollabAllChangesPolicy;
      readonly projectRun?: SessionProjectRun;
      readonly fileRoots?: readonly SessionFileRoot[];
    }
  | {
      readonly ok: false;
      readonly code:
        | 'session_not_found'
        | 'workspace_root_unavailable'
        | 'machine_offline'
        | 'permission_denied'
        | 'transient_io';
      readonly message: string;
    };

export type CodeCollabV2WorkspaceResolveOptions = {
  readonly rootId?: string;
  readonly access?: 'read' | 'write';
  readonly requestedByUserId?: string;
};

export type CodeCollabV2WorkspaceResolver = (
  sessionId: SessionId,
  options?: CodeCollabV2WorkspaceResolveOptions
) => Promise<WorkspaceResolution>;

export type CodeCollabV2FileIndexPublication = {
  readonly signal?: AbortSignal;
  readonly ownerSessionId: SessionId;
  readonly fileIndex: CodeCollabV2FileIndexState;
  readonly allChangesDiffStats: WorkspaceDiffSummary | null;
  readonly memberDiffStats?: Readonly<Record<string, WorkspaceDiffSummary | null>>;
  readonly persistAllChangesDiffStats: boolean;
  readonly updatedAtMs: number;
  readonly resetDiffGenerations?: boolean;
  readonly bumpDiffPaths?: readonly string[];
};

export type CodeCollabV2FileIndexPublisher = (
  state: CodeCollabV2FileIndexPublication
) => Promise<void>;

export class CodeCollabV2ServiceError extends Error {
  readonly status = 'error' as const;

  constructor(
    readonly code: CodeCollabV2ErrorCode,
    message: string,
    readonly options: {
      readonly path?: string;
      readonly retryable?: boolean;
      readonly cause?: unknown;
    } = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'CodeCollabV2ServiceError';
  }

  toRpcError(): CodeCollabV2Error {
    return {
      status: 'error',
      code: this.code,
      message: this.message,
      ...(this.options.path === undefined ? {} : { path: this.options.path }),
      ...(this.options.retryable === undefined ? {} : { retryable: this.options.retryable }),
    };
  }
}

export function isCodeCollabV2ServiceError(error: unknown): error is CodeCollabV2ServiceError {
  return error instanceof CodeCollabV2ServiceError;
}

type StableRead = {
  readonly bytes: Uint8Array;
};

type InternalDiffSnapshot =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'binary' }
  | { readonly kind: 'too_large' };

type DiffStoreAllChangesSnapshotPair = {
  readonly oldSnapshot: InternalDiffSnapshot;
  readonly newSnapshot: InternalDiffSnapshot;
};

type AllChangesComputation = {
  readonly allChanges: CodeCollabV2AllChangesState;
  readonly source: 'git' | 'diff-store';
  readonly gitBase?: string;
  readonly gitMemberBases?: Readonly<Record<string, string>>;
  readonly knownNotGitWorktree?: boolean;
  readonly diffStoreSnapshots?: ReadonlyMap<string, DiffStoreAllChangesSnapshotPair>;
  readonly diffStoreDeferredPaths?: ReadonlySet<string>;
};

type ResolvedPath = {
  readonly ownerSessionId: SessionId;
  readonly workspaceRoot: string;
  readonly workspacePath: string;
  readonly absolutePath: string;
  readonly allChanges: CodeCollabAllChangesPolicy;
  readonly projectRun?: SessionProjectRun;
};

type AllChangesWorkspaceTarget = Pick<
  ResolvedPath,
  'projectRun' | 'allChanges' | 'ownerSessionId' | 'workspaceRoot'
>;

type ResolvedWorkspaceDiffBase =
  | { readonly kind: 'project'; readonly memberBases: Readonly<Record<string, string>> }
  | { readonly kind: 'git'; readonly commit: string }
  | { readonly kind: 'diff-store'; readonly reason: 'not_a_git_worktree' | 'no_commits' }
  | {
      readonly kind: 'unavailable';
      readonly reason: 'not_a_git_worktree' | 'no_commits';
      readonly message: string;
    };

type OwnerSharedState = {
  fileTree: CodeCollabV2FileTreeState;
  allChanges: CodeCollabV2AllChangesState;
  memberDiffStats?: Readonly<Record<string, WorkspaceDiffSummary | null>>;
  /** Explicitly initialized directories, most recent first; kept first under the FI budget. */
  expandedDirectories: string[];
};

type RootFileIndexSnapshot = Pick<
  CodeCollabV2FileIndexPublication,
  'fileIndex' | 'allChangesDiffStats' | 'memberDiffStats'
>;

class DiffManifestUnavailableError extends Error {
  constructor(readonly reason: 'base_unavailable' | 'turn_unavailable') {
    super(reason);
  }
}

type DiffManifestBase = {
  readonly base: string;
  readonly memberBases?: Readonly<Record<string, string>>;
  readonly unavailableReason?: 'not_a_git_worktree' | 'no_commits';
};

type GitDiffComparison = {
  readonly repository: string;
  readonly base: string;
  readonly path: string;
};

type FileComparisonResult = 'changed' | 'unchanged' | 'unavailable';

type OwnerPublishedSharedState = {
  readonly diffBaseVersion: string;
  readonly diffFileVersions: Readonly<Record<string, string>>;
  readonly fileIndex: CodeCollabV2FileIndexState;
};

type FileTreePathIndex = {
  readonly childrenByDirectory: Map<string, Set<string>>;
};

type FullSharedStateWorkerPublishResult = {
  readonly entries: number;
  readonly scanMs: number;
  readonly allChangesMs: number;
  readonly allChangesSource: 'git' | 'diff-store';
  readonly buildMs: number;
  readonly workerMs: number;
  readonly changedPaths: number;
  readonly pathCount: number;
  readonly omittedPaths: number;
};

type QueuedSharedStateRefresh = {
  readonly kind: 'full' | 'turn';
  readonly resolved: ResolvedPath;
  readonly forcePublish: boolean;
  readonly persistAllChangesDiffStats: boolean;
  /** Local IPC reads can return before the diff generations are refreshed. */
  readonly publish: boolean;
};

type SharedStatePublishOptions = {
  readonly signal?: AbortSignal;
  readonly forcePublish?: boolean;
  readonly persistAllChangesDiffStats?: boolean;
  /** Defaults to true. Local IPC snapshots deliberately skip this asynchronous side effect. */
  readonly publish?: boolean;
  /** Pre-resolved base version when the caller already proved the root is non-Git. */
  readonly knownDiffBaseVersion?: string;
};

type OwnerSharedStateRefreshQueue = {
  running: boolean;
  pending: QueuedSharedStateRefresh | null;
  waiters: Array<{
    readonly resolve: () => void;
    readonly reject: (error: unknown) => void;
  }>;
};

type OwnerWorkspaceWatchState = {
  readonly ownerSessionId: SessionId;
  workspaceRoot: string;
  subscription: WorkspaceWatchSubscription | null;
  refreshTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** Event paths since the last refresh; `null` once any dirt lacks a usable path. */
  pendingDirtyPaths: Set<string> | null;
};

type OwnerFileIndexRepairState = {
  attempt: number;
  timer: ReturnType<typeof setTimeout> | null;
  persistAllChangesDiffStats: boolean;
};

const DEFAULT_CODE_COLLAB_BACKGROUND_CONCURRENCY = 4;
const DEFAULT_DIFF_STORE_SNAPSHOT_CACHE_MAX_RAW_BYTES = 8 * 1024 * 1024;
const DEFAULT_FILE_INDEX_REPAIR_BASE_DELAY_MS = 1_000;
const DEFAULT_FILE_INDEX_REPAIR_MAX_DELAY_MS = 30_000;
const FILE_INDEX_REPAIR_JITTER_FRACTION = 0.2;

export class CodeCollabV2Service {
  private readonly servicesByRoot = new Map<string, CodeCollabV2Service>();
  private readonly rootIndexes = new Map<SessionId, Map<string, RootFileIndexSnapshot>>();
  private readonly rootPublishChains = new Map<
    SessionId,
    { readonly work: Promise<unknown>; readonly signal?: AbortSignal }
  >();

  private readonly stateByOwnerSessionId = new Map<SessionId, OwnerSharedState>();
  private readonly publishedStateByOwnerSessionId = new Map<SessionId, OwnerPublishedSharedState>();
  private readonly watchByOwnerSessionId = new Map<SessionId, OwnerWorkspaceWatchState>();
  private readonly refreshQueueByOwnerSessionId = new Map<
    SessionId,
    OwnerSharedStateRefreshQueue
  >();
  private readonly publishChainByOwnerSessionId = new Map<SessionId, Promise<void>>();
  private readonly fileIndexRepairByOwnerSessionId = new Map<
    SessionId,
    OwnerFileIndexRepairState
  >();
  private readonly publishedDiffGenerations = new Map<SessionId, CodeCollabFileGenerations>();
  private readonly diffBlobs = new DiffBlobRegistry(() => this.deps.diffBlobNow?.() ?? Date.now());
  private searchCache: WorkspaceFileSearchCache;
  private readonly diffManifestPages = new Map<
    string,
    {
      readonly requestKey: string;
      readonly paths: readonly { path: string; add?: number; del?: number }[];
      readonly base: string;
      readonly memberBases?: Readonly<Record<string, string>>;
      readonly createdAt: number;
      readonly rootBases?: Readonly<Record<string, DiffManifestBase>>;
    }
  >();
  private disposed = false;
  private readonly tasksByOwner = new Map<SessionId, Set<AbortController>>();
  private readonly logger = getLogger('code-collab');
  // Per-absolute-path write chains so concurrent saves to the same file stay
  // serialized (read-check-write atomic) even though the Machine RPC request loop
  // now dispatches handlers concurrently. Saves to different paths run in parallel.
  private writeChainByAbsolutePath = new Map<string, Promise<void>>();

  constructor(
    private readonly deps: {
      readonly resolveWorkspace: CodeCollabV2WorkspaceResolver;
      readonly rootId?: string;
      readonly diffBlobNow?: () => number;
      /** Positive task budget; defaults to LODY_CODE_COLLAB_TASK_TIMEOUT_MS or 30 seconds. */
      readonly taskTimeoutMs?: number;
      /** Observe branch on activation/explicit refresh without gating file snapshots. */
      readonly observeWorkspaceGit?: (workspace: {
        readonly ownerSessionId: SessionId;
        readonly workspaceRoot: string;
      }) => Promise<void>;
      readonly readOnly?: boolean;
      readonly allowManifestPath?: (relative: string) => boolean;
      readonly publishFileIndex?: CodeCollabV2FileIndexPublisher;
      readonly maxRawTextBytes?: number;
      readonly maxCompressedBytes?: number;
      readonly plainTextBytes?: number;
      readonly maxFileTreeEntries?: number;
      readonly watchIdleTimeoutMs?: number;
      readonly workspaceId?: string;
      readonly workspaceWatchCoordinator?: WorkspaceWatchCoordinatorApi;
      readonly diffStore?: CodeCollabV2DiffStore;
      readonly fileIndexRepairBaseDelayMs?: number;
      readonly fileIndexRepairMaxDelayMs?: number;
      readonly fileIndexRepairRandom?: () => number;
      // Batched All Changes diff budgets (overridable for tests).
      readonly allChangesDiffLimits?: {
        readonly perFileMaxCompressedBytes: number;
        readonly responseBudgetCompressedBytes: number;
        readonly perFileMaxRawBytes: number;
      };
      readonly allChangesSnapshotCacheMaxRawBytes?: number;
      /** Optional lookup into the writer service's published diff generations (for read-only readers). */
      readonly getPublishedDiffGeneration?: (
        ownerSessionId: SessionId,
        fileKey: string
      ) => string | undefined;
      /** Optional shared search index cache so read-only readers observe writer invalidations. */
      readonly searchCache?: WorkspaceFileSearchCache;
    }
  ) {
    this.searchCache =
      deps.searchCache ??
      new WorkspaceFileSearchCache(() => this.deps.diffBlobNow?.() ?? Date.now());
    if (!deps.rootId && deps.publishFileIndex) {
      const publish = deps.publishFileIndex;
      this.deps = {
        ...deps,
        publishFileIndex: (state) => this.publishRootIndex('main', state, publish),
      };
    }
  }

  getPublishedDiffGeneration(ownerSessionId: SessionId, fileKey: string): string | undefined {
    const target = decodeSessionFilePath(fileKey);
    if (!target) return undefined;
    const source =
      target.rootId === (this.deps.rootId ?? 'main')
        ? this
        : this.servicesByRoot.get(target.rootId);
    return source?.publishedDiffGenerations.get(ownerSessionId)?.[target.relativePath];
  }

  getSharedSearchCache(): WorkspaceFileSearchCache {
    return this.searchCache;
  }

  private publishRootIndex(
    rootId: string,
    state: CodeCollabV2FileIndexPublication,
    publish: CodeCollabV2FileIndexPublisher
  ) {
    // Publications for one owner run in order, but one whose deadline aborted it
    // no longer holds the next: its late result cannot overwrite a newer index.
    const previous = this.rootPublishChains.get(state.ownerSessionId);
    const work = (
      previous ? settledOrAborted(previous.work, previous.signal) : Promise.resolve()
    ).then(async () => {
      state.signal?.throwIfAborted();
      const roots =
        this.rootIndexes.get(state.ownerSessionId) ?? new Map<string, RootFileIndexSnapshot>();
      roots.set(rootId, {
        fileIndex: state.fileIndex,
        allChangesDiffStats: state.allChangesDiffStats,
        memberDiffStats: state.memberDiffStats,
      });
      this.rootIndexes.set(state.ownerSessionId, roots);
      const fileIndex: CodeCollabV2FileIndexState = {};
      let add = 0;
      let del = 0;
      let files = 0;
      let complete = true;
      let linesComplete = true;
      const memberDiffStats = { ...state.memberDiffStats };
      for (const [id, snapshot] of roots) {
        for (const [relativePath, value] of Object.entries(snapshot.fileIndex))
          fileIndex[encodeSessionFilePath({ rootId: id, relativePath })] = value;
        if (snapshot.allChangesDiffStats) {
          files += snapshot.allChangesDiffStats.files;
          if (snapshot.allChangesDiffStats.allChange) {
            add += snapshot.allChangesDiffStats.allChange.add;
            del += snapshot.allChangesDiffStats.allChange.del;
          } else linesComplete = false;
        } else complete = false;
        if (id.startsWith('member:')) memberDiffStats[id.slice(7)] = snapshot.allChangesDiffStats;
      }
      return publish({
        ...state,
        fileIndex,
        allChangesDiffStats: complete
          ? { files, allChange: linesComplete ? { add, del } : null }
          : null,
        memberDiffStats,
      });
    });
    const entry = { work, signal: state.signal };
    this.rootPublishChains.set(state.ownerSessionId, entry);
    void work
      .finally(() => {
        if (this.rootPublishChains.get(state.ownerSessionId) === entry)
          this.rootPublishChains.delete(state.ownerSessionId);
      })
      .catch(() => undefined);
    return work;
  }

  private serviceForRoot(rootId: string): CodeCollabV2Service {
    const existing = this.servicesByRoot.get(rootId);
    if (existing) return existing;
    const service = new CodeCollabV2Service({
      ...this.deps,
      rootId,
      searchCache: this.searchCache,
      observeWorkspaceGit: undefined,
      resolveWorkspace: (sessionId, options) =>
        this.deps.resolveWorkspace(sessionId, { ...options, rootId }),
      publishFileIndex: this.deps.publishFileIndex
        ? async (state) => {
            state.signal?.throwIfAborted();
            const indexes =
              this.rootIndexes.get(state.ownerSessionId) ??
              new Map<string, RootFileIndexSnapshot>();
            indexes.set(rootId, {
              fileIndex: state.fileIndex,
              allChangesDiffStats: state.allChangesDiffStats,
              memberDiffStats: state.memberDiffStats,
            });
            this.rootIndexes.set(state.ownerSessionId, indexes);
            // Publish through the parent's existing owner chain, retaining its main snapshot.
            return this.deps.publishFileIndex!({
              ...state,
              fileIndex: indexes.get('main')?.fileIndex ?? {},
              allChangesDiffStats: indexes.get('main')?.allChangesDiffStats ?? null,
              memberDiffStats: indexes.get('main')?.memberDiffStats,
              bumpDiffPaths: state.bumpDiffPaths?.map((relativePath) =>
                encodeSessionFilePath({ rootId, relativePath })
              ),
              persistAllChangesDiffStats: false,
            });
          }
        : undefined,
    });
    service.writeChainByAbsolutePath = this.writeChainByAbsolutePath;
    this.servicesByRoot.set(rootId, service);
    return service;
  }

  private async refreshOtherRoots(
    sessionId: SessionId,
    afterTurn: boolean,
    signal?: AbortSignal
  ): Promise<void> {
    if (this.deps.rootId) return;
    const workspace = await this.deps.resolveWorkspace(sessionId);
    signal?.throwIfAborted();
    if (!workspace.ok) return;
    const results = await Promise.allSettled(
      (workspace.fileRoots ?? [])
        .filter((root) => root.id !== 'main')
        .map(async (root) => {
          const service = this.serviceForRoot(root.id);
          if (afterTurn) await service.refreshSharedStateAfterTurn({ sessionId, signal });
          else await service.refreshSharedState({ sessionId });
        })
    );
    for (const result of results)
      if (result.status === 'rejected')
        this.logger.debug('Project group file root refresh failed', result.reason);
  }

  private async routeFileRoot(request: {
    sessionId: string;
    rootId?: string;
    path?: string;
    focusPath?: string;
  }) {
    if (this.deps.rootId) return undefined;
    if (request.rootId && request.rootId !== 'main') {
      const workspace = await this.deps.resolveWorkspace(request.sessionId as SessionId, {
        rootId: request.rootId,
      });
      if (!workspace.ok) throw new CodeCollabV2ServiceError(workspace.code, workspace.message);
      if (!workspace.fileRoots?.some((root) => root.id === request.rootId))
        throw new CodeCollabV2ServiceError('invalid_path', 'Unknown session file root');
      return { service: this.serviceForRoot(request.rootId), path: request.path };
    }
    const requestedPath = request.path ?? request.focusPath;
    if (!requestedPath) return undefined;
    const workspace = await this.deps.resolveWorkspace(request.sessionId as SessionId);
    if (!workspace.ok || !workspace.fileRoots) return undefined;
    const target = resolveProjectFileTarget(workspace.fileRoots, requestedPath);
    return target && target.rootId !== 'main'
      ? { service: this.serviceForRoot(target.rootId), path: target.relativePath || '.' }
      : undefined;
  }

  private fileKey(relativePath: string): string {
    return encodeSessionFilePath({ rootId: this.deps.rootId ?? 'main', relativePath });
  }

  private relativeStorePaths(keys: readonly string[]): string[] {
    return keys.flatMap((key) => {
      const parsed = decodeSessionFilePath(key);
      return parsed?.rootId === (this.deps.rootId ?? 'main') ? [parsed.relativePath] : [];
    });
  }

  dispose(): void {
    this.publishedDiffGenerations.clear();
    this.diffBlobs.clear();
    this.diffManifestPages.clear();
    this.searchCache.clear();
    for (const service of this.servicesByRoot.values()) service.dispose();
    this.servicesByRoot.clear();
    this.rootIndexes.clear();
    this.disposed = true;
    for (const ownerSessionId of this.tasksByOwner.keys()) {
      this.cancelSharedStateRefresh(ownerSessionId);
    }
    for (const repair of this.fileIndexRepairByOwnerSessionId.values()) {
      if (repair.timer) {
        clearTimeout(repair.timer);
      }
    }
    this.fileIndexRepairByOwnerSessionId.clear();
    for (const ownerSessionId of this.watchByOwnerSessionId.keys()) {
      this.releaseWorkspaceWatch(ownerSessionId);
    }
  }

  releaseWorkspaceWatchForOwner(ownerSessionId: SessionId): void {
    for (const service of this.servicesByRoot.values())
      service.releaseWorkspaceWatchForOwner(ownerSessionId);
    this.rootIndexes.delete(ownerSessionId);
    this.cancelSharedStateRefresh(ownerSessionId);
    this.releaseWorkspaceWatch(ownerSessionId);
    this.stateByOwnerSessionId.delete(ownerSessionId);
    this.publishedStateByOwnerSessionId.delete(ownerSessionId);
    this.publishedDiffGenerations.delete(ownerSessionId);
  }

  cancelSharedStateRefresh(ownerSessionId: SessionId): void {
    const reason = new DOMException('Code Collab refresh cancelled', 'AbortError');
    for (const controller of this.tasksByOwner.get(ownerSessionId) ?? []) controller.abort(reason);
    const queue = this.refreshQueueByOwnerSessionId.get(ownerSessionId);
    if (queue) {
      queue.pending = null;
      for (const waiter of queue.waiters.splice(0)) waiter.reject(reason);
    }
    this.clearOwnerFileIndexRepair(ownerSessionId);
  }

  private async runTask<T>(
    ownerSessionId: SessionId,
    run: (signal: AbortSignal) => Promise<T>,
    parentSignal?: AbortSignal
  ): Promise<T> {
    if (this.disposed) throw new Error('Code Collab service is disposed');
    const controller = new AbortController();
    const tasks = this.tasksByOwner.get(ownerSessionId) ?? new Set<AbortController>();
    this.tasksByOwner.set(ownerSessionId, tasks);
    tasks.add(controller);
    const configured =
      this.deps.taskTimeoutMs ?? readTimeoutEnv('LODY_CODE_COLLAB_TASK_TIMEOUT_MS', 30_000);
    const timeoutMs = Number.isFinite(configured) && configured > 0 ? configured : 30_000;
    try {
      return await runCodeCollabTask(
        timeoutMs,
        parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal,
        run
      );
    } finally {
      tasks.delete(controller);
      if (tasks.size === 0) this.tasksByOwner.delete(ownerSessionId);
    }
  }

  async openText(request: CodeCollabV2OpenTextRequest): Promise<CodeCollabV2OpenTextOk> {
    const route = await this.routeFileRoot(request);
    if (route)
      return route.service.openText({
        ...request,
        rootId: undefined,
        path: route.path ?? request.path,
      });
    const resolved = await this.resolveRequestPath(request.sessionId as SessionId, request.path);
    void this.ensureWorkspaceWatch(resolved).catch(() => undefined);
    const read = await this.readSupportedTextFile(resolved);
    return {
      status: 'ok',
      path: resolved.workspacePath,
      digest: digestBytes(read.bytes),
      text: await this.encodeTextPayload(read.bytes, resolved.workspacePath),
      format: detectTextFormat(read.bytes),
    };
  }

  async searchFiles(request: CodeCollabV2SearchFilesRequest): Promise<CodeCollabV2SearchFilesOk> {
    const route = await this.routeFileRoot(request);
    if (route)
      return route.service.searchFiles({
        ...request,
        rootId: undefined,
      });
    const root = await this.resolveRequestDirectoryPath(
      request.sessionId as SessionId,
      ROOT_DIRECTORY_REQUEST_PATH
    );
    return await this.searchCache.search(root.workspaceRoot, request.query, request.limit);
  }

  async listDir(request: CodeCollabV2ListDirRequest): Promise<CodeCollabV2ListDirOk> {
    const route = await this.routeFileRoot(request);
    if (route)
      return route.service.listDir({
        ...request,
        rootId: undefined,
        path: route.path ?? request.path,
      });
    const root = await this.resolveRequestDirectoryPath(
      request.sessionId as SessionId,
      ROOT_DIRECTORY_REQUEST_PATH
    );
    try {
      return await listWorkspaceDirectoryOnDemand({
        workspaceRoot: root.workspaceRoot,
        relativePath: request.path,
        cursor: request.cursor,
        limit: request.limit,
      });
    } catch (error) {
      if (error instanceof WorkspaceFileQueryError) {
        throw new CodeCollabV2ServiceError(error.code, error.message, { path: request.path });
      }
      throw mapNodeReadError(error, request.path);
    }
  }

  async checkPaths(request: CodeCollabV2CheckPathsRequest): Promise<CodeCollabV2CheckPathsOk> {
    const route = await this.routeFileRoot(request);
    if (route)
      return route.service.checkPaths({
        ...request,
        rootId: undefined,
      });
    const root = await this.resolveRequestDirectoryPath(
      request.sessionId as SessionId,
      ROOT_DIRECTORY_REQUEST_PATH
    );
    return await checkWorkspacePathsOnDemand({
      workspaceRoot: root.workspaceRoot,
      paths: request.paths,
    });
  }

  async getFileIndex(
    request: CodeCollabV2FileIndexRequest
  ): Promise<CodeCollabV2FileIndexSnapshot> {
    const route = await this.routeFileRoot(request);
    if (route) return route.service.getFileIndex({ ...request, rootId: undefined });
    await this.refreshOtherRoots(request.sessionId as SessionId, false);
    const resolved = await this.resolveRequestDirectoryPath(
      request.sessionId as SessionId,
      ROOT_DIRECTORY_REQUEST_PATH
    );
    const hasState = this.stateByOwnerSessionId.has(resolved.ownerSessionId);
    const hasActiveWatch = this.watchByOwnerSessionId.has(resolved.ownerSessionId);
    const activatedLocally = !hasState || !hasActiveWatch;
    if (activatedLocally) {
      this.observeWorkspaceGit(resolved);
      await this.enqueueSharedStateRefresh(resolved.ownerSessionId, {
        kind: 'full',
        resolved,
        forcePublish: false,
        persistAllChangesDiffStats: false,
        publish: false,
      });
    }
    void this.ensureWorkspaceWatch(resolved).catch(() => undefined);
    const state = this.getOwnerState(resolved.ownerSessionId);
    const snapshot = {
      status: 'ok' as const,
      ownerSessionId: resolved.ownerSessionId,
      fileIndex: buildCodeCollabFileIndexState(
        cloneFileTreeState(state.fileTree),
        cloneAllChangesState(state.allChanges),
        { priorityDirectories: state.expandedDirectories }
      ),
      updatedAtMs: getServerNow(),
    };
    if (activatedLocally) {
      void this.publishOwnerState(resolved.ownerSessionId, state, { forcePublish: true }).catch(
        (error: unknown) => {
          this.logger.debug(
            `[code-collab] local diff generation refresh failed ownerSessionId=${
              resolved.ownerSessionId
            }: ${formatErrorMessage(error)}`
          );
        }
      );
    }
    return snapshot;
  }

  async refreshText(
    request: CodeCollabV2RefreshTextRequest
  ): Promise<CodeCollabV2RefreshTextResponse> {
    const route = await this.routeFileRoot(request);
    if (route)
      return route.service.refreshText({
        ...request,
        rootId: undefined,
        path: route.path ?? request.path,
      });
    const resolved = await this.resolveRequestPath(request.sessionId as SessionId, request.path);
    void this.ensureWorkspaceWatch(resolved).catch(() => undefined);
    const read = await this.readSupportedTextFile(resolved);
    const digest = digestBytes(read.bytes);
    if (digest === request.digest) {
      return {
        status: 'up_to_date',
        path: resolved.workspacePath,
        digest,
      };
    }
    return {
      status: 'updated',
      path: resolved.workspacePath,
      digest,
      text: await this.encodeTextPayload(read.bytes, resolved.workspacePath),
      format: detectTextFormat(read.bytes),
    };
  }

  async saveText(request: CodeCollabV2SaveTextRequest): Promise<CodeCollabV2SaveTextResponse> {
    const route = await this.routeFileRoot(request);
    if (route)
      return route.service.saveText({
        ...request,
        rootId: undefined,
        path: route.path ?? request.path,
      });
    let resolved: ResolvedPath;
    try {
      resolved = await this.resolveRequestPath(request.sessionId as SessionId, request.path, {
        access: 'write',
        requestedByUserId: request.requestedByUserId,
      });
    } catch (error) {
      if (isCodeCollabV2ServiceError(error) && error.code === 'path_conflict') {
        return {
          status: 'conflict',
          reason: 'path_conflict',
          path: request.path,
          baseDigest: request.baseDigest,
        };
      }
      throw error;
    }
    // Serialize the read-check-write per file. The request loop dispatches saves
    // concurrently, so without this two saves to the same path could both observe
    // the same base digest, both pass the conflict check, and silently clobber one
    // another. Different paths still save in parallel.
    return this.serializeByAbsolutePath(resolved.absolutePath, async () => {
      const disk = await this.readDiskStateForSave(resolved);
      if (disk.kind === 'missing') {
        return {
          status: 'conflict',
          reason: 'file_deleted',
          path: resolved.workspacePath,
          baseDigest: request.baseDigest,
        };
      }

      // Conflict whenever the disk digest differs from the guest's base, OR when the disk
      // content is no longer readable (too large / binary / invalid UTF-8). We never throw a
      // hard error in those cases: the guest's unsaved edits must be preserved, and the
      // conflict carries the disk digest (when known) so merge/override flows can resubmit.
      if (disk.digest === undefined || disk.digest !== request.baseDigest) {
        return {
          status: 'conflict',
          reason: 'digest_mismatch',
          path: resolved.workspacePath,
          baseDigest: request.baseDigest,
          ...(disk.digest === undefined ? {} : { diskDigest: disk.digest }),
          ...(disk.kind === 'present'
            ? { diskText: await this.tryEncodeConflictDiskText(disk.bytes, resolved.workspacePath) }
            : {}),
        };
      }

      const nextBytes = await this.decodeSubmittedText(
        request.text,
        resolved.workspacePath,
        request.format
      );
      await writeFileAtomically(resolved.absolutePath, nextBytes, resolved.workspacePath);
      this.searchCache.invalidateRoot(resolved.workspaceRoot);
      void this.reconcilePathState(resolved).catch(() => undefined);
      return {
        status: 'ok',
        path: resolved.workspacePath,
        digest: digestBytes(nextBytes),
        rawBytes: nextBytes.byteLength,
      };
    });
  }

  /**
   * Run `fn` exclusively per absolute path: concurrent calls for the same file
   * chain one after another, while different files run in parallel. Keeps the
   * save read-check-write atomic now that the RPC request loop dispatches handlers
   * concurrently.
   */
  private async serializeByAbsolutePath<T>(absolutePath: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.writeChainByAbsolutePath.get(absolutePath) ?? Promise.resolve();
    const run = prior.then(fn, fn);
    // The stored tail never rejects, so the next caller always chains cleanly.
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.writeChainByAbsolutePath.set(absolutePath, tail);
    try {
      return await run;
    } finally {
      // Drop the entry only when no newer save has chained onto this path.
      if (this.writeChainByAbsolutePath.get(absolutePath) === tail) {
        this.writeChainByAbsolutePath.delete(absolutePath);
      }
    }
  }

  async initDirectory(
    request: CodeCollabV2InitDirectoryRequest
  ): Promise<CodeCollabV2InitDirectoryOk> {
    const route = await this.routeFileRoot(request);
    if (route)
      return route.service.initDirectory({
        ...request,
        rootId: undefined,
        path: route.path ?? request.path,
      });
    const resolved = await this.resolveRequestDirectoryPath(
      request.sessionId as SessionId,
      request.path
    );
    void this.ensureWorkspaceWatch(resolved).catch(() => undefined);
    if (resolved.workspacePath) {
      const state = this.getOwnerState(resolved.ownerSessionId);
      if (!isLazyDirectoryValue(state.fileTree[resolved.workspacePath])) {
        throw new CodeCollabV2ServiceError('unsupported_skipped', 'Path is not a lazy directory.', {
          path: resolved.workspacePath,
        });
      }
      state.expandedDirectories = [
        resolved.workspacePath,
        ...state.expandedDirectories.filter((directory) => directory !== resolved.workspacePath),
      ].slice(0, MAX_TRACKED_EXPANDED_DIRECTORIES);
    }
    const stat = await lstat(resolved.absolutePath).catch((error: unknown) => {
      throw mapNodeReadError(error, resolved.workspacePath);
    });
    if (!stat.isDirectory()) {
      throw new CodeCollabV2ServiceError('unsupported_skipped', 'Path is not a lazy directory.', {
        path: resolved.workspacePath,
      });
    }
    if (!resolved.workspacePath) this.observeWorkspaceGit(resolved);
    const publishedEntries = await this.runTask(resolved.ownerSessionId, (signal) =>
      this.scanAndPublishDirectory(resolved, signal)
    );
    return {
      status: 'ok',
      path: resolved.workspacePath || ROOT_DIRECTORY_REQUEST_PATH,
      publishedEntries,
    };
  }

  private observeWorkspaceGit(
    workspace: Pick<ResolvedPath, 'projectRun' | 'ownerSessionId' | 'workspaceRoot'>
  ): void {
    // Observe activation and explicit refresh, not every file watcher event or
    // terminal diff refresh. Execution already owns terminal branch observation.
    void Promise.resolve()
      .then(() =>
        this.deps.observeWorkspaceGit?.({
          ownerSessionId: workspace.ownerSessionId,
          workspaceRoot: workspace.workspaceRoot,
        })
      )
      .catch((error) => {
        this.logger.debug(
          `[code-collab] Workspace branch observation failed: ${formatErrorMessage(error)}`
        );
      });
  }

  async refreshSharedState(
    request: { readonly sessionId: SessionId },
    options: { readonly forcePublish?: boolean } = {}
  ): Promise<void> {
    await this.refreshOtherRoots(request.sessionId, false);
    const resolved = await this.runTask(request.sessionId, (signal) =>
      waitForCodeCollabTask(
        this.resolveRequestDirectoryPath(request.sessionId, ROOT_DIRECTORY_REQUEST_PATH),
        signal
      )
    );
    this.observeWorkspaceGit(resolved);
    void this.ensureWorkspaceWatch(resolved).catch(() => undefined);
    await this.enqueueSharedStateRefresh(resolved.ownerSessionId, {
      kind: 'full',
      resolved,
      forcePublish: options.forcePublish === true,
      persistAllChangesDiffStats: false,
      publish: true,
    });
  }

  async refreshSharedStateAfterTurn(request: {
    readonly sessionId: SessionId;
    readonly signal?: AbortSignal;
  }): Promise<void> {
    if (request.signal) {
      return this.runTask(
        request.sessionId,
        async (signal) => {
          await this.refreshOtherRoots(request.sessionId, true, signal);
          const resolved = await waitForCodeCollabTask(
            this.resolveRequestDirectoryPath(request.sessionId, ROOT_DIRECTORY_REQUEST_PATH),
            signal
          );
          await this.refreshSharedStateAfterTurnNow(resolved, signal);
        },
        request.signal
      );
    }
    await this.refreshOtherRoots(request.sessionId, true);
    const resolved = await this.runTask(request.sessionId, (signal) =>
      waitForCodeCollabTask(
        this.resolveRequestDirectoryPath(request.sessionId, ROOT_DIRECTORY_REQUEST_PATH),
        signal
      )
    );
    await this.enqueueSharedStateRefresh(resolved.ownerSessionId, {
      kind: 'turn',
      resolved,
      forcePublish: false,
      persistAllChangesDiffStats: true,
      publish: true,
    });
  }

  private async refreshSharedStateNow(
    resolved: ResolvedPath,
    options: SharedStatePublishOptions = {}
  ): Promise<void> {
    const startedAtMs = Date.now();
    const state = this.getOwnerState(resolved.ownerSessionId);
    const fileTreeIndex = buildFileTreePathIndex(state.fileTree);
    const expandedDirectoryPaths = collectExpandedDirectoryPaths(state.fileTree);
    const workerResult = await this.computeAndPublishFullSharedStateInWorker(
      resolved,
      state,
      fileTreeIndex,
      options
    );
    if (workerResult) {
      this.logger.info(
        `[code-collab] file-index full refresh completed ownerSessionId=${
          resolved.ownerSessionId
        } expandedDirectories=${expandedDirectoryPaths.length} durationMs=${
          Date.now() - startedAtMs
        } scanMs=${workerResult.scanMs} allChangesMs=${workerResult.allChangesMs} buildMs=${
          workerResult.buildMs
        } workerMs=${workerResult.workerMs} source=${workerResult.allChangesSource} changedPaths=${
          workerResult.changedPaths
        } paths=${workerResult.pathCount} force=${options.forcePublish === true}`
      );
      return;
    }

    const scanStartedAtMs = Date.now();
    await this.scanDirectoryIntoState(state, resolved, {
      recursive: true,
      replaceFileTree: true,
      fileTreeIndex,
      signal: options.signal,
    });
    const scanMs = Date.now() - scanStartedAtMs;
    await this.computeAllChangesAndPublish(resolved, state, { ...options, fileTreeIndex });
    this.logger.info(
      `[code-collab] file-index full refresh completed ownerSessionId=${
        resolved.ownerSessionId
      } expandedDirectories=${expandedDirectoryPaths.length} durationMs=${
        Date.now() - startedAtMs
      } scanMs=${scanMs} force=${options.forcePublish === true}`
    );
  }

  private async refreshSharedStateAfterTurnNow(
    resolved: ResolvedPath,
    signal: AbortSignal
  ): Promise<void> {
    const startedAtMs = Date.now();
    this.searchCache.invalidateRoot(resolved.workspaceRoot);
    const state = this.getOwnerState(resolved.ownerSessionId);
    const fileTreeIndex = buildFileTreePathIndex(state.fileTree);
    const workerResult = await this.computeAndPublishFullSharedStateInWorker(
      resolved,
      state,
      fileTreeIndex,
      {
        persistAllChangesDiffStats: true,
        signal,
      }
    );
    if (workerResult) {
      this.logger.info(
        `[code-collab] file-index turn refresh completed ownerSessionId=${
          resolved.ownerSessionId
        } source=${workerResult.allChangesSource} changedPaths=${
          workerResult.changedPaths
        } directories=0 durationMs=${
          Date.now() - startedAtMs
        } allChangesMs=${workerResult.allChangesMs} scanMs=${workerResult.scanMs} buildMs=${
          workerResult.buildMs
        } workerMs=${workerResult.workerMs} paths=${workerResult.pathCount}`
      );
      return;
    }

    const allChangesStartedAtMs = Date.now();
    const allChangesResult = await this.computeAllChangesForResolvedWorkspaceWithSource(resolved, {
      signal,
    });
    signal.throwIfAborted();
    state.allChanges = allChangesResult.allChanges;
    state.memberDiffStats = summarizeMemberChanges(state.allChanges, resolved.projectRun);
    const allChangesMs = Date.now() - allChangesStartedAtMs;
    if (allChangesResult.source === 'git') {
      const scanStartedAtMs = Date.now();
      const entries = await this.scanDirectoryIntoState(state, resolved, {
        recursive: true,
        replaceFileTree: true,
        signal,
        fileTreeIndex,
      });
      const scanMs = Date.now() - scanStartedAtMs;
      await this.ensureAllChangesFileTreeEntries(resolved, state, fileTreeIndex, signal);
      await this.publishOwnerState(resolved.ownerSessionId, state, {
        persistAllChangesDiffStats: true,
        signal,
      });
      this.logger.info(
        `[code-collab] file-index turn refresh completed ownerSessionId=${
          resolved.ownerSessionId
        } source=git mode=main-thread-full-fallback changedPaths=${
          Object.keys(state.allChanges).length
        } directories=0 durationMs=${Date.now() - startedAtMs} allChangesMs=${allChangesMs} scanMs=${scanMs} paths=${entries}`
      );
      return;
    }
    const diffStorePaths =
      (await waitForCodeCollabTask(
        Promise.resolve(
          this.deps.diffStore?.listChangedPaths({
            ownerSessionId: resolved.ownerSessionId,
          })
        ),
        signal
      )) ?? [];
    const candidatePaths = collectTurnRefreshCandidatePaths(
      state.allChanges,
      this.relativeStorePaths(diffStorePaths)
    );
    const directoryPaths = collectCandidateDirectoryPaths(candidatePaths);
    const scanStartedAtMs = Date.now();
    const knownNotGitWorktree = allChangesResult.knownNotGitWorktree === true;
    for (const directoryPath of directoryPaths) {
      signal.throwIfAborted();
      try {
        const directoryResolved = await this.resolveRequestDirectoryPath(
          resolved.ownerSessionId,
          directoryPath || ROOT_DIRECTORY_REQUEST_PATH
        );
        await this.scanDirectoryIntoState(state, directoryResolved, {
          fileTreeIndex,
          signal,
          skipGitScan: knownNotGitWorktree,
        });
      } catch (error) {
        signal.throwIfAborted();
        if (isCodeCollabV2ServiceError(error) && error.code === 'file_not_found') {
          deleteFileTreePathAndDescendants(state.fileTree, directoryPath, fileTreeIndex);
          continue;
        }
        if (isCodeCollabV2ServiceError(error) && error.code === 'path_conflict') {
          setFileTreePathValue(
            state.fileTree,
            directoryPath,
            { kind: 'skipped', reason: 'path_conflict' },
            fileTreeIndex
          );
          deleteDescendantFileTreeEntries(state.fileTree, directoryPath, fileTreeIndex);
          continue;
        }
        throw error;
      }
    }
    const scanMs = Date.now() - scanStartedAtMs;
    await this.ensureAllChangesFileTreeEntries(resolved, state, fileTreeIndex, signal);
    await this.publishOwnerState(resolved.ownerSessionId, state, {
      persistAllChangesDiffStats: true,
      signal,
      ...(knownNotGitWorktree && !resolved.projectRun ? { knownDiffBaseVersion: 'non-git' } : {}),
    });
    this.logger.info(
      `[code-collab] file-index turn refresh completed ownerSessionId=${
        resolved.ownerSessionId
      } source=${allChangesResult.source} changedPaths=${candidatePaths.length} directories=${
        directoryPaths.length
      } durationMs=${Date.now() - startedAtMs} allChangesMs=${allChangesMs} scanMs=${scanMs}`
    );
  }

  private enqueueSharedStateRefresh(
    ownerSessionId: SessionId,
    refresh: QueuedSharedStateRefresh
  ): Promise<void> {
    let queue = this.refreshQueueByOwnerSessionId.get(ownerSessionId);
    if (!queue) {
      queue = { running: false, pending: null, waiters: [] };
      this.refreshQueueByOwnerSessionId.set(ownerSessionId, queue);
    }
    queue.pending = mergeQueuedSharedStateRefresh(queue.pending, refresh);
    const waiter = new Promise<void>((resolve, reject) => {
      queue.waiters.push({ resolve, reject });
    });
    if (!queue.running) {
      void this.drainSharedStateRefreshQueue(ownerSessionId, queue);
    }
    return waiter;
  }

  private async drainSharedStateRefreshQueue(
    ownerSessionId: SessionId,
    queue: OwnerSharedStateRefreshQueue
  ): Promise<void> {
    queue.running = true;
    try {
      while (queue.pending) {
        const refresh = queue.pending;
        const waiters = queue.waiters.splice(0);
        queue.pending = null;
        try {
          await this.runTask(ownerSessionId, async (signal) => {
            if (refresh.kind === 'turn') {
              await this.refreshSharedStateAfterTurnNow(refresh.resolved, signal);
            } else {
              await this.refreshSharedStateNow(refresh.resolved, {
                forcePublish: refresh.forcePublish,
                persistAllChangesDiffStats: refresh.persistAllChangesDiffStats,
                publish: refresh.publish,
                signal,
              });
            }
          });
          for (const waiter of waiters) waiter.resolve();
        } catch (error) {
          for (const waiter of waiters) waiter.reject(error);
          this.logger.debug(
            `[code-collab] file-index refresh failed ownerSessionId=${ownerSessionId} kind=${refresh.kind}: ${formatErrorMessage(error)}`
          );
        }
      }
    } finally {
      queue.running = false;
      if (this.refreshQueueByOwnerSessionId.get(ownerSessionId) === queue && !queue.pending) {
        this.refreshQueueByOwnerSessionId.delete(ownerSessionId);
      }
    }
  }

  async lspDefinition(request?: {
    sessionId: string;
    path: string;
    rootId?: string;
  }): Promise<CodeCollabV2LspUnsupported> {
    if (request) {
      const route = await this.routeFileRoot(request);
      if (route)
        return route.service.lspDefinition({
          ...request,
          rootId: undefined,
          path: route.path ?? request.path,
        });
      await this.resolveRequestPath(request.sessionId as SessionId, request.path);
    }
    return { status: 'unsupported', code: 'lsp_not_wired' };
  }

  async lspReferences(request?: {
    sessionId: string;
    path: string;
    rootId?: string;
  }): Promise<CodeCollabV2LspUnsupported> {
    if (request) {
      const route = await this.routeFileRoot(request);
      if (route)
        return route.service.lspReferences({
          ...request,
          rootId: undefined,
          path: route.path ?? request.path,
        });
      await this.resolveRequestPath(request.sessionId as SessionId, request.path);
    }
    return { status: 'unsupported', code: 'lsp_not_wired' };
  }

  async openDiffManifest(
    request: CodeCollabOpenDiffManifestRequest,
    context: CodeCollabDiffReadContext = { plane: 'local' }
  ): Promise<CodeCollabOpenDiffManifestResponse> {
    try {
      return await this.openDiffManifestPage(request, context);
    } catch (error) {
      if (error instanceof DiffManifestUnavailableError)
        return { status: 'unavailable', reason: error.reason };
      throw error;
    }
  }

  private async openDiffManifestPage(
    request: CodeCollabOpenDiffManifestRequest,
    context: CodeCollabDiffReadContext
  ): Promise<CodeCollabOpenDiffManifestResponse> {
    const route =
      request.path !== undefined || request.rootId !== undefined
        ? await this.routeFileRoot(request)
        : undefined;
    if (route)
      return route.service.openDiffManifest(
        {
          ...request,
          rootId: undefined,
          ...(request.path === undefined ? {} : { path: route.path ?? request.path }),
        },
        context
      );
    const root = await this.resolveRequestDirectoryPath(request.sessionId as SessionId, '.');
    const now = this.deps.diffBlobNow?.() ?? Date.now();
    const requestKey = JSON.stringify([
      request.sessionId,
      root.ownerSessionId,
      root.workspaceRoot,
      request.path ?? null,
      request.turnId ?? null,
      request.scope ?? 'branch',
      root.allChanges.scope,
      request.focusPath ?? null,
    ]);
    const rootResolvedBase =
      request.turnId === undefined
        ? await this.resolveWorkspaceDiffBase(root, request.scope)
        : undefined;
    const bases =
      rootResolvedBase !== undefined
        ? toDiffManifestBase(rootResolvedBase)
        : { base: `turn:${request.turnId}`, memberBases: undefined, unavailableReason: undefined };
    if (bases.unavailableReason) return { status: 'unavailable', reason: bases.unavailableReason };
    const extraRoots = new Map<
      string,
      {
        service: CodeCollabV2Service;
        resolved: ResolvedPath;
        resolvedBase?: ResolvedWorkspaceDiffBase;
        bases: DiffManifestBase;
      }
    >();
    if (!this.deps.rootId && request.path === undefined) {
      const workspace = await this.deps.resolveWorkspace(request.sessionId as SessionId);
      if (!workspace.ok) throw new CodeCollabV2ServiceError(workspace.code, workspace.message);
      for (const fileRoot of workspace.fileRoots ?? []) {
        if (fileRoot.id === 'main') continue;
        const service = this.serviceForRoot(fileRoot.id);
        const resolved = await service.resolveRequestDirectoryPath(
          request.sessionId as SessionId,
          '.'
        );
        const resolvedBase =
          request.turnId === undefined
            ? await service.resolveWorkspaceDiffBase(resolved, request.scope)
            : undefined;
        extraRoots.set(fileRoot.id, {
          service,
          resolved,
          resolvedBase,
          bases: resolvedBase !== undefined ? toDiffManifestBase(resolvedBase) : bases,
        });
      }
    }
    const rootBases = Object.fromEntries(
      Array.from(extraRoots, ([id, value]) => [id, value.bases])
    );

    let pageId: string;
    let offset = 0;
    let page: NonNullable<ReturnType<typeof this.diffManifestPages.get>>;
    if (request.cursor) {
      const [id, position] = request.cursor.split(':');
      offset = Number(position);
      const saved = id === undefined ? undefined : this.diffManifestPages.get(id);
      if (
        id === undefined ||
        !saved ||
        saved.requestKey !== requestKey ||
        now - saved.createdAt >= 600_000 ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset >= saved.paths.length ||
        JSON.stringify(saved.rootBases) !== JSON.stringify(rootBases) ||
        saved.base !== bases.base ||
        JSON.stringify(saved.memberBases) !== JSON.stringify(bases.memberBases)
      ) {
        throw new CodeCollabV2ServiceError(
          'stale',
          'Diff manifest cursor expired or its base changed.'
        );
      }
      pageId = id;
      page = saved;
    } else {
      let paths: { path: string; add?: number; del?: number }[];
      if (request.path !== undefined) {
        const resolved = await this.resolveRequestPath(
          request.sessionId as SessionId,
          request.path
        );
        paths = [{ path: resolved.workspacePath }];
      } else if (request.turnId !== undefined) {
        const summaries = await this.deps.diffStore?.listTurnFileDiffs({
          ownerSessionId: root.ownerSessionId,
          turnId: request.turnId,
        });
        if (!summaries?.length) return { status: 'unavailable', reason: 'turn_unavailable' };
        paths = summaries.flatMap((file) => {
          const parsed = decodeSessionFilePath(file.filePath);
          if (!parsed || (this.deps.rootId && parsed.rootId !== this.deps.rootId)) return [];
          return [
            {
              path: this.deps.rootId ? parsed.relativePath : file.filePath,
              add: file.add,
              del: file.del,
            },
          ];
        });
      } else {
        const { allChanges: changes } = await this.computeAllChangesForResolvedWorkspaceWithSource(
          root,
          { resolvedBase: rootResolvedBase }
        );
        paths = Object.entries(changes).map(([filePath, value]) => ({
          path: filePath,
          ...allChangesValueStats(value),
        }));
        for (const [rootId, extra] of extraRoots) {
          if (extra.bases.unavailableReason) continue;
          const { allChanges: extraChanges } =
            await extra.service.computeAllChangesForResolvedWorkspaceWithSource(extra.resolved, {
              resolvedBase: extra.resolvedBase,
            });
          for (const [relativePath, value] of Object.entries(extraChanges))
            paths.push({
              path: encodeSessionFilePath({ rootId, relativePath }),
              ...allChangesValueStats(value),
            });
        }
      }
      if (this.deps.allowManifestPath) {
        const allow = this.deps.allowManifestPath;
        paths = paths.filter((item) => allow(item.path));
      }
      paths.sort((a, b) =>
        a.path === request.focusPath
          ? -1
          : b.path === request.focusPath
            ? 1
            : (a.add ?? 0) + (a.del ?? 0) - ((b.add ?? 0) + (b.del ?? 0)) ||
              a.path.localeCompare(b.path)
      );
      pageId = randomUUID();
      page = {
        requestKey,
        paths,
        base: bases.base,
        memberBases: bases.memberBases,
        rootBases,
        createdAt: now,
      };
      if (this.disposed) throw new CodeCollabV2ServiceError('stale', 'Diff service closed.');
      this.diffManifestPages.set(pageId, page);
      while (this.diffManifestPages.size > 256) {
        const first = this.diffManifestPages.keys().next().value;
        if (first === undefined) break;
        this.diffManifestPages.delete(first);
      }
    }
    const entries: CodeCollabDiffManifestEntry[] = [];
    const limit = Math.min(
      request.limit ?? CODE_COLLAB_DIFF_BLOB_LIMITS.manifestPaths,
      CODE_COLLAB_DIFF_BLOB_LIMITS.manifestPaths
    );
    const maxRawBytes = Math.min(
      this.deps.maxRawTextBytes ?? CODE_COLLAB_DIFF_BLOB_LIMITS.maxRawBytes,
      CODE_COLLAB_DIFF_BLOB_LIMITS.maxRawBytes
    );
    const slice = page.paths.slice(offset, Math.min(page.paths.length, offset + limit));

    type ResolvedManifestSliceItem =
      | { readonly ok: false; readonly fatalError: unknown }
      | {
          readonly ok: true;
          readonly file: (typeof slice)[number];
          readonly service: CodeCollabV2Service;
          readonly resolved: ResolvedPath;
          readonly pinnedBase: { base: string; memberBases?: Readonly<Record<string, string>> };
          readonly gitTarget?: {
            readonly repository: string;
            readonly base: string;
            readonly filePath: string;
            readonly groupKey: string;
          };
        };

    const resolvedItems: ResolvedManifestSliceItem[] = await mapWithConcurrency(
      slice,
      8,
      async (file): Promise<ResolvedManifestSliceItem> => {
        try {
          const parsedPath = decodeSessionFilePath(file.path);
          const fileRoute = await this.routeFileRoot({
            ...request,
            path: parsedPath?.relativePath ?? file.path,
            ...(parsedPath && parsedPath.rootId !== 'main' ? { rootId: parsedPath.rootId } : {}),
          });
          const service = fileRoute?.service ?? this;
          const resolved = await service.resolveRequestPath(
            request.sessionId as SessionId,
            fileRoute?.path ?? file.path
          );
          const rootId = parsedPath?.rootId;
          const pinnedBase =
            rootId && rootId !== 'main' ? (page.rootBases?.[rootId] ?? page) : page;
          let gitTarget:
            | {
                readonly repository: string;
                readonly base: string;
                readonly filePath: string;
                readonly groupKey: string;
              }
            | undefined;
          if (request.turnId === undefined && pinnedBase.base !== 'diff-store') {
            if (resolved.projectRun) {
              const match = resolveSessionFilePath(
                Object.entries(resolved.projectRun.members).map(([id, m]) => ({
                  id,
                  absolutePath: path.join(resolved.workspaceRoot, m.path),
                })),
                resolved.absolutePath
              );
              const member =
                match &&
                resolved.projectRun.members[
                  match.rootId as keyof typeof resolved.projectRun.members
                ];
              if (match && member) {
                try {
                  const repository = await resolveProjectGitDirectory(
                    resolved.workspaceRoot,
                    member.path
                  );
                  const base = pinnedBase.memberBases?.[member.path] ?? 'HEAD';
                  gitTarget = {
                    repository,
                    base,
                    filePath: match.relativePath,
                    groupKey: `${repository}\0${base}`,
                  };
                } catch {
                  // Isolate per-member directory failures to describeDiffFile's per-file boundary.
                }
              }
            } else {
              gitTarget = {
                repository: resolved.workspaceRoot,
                base: pinnedBase.base,
                filePath: resolved.workspacePath,
                groupKey: `${resolved.workspaceRoot}\0${pinnedBase.base}`,
              };
            }
          }
          return { ok: true, file, service, resolved, pinnedBase, gitTarget };
        } catch (error) {
          return { ok: false, fatalError: error };
        }
      }
    );

    const gitGroups = new Map<
      string,
      {
        readonly repository: string;
        readonly base: string;
        readonly service: CodeCollabV2Service;
        readonly paths: string[];
      }
    >();
    for (const item of resolvedItems) {
      if (!item.ok || !item.gitTarget) continue;
      let group = gitGroups.get(item.gitTarget.groupKey);
      if (!group) {
        group = {
          repository: item.gitTarget.repository,
          base: item.gitTarget.base,
          service: item.service,
          paths: [],
        };
        gitGroups.set(item.gitTarget.groupKey, group);
      }
      group.paths.push(item.gitTarget.filePath);
    }

    const batchedGitBlobsByGroup = new Map<string, Map<string, BatchedGitTreeEntry>>();
    if (gitGroups.size > 0) {
      await Promise.all(
        [...gitGroups.entries()].map(async ([groupKey, group]) => {
          const batched = await batchReadGitBaseBlobs({
            repository: group.repository,
            base: group.base,
            paths: group.paths,
            maxRawBytes,
            getCachedBlob: (oid) =>
              group.service.diffBlobs.getBuffer(request.sessionId, `git:${oid}`),
          });
          if (batched) {
            batchedGitBlobsByGroup.set(groupKey, batched);
          }
        })
      );
    }

    type DescribedManifestItem =
      | { readonly ok: false; readonly fatalError: unknown }
      | { readonly ok: true; readonly entry: CodeCollabDiffManifestEntry };

    const describedItems: DescribedManifestItem[] = await mapWithConcurrency(
      resolvedItems,
      8,
      async (item): Promise<DescribedManifestItem> => {
        if (!item.ok) return item;
        const { file, service, resolved, pinnedBase, gitTarget } = item;
        const preloadedGit = gitTarget
          ? {
              target: {
                repository: gitTarget.repository,
                base: gitTarget.base,
                path: gitTarget.filePath,
              },
              entry: batchedGitBlobsByGroup.get(gitTarget.groupKey)?.get(gitTarget.filePath),
            }
          : undefined;
        let entry: CodeCollabDiffManifestEntry;
        try {
          try {
            entry = await service.describeDiffFile(
              request,
              resolved,
              pinnedBase,
              context,
              preloadedGit
            );
          } catch (error) {
            // Retry only this file, against the same pinned base. A failed file
            // must neither restart independent entries nor lose bounded stale recovery.
            if (!isCodeCollabV2ServiceError(error) || error.code !== 'stale') throw error;
            entry = await service.describeDiffFile(request, resolved, pinnedBase, context);
          }
        } catch (error) {
          if (error instanceof DiffManifestUnavailableError && request.path !== undefined) {
            return { ok: false, fatalError: error };
          }
          // Session/workspace failures invalidate the comparison. A path refusal
          // stays local to its file; containment checks still reject the unsafe read.
          if (
            isCodeCollabV2ServiceError(error) &&
            ['session_not_found', 'workspace_root_unavailable'].includes(error.code)
          ) {
            return { ok: false, fatalError: error };
          }
          entry = {
            path: file.path,
            status: 'unavailable',
            base: null,
            head: null,
            error: {
              status: 'error',
              code: isCodeCollabV2ServiceError(error) ? error.code : 'transient_io',
              message:
                error instanceof DiffManifestUnavailableError
                  ? error.reason
                  : isCodeCollabV2ServiceError(error)
                    ? error.message
                    : 'Could not read this file’s diff.',
            },
          };
        }
        entry.path = file.path;
        entry = {
          ...entry,
          ...(file.add === undefined ? {} : { add: file.add }),
          ...(file.del === undefined ? {} : { del: file.del }),
        };
        return { ok: true, entry };
      }
    );

    for (const described of describedItems) {
      if (!described.ok) {
        throw described.fatalError;
      }
      let entry = described.entry;
      const nextCursor = offset + 1 < page.paths.length ? `${pageId}:${offset + 1}` : null;
      const candidate = {
        status: 'ok' as const,
        base: page.base,
        entries: [...entries, entry],
        nextCursor,
      };
      if (
        context.plane === 'remote' &&
        (await context.measureResponse(candidate)) > CODE_COLLAB_DIFF_BLOB_LIMITS.pageBytes
      ) {
        if (entries.length) break;
        if (entry.hunks !== undefined) {
          entry = { ...entry };
          delete entry.hunks;
          if (
            (await context.measureResponse({ ...candidate, entries: [entry] })) >
            CODE_COLLAB_DIFF_BLOB_LIMITS.pageBytes
          )
            throw new CodeCollabV2ServiceError(
              'too_large',
              'Diff manifest entry exceeds page budget.'
            );
        } else
          throw new CodeCollabV2ServiceError(
            'too_large',
            'Diff manifest entry exceeds page budget.'
          );
      }
      entries.push(entry);
      offset++;
    }
    if (this.disposed) throw new CodeCollabV2ServiceError('stale', 'Diff service closed.');
    return {
      status: 'ok',
      base: page.base,
      entries,
      nextCursor: offset < page.paths.length ? `${pageId}:${offset}` : null,
    };
  }

  private async describeDiffFile(
    request: CodeCollabOpenDiffManifestRequest,
    resolved: ResolvedPath,
    page: { base: string; memberBases?: Readonly<Record<string, string>> },
    context: CodeCollabDiffReadContext,
    preloadedGit?: {
      readonly target: GitDiffComparison;
      readonly entry?: BatchedGitTreeEntry;
    }
  ): Promise<CodeCollabDiffManifestEntry> {
    const maxRawBytes = Math.min(
      this.deps.maxRawTextBytes ?? CODE_COLLAB_DIFF_BLOB_LIMITS.maxRawBytes,
      CODE_COLLAB_DIFF_BLOB_LIMITS.maxRawBytes
    );
    type Side = {
      status: 'ok' | 'missing' | 'binary' | 'too_large';
      blob: CodeCollabDiffBlob | null;
      digest?: string;
      bytes?: Buffer;
    };
    let gitComparison: GitDiffComparison | undefined;
    const describe = async (side: 'old' | 'new'): Promise<Side> => {
      let source: DiffBlobSource;
      if (request.turnId !== undefined || (side === 'old' && page.base === 'diff-store')) {
        const descriptor = await this.deps.diffStore?.getSnapshotDescriptor({
          ownerSessionId: resolved.ownerSessionId,
          path: this.fileKey(resolved.workspacePath),
          ...(request.turnId === undefined ? {} : { turnId: request.turnId }),
          side,
          maxRawBytes,
        });
        if (!descriptor || descriptor.status === 'unavailable')
          throw new DiffManifestUnavailableError(
            request.turnId === undefined ? 'base_unavailable' : 'turn_unavailable'
          );
        if (this.disposed) throw new CodeCollabV2ServiceError('stale', 'Diff service closed.');
        if (descriptor.status === 'too_large') return { status: 'too_large', blob: null };
        if (descriptor.snapshot === null) return { status: 'missing', blob: null };
        const key: CodeCollabDiffBlobKey = `sha256:${descriptor.snapshot.hash}`;
        source = {
          kind: 'turn',
          path: this.fileKey(resolved.workspacePath),
          ...(request.turnId === undefined ? {} : { turnId: request.turnId }),
          side,
          hash: descriptor.snapshot.hash,
        };
        this.diffBlobs.issue(request.sessionId, key, {
          ...resolved,
          rawBytes: descriptor.snapshot.rawBytes,
          source,
        });
        return {
          status: 'ok',
          digest: key,
          blob: { key, rawBytes: descriptor.snapshot.rawBytes, format: { encoding: 'utf8' } },
        };
      }
      let bytes: Buffer;
      let key: CodeCollabDiffBlobKey;
      if (side === 'old') {
        let repository: string;
        let filePath: string;
        let base: string;
        if (preloadedGit) {
          repository = preloadedGit.target.repository;
          filePath = preloadedGit.target.path;
          base = preloadedGit.target.base;
        } else if (resolved.projectRun) {
          const match = resolveSessionFilePath(
            Object.entries(resolved.projectRun.members).map(([id, m]) => ({
              id,
              absolutePath: path.join(resolved.workspaceRoot, m.path),
            })),
            resolved.absolutePath
          );
          const member =
            match &&
            resolved.projectRun.members[match.rootId as keyof typeof resolved.projectRun.members];
          if (!match || !member)
            throw new CodeCollabV2ServiceError('invalid_path', 'File is outside project members.');
          repository = await resolveProjectGitDirectory(resolved.workspaceRoot, member.path);
          filePath = match.relativePath;
          base = page.memberBases?.[member.path] ?? 'HEAD';
        } else {
          repository = resolved.workspaceRoot;
          filePath = resolved.workspacePath;
          base = page.base;
        }
        gitComparison = { repository, base, path: filePath };
        const preloadedGitBase = preloadedGit?.entry;
        if (preloadedGitBase !== undefined) {
          if (preloadedGitBase.status === 'missing') return { status: 'missing', blob: null };
          if (preloadedGitBase.status === 'binary') return { status: 'binary', blob: null };
          if (preloadedGitBase.status === 'too_large') return { status: 'too_large', blob: null };
          if (preloadedGitBase.status === 'blob') {
            bytes = preloadedGitBase.bytes;
          } else {
            const result = await runGitBuffer(
              repository,
              ['cat-file', 'blob', preloadedGitBase.oid],
              maxRawBytes + 1
            );
            if (!result.ok)
              throw new CodeCollabV2ServiceError('stale', 'Git blob could not be read.');
            bytes = result.stdout;
          }
          key = `git:${preloadedGitBase.oid}`;
          source = { kind: 'git', repository, oid: preloadedGitBase.oid };
        } else {
          const tree = await runGit(repository, [
            '--literal-pathspecs',
            'ls-tree',
            '-z',
            base,
            '--',
            filePath,
          ]);
          if (!tree.ok) throw new CodeCollabV2ServiceError('stale', 'Git tree is unavailable.');
          const row = tree.stdout.split('\0').find((row) => row.endsWith(`\t${filePath}`));
          if (!row) return { status: 'missing', blob: null };
          const [mode, type, oid] = row.slice(0, row.indexOf('\t')).split(' ');
          // Gitlinks may reference commits absent from the superproject. Symlinks
          // and trees are also unsupported snapshots, regardless of their contents.
          if (type !== 'blob' || mode === '120000') return { status: 'binary', blob: null };
          if (!oid || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid))
            throw new CodeCollabV2ServiceError('stale', 'Git blob is unavailable.');
          const cached = this.diffBlobs.getBuffer(request.sessionId, `git:${oid}`);
          if (cached !== undefined) {
            bytes = cached;
          } else {
            const size = await runGit(repository, ['cat-file', '-s', oid]);
            if (!size.ok) throw new CodeCollabV2ServiceError('stale', 'Git blob disappeared.');
            if (Number(size.stdout.trim()) > maxRawBytes)
              return { status: 'too_large', blob: null };
            const result = await runGitBuffer(
              repository,
              ['cat-file', 'blob', oid],
              maxRawBytes + 1
            );
            if (!result.ok)
              throw new CodeCollabV2ServiceError('stale', 'Git blob could not be read.');
            bytes = result.stdout;
          }
          key = `git:${oid}`;
          source = { kind: 'git', repository, oid };
        }
      } else {
        try {
          const read = await stableReadFile(resolved, maxRawBytes);
          bytes = Buffer.from(read.bytes.buffer, read.bytes.byteOffset, read.bytes.byteLength);
        } catch (error) {
          if (
            errorCode(error) === 'ENOENT' ||
            errorCode(error) === 'ENOTDIR' ||
            (isCodeCollabV2ServiceError(error) && error.code === 'file_not_found')
          )
            return { status: 'missing', blob: null };
          if (isCodeCollabV2ServiceError(error) && error.code === 'too_large')
            return { status: 'too_large', blob: null };
          if (
            isCodeCollabV2ServiceError(error) &&
            ['unsupported_binary', 'unsupported_skipped', 'decode_error'].includes(error.code)
          )
            return { status: 'binary', blob: null };
          throw error;
        }
        key = digestBytes(bytes);
        source = { kind: 'disk', absolutePath: resolved.absolutePath };
      }
      if (bytes.length > maxRawBytes) return { status: 'too_large', blob: null };
      if (hasBinaryNul(bytes)) return { status: 'binary', blob: null };
      let format: CodeCollabV2TextFormat;
      try {
        format = detectTextFormat(bytes);
      } catch {
        return { status: 'binary', blob: null };
      }
      if (this.disposed) throw new CodeCollabV2ServiceError('stale', 'Diff service closed.');
      this.diffBlobs.issue(request.sessionId, key, {
        ownerSessionId: resolved.ownerSessionId,
        workspaceRoot: resolved.workspaceRoot,
        rawBytes: bytes.length,
        source,
      });
      if (source.kind !== 'disk') this.diffBlobs.putBuffer(request.sessionId, key, bytes);
      return {
        status: 'ok',
        digest: side === 'new' ? key : digestBytes(bytes),
        bytes,
        blob: { key, rawBytes: bytes.length, format },
      };
    };
    const [base, head] = await Promise.all([describe('old'), describe('new')]);
    let status: CodeCollabDiffManifestEntry['status'] =
      base.status === 'too_large' || head.status === 'too_large'
        ? 'too_large'
        : base.status === 'binary' || head.status === 'binary'
          ? 'binary'
          : !base.blob && !head.blob
            ? 'missing'
            : base.digest === head.digest
              ? 'not_changed'
              : 'ok';
    if (status === 'not_changed' && gitComparison) {
      const comparison = await compareGitFile(gitComparison);
      if (comparison === 'unavailable') {
        throw new CodeCollabV2ServiceError(
          'transient_io',
          'Git file comparison could not be read.',
          {
            path: resolved.workspacePath,
            retryable: true,
          }
        );
      }
      if (comparison === 'changed') status = 'ok';
    }
    const fileKey = this.fileKey(resolved.workspacePath);
    const entry: CodeCollabDiffManifestEntry = {
      path: resolved.workspacePath,
      status,
      base: base.blob,
      head: head.blob,
      version:
        this.deps.getPublishedDiffGeneration?.(resolved.ownerSessionId, fileKey) ??
        this.getPublishedDiffGeneration(resolved.ownerSessionId, fileKey),
    };
    if (status !== 'ok') {
      if (status !== 'not_changed') {
        entry.base = null;
        entry.head = null;
      }
      return entry;
    }
    if (
      context.plane === 'remote' &&
      request.path !== undefined &&
      (base.blob?.rawBytes ?? 0) + (head.blob?.rawBytes ?? 0) >
        CODE_COLLAB_DIFF_BLOB_LIMITS.remoteHunkBytes
    ) {
      // Hashes and hunks must describe the same read, even if disk changes now.
      const load = async (side: Side) =>
        side.blob
          ? decodeUtf8(
              side.bytes ??
                (await this.readDiffBlobBytes(request.sessionId, side.blob.key, resolved))
            )
          : '';
      const [oldText, newText] = await Promise.all([load(base), load(head)]);
      if (countTextLines(oldText) + countTextLines(newText) <= 200_000) {
        const patch = createTwoFilesPatch(
          resolved.workspacePath,
          resolved.workspacePath,
          oldText,
          newText,
          undefined,
          undefined,
          { context: 3, maxEditLength: 600 }
        );
        // Bound computation as well as wire bytes for large wholesale rewrites.
        // A hunk budget limits this representation, not availability of valid blobs.
        if (
          patch !== undefined &&
          Buffer.byteLength(patch) <= CODE_COLLAB_DIFF_BLOB_LIMITS.maxPatchBytes
        )
          entry.hunks = patch;
      }
    }
    return entry;
  }

  async readBlob(
    request: CodeCollabReadBlobRequest,
    context: CodeCollabDiffReadContext = { plane: 'local' }
  ): Promise<CodeCollabReadBlobResponse> {
    const route = await this.routeFileRoot(request);
    if (route) return route.service.readBlob({ ...request, rootId: undefined }, context);
    const root = await this.resolveRequestDirectoryPath(request.sessionId as SessionId, '.');
    const handle = this.authorizedDiffBlob(request.sessionId, request.key, root);
    if (request.offset > handle.rawBytes)
      throw new CodeCollabV2ServiceError('stale', 'Blob offset exceeds its size.');
    // The caller's length never controls allocation. Remote pages are further
    // clamped using the host's actual serialized envelope measurement.
    let length = Math.min(
      request.length,
      CODE_COLLAB_DIFF_BLOB_LIMITS.pageBytes,
      handle.rawBytes - request.offset
    );
    const bytes =
      handle.source.kind === 'disk'
        ? await this.readDiffDiskRange(handle, request.offset, length)
        : (await this.readDiffBlobBytes(request.sessionId, request.key, root)).subarray(
            request.offset,
            request.offset + length
          );
    while (true) {
      const compressed = await gzipAsync(bytes.subarray(0, length));
      const response: CodeCollabReadBlobResponse = {
        offset: request.offset,
        length,
        totalBytes: handle.rawBytes,
        encoding: 'gzip-base64',
        data: compressed.toString('base64'),
      };
      if (
        context.plane === 'local' ||
        (await context.measureResponse(response)) <= CODE_COLLAB_DIFF_BLOB_LIMITS.pageBytes
      )
        return response;
      if (length <= 1)
        throw new CodeCollabV2ServiceError('too_large', 'Blob envelope exceeds page budget.');
      length = Math.max(1, Math.floor(length * 0.75));
    }
  }

  private authorizedDiffBlob(
    sessionId: string,
    key: CodeCollabDiffBlobKey,
    root: Pick<ResolvedPath, 'ownerSessionId' | 'workspaceRoot'>
  ): DiffBlobHandle {
    const handle = this.diffBlobs.get(sessionId, key);
    if (
      this.disposed ||
      !handle ||
      handle.ownerSessionId !== root.ownerSessionId ||
      handle.workspaceRoot !== root.workspaceRoot
    ) {
      throw new CodeCollabV2ServiceError(
        'stale',
        'Blob handle expired or was not issued to this session.'
      );
    }
    return handle;
  }

  /** Only the internal v3 adapter supplies keys from its isolated manifest registry. */
  async readManifestSide(sessionId: string, key: CodeCollabDiffBlobKey) {
    if (!this.deps.readOnly || !this.deps.allowManifestPath)
      throw new Error('Read-only manifest required');
    const root = await this.resolveRequestDirectoryPath(sessionId as SessionId, '.');
    return this.readDiffBlobBytes(sessionId, key, root);
  }

  private async readDiffBlobBytes(
    sessionId: string,
    key: CodeCollabDiffBlobKey,
    root: Pick<ResolvedPath, 'ownerSessionId' | 'workspaceRoot'>
  ): Promise<Buffer> {
    const handle = this.authorizedDiffBlob(sessionId, key, root);
    if (handle.source.kind === 'disk')
      return await this.readDiffDiskRange(handle, 0, handle.rawBytes);
    const buffered = this.diffBlobs.getBuffer(sessionId, key);
    if (buffered) return buffered;
    let bytes: Buffer;
    if (handle.source.kind === 'git') {
      const read = await runGitBuffer(
        handle.source.repository,
        ['cat-file', 'blob', handle.source.oid],
        CODE_COLLAB_DIFF_BLOB_LIMITS.maxRawBytes + 1
      );
      if (!read.ok) throw new CodeCollabV2ServiceError('stale', 'Git blob is unavailable.');
      bytes = read.stdout;
    } else {
      const result = await this.deps.diffStore?.getSnapshotBytes({
        ownerSessionId: handle.ownerSessionId as SessionId,
        path: handle.source.path,
        hash: handle.source.hash,
        side: handle.source.side,
        ...(handle.source.turnId === undefined ? {} : { turnId: handle.source.turnId }),
        maxRawBytes: CODE_COLLAB_DIFF_BLOB_LIMITS.maxRawBytes,
      });
      if (!result || result.status !== 'ready')
        throw new CodeCollabV2ServiceError('stale', 'Stored blob is unavailable.');
      bytes = Buffer.from(result.bytes);
    }
    if (bytes.length !== handle.rawBytes || bytes.length > CODE_COLLAB_DIFF_BLOB_LIMITS.maxRawBytes)
      throw new CodeCollabV2ServiceError('stale', 'Blob size changed.');
    if (this.disposed) throw new CodeCollabV2ServiceError('stale', 'Diff service closed.');
    this.diffBlobs.putBuffer(sessionId, key, bytes);
    return bytes;
  }

  private async readDiffDiskRange(
    handle: DiffBlobHandle,
    offset: number,
    length: number
  ): Promise<Buffer> {
    if (handle.source.kind !== 'disk')
      throw new CodeCollabV2ServiceError('stale', 'Expected a disk blob.');
    try {
      const root = await realpath(handle.workspaceRoot);
      const target = await realpath(handle.source.absolutePath);
      if (!resolveSessionFilePath([{ id: 'main', absolutePath: root }], target))
        throw new CodeCollabV2ServiceError('invalid_path', 'Blob path escapes workspace root.');
      const fd = await open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        const before = await fd.stat();
        const current = await realpath(handle.source.absolutePath);
        if (!resolveSessionFilePath([{ id: 'main', absolutePath: root }], current))
          throw new CodeCollabV2ServiceError('invalid_path', 'Blob path escapes workspace root.');
        const named = await lstat(current);
        if (
          !before.isFile() ||
          before.dev !== named.dev ||
          before.ino !== named.ino ||
          before.size !== handle.rawBytes
        )
          throw new CodeCollabV2ServiceError('stale', 'Blob file changed.');
        const bytes = Buffer.alloc(length);
        const read = await fd.read(bytes, 0, length, offset);
        if (read.bytesRead !== length)
          throw new CodeCollabV2ServiceError('stale', 'Blob file changed during read.');
        return bytes;
      } finally {
        await fd.close();
      }
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR')
        throw new CodeCollabV2ServiceError('stale', 'Blob file was removed or renamed.');
      if (isCodeCollabV2ServiceError(error)) throw error;
      throw mapNodeReadError(
        error,
        path.relative(handle.workspaceRoot, handle.source.absolutePath)
      );
    }
  }

  async openCurrentDiff(
    request: CodeCollabV2OpenCurrentDiffRequest
  ): Promise<CodeCollabV2OpenCurrentDiffResponse> {
    const route = await this.routeFileRoot(request);
    if (route)
      return route.service.openCurrentDiff({
        ...request,
        rootId: undefined,
        path: route.path ?? request.path,
      });
    const resolved = await this.resolveRequestPath(request.sessionId as SessionId, request.path);
    void this.ensureWorkspaceWatch(resolved).catch(() => undefined);
    const resolvedBase = await this.resolveWorkspaceDiffBase(resolved, request.scope);
    if (resolvedBase.kind === 'unavailable') {
      return {
        status: 'unavailable',
        path: resolved.workspacePath,
        reason: resolvedBase.reason,
        message: resolvedBase.message,
      };
    }
    const oldSnapshot = await this.resolveCurrentDiffBaseSnapshot(resolved, resolvedBase, {
      allowDiffStoreFallback: request.scope !== 'uncommitted',
    });
    if (oldSnapshot.status === 'unavailable') {
      return {
        status: 'unavailable',
        path: resolved.workspacePath,
        reason: 'base_unavailable',
        message:
          request.scope === 'uncommitted'
            ? 'No HEAD snapshot is available for this file.'
            : 'No Git base or local ACP diff evidence is available for this file.',
      };
    }

    const newSnapshot = await readCurrentDiffSnapshot(
      resolved,
      this.deps.maxRawTextBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.maxRawTextBytes
    );
    if (newSnapshot.status === 'unavailable') {
      return {
        status: 'unavailable',
        path: resolved.workspacePath,
        reason: 'transient_io',
        message: newSnapshot.message,
      };
    }
    const comparison = await compareCurrentDiffSnapshots(oldSnapshot, newSnapshot.snapshot);
    if (comparison === 'unavailable') {
      return {
        status: 'unavailable',
        path: resolved.workspacePath,
        reason: 'transient_io',
        message: 'Git file comparison could not be read.',
      };
    }
    if (comparison === 'unchanged') {
      return {
        status: 'unavailable',
        path: resolved.workspacePath,
        reason: 'not_changed',
        message:
          request.scope === 'uncommitted' || resolved.allChanges.scope === 'uncommitted'
            ? 'This file has no uncommitted changes.'
            : 'The file is unchanged from the current All Changes base.',
      };
    }

    const lineStats = await diffSnapshotLineStats(oldSnapshot.snapshot, newSnapshot.snapshot);
    return {
      status: 'ok',
      path: resolved.workspacePath,
      oldSnapshot: await this.encodeDiffSnapshot(oldSnapshot.snapshot, resolved.workspacePath),
      newSnapshot: await this.encodeDiffSnapshot(newSnapshot.snapshot, resolved.workspacePath),
      ...(lineStats === undefined ? {} : { add: lineStats[0], del: lineStats[1] }),
    };
  }

  // Batched All Changes diff: compute every changed file's current diff (disk vs base) in
  // one pass and return them in a single response. The file set + base come from the same
  // `computeAllChanges` source as the published list, so list and content stay consistent.
  // Files that would blow the per-file or total response budget come back `deferred` and the
  // client lazily fetches them via `open-current-diff`.
  async openAllChangesDiff(
    request: CodeCollabV2OpenAllChangesDiffRequest
  ): Promise<CodeCollabV2OpenAllChangesDiffResponse> {
    const route = await this.routeFileRoot(request);
    if (route) return route.service.openAllChangesDiff({ ...request, rootId: undefined });
    const root = await this.resolveRequestDirectoryPath(
      request.sessionId as SessionId,
      ROOT_DIRECTORY_REQUEST_PATH
    );
    void this.ensureWorkspaceWatch(root).catch(() => undefined);

    const resolvedBase = await this.resolveWorkspaceDiffBase(root, request.scope);
    if (resolvedBase.kind === 'unavailable') {
      return { status: 'unavailable', reason: resolvedBase.reason, message: resolvedBase.message };
    }

    const limits = this.deps.allChangesDiffLimits ?? CODE_COLLAB_V2_ALL_CHANGES_DIFF_LIMITS;
    const { allChanges, diffStoreSnapshots, diffStoreDeferredPaths } =
      await this.computeAllChangesForResolvedWorkspaceWithSource(root, {
        resolvedBase,
        includeDiffStoreSnapshots: true,
        preferredDiffStoreSnapshotPath: request.focusPath,
        diffStoreSnapshotCacheMaxRawBytes:
          this.deps.allChangesSnapshotCacheMaxRawBytes ??
          DEFAULT_DIFF_STORE_SNAPSHOT_CACHE_MAX_RAW_BYTES,
        diffStoreSnapshotPerFileMaxRawBytes: limits.perFileMaxRawBytes,
      });
    const base =
      resolvedBase.kind === 'git'
        ? resolvedBase.commit
        : resolvedBase.kind === 'project'
          ? 'HEAD'
          : 'diff-store';

    const maxRawTextBytes = this.deps.maxRawTextBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.maxRawTextBytes;
    const focusPath = request.focusPath;

    // focus first, then ascending changed-line count so the smallest files inline before the
    // budget runs out and the big ones fall through to deferred.
    const orderedPaths = Object.keys(allChanges).sort((a, b) => {
      if (a === focusPath) return b === focusPath ? 0 : -1;
      if (b === focusPath) return 1;
      return allChangesValueWeight(allChanges[a]) - allChangesValueWeight(allChanges[b]);
    });

    const entries: CodeCollabV2AllChangesDiffEntry[] = [];
    let truncated = false;
    let usedBudget = 0;
    let budgetExhausted = false;

    const batchedGitBase =
      resolvedBase.kind === 'git' && orderedPaths.length > 1
        ? await batchReadGitBaseBlobs({
            repository: root.workspaceRoot,
            base: resolvedBase.commit,
            paths: orderedPaths.slice(0, 64),
            maxRawBytes: maxRawTextBytes,
          })
        : null;

    for (const workspacePath of orderedPaths) {
      const stats = allChangesValueStats(allChanges[workspacePath]);
      if (budgetExhausted) {
        entries.push({ status: 'deferred', path: workspacePath, ...stats });
        truncated = true;
        continue;
      }
      const fileResolved: ResolvedPath = {
        ownerSessionId: root.ownerSessionId,
        projectRun: root.projectRun,
        workspaceRoot: root.workspaceRoot,
        workspacePath,
        absolutePath: path.resolve(root.workspaceRoot, workspacePath),
        allChanges: root.allChanges,
      };

      const cachedSnapshots = diffStoreSnapshots?.get(workspacePath);
      if (!cachedSnapshots && diffStoreDeferredPaths?.has(workspacePath)) {
        entries.push({ status: 'deferred', path: workspacePath, ...stats });
        truncated = true;
        continue;
      }
      const preloadedBase =
        resolvedBase.kind === 'git' ? batchedGitBase?.get(workspacePath) : undefined;
      const [oldSnapshot, newSnapshot] = cachedSnapshots
        ? ([
            { status: 'ready', snapshot: cachedSnapshots.oldSnapshot },
            { status: 'ready', snapshot: cachedSnapshots.newSnapshot },
          ] as const)
        : await Promise.all([
            preloadedBase !== undefined && resolvedBase.kind === 'git'
              ? batchedGitEntryToDiffSnapshot(
                  root.workspaceRoot,
                  resolvedBase.commit,
                  workspacePath,
                  preloadedBase,
                  maxRawTextBytes
                )
              : this.resolveCurrentDiffBaseSnapshot(fileResolved, resolvedBase, {
                  allowDiffStoreFallback: request.scope !== 'uncommitted',
                }),
            readCurrentDiffSnapshot(fileResolved, maxRawTextBytes),
          ]);
      if (oldSnapshot.status === 'unavailable' || newSnapshot.status === 'unavailable') {
        // Base/disk not readable right now — a single-file fetch can retry.
        entries.push({ status: 'deferred', path: workspacePath, ...stats });
        truncated = true;
        continue;
      }
      const comparison = await compareCurrentDiffSnapshots(oldSnapshot, newSnapshot.snapshot);
      if (comparison === 'unavailable') {
        entries.push({ status: 'deferred', path: workspacePath, ...stats });
        truncated = true;
        continue;
      }
      if (comparison === 'unchanged') {
        // Recheck the same pinned Git comparison, including metadata-only changes.
        entries.push({
          status: 'unavailable',
          path: workspacePath,
          reason: 'not_changed',
          ...stats,
        });
        continue;
      }
      // binary / too_large snapshots fall through here and encode to tiny placeholder
      // snapshots ({kind:'binary'|'too_large'}), inlined as `ok` exactly like open-current-diff.
      // Raw-size precheck avoids gzipping a big text file just to discard it below.
      const rawBytes =
        internalDiffSnapshotRawBytes(oldSnapshot.snapshot) +
        internalDiffSnapshotRawBytes(newSnapshot.snapshot);
      if (rawBytes > limits.perFileMaxRawBytes) {
        entries.push({ status: 'deferred', path: workspacePath, ...stats });
        truncated = true;
        continue;
      }
      const oldEncoded = await this.encodeDiffSnapshot(oldSnapshot.snapshot, workspacePath);
      const newEncoded = await this.encodeDiffSnapshot(newSnapshot.snapshot, workspacePath);
      const entryBytes =
        encodedDiffSnapshotWireBytes(oldEncoded) + encodedDiffSnapshotWireBytes(newEncoded);
      if (entryBytes > limits.perFileMaxCompressedBytes) {
        entries.push({ status: 'deferred', path: workspacePath, ...stats });
        truncated = true;
        continue;
      }
      if (usedBudget + entryBytes > limits.responseBudgetCompressedBytes) {
        entries.push({ status: 'deferred', path: workspacePath, ...stats });
        truncated = true;
        if (workspacePath !== focusPath) {
          budgetExhausted = true;
        }
        continue;
      }
      usedBudget += entryBytes;
      if (usedBudget >= limits.responseBudgetCompressedBytes) {
        budgetExhausted = true;
      }
      entries.push({
        status: 'ok',
        path: workspacePath,
        oldSnapshot: oldEncoded,
        newSnapshot: newEncoded,
        ...stats,
      });
    }

    return { status: 'ok', base, entries, truncated };
  }

  async openTurnDiff(
    request: CodeCollabV2OpenTurnDiffRequest
  ): Promise<CodeCollabV2OpenTurnDiffResponse> {
    const route = await this.routeFileRoot(request);
    if (route)
      return route.service.openTurnDiff({
        ...request,
        rootId: undefined,
        path: route.path ?? request.path,
      });
    const resolved = await this.resolveRequestPath(request.sessionId as SessionId, request.path);
    const maxRawTextBytes = this.deps.maxRawTextBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.maxRawTextBytes;
    const turnSnapshot = await this.deps.diffStore?.getTurnDiffSnapshot({
      ownerSessionId: resolved.ownerSessionId,
      turnId: request.turnId,
      path: this.fileKey(resolved.workspacePath),
      maxRawBytes: Math.min(Number.MAX_SAFE_INTEGER, maxRawTextBytes * 2),
    });
    if (!turnSnapshot || turnSnapshot.status !== 'ready') {
      return {
        status: 'unavailable',
        path: resolved.workspacePath,
        turnId: request.turnId,
        reason: 'turn_unavailable',
        message: 'No local ACP diff evidence is available for this turn and file.',
      };
    }

    const oldSnapshot: InternalDiffSnapshot =
      turnSnapshot.oldText === null
        ? { kind: 'missing' }
        : { kind: 'text', text: turnSnapshot.oldText };
    const newSnapshot: InternalDiffSnapshot =
      turnSnapshot.newText === null
        ? { kind: 'missing' }
        : { kind: 'text', text: turnSnapshot.newText };
    if (areDiffSnapshotsEqual(oldSnapshot, newSnapshot)) {
      return {
        status: 'unavailable',
        path: resolved.workspacePath,
        turnId: request.turnId,
        reason: 'not_changed',
        message: 'The stored turn diff has identical old and new snapshots.',
      };
    }

    const lineStats = await diffSnapshotLineStats(oldSnapshot, newSnapshot);
    return {
      status: 'ok',
      path: resolved.workspacePath,
      turnId: request.turnId,
      oldSnapshot: await this.encodeDiffSnapshot(oldSnapshot, resolved.workspacePath),
      newSnapshot: await this.encodeDiffSnapshot(newSnapshot, resolved.workspacePath),
      ...(lineStats === undefined ? {} : { add: lineStats[0], del: lineStats[1] }),
    };
  }

  private async resolveRequestPath(
    sessionId: SessionId,
    requestedPath: string,
    options?: CodeCollabV2WorkspaceResolveOptions
  ): Promise<ResolvedPath> {
    return await this.resolvePath(sessionId, requestedPath, { allowRoot: false, ...options });
  }

  private async resolveRequestDirectoryPath(
    sessionId: SessionId,
    requestedPath: string,
    options?: CodeCollabV2WorkspaceResolveOptions
  ): Promise<ResolvedPath> {
    return await this.resolvePath(sessionId, requestedPath, { allowRoot: true, ...options });
  }

  private async resolvePath(
    sessionId: SessionId,
    requestedPath: string,
    options: { readonly allowRoot: boolean } & CodeCollabV2WorkspaceResolveOptions
  ): Promise<ResolvedPath> {
    const resolvedWorkspace = await this.deps.resolveWorkspace(sessionId, {
      access: options.access ?? 'read',
      ...(options.requestedByUserId === undefined
        ? {}
        : { requestedByUserId: options.requestedByUserId }),
    });
    if (!resolvedWorkspace.ok) {
      throw new CodeCollabV2ServiceError(resolvedWorkspace.code, resolvedWorkspace.message, {
        retryable:
          resolvedWorkspace.code === 'transient_io' || resolvedWorkspace.code === 'machine_offline',
      });
    }
    const workspaceRoot = path.resolve(resolvedWorkspace.workspaceRoot);
    const workspacePath = normalizeWorkspacePath(
      resolveWorkspaceRelativeRequestPath(workspaceRoot, requestedPath),
      options
    );
    const requestedAbsolutePath = path.resolve(workspaceRoot, workspacePath);
    const absolutePath =
      (await resolveExistingPathWithoutConflicts(workspaceRoot, workspacePath, requestedPath)) ??
      requestedAbsolutePath;
    if (!resolveSessionFilePath([{ id: 'main', absolutePath: workspaceRoot }], absolutePath)) {
      throw new CodeCollabV2ServiceError('invalid_path', 'Path escapes workspace root.', {
        path: requestedPath,
      });
    }
    return {
      ownerSessionId: resolvedWorkspace.ownerSessionId,
      projectRun: resolvedWorkspace.projectRun,
      workspaceRoot,
      workspacePath,
      absolutePath,
      allChanges: resolvedWorkspace.allChanges ?? DEFAULT_ALL_CHANGES_POLICY,
    };
  }

  private async readSupportedTextFile(resolved: ResolvedPath): Promise<StableRead> {
    const read = await stableReadFile(
      resolved,
      this.deps.maxRawTextBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.maxRawTextBytes
    );
    if (hasBinaryNul(read.bytes)) {
      throw new CodeCollabV2ServiceError(
        'unsupported_binary',
        'Binary files are not supported yet.',
        {
          path: resolved.workspacePath,
        }
      );
    }
    try {
      decodeUtf8(read.bytes);
    } catch (error) {
      throw new CodeCollabV2ServiceError('decode_error', 'File is not valid UTF-8 text.', {
        path: resolved.workspacePath,
        cause: error,
      });
    }
    return read;
  }

  private async encodeTextPayload(
    bytes: Uint8Array,
    workspacePath: string
  ): Promise<CodeCollabV2EncodedTextPayload> {
    const plainTextBytes = this.deps.plainTextBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.plainTextBytes;
    if (bytes.byteLength <= plainTextBytes) {
      return {
        encoding: 'plain',
        text: decodeUtf8(bytes),
        rawBytes: bytes.byteLength,
      };
    }
    const compressed = await gzipAsync(bytes);
    const maxCompressedBytes =
      this.deps.maxCompressedBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.maxCompressedBytes;
    if (compressed.byteLength > maxCompressedBytes) {
      throw new CodeCollabV2ServiceError(
        'too_large',
        `Compressed text payload exceeds ${maxCompressedBytes} bytes.`,
        { path: workspacePath }
      );
    }
    return {
      encoding: 'gzip-base64',
      data: compressed.toString('base64'),
      rawBytes: bytes.byteLength,
      compressedBytes: compressed.byteLength,
    };
  }

  /**
   * Stable-read the current disk bytes for a save conflict check without applying the text
   * support gate. The digest is computed from the raw bytes so a conflict can still be reported
   * when the disk content is binary, invalid UTF-8, or too large to return as text.
   */
  private async readDiskStateForSave(resolved: ResolvedPath): Promise<
    | { readonly kind: 'missing' }
    | {
        readonly kind: 'present';
        readonly digest: CodeCollabV2FileDigest;
        readonly bytes: Uint8Array;
      }
    | { readonly kind: 'too_large'; readonly digest: CodeCollabV2FileDigest | undefined }
  > {
    const maxRawTextBytes = this.deps.maxRawTextBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.maxRawTextBytes;
    try {
      const read = await stableReadFile(resolved, maxRawTextBytes);
      return { kind: 'present', digest: digestBytes(read.bytes), bytes: read.bytes };
    } catch (error) {
      if (
        isNotFoundError(error) ||
        (isCodeCollabV2ServiceError(error) && error.code === 'file_not_found')
      ) {
        return { kind: 'missing' };
      }
      if (isCodeCollabV2ServiceError(error) && error.code === 'too_large') {
        const digest = await streamFileDigest(resolved).catch(() => undefined);
        return { kind: 'too_large', digest };
      }
      throw error;
    }
  }

  private async tryEncodeConflictDiskText(
    bytes: Uint8Array,
    workspacePath: string
  ): Promise<CodeCollabV2EncodedTextPayload | undefined> {
    if (hasBinaryNul(bytes)) {
      return undefined;
    }
    try {
      decodeUtf8(bytes);
    } catch {
      return undefined;
    }
    try {
      return await this.encodeTextPayload(bytes, workspacePath);
    } catch (error) {
      if (isCodeCollabV2ServiceError(error) && error.code === 'too_large') {
        return undefined;
      }
      throw error;
    }
  }

  private async decodeSubmittedText(
    payload: CodeCollabV2EncodedTextPayload,
    workspacePath: string,
    format?: CodeCollabV2TextFormat
  ): Promise<Uint8Array> {
    let bytes: Uint8Array;
    if (payload.encoding === 'plain') {
      bytes = Buffer.from(payload.text, 'utf8');
      const plainTextBytes = this.deps.plainTextBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.plainTextBytes;
      if (bytes.byteLength > plainTextBytes) {
        throw new CodeCollabV2ServiceError(
          'decode_error',
          'Plain text payload exceeds the plain text byte limit.',
          {
            path: workspacePath,
          }
        );
      }
    } else {
      const compressed = Buffer.from(payload.data, 'base64');
      if (compressed.byteLength !== payload.compressedBytes) {
        throw new CodeCollabV2ServiceError('decode_error', 'Compressed byte length mismatch.', {
          path: workspacePath,
        });
      }
      const maxCompressedBytes =
        this.deps.maxCompressedBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.maxCompressedBytes;
      if (compressed.byteLength > maxCompressedBytes) {
        throw new CodeCollabV2ServiceError(
          'too_large',
          `Compressed text payload exceeds ${maxCompressedBytes} bytes.`,
          {
            path: workspacePath,
          }
        );
      }
      try {
        bytes = await gunzipAsync(compressed);
      } catch (error) {
        throw new CodeCollabV2ServiceError('decode_error', 'Unable to decode compressed text.', {
          path: workspacePath,
          cause: error,
        });
      }
    }
    if (bytes.byteLength !== payload.rawBytes) {
      throw new CodeCollabV2ServiceError('decode_error', 'Raw byte length mismatch.', {
        path: workspacePath,
      });
    }
    const maxRawTextBytes = this.deps.maxRawTextBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.maxRawTextBytes;
    if (bytes.byteLength > maxRawTextBytes) {
      throw new CodeCollabV2ServiceError('too_large', `Text exceeds ${maxRawTextBytes} bytes.`, {
        path: workspacePath,
      });
    }
    if (hasBinaryNul(bytes)) {
      throw new CodeCollabV2ServiceError(
        'unsupported_binary',
        'Binary text payloads are not supported.',
        {
          path: workspacePath,
        }
      );
    }
    let text = decodeUtf8(bytes);
    if (format?.eol === 'lf' || format?.eol === 'crlf') {
      text = normalizeTextEol(text, format.eol);
    }
    if (format?.bom === true && !text.startsWith('\uFEFF')) {
      text = `\uFEFF${text}`;
    }
    return Buffer.from(text, 'utf8');
  }

  private getOwnerState(ownerSessionId: SessionId): OwnerSharedState {
    const existing = this.stateByOwnerSessionId.get(ownerSessionId);
    if (existing) {
      return existing;
    }
    const next: OwnerSharedState = { fileTree: {}, allChanges: {}, expandedDirectories: [] };
    this.stateByOwnerSessionId.set(ownerSessionId, next);
    return next;
  }

  private async scanAndPublishDirectory(
    resolved: ResolvedPath,
    signal: AbortSignal
  ): Promise<number> {
    const startedAtMs = Date.now();
    await waitForCodeCollabTask(this.ensureWorkspaceWatch(resolved), signal);
    signal.throwIfAborted();
    const state = this.getOwnerState(resolved.ownerSessionId);
    const fileTreeIndex = buildFileTreePathIndex(state.fileTree);
    if (resolved.workspacePath.length === 0) {
      const workerResult = await this.computeAndPublishFullSharedStateInWorker(
        resolved,
        state,
        fileTreeIndex,
        { persistAllChangesDiffStats: true, signal }
      );
      if (workerResult) {
        this.logger.info(
          `[code-collab] file-index init-directory completed ownerSessionId=${
            resolved.ownerSessionId
          } path=${ROOT_DIRECTORY_REQUEST_PATH} entries=${workerResult.entries} durationMs=${
            Date.now() - startedAtMs
          } scanMs=${workerResult.scanMs} allChangesMs=${workerResult.allChangesMs} buildMs=${
            workerResult.buildMs
          } workerMs=${workerResult.workerMs} source=${workerResult.allChangesSource} changedPaths=${
            workerResult.changedPaths
          } paths=${workerResult.pathCount} omittedPaths=${workerResult.omittedPaths}`
        );
        return workerResult.entries;
      }
    }
    const scanStartedAtMs = Date.now();
    const publishedEntries = await this.scanDirectoryIntoState(state, resolved, {
      recursive: true,
      signal,
      replaceFileTree: resolved.workspacePath.length === 0,
      fileTreeIndex,
    });
    const scanMs = Date.now() - scanStartedAtMs;
    await this.computeAllChangesAndPublish(resolved, state, {
      fileTreeIndex,
      persistAllChangesDiffStats: resolved.workspacePath.length === 0,
      signal,
    });
    this.logger.info(
      `[code-collab] file-index init-directory completed ownerSessionId=${
        resolved.ownerSessionId
      } path=${resolved.workspacePath || ROOT_DIRECTORY_REQUEST_PATH} entries=${publishedEntries} durationMs=${
        Date.now() - startedAtMs
      } scanMs=${scanMs}`
    );
    return publishedEntries;
  }

  private async computeAndPublishFullSharedStateInWorker(
    resolved: AllChangesWorkspaceTarget,
    state: OwnerSharedState,
    fileTreeIndex: FileTreePathIndex,
    options: SharedStatePublishOptions = {}
  ): Promise<FullSharedStateWorkerPublishResult | null> {
    const startedAtMs = Date.now();
    const baseInput = {
      kind: 'full-state',
      projectMembers: resolved.projectRun
        ? Object.values(resolved.projectRun.members).filter(
            (candidate) => candidate.access !== 'additional' && candidate.access !== 'link'
          )
        : undefined,
      workspaceRoot: resolved.workspaceRoot,
      maxRawTextBytes: this.deps.maxRawTextBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.maxRawTextBytes,
      entryBudget: this.deps.maxFileTreeEntries ?? DEFAULT_FILE_TREE_SCAN_ENTRY_BUDGET,
      priorityDirectories: [...state.expandedDirectories],
      allChanges: resolved.allChanges,
    } as const;
    let workerMs = 0;
    const runFullStateWorker = async (
      input: Parameters<typeof computeFullFileIndexStateInWorker>[0]
    ) => {
      const workerStartedAtMs = Date.now();
      const result = await computeFullFileIndexStateInWorker(input, options.signal);
      workerMs += Date.now() - workerStartedAtMs;
      return result;
    };
    let result = await runFullStateWorker(baseInput);
    let knownNotGitWorktree = false;
    if (result?.status === 'needs-provided-all-changes') {
      knownNotGitWorktree = result.reason === 'not-git';
      const allChangesStartedAtMs = Date.now();
      const { allChanges } = await this.computeAllChangesFromDiffStore(resolved, {
        signal: options.signal,
      });
      const allChangesMs = Date.now() - allChangesStartedAtMs;
      result = await runFullStateWorker({
        ...baseInput,
        providedAllChanges: {
          source: 'diff-store',
          state: allChanges,
          computeMs: allChangesMs,
          knownNotGitWorktree,
        },
      });
    }
    if (!result || result.status !== 'ok') {
      return null;
    }

    options.signal?.throwIfAborted();
    replaceFileTreeEntries(state.fileTree, new Map(result.fileTreeEntries), fileTreeIndex);
    state.allChanges = result.allChanges;
    state.memberDiffStats = summarizeMemberChanges(state.allChanges, resolved.projectRun);
    if (options.publish !== false) {
      await this.publishPreparedOwnerFileIndex(
        resolved.ownerSessionId,
        result.fileIndex,
        {
          allChangesDiffStats: summarizeAllChanges(state.allChanges),
          memberDiffStats: state.memberDiffStats,
        },
        {
          ...options,
          ...(knownNotGitWorktree && !resolved.projectRun
            ? { knownDiffBaseVersion: 'non-git' }
            : {}),
        },
        {
          startedAtMs,
          cloneMs: 0,
          buildMs: 0,
          workerMs,
        }
      );
    }
    return {
      entries: result.fileTreeEntries.length,
      scanMs: result.scanMs,
      allChangesMs: result.allChangesMs,
      allChangesSource: result.allChangesSource,
      buildMs: result.buildMs,
      workerMs,
      changedPaths: result.changedPaths,
      pathCount: result.pathCount,
      omittedPaths: result.omittedPaths,
    };
  }

  private async scanDirectoryIntoState(
    state: OwnerSharedState,
    resolved: ResolvedPath,
    options: {
      readonly signal?: AbortSignal;
      readonly recursive?: boolean;
      readonly replaceFileTree?: boolean;
      readonly fileTreeIndex?: FileTreePathIndex;
      readonly skipGitScan?: boolean;
    } = {}
  ): Promise<number> {
    const scanInput = {
      directoryAbsolutePath: resolved.absolutePath,
      directoryWorkspacePath: resolved.workspacePath,
      maxRawTextBytes: this.deps.maxRawTextBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.maxRawTextBytes,
      entryBudget: this.deps.maxFileTreeEntries ?? DEFAULT_FILE_TREE_SCAN_ENTRY_BUDGET,
      recursive: options.recursive === true && !(resolved.projectRun && !resolved.workspacePath),
      skipGitScan: options.skipGitScan === true,
      signal: options.signal,
    };
    const entries =
      (await scanDirectoryEntriesInWorker(scanInput, options.signal)) ??
      (await scanDirectoryEntries(scanInput));
    options.signal?.throwIfAborted();
    if (resolved.projectRun && options.recursive) {
      for (const member of Object.values(resolved.projectRun.members).filter(
        (candidate) => candidate.access !== 'additional' && candidate.access !== 'link'
      )) {
        if (resolved.workspacePath && !member.path.startsWith(`${resolved.workspacePath}/`))
          continue;
        const memberInput = {
          ...scanInput,
          directoryAbsolutePath: await resolveProjectGitDirectory(
            resolved.workspaceRoot,
            member.path
          ),
          directoryWorkspacePath: member.path,
          entryBudget: Math.max(0, scanInput.entryBudget - entries.size),
          recursive: true,
        };
        const memberEntries =
          (await scanDirectoryEntriesInWorker(memberInput, options.signal)) ??
          (await scanDirectoryEntries(memberInput));
        options.signal?.throwIfAborted();
        for (const entry of memberEntries) entries.set(...entry);
      }
    }
    if (options.replaceFileTree === true) {
      replaceFileTreeEntries(state.fileTree, entries, options.fileTreeIndex);
      return entries.size;
    }
    if (options.recursive === true) {
      replaceDirectoryTreeEntries(
        state.fileTree,
        resolved.workspacePath,
        entries,
        options.fileTreeIndex
      );
      return entries.size;
    }
    replaceImmediateDirectoryEntries(
      state.fileTree,
      resolved.workspacePath,
      entries,
      options.fileTreeIndex
    );
    for (const [workspacePath, value] of entries) {
      setFileTreePathValue(state.fileTree, workspacePath, value, options.fileTreeIndex);
    }
    return entries.size;
  }

  private async computeAllChangesAndPublish(
    resolved: AllChangesWorkspaceTarget,
    state: OwnerSharedState,
    options: SharedStatePublishOptions & { readonly fileTreeIndex?: FileTreePathIndex } = {}
  ): Promise<void> {
    const allChanges = await this.computeAllChangesForResolvedWorkspaceWithSource(resolved, {
      signal: options.signal,
    });
    options.signal?.throwIfAborted();
    state.allChanges = allChanges.allChanges;
    state.memberDiffStats = summarizeMemberChanges(state.allChanges, resolved.projectRun);
    await this.ensureAllChangesFileTreeEntries(
      resolved,
      state,
      options.fileTreeIndex,
      options.signal
    );
    if (options.publish !== false) {
      await this.publishOwnerState(resolved.ownerSessionId, state, {
        ...options,
        ...(allChanges.knownNotGitWorktree && !resolved.projectRun
          ? { knownDiffBaseVersion: 'non-git' }
          : {}),
      });
    }
  }

  private async computeAllChangesForResolvedWorkspaceWithSource(
    resolved: AllChangesWorkspaceTarget,
    options: {
      readonly resolvedBase?: ResolvedWorkspaceDiffBase;
      readonly signal?: AbortSignal;
      readonly includeDiffStoreSnapshots?: boolean;
      readonly preferredDiffStoreSnapshotPath?: string;
      readonly diffStoreSnapshotCacheMaxRawBytes?: number;
      readonly diffStoreSnapshotPerFileMaxRawBytes?: number;
    } = {}
  ): Promise<AllChangesComputation> {
    if (options.resolvedBase === undefined && resolved.projectRun) {
      return {
        ...(await computeProjectAllChangesSnapshot(
          resolved.workspaceRoot,
          Object.values(resolved.projectRun.members).filter(
            (candidate) => candidate.access !== 'additional' && candidate.access !== 'link'
          )
        )),
        source: 'git',
      };
    }
    const resolvedBase =
      options.resolvedBase ??
      (await this.resolveWorkspaceDiffBase(resolved, undefined, options.signal));
    if (resolvedBase.kind === 'project') {
      const allChanges: CodeCollabV2AllChangesState = {};
      for (const [memberPath, diffBase] of Object.entries(resolvedBase.memberBases)) {
        const directory = await resolveProjectGitDirectory(resolved.workspaceRoot, memberPath);
        const state = await computeAllChanges(directory, { diffBase, signal: options.signal });
        for (const [file, change] of Object.entries(state)) {
          allChanges[`${memberPath}/${file}`] = change;
        }
      }
      return { allChanges, source: 'git', gitMemberBases: resolvedBase.memberBases };
    }
    if (resolvedBase.kind === 'git') {
      return {
        allChanges: await computeAllChanges(resolved.workspaceRoot, {
          diffBase: resolvedBase.commit,
          signal: options.signal,
        }),
        source: 'git',
        gitBase: resolvedBase.commit,
      };
    }
    const result = await this.computeAllChangesFromDiffStore(resolved, options);
    return {
      ...result,
      source: 'diff-store',
      knownNotGitWorktree:
        resolvedBase.kind === 'diff-store' && resolvedBase.reason === 'not_a_git_worktree',
    };
  }

  private async ensureAllChangesFileTreeEntries(
    resolved: Pick<ResolvedPath, 'projectRun' | 'workspaceRoot'>,
    state: OwnerSharedState,
    fileTreeIndex?: FileTreePathIndex,
    signal?: AbortSignal
  ): Promise<void> {
    const missingWorkspacePaths = Object.keys(state.allChanges).filter(
      (workspacePath) => state.fileTree[workspacePath] === undefined
    );
    if (missingWorkspacePaths.length === 0) {
      return;
    }

    await mapWithConcurrency(
      missingWorkspacePaths,
      DEFAULT_CODE_COLLAB_BACKGROUND_CONCURRENCY,
      async (workspacePath) => {
        signal?.throwIfAborted();
        const absolutePath = path.resolve(resolved.workspaceRoot, workspacePath);
        const value = await classifyPathForFileTree(absolutePath).catch((error: unknown) => {
          const code = errorCode(error);
          if (isNotFoundError(error) || code === 'ENOENT' || code === 'ENOTDIR') {
            return undefined;
          }
          return { kind: 'skipped', reason: 'transient_io' } satisfies CodeCollabV2FileTreeValue;
        });
        signal?.throwIfAborted();
        if (value === undefined) {
          return;
        }
        setFileTreePathValue(state.fileTree, workspacePath, value, fileTreeIndex);
        if (!isLazyDirectoryValue(value)) {
          deleteDescendantFileTreeEntries(state.fileTree, workspacePath, fileTreeIndex);
        }
      }
    );
  }

  private async computeAllChangesFromDiffStore(
    resolved: Pick<ResolvedPath, 'projectRun' | 'ownerSessionId' | 'workspaceRoot'>,
    options: {
      readonly signal?: AbortSignal;
      readonly includeDiffStoreSnapshots?: boolean;
      readonly preferredDiffStoreSnapshotPath?: string;
      readonly diffStoreSnapshotCacheMaxRawBytes?: number;
      readonly diffStoreSnapshotPerFileMaxRawBytes?: number;
    } = {}
  ): Promise<{
    readonly allChanges: CodeCollabV2AllChangesState;
    readonly diffStoreSnapshots?: ReadonlyMap<string, DiffStoreAllChangesSnapshotPair>;
    readonly diffStoreDeferredPaths?: ReadonlySet<string>;
  }> {
    const store = this.deps.diffStore;
    if (!store) {
      return { allChanges: {} };
    }
    const changes: CodeCollabV2AllChangesState = {};
    const includeSnapshots = options.includeDiffStoreSnapshots ?? false;
    const diffStoreSnapshots = new Map<string, DiffStoreAllChangesSnapshotPair>();
    const diffStoreDeferredPaths = new Set<string>();
    const snapshotCacheMaxRawBytes = Math.max(
      0,
      options.diffStoreSnapshotCacheMaxRawBytes ?? DEFAULT_DIFF_STORE_SNAPSHOT_CACHE_MAX_RAW_BYTES
    );
    const snapshotPerFileMaxRawBytes =
      options.diffStoreSnapshotPerFileMaxRawBytes ?? Number.POSITIVE_INFINITY;
    const snapshotReadMaxRawBytes = Math.max(
      0,
      Math.min(
        this.deps.maxRawTextBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.maxRawTextBytes,
        snapshotPerFileMaxRawBytes
      )
    );
    let cachedSnapshotRawBytes = 0;
    const changedPaths = this.relativeStorePaths(
      await waitForCodeCollabTask(
        store.listChangedPaths({ ownerSessionId: resolved.ownerSessionId }),
        options.signal
      )
    );
    const processPath = async (workspacePath: string): Promise<void> => {
      options.signal?.throwIfAborted();
      const oldSnapshot = await store.getEarliestOldSnapshot({
        ownerSessionId: resolved.ownerSessionId,
        path: this.fileKey(workspacePath),
        maxRawBytes: snapshotReadMaxRawBytes,
      });
      options.signal?.throwIfAborted();
      if (oldSnapshot.status === 'too_large') {
        changes[workspacePath] = true;
        if (includeSnapshots) diffStoreDeferredPaths.add(workspacePath);
        return;
      }
      if (oldSnapshot.status === 'unavailable') return;
      const current = await readCurrentDiffSnapshot(
        {
          workspaceRoot: resolved.workspaceRoot,
          workspacePath,
          absolutePath: path.resolve(resolved.workspaceRoot, workspacePath),
        },
        snapshotReadMaxRawBytes
      );
      options.signal?.throwIfAborted();
      if (current.status === 'unavailable') return;
      const oldValue: InternalDiffSnapshot =
        oldSnapshot.text === null ? { kind: 'missing' } : { kind: 'text', text: oldSnapshot.text };
      if (areDiffSnapshotsEqual(oldValue, current.snapshot)) return;
      const lineStats = await diffSnapshotLineStats(oldValue, current.snapshot);
      changes[workspacePath] =
        lineStats === undefined
          ? current.snapshot.kind === 'missing'
            ? { del: true }
            : true
          : current.snapshot.kind === 'missing'
            ? { diff: [lineStats[0], lineStats[1]], del: true }
            : { diff: lineStats };
      if (!includeSnapshots) return;

      const rawBytes =
        internalDiffSnapshotRawBytes(oldValue) + internalDiffSnapshotRawBytes(current.snapshot);
      if (
        rawBytes > snapshotPerFileMaxRawBytes ||
        rawBytes > snapshotCacheMaxRawBytes - cachedSnapshotRawBytes
      ) {
        diffStoreDeferredPaths.add(workspacePath);
        return;
      }
      // No await between budget check and mutation: concurrent tasks cannot
      // oversubscribe this per-request raw-text budget on the JS event loop.
      cachedSnapshotRawBytes += rawBytes;
      diffStoreSnapshots.set(workspacePath, {
        oldSnapshot: oldValue,
        newSnapshot: current.snapshot,
      });
    };

    const preferredPath = options.preferredDiffStoreSnapshotPath;
    const hasPreferredPath = preferredPath !== undefined && changedPaths.includes(preferredPath);
    if (hasPreferredPath) await processPath(preferredPath);
    await mapWithConcurrency(
      hasPreferredPath
        ? changedPaths.filter((workspacePath) => workspacePath !== preferredPath)
        : changedPaths,
      DEFAULT_CODE_COLLAB_BACKGROUND_CONCURRENCY,
      processPath
    );
    return {
      allChanges: changes,
      ...(includeSnapshots ? { diffStoreSnapshots, diffStoreDeferredPaths } : {}),
    };
  }

  private async ensureWorkspaceWatch(
    resolved: Pick<ResolvedPath, 'projectRun' | 'ownerSessionId' | 'workspaceRoot'>
  ): Promise<void> {
    if (this.deps.readOnly) return;
    if (!this.deps.publishFileIndex || !this.deps.workspaceWatchCoordinator) {
      return;
    }
    const workspaceRoot = path.resolve(resolved.workspaceRoot);
    const existing = this.watchByOwnerSessionId.get(resolved.ownerSessionId);
    if (existing?.workspaceRoot === workspaceRoot) {
      this.armWorkspaceWatchIdleTimer(existing);
      return;
    }
    this.releaseWorkspaceWatch(resolved.ownerSessionId);

    const state: OwnerWorkspaceWatchState = {
      ownerSessionId: resolved.ownerSessionId,
      workspaceRoot,
      subscription: null,
      refreshTimer: null,
      idleTimer: null,
      pendingDirtyPaths: new Set(),
    };
    this.watchByOwnerSessionId.set(resolved.ownerSessionId, state);
    this.armWorkspaceWatchIdleTimer(state);
    const subscription = await this.deps.workspaceWatchCoordinator.subscribe({
      workspaceId: this.deps.workspaceId ?? 'code-collab',
      ownerSessionId: this.deps.rootId
        ? `${resolved.ownerSessionId}:root:${this.deps.rootId}`
        : resolved.ownerSessionId,
      workspaceRoot,
      onDirty: (reason, dirtyPath) =>
        this.scheduleWatchedWorkspaceRefresh(
          resolved.ownerSessionId,
          reason === 'event' ? dirtyPath : undefined
        ),
    });
    if (this.watchByOwnerSessionId.get(resolved.ownerSessionId) !== state) {
      subscription?.release();
      return;
    }
    state.subscription = subscription;
  }

  private scheduleWatchedWorkspaceRefresh(ownerSessionId: SessionId, dirtyPath?: string): void {
    const state = this.watchByOwnerSessionId.get(ownerSessionId);
    if (!state) {
      return;
    }
    if (
      dirtyPath === undefined ||
      state.pendingDirtyPaths === null ||
      state.pendingDirtyPaths.size >= MAX_GIT_IGNORE_CHECKED_DIRTY_PATHS
    ) {
      state.pendingDirtyPaths = null;
    } else {
      state.pendingDirtyPaths.add(dirtyPath);
    }
    if (state.refreshTimer) {
      this.deps.workspaceWatchCoordinator?.recordCoalescedRefresh?.();
      clearTimeout(state.refreshTimer);
    }
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = null;
      const dirtyPaths = state.pendingDirtyPaths;
      state.pendingDirtyPaths = new Set();
      void this.refreshWatchedWorkspace(ownerSessionId, state.workspaceRoot, dirtyPaths).catch(
        () => undefined
      );
    }, 150);
  }

  private async refreshWatchedWorkspace(
    ownerSessionId: SessionId,
    watchRoot: string,
    dirtyPaths: ReadonlySet<string> | null
  ): Promise<void> {
    // Writes that land only in `.gitignore`d paths (build output, caches) cannot
    // change the Git-based index, so they must not keep waking full rescans.
    if (dirtyPaths !== null && dirtyPaths.size > 0) {
      const ignored = await listGitIgnoredPaths(watchRoot, [...dirtyPaths]);
      if (ignored !== null && [...dirtyPaths].every((dirtyPath) => ignored.has(dirtyPath))) {
        return;
      }
    }
    this.searchCache.invalidateRoot(watchRoot);
    const resolved = await this.resolveRequestDirectoryPath(
      ownerSessionId,
      ROOT_DIRECTORY_REQUEST_PATH
    );
    await this.enqueueSharedStateRefresh(resolved.ownerSessionId, {
      kind: 'full',
      resolved,
      forcePublish: false,
      persistAllChangesDiffStats: false,
      publish: true,
    });
  }

  private armWorkspaceWatchIdleTimer(state: OwnerWorkspaceWatchState): void {
    const timeoutMs = this.deps.watchIdleTimeoutMs ?? DEFAULT_CODE_COLLAB_WATCH_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return;
    }
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
    }
    state.idleTimer = setTimeout(() => {
      this.releaseWorkspaceWatch(state.ownerSessionId);
    }, timeoutMs);
    state.idleTimer.unref?.();
  }

  private releaseWorkspaceWatch(ownerSessionId: SessionId): void {
    const state = this.watchByOwnerSessionId.get(ownerSessionId);
    if (!state) {
      return;
    }
    state.subscription?.release();
    state.subscription = null;
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = null;
    }
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
    this.watchByOwnerSessionId.delete(ownerSessionId);
  }

  private async reconcilePathState(resolved: ResolvedPath): Promise<void> {
    if (this.deps.readOnly) return;
    await this.runTask(resolved.ownerSessionId, (signal) =>
      this.reconcilePathStateNow(resolved, signal)
    );
  }

  private async reconcilePathStateNow(resolved: ResolvedPath, signal: AbortSignal): Promise<void> {
    const state = this.getOwnerState(resolved.ownerSessionId);
    const fileTreeIndex = buildFileTreePathIndex(state.fileTree);
    const nextFileTreeValue = await classifyPathForFileTree(resolved.absolutePath).catch(
      (error: unknown) => {
        signal.throwIfAborted();
        if (isNotFoundError(error) || errorCode(error) === 'ENOENT') {
          deleteFileTreePathAndDescendants(state.fileTree, resolved.workspacePath, fileTreeIndex);
          return undefined;
        }
        return { kind: 'skipped', reason: 'transient_io' } satisfies CodeCollabV2FileTreeValue;
      }
    );
    signal.throwIfAborted();
    if (nextFileTreeValue === undefined) {
      deleteFileTreePathAndDescendants(state.fileTree, resolved.workspacePath, fileTreeIndex);
    } else {
      setFileTreePathValue(
        state.fileTree,
        resolved.workspacePath,
        nextFileTreeValue,
        fileTreeIndex
      );
      if (!isLazyDirectoryValue(nextFileTreeValue)) {
        deleteDescendantFileTreeEntries(state.fileTree, resolved.workspacePath, fileTreeIndex);
      }
    }
    await this.computeAllChangesAndPublish(resolved, state, { fileTreeIndex, signal });
  }

  private async resolveWorkspaceDiffBase(
    target: AllChangesWorkspaceTarget,
    requestScope?: CodeCollabAllChangesScope,
    signal?: AbortSignal
  ): Promise<ResolvedWorkspaceDiffBase> {
    if (requestScope === 'uncommitted') {
      const resolved = await resolveGitDiffBase(
        target.workspaceRoot,
        { scope: 'uncommitted' },
        signal
      );
      if (resolved.ok) return { kind: 'git', commit: resolved.commit };
      return {
        kind: 'unavailable',
        reason: resolved.reason,
        message:
          resolved.reason === 'not_a_git_worktree'
            ? 'Uncommitted diffs require a Git worktree.'
            : 'The worktree has no commits yet, so there is no HEAD to compare against.',
      };
    }
    if (target.projectRun) {
      const memberBases: Record<string, string> = {};
      for (const member of Object.values(target.projectRun.members).filter(
        (candidate) => candidate.access !== 'additional' && candidate.access !== 'link'
      )) {
        const directory = await resolveProjectGitDirectory(target.workspaceRoot, member.path);
        const resolved = await resolveGitDiffBase(
          directory,
          { scope: 'branch', baseBranch: member.base },
          signal
        );
        memberBases[member.path] = resolved.ok ? resolved.commit : 'HEAD';
      }
      return { kind: 'project', memberBases };
    }
    const resolved = await resolveGitDiffBase(target.workspaceRoot, target.allChanges, signal);
    return resolved.ok
      ? { kind: 'git', commit: resolved.commit }
      : { kind: 'diff-store', reason: resolved.reason };
  }

  private async resolveCurrentDiffBaseSnapshot(
    resolved: ResolvedPath,
    resolvedBase: Exclude<ResolvedWorkspaceDiffBase, { readonly kind: 'unavailable' }>,
    options: { readonly allowDiffStoreFallback?: boolean } = {}
  ): Promise<
    | {
        readonly status: 'ready';
        readonly snapshot: InternalDiffSnapshot;
        readonly gitComparison?: GitDiffComparison;
      }
    | { readonly status: 'unavailable' }
  > {
    const maxRawTextBytes = this.deps.maxRawTextBytes ?? CODE_COLLAB_V2_TEXT_LIMITS.maxRawTextBytes;
    if (resolvedBase.kind === 'project' && resolved.projectRun) {
      const entries = Object.entries(resolved.projectRun.members);
      const memberFile = resolveSessionFilePath(
        entries.map(([id, member]) => ({
          id,
          absolutePath: path.join(resolved.workspaceRoot, member.path),
        })),
        resolved.absolutePath
      );
      const member =
        memberFile &&
        resolved.projectRun.members[memberFile.rootId as keyof typeof resolved.projectRun.members];
      if (memberFile && member) {
        const cwd = await resolveProjectGitDirectory(resolved.workspaceRoot, member.path);
        const base = resolvedBase.memberBases[member.path] ?? 'HEAD';
        return readGitBaseDiffSnapshot(cwd, base, memberFile.relativePath, maxRawTextBytes);
      }
    }
    if (resolvedBase.kind === 'git') {
      const gitSnapshot = await readGitBaseDiffSnapshot(
        resolved.workspaceRoot,
        resolvedBase.commit,
        resolved.workspacePath,
        maxRawTextBytes
      );
      if (gitSnapshot.status === 'ready') {
        return gitSnapshot;
      }
    }

    if (options.allowDiffStoreFallback === false) {
      return { status: 'unavailable' };
    }
    const storeSnapshot = await this.deps.diffStore?.getEarliestOldSnapshot({
      ownerSessionId: resolved.ownerSessionId,
      path: this.fileKey(resolved.workspacePath),
      maxRawBytes: maxRawTextBytes,
    });
    if (!storeSnapshot || storeSnapshot.status === 'unavailable') {
      return { status: 'unavailable' };
    }
    if (storeSnapshot.status === 'too_large') {
      return { status: 'ready', snapshot: { kind: 'too_large' } };
    }
    return {
      status: 'ready',
      snapshot:
        storeSnapshot.text === null
          ? { kind: 'missing' }
          : { kind: 'text', text: storeSnapshot.text },
    };
  }

  private async encodeDiffSnapshot(
    snapshot: InternalDiffSnapshot,
    workspacePath: string
  ): Promise<CodeCollabV2DiffSnapshot> {
    switch (snapshot.kind) {
      case 'text': {
        const bytes = Buffer.from(snapshot.text, 'utf8');
        return {
          kind: 'text',
          text: await this.encodeTextPayload(bytes, workspacePath),
          format: detectTextFormat(bytes),
        };
      }
      case 'missing':
        return { kind: 'missing' };
      case 'binary':
        return { kind: 'binary' };
      case 'too_large':
        return { kind: 'too_large' };
    }
    const exhaustive: never = snapshot;
    throw new Error(`Unsupported Code Collab v2 diff snapshot: ${String(exhaustive)}`);
  }

  private async publishOwnerState(
    ownerSessionId: SessionId,
    state: OwnerSharedState,
    options: SharedStatePublishOptions = {}
  ): Promise<void> {
    await this.enqueueOwnerPublication(
      ownerSessionId,
      async (signal) =>
        await this.publishOwnerStateNow(ownerSessionId, state, { ...options, signal }),
      options.signal
    );
  }

  private async publishOwnerStateNow(
    ownerSessionId: SessionId,
    state: OwnerSharedState,
    options: SharedStatePublishOptions
  ): Promise<void> {
    const startedAtMs = Date.now();
    if (!this.deps.publishFileIndex || this.disposed) {
      return;
    }
    const cloneStartedAtMs = Date.now();
    const fileTree = cloneFileTreeState(state.fileTree);
    const allChanges = cloneAllChangesState(state.allChanges);
    const cloneMs = Date.now() - cloneStartedAtMs;
    const buildStartedAtMs = Date.now();
    const { fileIndex, omittedPaths, estimatedBytes } = buildBoundedCodeCollabFileIndexState(
      fileTree,
      allChanges,
      { priorityDirectories: state.expandedDirectories }
    );
    const buildMs = Date.now() - buildStartedAtMs;
    if (omittedPaths > 0) {
      this.logger.debug(
        `[code-collab] file-index budget omitted ownerSessionId=${ownerSessionId} omittedPaths=${omittedPaths} paths=${
          Object.keys(fileIndex).length
        } estimatedBytes=${estimatedBytes}`
      );
    }
    await this.publishPreparedOwnerFileIndexNow(
      ownerSessionId,
      fileIndex,
      {
        allChangesDiffStats: summarizeAllChanges(allChanges),
        memberDiffStats: state.memberDiffStats,
      },
      options,
      {
        startedAtMs,
        cloneMs,
        buildMs,
      }
    );
  }

  private async publishPreparedOwnerFileIndex(
    ownerSessionId: SessionId,
    fileIndex: CodeCollabV2FileIndexState,
    stats: Pick<CodeCollabV2FileIndexPublication, 'allChangesDiffStats' | 'memberDiffStats'>,
    options: SharedStatePublishOptions = {},
    metrics: {
      readonly startedAtMs?: number;
      readonly cloneMs?: number;
      readonly buildMs?: number;
      readonly workerMs?: number;
    } = {}
  ): Promise<void> {
    await this.enqueueOwnerPublication(
      ownerSessionId,
      async (signal) => {
        if (this.disposed) {
          return;
        }
        await this.publishPreparedOwnerFileIndexNow(
          ownerSessionId,
          fileIndex,
          stats,
          { ...options, signal },
          metrics
        );
      },
      options.signal
    );
  }

  private async diffPublicationBaseVersion(
    ownerSessionId: SessionId,
    signal?: AbortSignal
  ): Promise<string> {
    const workspace = await this.deps.resolveWorkspace(ownerSessionId);
    if (!workspace.ok) return 'unavailable';
    if (workspace.projectRun)
      return JSON.stringify(
        await mapWithConcurrency(
          Object.values(workspace.projectRun.members).filter(
            (candidate) => candidate.access !== 'additional' && candidate.access !== 'link'
          ),
          4,
          async (member) => [
            member.path,
            await resolveGitDiffBaseVersion(
              await resolveProjectGitDirectory(workspace.workspaceRoot, member.path),
              { scope: 'branch', baseBranch: member.base },
              signal
            ),
          ]
        )
      );
    return await resolveGitDiffBaseVersion(workspace.workspaceRoot, workspace.allChanges, signal);
  }

  private async diffPublicationFileVersions(
    ownerSessionId: SessionId,
    fileIndex: CodeCollabV2FileIndexState,
    nonGit: boolean
  ): Promise<Readonly<Record<string, string>>> {
    const paths = Object.entries(fileIndex)
      .filter(([, value]) => value !== true && 'change' in value && value.change !== undefined)
      .map(([filePath]) => filePath);
    if (paths.length === 0) return {};
    const workspace = await this.deps.resolveWorkspace(ownerSessionId);
    if (!workspace.ok) {
      return Object.fromEntries(paths.map((filePath) => [filePath, workspace.code]));
    }
    const canonicalRoot = await realpath(path.resolve(workspace.workspaceRoot)).catch(() => null);
    if (!canonicalRoot) {
      return Object.fromEntries(paths.map((filePath) => [filePath, 'unavailable']));
    }
    const canonicalPrefix = canonicalRoot.endsWith(path.sep)
      ? canonicalRoot
      : `${canonicalRoot}${path.sep}`;
    return Object.fromEntries(
      await mapWithConcurrency(paths, 16, async (filePath) => {
        try {
          let disk: string;
          if (!isSafeProjectPath(filePath)) {
            disk = 'invalid_path';
          } else {
            const absolutePath = path.resolve(canonicalRoot, filePath);
            if (absolutePath !== canonicalRoot && !absolutePath.startsWith(canonicalPrefix)) {
              disk = 'invalid_path';
            } else {
              try {
                const info = await lstat(absolutePath, { bigint: true });
                disk = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
              } catch (error) {
                disk = errorCode(error) ?? 'unavailable';
              }
            }
          }
          // Retention can move a non-Git earliest-old base while disk and line counts stay equal.
          const stored = nonGit
            ? await this.deps.diffStore?.getSnapshotDescriptor({
                ownerSessionId,
                path: this.fileKey(filePath),
                side: 'old',
                maxRawBytes: CODE_COLLAB_DIFF_BLOB_LIMITS.maxRawBytes,
              })
            : undefined;
          // Only opaque generations leave the daemon in Diff manifests.
          const base =
            stored?.status === 'ready'
              ? (stored.snapshot?.hash ?? 'missing')
              : stored?.status === 'too_large'
                ? stored.rawBytes
                : stored?.status;
          return [filePath, JSON.stringify([disk, base])] as const;
        } catch (error) {
          return [filePath, errorCode(error) ?? 'unavailable'] as const;
        }
      })
    );
  }

  private async publishPreparedOwnerFileIndexNow(
    ownerSessionId: SessionId,
    fileIndex: CodeCollabV2FileIndexState,
    stats: Pick<CodeCollabV2FileIndexPublication, 'allChangesDiffStats' | 'memberDiffStats'>,
    options: SharedStatePublishOptions,
    metrics: {
      readonly startedAtMs?: number;
      readonly cloneMs?: number;
      readonly buildMs?: number;
      readonly workerMs?: number;
    }
  ): Promise<void> {
    const startedAtMs = metrics.startedAtMs ?? Date.now();
    const publishFileIndex = this.deps.publishFileIndex;
    if (!publishFileIndex) {
      return;
    }

    const pathCount = Object.keys(fileIndex).length;
    const updatedAtMs = getServerNow();
    const previous = this.publishedStateByOwnerSessionId.get(ownerSessionId);
    const diffBaseVersion =
      options.knownDiffBaseVersion ??
      (await this.diffPublicationBaseVersion(ownerSessionId, options.signal));
    const resetDiffGenerations = previous?.diffBaseVersion !== diffBaseVersion;
    const diffFileVersions = await this.diffPublicationFileVersions(
      ownerSessionId,
      fileIndex,
      diffBaseVersion.includes('non-git')
    );
    const bumpDiffPaths = Object.keys(diffFileVersions).filter(
      (filePath) => previous?.diffFileVersions[filePath] !== diffFileVersions[filePath]
    );
    const equalityStartedAtMs = Date.now();
    const sameFileIndex = previous && codeCollabFileIndexStatesEqual(previous.fileIndex, fileIndex);
    const persistAllChangesDiffStats = options.persistAllChangesDiffStats === true;
    const equalityMs = Date.now() - equalityStartedAtMs;
    if (
      sameFileIndex &&
      !resetDiffGenerations &&
      bumpDiffPaths.length === 0 &&
      options.forcePublish !== true &&
      !persistAllChangesDiffStats
    ) {
      this.logger.debug(
        `[code-collab] file-index publish skipped ownerSessionId=${ownerSessionId} paths=${pathCount} durationMs=${
          Date.now() - startedAtMs
        } cloneMs=${metrics.cloneMs ?? 0} buildMs=${metrics.buildMs ?? 0} equalityMs=${equalityMs}${
          metrics.workerMs === undefined ? '' : ` workerMs=${metrics.workerMs}`
        }`
      );
      return;
    }

    const nextPublishedState: OwnerPublishedSharedState = {
      diffBaseVersion,
      diffFileVersions,
      fileIndex,
    };
    this.publishedStateByOwnerSessionId.set(ownerSessionId, nextPublishedState);
    const publishStartedAtMs = Date.now();
    try {
      options.signal?.throwIfAborted();
      await waitForCodeCollabTask(
        publishFileIndex({
          signal: options.signal,
          ownerSessionId,
          fileIndex,
          resetDiffGenerations,
          bumpDiffPaths,
          ...stats,
          persistAllChangesDiffStats: options.persistAllChangesDiffStats === true,
          updatedAtMs,
        }),
        options.signal
      );
      options.signal?.throwIfAborted();
      const prior = this.publishedDiffGenerations.get(ownerSessionId);
      const bumped = new Set(bumpDiffPaths);
      const generations: Record<string, string> = Object.create(null);
      for (const [path, row] of Object.entries(fileIndex)) {
        if (row === true || !('change' in row) || row.change === undefined) continue;
        generations[path] =
          previous &&
          !resetDiffGenerations &&
          !bumped.has(path) &&
          prior?.[path] &&
          codeCollabFileIndexValuesEqual(previous.fileIndex[path], row)
            ? prior[path]
            : randomUUID();
      }
      this.publishedDiffGenerations.set(ownerSessionId, generations);
      const publishMs = Date.now() - publishStartedAtMs;
      this.logger.info(
        `[code-collab] file-index publish completed ownerSessionId=${ownerSessionId} paths=${pathCount} durationMs=${
          Date.now() - startedAtMs
        } cloneMs=${metrics.cloneMs ?? 0} buildMs=${
          metrics.buildMs ?? 0
        } equalityMs=${equalityMs} publishMs=${publishMs} force=${options.forcePublish === true}${
          metrics.workerMs === undefined ? '' : ` workerMs=${metrics.workerMs}`
        }`
      );
      this.clearOwnerFileIndexRepair(ownerSessionId);
    } catch (error) {
      if (this.publishedStateByOwnerSessionId.get(ownerSessionId) === nextPublishedState) {
        if (previous) {
          this.publishedStateByOwnerSessionId.set(ownerSessionId, previous);
        } else {
          this.publishedStateByOwnerSessionId.delete(ownerSessionId);
        }
      }
      if (!options.signal?.aborted || options.signal.reason instanceof CodeCollabTaskTimeoutError) {
        this.scheduleOwnerFileIndexRepair(ownerSessionId, {
          persistAllChangesDiffStats,
        });
      }
      throw error;
    }
  }

  private scheduleOwnerFileIndexRepair(
    ownerSessionId: SessionId,
    options: { readonly persistAllChangesDiffStats: boolean }
  ): void {
    if (this.disposed || !this.deps.publishFileIndex) {
      return;
    }

    let repair = this.fileIndexRepairByOwnerSessionId.get(ownerSessionId);
    if (!repair) {
      repair = {
        attempt: 0,
        timer: null,
        persistAllChangesDiffStats: options.persistAllChangesDiffStats,
      };
      this.fileIndexRepairByOwnerSessionId.set(ownerSessionId, repair);
    } else if (options.persistAllChangesDiffStats) {
      repair.persistAllChangesDiffStats = true;
    }
    if (repair.timer) {
      return;
    }

    const attempt = repair.attempt;
    const delayMs = this.computeFileIndexRepairDelayMs(attempt);
    repair.attempt += 1;
    this.logger.debug(
      `[code-collab] scheduling targeted file-index repair ownerSessionId=${ownerSessionId} delayMs=${delayMs} attempt=${repair.attempt}`
    );
    repair.timer = setTimeout(() => {
      if (this.disposed || this.fileIndexRepairByOwnerSessionId.get(ownerSessionId) !== repair) {
        return;
      }
      repair.timer = null;
      void this.enqueueOwnerPublication(ownerSessionId, async (signal) => {
        if (this.disposed || this.fileIndexRepairByOwnerSessionId.get(ownerSessionId) !== repair) {
          return;
        }
        const state = this.stateByOwnerSessionId.get(ownerSessionId);
        if (!state) {
          this.fileIndexRepairByOwnerSessionId.delete(ownerSessionId);
          return;
        }
        await this.publishOwnerStateNow(ownerSessionId, state, {
          forcePublish: true,
          persistAllChangesDiffStats: repair.persistAllChangesDiffStats,
          signal,
        });
      }).catch((error: unknown) => {
        this.logger.debug(
          `[code-collab] targeted file-index repair failed ownerSessionId=${ownerSessionId}: ${formatErrorMessage(
            error
          )}`
        );
      });
    }, delayMs);
    repair.timer.unref?.();
  }

  private clearOwnerFileIndexRepair(ownerSessionId: SessionId): void {
    const repair = this.fileIndexRepairByOwnerSessionId.get(ownerSessionId);
    if (!repair) {
      return;
    }
    if (repair.timer) {
      clearTimeout(repair.timer);
    }
    this.fileIndexRepairByOwnerSessionId.delete(ownerSessionId);
  }

  private computeFileIndexRepairDelayMs(attempt: number): number {
    const safeAttempt = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
    const baseDelayMs = Math.max(
      0,
      this.deps.fileIndexRepairBaseDelayMs ?? DEFAULT_FILE_INDEX_REPAIR_BASE_DELAY_MS
    );
    const maxDelayMs = Math.max(
      baseDelayMs,
      this.deps.fileIndexRepairMaxDelayMs ?? DEFAULT_FILE_INDEX_REPAIR_MAX_DELAY_MS
    );
    const exponentialDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** safeAttempt);
    const random = this.deps.fileIndexRepairRandom ?? Math.random;
    const jitter =
      exponentialDelay *
      FILE_INDEX_REPAIR_JITTER_FRACTION *
      (Math.min(1, Math.max(0, random())) * 2 - 1);
    return Math.min(maxDelayMs, Math.max(0, Math.round(exponentialDelay + jitter)));
  }

  private enqueueOwnerPublication(
    ownerSessionId: SessionId,
    task: (signal: AbortSignal) => Promise<void>,
    parentSignal?: AbortSignal
  ): Promise<void> {
    const previous = this.publishChainByOwnerSessionId.get(ownerSessionId) ?? Promise.resolve();
    const result = previous
      .catch(() => undefined)
      .then(() => this.runTask(ownerSessionId, task, parentSignal));
    const settled = result.then(
      () => undefined,
      () => undefined
    );
    this.publishChainByOwnerSessionId.set(ownerSessionId, settled);
    void settled.finally(() => {
      if (this.publishChainByOwnerSessionId.get(ownerSessionId) === settled) {
        this.publishChainByOwnerSessionId.delete(ownerSessionId);
      }
    });
    return result;
  }
}

function cloneFileTreeValue(value: CodeCollabV2FileTreeValue): CodeCollabV2FileTreeValue {
  return value === true ? true : { ...value };
}

function cloneFileTreeState(state: CodeCollabV2FileTreeState): CodeCollabV2FileTreeState {
  const next: CodeCollabV2FileTreeState = {};
  for (const [workspacePath, value] of Object.entries(state)) {
    next[workspacePath] = cloneFileTreeValue(value);
  }
  return next;
}

function cloneAllChangesValue(value: CodeCollabV2AllChangesValue): CodeCollabV2AllChangesValue {
  if (value === true) return true;
  return {
    ...(value.diff === undefined ? {} : { diff: [value.diff[0], value.diff[1]] }),
    ...(value.del === true ? { del: true } : {}),
  };
}

function cloneAllChangesState(state: CodeCollabV2AllChangesState): CodeCollabV2AllChangesState {
  const next: CodeCollabV2AllChangesState = {};
  for (const [workspacePath, value] of Object.entries(state)) {
    next[workspacePath] = cloneAllChangesValue(value);
  }
  return next;
}

function summarizeMemberChanges(
  changes: CodeCollabV2AllChangesState,
  run: SessionProjectRun | undefined
): Readonly<Record<string, WorkspaceDiffSummary | null>> | undefined {
  if (!run) return undefined;
  const members = Object.entries(run.members)
    .filter(([, member]) => member.access !== 'additional' && member.access !== 'link')
    .sort(([, a], [, b]) => b.path.length - a.path.length);
  const grouped = new Map(
    members.map(([id]) => [id, [] as [string, CodeCollabV2AllChangesValue][]])
  );
  for (const [file, change] of Object.entries(changes)) {
    const owner = members.find(([, member]) => file.startsWith(member.path + '/'));
    if (owner) grouped.get(owner[0])?.push([file, change]);
  }
  return Object.fromEntries(
    [...grouped].map(([id, entries]) => [id, summarizeAllChanges(Object.fromEntries(entries))])
  );
}

function normalizeWorkspacePath(
  input: string,
  options: { readonly allowRoot?: boolean } = {}
): string {
  if (input.length === 0) {
    throw new CodeCollabV2ServiceError('invalid_path', 'Path is required.');
  }
  if (input.includes('\0') || input.includes('\\')) {
    throw new CodeCollabV2ServiceError('invalid_path', 'Path contains invalid characters.', {
      path: input,
    });
  }
  if (path.posix.isAbsolute(input) || path.win32.isAbsolute(input) || /^[A-Za-z]:/u.test(input)) {
    throw new CodeCollabV2ServiceError('invalid_path', 'Absolute paths are not allowed.', {
      path: input,
    });
  }
  const normalized = path.posix.normalize(input.normalize('NFC'));
  if (normalized === '.') {
    if (options.allowRoot === true) {
      return '';
    }
    throw new CodeCollabV2ServiceError('invalid_path', 'Path is required.', { path: input });
  }
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new CodeCollabV2ServiceError('invalid_path', 'Path escapes workspace root.', {
      path: input,
    });
  }
  return normalized;
}

function resolveWorkspaceRelativeRequestPath(workspaceRoot: string, input: string): string {
  if (!path.isAbsolute(input)) {
    return input;
  }

  const parsed = resolveSessionFilePath(
    [{ id: 'main', absolutePath: workspaceRoot }],
    path.resolve(input)
  );
  if (!parsed) {
    throw new CodeCollabV2ServiceError('invalid_path', 'Path escapes workspace root.', {
      path: input,
    });
  }
  return parsed.relativePath;
}

async function stableReadFile(
  resolved: Pick<ResolvedPath, 'projectRun' | 'absolutePath' | 'workspacePath' | 'workspaceRoot'>,
  maxBytes: number
): Promise<StableRead> {
  let lastTransientError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = await lstat(resolved.absolutePath).catch((error: unknown) => {
      throw mapNodeReadError(error, resolved.workspacePath);
    });
    if (before.isSymbolicLink()) {
      throw new CodeCollabV2ServiceError('unsupported_skipped', 'Symlinks are not supported.', {
        path: resolved.workspacePath,
      });
    }
    if (!before.isFile()) {
      throw new CodeCollabV2ServiceError('unsupported_skipped', 'Path is not a regular file.', {
        path: resolved.workspacePath,
      });
    }
    if (before.size > maxBytes) {
      throw new CodeCollabV2ServiceError('too_large', `Text exceeds ${maxBytes} bytes.`, {
        path: resolved.workspacePath,
      });
    }
    await assertRealPathInsideWorkspace(resolved);
    let bytes: Uint8Array;
    try {
      bytes = await readFile(resolved.absolutePath);
    } catch (error) {
      if (isTransientReadError(error)) {
        lastTransientError = error;
        continue;
      }
      throw mapNodeReadError(error, resolved.workspacePath);
    }
    const after = await lstat(resolved.absolutePath).catch((error: unknown) => {
      throw mapNodeReadError(error, resolved.workspacePath);
    });
    if (
      before.size === after.size &&
      before.mtimeMs === after.mtimeMs &&
      before.ctimeMs === after.ctimeMs &&
      before.dev === after.dev &&
      before.ino === after.ino &&
      after.size === bytes.byteLength
    ) {
      return { bytes: new Uint8Array(bytes) };
    }
  }
  throw new CodeCollabV2ServiceError('transient_io', 'File changed while reading.', {
    path: resolved.workspacePath,
    retryable: true,
    cause: lastTransientError,
  });
}

async function readCurrentDiffSnapshot(
  resolved: Pick<ResolvedPath, 'projectRun' | 'absolutePath' | 'workspacePath' | 'workspaceRoot'>,
  maxBytes: number
): Promise<
  | { readonly status: 'ready'; readonly snapshot: InternalDiffSnapshot }
  | { readonly status: 'unavailable'; readonly message: string }
> {
  try {
    const read = await stableReadFile(resolved, maxBytes);
    if (hasBinaryNul(read.bytes)) {
      return { status: 'ready', snapshot: { kind: 'binary' } };
    }
    try {
      return { status: 'ready', snapshot: { kind: 'text', text: decodeUtf8(read.bytes) } };
    } catch {
      return { status: 'ready', snapshot: { kind: 'binary' } };
    }
  } catch (error) {
    if (
      isNotFoundError(error) ||
      (isCodeCollabV2ServiceError(error) && error.code === 'file_not_found')
    ) {
      return { status: 'ready', snapshot: { kind: 'missing' } };
    }
    if (isCodeCollabV2ServiceError(error) && error.code === 'too_large') {
      return { status: 'ready', snapshot: { kind: 'too_large' } };
    }
    if (
      isCodeCollabV2ServiceError(error) &&
      (error.code === 'unsupported_binary' ||
        error.code === 'unsupported_skipped' ||
        error.code === 'decode_error')
    ) {
      return { status: 'ready', snapshot: { kind: 'binary' } };
    }
    return {
      status: 'unavailable',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

async function assertRealPathInsideWorkspace(
  resolved: Pick<ResolvedPath, 'projectRun' | 'absolutePath' | 'workspacePath' | 'workspaceRoot'>
): Promise<void> {
  const [rootRealpath, fileRealpath] = await Promise.all([
    realpath(resolved.workspaceRoot),
    realpath(resolved.absolutePath),
  ]).catch((error: unknown) => {
    throw mapNodeReadError(error, resolved.workspacePath);
  });
  if (!resolveSessionFilePath([{ id: 'main', absolutePath: rootRealpath }], fileRealpath)) {
    throw new CodeCollabV2ServiceError('invalid_path', 'Resolved path escapes workspace root.', {
      path: resolved.workspacePath,
    });
  }
}

async function writeFileAtomically(
  absolutePath: string,
  bytes: Uint8Array,
  workspacePath: string
): Promise<void> {
  const temporaryPath = `${absolutePath}.lody-save-${process.pid}-${randomUUID()}.tmp`;
  // writeFile's mode is still masked by umask. chmod the temp file before rename
  // so an existing 0755 script does not become 0644/0664 and lose +x.
  const preserveMode =
    process.platform === 'win32'
      ? undefined
      : await lstat(absolutePath)
          .then((existing) => (existing.isFile() ? existing.mode & 0o777 : undefined))
          .catch(() => undefined);
  try {
    await writeFile(temporaryPath, bytes, { mode: 0o666 });
    if (preserveMode !== undefined) {
      await chmod(temporaryPath, preserveMode);
    }
    await rename(temporaryPath, absolutePath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw new CodeCollabV2ServiceError('transient_io', 'Failed to write file.', {
      path: workspacePath,
      retryable: true,
      cause: error,
    });
  }
}

function digestBytes(bytes: Uint8Array): CodeCollabV2FileDigest {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/**
 * Stream a file through SHA-256 without loading it into memory. Used to report a disk digest in
 * save conflicts when the file is too large to return as text. Best-effort: the caller treats a
 * rejection as "digest unavailable".
 */
async function streamFileDigest(resolved: ResolvedPath): Promise<CodeCollabV2FileDigest> {
  await assertRealPathInsideWorkspace(resolved);
  const hash = createHash('sha256');
  const handle = await open(resolved.absolutePath, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return `sha256:${hash.digest('hex')}`;
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

export function detectTextFormat(bytes: Uint8Array): CodeCollabV2TextFormat {
  return {
    encoding: 'utf8',
    bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
    eol: detectEol(decodeUtf8(bytes)),
  };
}

function detectEol(text: string): CodeCollabV2TextFormat['eol'] {
  let hasCrlf = false;
  let hasLf = false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 13) {
      if (index + 1 < text.length && text.charCodeAt(index + 1) === 10) {
        hasCrlf = true;
        index += 1;
        if (hasLf) return 'mixed';
      } else {
        return 'mixed';
      }
    } else if (code === 10) {
      hasLf = true;
      if (hasCrlf) return 'mixed';
    }
  }
  if (hasCrlf) return 'crlf';
  if (hasLf) return 'lf';
  return 'unknown';
}

function normalizeTextEol(text: string, eol: 'lf' | 'crlf'): string {
  const normalized = text.replace(/\r\n|\r|\n/gu, '\n');
  return eol === 'lf' ? normalized : normalized.replace(/\n/gu, '\r\n');
}

function hasBinaryNul(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 8 * 1024);
  for (let index = 0; index < limit; index += 1) {
    if (bytes[index] === 0) return true;
  }
  return false;
}

function isNotFoundError(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
}

function isTransientReadError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'EBUSY' || code === 'EAGAIN' || code === 'ETXTBSY';
}

function mapNodeReadError(error: unknown, workspacePath: string): CodeCollabV2ServiceError {
  const code = errorCode(error);
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new CodeCollabV2ServiceError('file_not_found', 'File was not found.', {
      path: workspacePath,
    });
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new CodeCollabV2ServiceError('permission_denied', 'Permission denied.', {
      path: workspacePath,
      cause: error,
    });
  }
  return new CodeCollabV2ServiceError('transient_io', 'File operation failed.', {
    path: workspacePath,
    retryable: true,
    cause: error,
  });
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

async function scanDirectoryEntries(options: {
  readonly signal?: AbortSignal;
  readonly directoryAbsolutePath: string;
  readonly directoryWorkspacePath: string;
  readonly maxRawTextBytes: number;
  readonly entryBudget: number;
  readonly recursive: boolean;
  readonly skipGitScan?: boolean;
}): Promise<Map<string, CodeCollabV2FileTreeValue>> {
  if (!options.skipGitScan) {
    const gitEntries = await scanGitDirectoryEntries(options);
    if (gitEntries) {
      return gitEntries;
    }
  }

  const entries = new Map<string, CodeCollabV2FileTreeValue>();
  const queue: Array<{ readonly absolutePath: string; readonly workspacePath: string }> = [
    {
      absolutePath: options.directoryAbsolutePath,
      workspacePath: options.directoryWorkspacePath,
    },
  ];
  let remainingEntries = Math.max(0, options.entryBudget);
  // Prune `.gitignore`d entries before reading into them; skips Git queries outside Git.
  const ignoreFilter = await createGitIgnoreScanFilter(
    options.directoryAbsolutePath,
    options.signal,
    { knownNotGitWorktree: options.skipGitScan === true }
  );

  while (queue.length > 0 && remainingEntries > 0) {
    options.signal?.throwIfAborted();
    const currentDirectory = queue.shift();
    if (!currentDirectory) {
      break;
    }

    const directoryEntries = await readDirectoryEntriesForScan(currentDirectory).catch(
      (error: unknown) => {
        if (currentDirectory.workspacePath === options.directoryWorkspacePath) {
          throw error;
        }
        entries.set(currentDirectory.workspacePath, scanDirectoryReadErrorValue(error));
        return null;
      }
    );
    if (!directoryEntries) {
      continue;
    }
    const ignoredNames = ignoreFilter
      ? await ignoreFilter.ignoredEntryNames(
          relativeScanDirectory(options.directoryWorkspacePath, currentDirectory.workspacePath),
          directoryEntries.map(({ entry }) => ({
            name: entry.name,
            isDirectory: entry.isDirectory(),
          }))
        )
      : undefined;
    const visibleEntries =
      ignoredNames && ignoredNames.size > 0
        ? directoryEntries.filter(({ entry }) => !ignoredNames.has(entry.name))
        : directoryEntries;
    const collisionKeys = findDirectoryEntryCollisionKeys(visibleEntries);
    for (const { entry, comparisonKey } of visibleEntries) {
      if (remainingEntries <= 0) {
        break;
      }
      const workspacePath = joinWorkspacePath(currentDirectory.workspacePath, entry.name);
      const absolutePath = path.join(currentDirectory.absolutePath, entry.name);
      const value = collisionKeys.has(comparisonKey)
        ? ({ kind: 'skipped', reason: 'path_conflict' } as const)
        : classifyDirectoryEntry(entry);
      if (value === undefined) {
        continue;
      }
      entries.set(workspacePath, value);
      remainingEntries -= 1;
      if (options.recursive && isLazyDirectoryValue(value) && remainingEntries > 0) {
        queue.push({ absolutePath, workspacePath });
      }
    }
  }
  return entries;
}

function scanDirectoryReadErrorValue(error: unknown): CodeCollabV2FileTreeValue {
  if (isCodeCollabV2ServiceError(error)) {
    if (error.code === 'permission_denied') {
      return { kind: 'skipped', reason: 'permission_denied' };
    }
    if (error.code === 'file_not_found') {
      return { kind: 'skipped', reason: 'not_found' };
    }
  }
  return { kind: 'skipped', reason: 'transient_io' };
}

async function readDirectoryEntriesForScan(directoryPath: {
  readonly absolutePath: string;
  readonly workspacePath: string;
}): Promise<
  Array<{
    readonly entry: {
      readonly name: string;
      isDirectory(): boolean;
      isFile(): boolean;
      isSymbolicLink(): boolean;
    };
    readonly comparisonKey: string;
  }>
> {
  const directory = await opendir(directoryPath.absolutePath).catch((error: unknown) => {
    throw mapNodeReadError(error, directoryPath.workspacePath || ROOT_DIRECTORY_REQUEST_PATH);
  });
  try {
    const directoryEntries: Array<{
      readonly entry: {
        readonly name: string;
        isDirectory(): boolean;
        isFile(): boolean;
        isSymbolicLink(): boolean;
      };
      readonly comparisonKey: string;
    }> = [];
    for await (const entry of directory) {
      if (entry.name === '.' || entry.name === '..') {
        continue;
      }
      directoryEntries.push({
        entry,
        comparisonKey: pathSegmentComparisonKey(entry.name),
      });
    }
    return directoryEntries.sort((left, right) => {
      const keyOrder = left.comparisonKey.localeCompare(right.comparisonKey);
      return keyOrder === 0 ? left.entry.name.localeCompare(right.entry.name) : keyOrder;
    });
  } finally {
    await closeDirectoryQuietly(directory);
  }
}

function classifyDirectoryEntry(entry: {
  readonly name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}): CodeCollabV2FileTreeValue | undefined {
  if (entry.isDirectory()) {
    return CODE_COLLAB_IGNORED_DIRECTORY_NAMES.has(entry.name)
      ? undefined
      : ({ kind: 'lazy' } as const);
  }
  if (entry.isSymbolicLink()) {
    return { kind: 'skipped', reason: 'symlink' };
  }
  if (!entry.isFile()) {
    return { kind: 'skipped', reason: 'special' };
  }
  return true;
}

async function classifyPathForFileTree(absolutePath: string): Promise<CodeCollabV2FileTreeValue> {
  const stat = await lstat(absolutePath);
  if (stat.isDirectory()) {
    return { kind: 'lazy' };
  }
  if (stat.isSymbolicLink()) {
    return { kind: 'skipped', reason: 'symlink' };
  }
  if (!stat.isFile()) {
    return { kind: 'skipped', reason: 'special' };
  }
  return true;
}

function joinWorkspacePath(parent: string, child: string): string {
  return (parent ? `${parent}/${child}` : child).normalize('NFC');
}

async function resolveExistingPathWithoutConflicts(
  workspaceRoot: string,
  workspacePath: string,
  requestedPath: string
): Promise<string | null> {
  if (!workspacePath) {
    return workspaceRoot;
  }
  let absolutePath = workspaceRoot;
  for (const segment of workspacePath.split('/')) {
    const entries = await readdir(absolutePath, { withFileTypes: true }).catch((error: unknown) => {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return null;
      }
      throw mapNodeReadError(error, requestedPath);
    });
    if (entries === null) {
      return null;
    }
    const comparisonKey = pathSegmentComparisonKey(segment);
    const matchingEntries = entries.filter(
      (entry) => pathSegmentComparisonKey(entry.name) === comparisonKey
    );
    const uniqueNames = new Set(matchingEntries.map((entry) => entry.name));
    if (uniqueNames.size > 1) {
      throw new CodeCollabV2ServiceError(
        'path_conflict',
        'Path is ambiguous because multiple filesystem entries differ only by case or Unicode normalization.',
        { path: requestedPath }
      );
    }
    const match =
      matchingEntries.find((entry) => entry.name === segment) ??
      matchingEntries.find((entry) => entry.name.normalize('NFC') === segment);
    if (!match) {
      return null;
    }
    absolutePath = path.join(absolutePath, match.name);
  }
  return absolutePath;
}

function pathSegmentComparisonKey(segment: string): string {
  return segment.normalize('NFC').toLocaleLowerCase('en-US');
}

function findDirectoryEntryCollisionKeys(
  entries: readonly { readonly entry: { readonly name: string }; readonly comparisonKey: string }[]
): Set<string> {
  const namesByKey = new Map<string, Set<string>>();
  for (const { entry, comparisonKey } of entries) {
    const names = namesByKey.get(comparisonKey);
    if (names) {
      names.add(entry.name);
    } else {
      namesByKey.set(comparisonKey, new Set([entry.name]));
    }
  }
  const collisionKeys = new Set<string>();
  for (const [comparisonKey, names] of namesByKey) {
    if (names.size > 1) {
      collisionKeys.add(comparisonKey);
    }
  }
  return collisionKeys;
}

function collectExpandedDirectoryPaths(fileTree: CodeCollabV2FileTreeState): string[] {
  const expanded = new Set<string>();
  for (const workspacePath of Object.keys(fileTree)) {
    const segments = workspacePath.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      expanded.add(segments.slice(0, index).join('/'));
    }
  }
  return [...expanded].sort((left, right) => pathDepth(left) - pathDepth(right));
}

function isLazyDirectoryValue(value: CodeCollabV2FileTreeValue | undefined): boolean {
  return value !== undefined && value !== true && value.kind === 'lazy';
}

function mergeQueuedSharedStateRefresh(
  current: QueuedSharedStateRefresh | null,
  next: QueuedSharedStateRefresh
): QueuedSharedStateRefresh {
  if (!current) {
    return next;
  }
  return {
    kind: current.kind === 'full' || next.kind === 'full' ? 'full' : 'turn',
    resolved: next.resolved,
    forcePublish: current.forcePublish || next.forcePublish,
    persistAllChangesDiffStats:
      current.persistAllChangesDiffStats || next.persistAllChangesDiffStats,
    // A normal refresh must still replicate when it coalesces with an IPC-only
    // snapshot read; the inverse must never make normal work skip publication.
    publish: current.publish || next.publish,
  };
}

function collectTurnRefreshCandidatePaths(
  allChanges: CodeCollabV2AllChangesState,
  diffStorePaths: readonly string[]
): readonly string[] {
  return [...new Set([...Object.keys(allChanges), ...diffStorePaths])].sort();
}

function collectCandidateDirectoryPaths(workspacePaths: readonly string[]): readonly string[] {
  const directories = new Set<string>(['']);
  for (const workspacePath of workspacePaths) {
    const segments = workspacePath.split('/').filter((segment) => segment.length > 0);
    for (let index = 1; index < segments.length; index += 1) {
      directories.add(segments.slice(0, index).join('/'));
    }
  }
  return [...directories].sort((left, right) => pathDepth(left) - pathDepth(right));
}

function buildFileTreePathIndex(fileTree: CodeCollabV2FileTreeState): FileTreePathIndex {
  const index: FileTreePathIndex = { childrenByDirectory: new Map() };
  for (const workspacePath of Object.keys(fileTree)) {
    addFileTreePathToIndex(index, workspacePath);
  }
  return index;
}

function setFileTreePathValue(
  fileTree: CodeCollabV2FileTreeState,
  workspacePath: string,
  value: CodeCollabV2FileTreeValue,
  index?: FileTreePathIndex
): void {
  fileTree[workspacePath] = value;
  if (index) {
    addFileTreePathToIndex(index, workspacePath);
  }
}

function replaceFileTreeEntries(
  fileTree: CodeCollabV2FileTreeState,
  nextEntries: ReadonlyMap<string, CodeCollabV2FileTreeValue>,
  index?: FileTreePathIndex
): void {
  for (const workspacePath of Object.keys(fileTree)) {
    delete fileTree[workspacePath];
  }
  index?.childrenByDirectory.clear();
  for (const [workspacePath, value] of nextEntries) {
    setFileTreePathValue(fileTree, workspacePath, value, index);
  }
}

function replaceDirectoryTreeEntries(
  fileTree: CodeCollabV2FileTreeState,
  directoryWorkspacePath: string,
  nextEntries: ReadonlyMap<string, CodeCollabV2FileTreeValue>,
  index?: FileTreePathIndex
): void {
  deleteDescendantFileTreeEntries(fileTree, directoryWorkspacePath, index);
  for (const [workspacePath, value] of nextEntries) {
    setFileTreePathValue(fileTree, workspacePath, value, index);
  }
}

function replaceImmediateDirectoryEntries(
  fileTree: CodeCollabV2FileTreeState,
  directoryWorkspacePath: string,
  nextEntries: ReadonlyMap<string, CodeCollabV2FileTreeValue>,
  index?: FileTreePathIndex
): void {
  const existingPaths = index
    ? [...(index.childrenByDirectory.get(directoryWorkspacePath) ?? [])]
    : Object.keys(fileTree).filter((existingPath) =>
        isImmediateChildPath(directoryWorkspacePath, existingPath)
      );
  for (const existingPath of existingPaths) {
    const nextValue = nextEntries.get(existingPath);
    if (nextValue !== undefined) {
      if (nextValue === true || nextValue.kind !== 'lazy') {
        deleteDescendantFileTreeEntries(fileTree, existingPath, index);
      }
      continue;
    }
    deleteDescendantFileTreeEntries(fileTree, existingPath, index);
    delete fileTree[existingPath];
    if (index) {
      removeFileTreePathFromIndex(index, existingPath);
    }
  }
}

function deleteFileTreePathAndDescendants(
  fileTree: CodeCollabV2FileTreeState,
  workspacePath: string,
  index?: FileTreePathIndex
): void {
  deleteDescendantFileTreeEntries(fileTree, workspacePath, index);
  delete fileTree[workspacePath];
  if (index) {
    removeFileTreePathFromIndex(index, workspacePath);
  }
}

function deleteDescendantFileTreeEntries(
  fileTree: CodeCollabV2FileTreeState,
  workspacePath: string,
  index?: FileTreePathIndex
): void {
  if (index) {
    const stack = [...(index.childrenByDirectory.get(workspacePath) ?? [])];
    for (let cursor = 0; cursor < stack.length; cursor += 1) {
      const existingPath = stack[cursor]!;
      const children = index.childrenByDirectory.get(existingPath);
      if (children) {
        stack.push(...children);
      }
      delete fileTree[existingPath];
      removeFileTreePathFromIndex(index, existingPath);
    }
    index.childrenByDirectory.delete(workspacePath);
    return;
  }
  const prefix = `${workspacePath}/`;
  for (const existingPath of Object.keys(fileTree)) {
    if (existingPath.startsWith(prefix)) {
      delete fileTree[existingPath];
    }
  }
}

function addFileTreePathToIndex(index: FileTreePathIndex, workspacePath: string): void {
  const parent = parentWorkspacePath(workspacePath);
  let children = index.childrenByDirectory.get(parent);
  if (!children) {
    children = new Set();
    index.childrenByDirectory.set(parent, children);
  }
  children.add(workspacePath);
}

function removeFileTreePathFromIndex(index: FileTreePathIndex, workspacePath: string): void {
  const parent = parentWorkspacePath(workspacePath);
  const children = index.childrenByDirectory.get(parent);
  if (children) {
    children.delete(workspacePath);
    if (children.size === 0) {
      index.childrenByDirectory.delete(parent);
    }
  }
  index.childrenByDirectory.delete(workspacePath);
}

function parentWorkspacePath(workspacePath: string): string {
  const index = workspacePath.lastIndexOf('/');
  return index === -1 ? '' : workspacePath.slice(0, index);
}

function isImmediateChildPath(directoryWorkspacePath: string, candidatePath: string): boolean {
  const prefix = directoryWorkspacePath ? `${directoryWorkspacePath}/` : '';
  if (!candidatePath.startsWith(prefix)) {
    return false;
  }
  const remainder = candidatePath.slice(prefix.length);
  return remainder.length > 0 && !remainder.includes('/');
}

function pathDepth(workspacePath: string): number {
  return workspacePath.split('/').length;
}

function toDiffManifestBase(resolvedBase: ResolvedWorkspaceDiffBase): DiffManifestBase {
  if (resolvedBase.kind === 'unavailable') {
    return {
      base: 'diff-store',
      memberBases: undefined,
      unavailableReason: resolvedBase.reason,
    };
  }
  if (resolvedBase.kind === 'project') {
    return { base: 'project', memberBases: resolvedBase.memberBases, unavailableReason: undefined };
  }
  return {
    base: resolvedBase.kind === 'git' ? resolvedBase.commit : 'diff-store',
    memberBases: undefined,
    unavailableReason: undefined,
  };
}

async function batchedGitEntryToDiffSnapshot(
  workspaceRoot: string,
  baseCommit: string,
  workspacePath: string,
  entry: BatchedGitTreeEntry,
  maxBytes: number
): Promise<
  | {
      readonly status: 'ready';
      readonly snapshot: InternalDiffSnapshot;
      readonly gitComparison: GitDiffComparison;
    }
  | { readonly status: 'unavailable' }
> {
  const ready = (snapshot: InternalDiffSnapshot) => ({
    status: 'ready' as const,
    snapshot,
    gitComparison: { repository: workspaceRoot, base: baseCommit, path: workspacePath },
  });
  if (entry.status === 'missing') return ready({ kind: 'missing' });
  if (entry.status === 'binary') return ready({ kind: 'binary' });
  if (entry.status === 'too_large') return ready({ kind: 'too_large' });
  let bytes: Buffer;
  if (entry.status === 'blob') {
    bytes = entry.bytes;
  } else {
    const result = await runGitBuffer(workspaceRoot, ['cat-file', 'blob', entry.oid], maxBytes + 1);
    if (!result.ok) return { status: 'unavailable' };
    bytes = result.stdout;
  }
  if (bytes.byteLength > maxBytes) return ready({ kind: 'too_large' });
  if (hasBinaryNul(bytes)) return ready({ kind: 'binary' });
  try {
    return ready({ kind: 'text', text: decodeUtf8(bytes) });
  } catch {
    return ready({ kind: 'binary' });
  }
}

async function readGitBaseDiffSnapshot(
  workspaceRoot: string,
  baseCommit: string,
  workspacePath: string,
  maxBytes: number
): Promise<
  | {
      readonly status: 'ready';
      readonly snapshot: InternalDiffSnapshot;
      readonly gitComparison: GitDiffComparison;
    }
  | { readonly status: 'unavailable' }
> {
  const ready = (snapshot: InternalDiffSnapshot) => ({
    status: 'ready' as const,
    snapshot,
    gitComparison: { repository: workspaceRoot, base: baseCommit, path: workspacePath },
  });
  const objectSpec = `${baseCommit}:${workspacePath}`;
  const exists = await runGit(workspaceRoot, ['cat-file', '-e', objectSpec]);
  if (!exists.ok) {
    return ready({ kind: 'missing' });
  }
  const objectType = await runGit(workspaceRoot, ['cat-file', '-t', objectSpec]);
  if (!objectType.ok || objectType.stdout.trim() !== 'blob') {
    return ready({ kind: 'binary' });
  }
  const objectSize = await runGit(workspaceRoot, ['cat-file', '-s', objectSpec]);
  const size = Number(objectSize.ok ? objectSize.stdout.trim() : NaN);
  if (Number.isFinite(size) && size > maxBytes) {
    return ready({ kind: 'too_large' });
  }
  const blob = await runGitBuffer(workspaceRoot, ['show', objectSpec], maxBytes + 1);
  if (!blob.ok) {
    return { status: 'unavailable' };
  }
  if (blob.stdout.byteLength > maxBytes) {
    return ready({ kind: 'too_large' });
  }
  if (hasBinaryNul(blob.stdout)) {
    return ready({ kind: 'binary' });
  }
  try {
    return ready({ kind: 'text', text: decodeUtf8(blob.stdout) });
  } catch {
    return ready({ kind: 'binary' });
  }
}

async function compareGitFile(comparison: GitDiffComparison): Promise<FileComparisonResult> {
  const result = await runGit(comparison.repository, [
    '--literal-pathspecs',
    'diff',
    '--raw',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    comparison.base,
    '--',
    comparison.path,
  ]);
  if (!result.ok) return 'unavailable';
  return result.stdout.length === 0 ? 'unchanged' : 'changed';
}

async function compareCurrentDiffSnapshots(
  base: { readonly snapshot: InternalDiffSnapshot; readonly gitComparison?: GitDiffComparison },
  current: InternalDiffSnapshot
): Promise<FileComparisonResult> {
  const sameContent = areDiffSnapshotsEqual(base.snapshot, current);
  if (
    base.gitComparison &&
    base.snapshot.kind === current.kind &&
    (base.snapshot.kind === 'binary' || sameContent)
  ) {
    // Equal text can still have mode changes; binary markers carry no content identity.
    return compareGitFile(base.gitComparison);
  }
  return sameContent ? 'unchanged' : 'changed';
}

async function diffSnapshotLineStats(
  oldSnapshot: InternalDiffSnapshot,
  newSnapshot: InternalDiffSnapshot
): Promise<[number, number] | undefined> {
  if (oldSnapshot.kind === 'text' && newSnapshot.kind === 'text') {
    return computeLineCountsAsync(oldSnapshot.text, newSnapshot.text);
  }
  if (oldSnapshot.kind === 'missing' && newSnapshot.kind === 'text') {
    return [countTextLines(newSnapshot.text), 0];
  }
  if (oldSnapshot.kind === 'text' && newSnapshot.kind === 'missing') {
    return [0, countTextLines(oldSnapshot.text)];
  }
  return undefined;
}

function areDiffSnapshotsEqual(left: InternalDiffSnapshot, right: InternalDiffSnapshot): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  // Placeholder kinds carry no content identity, so they cannot prove equality.
  if (left.kind === 'too_large' || left.kind === 'binary') {
    return false;
  }
  return left.kind !== 'text' || left.text === (right as { readonly text: string }).text;
}

// Helpers for the batched All Changes diff (`openAllChangesDiff`).
function allChangesValueWeight(value: CodeCollabV2AllChangesValue | undefined): number {
  if (value === undefined || value === true || value.diff === undefined) {
    return 0;
  }
  return value.diff[0] + value.diff[1];
}

function allChangesValueStats(value: CodeCollabV2AllChangesValue | undefined): {
  add?: number;
  del?: number;
} {
  if (value === undefined || value === true || value.diff === undefined) {
    return {};
  }
  return { add: value.diff[0], del: value.diff[1] };
}

function internalDiffSnapshotRawBytes(snapshot: InternalDiffSnapshot): number {
  return snapshot.kind === 'text' ? Buffer.byteLength(snapshot.text, 'utf8') : 0;
}

function encodedDiffSnapshotWireBytes(snapshot: CodeCollabV2DiffSnapshot): number {
  if (snapshot.kind !== 'text') {
    return 0;
  }
  const payload = snapshot.text;
  return payload.encoding === 'plain'
    ? Buffer.byteLength(payload.text, 'utf8')
    : payload.data.length;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal
): Promise<{ ok: true; stdout: string } | { ok: false }> {
  try {
    const { stdout } = await runCommandTextLegacy(
      {
        command: 'git',
        args: ['-C', cwd, ...args],
        maxOutputBytes: 64 * 1024 * 1024,
        check: 'exit-0',
      },
      toShared({ signal })
    );
    signal?.throwIfAborted();
    return { ok: true, stdout };
  } catch {
    signal?.throwIfAborted();
    return { ok: false };
  }
}

const runPlatformCommand = makeProcessRunnerLegacy(toShared({}));

async function runGitBuffer(
  cwd: string,
  args: readonly string[],
  maxBuffer: number
): Promise<{ ok: true; stdout: Buffer } | { ok: false }> {
  try {
    const { stdout } = await runPlatformCommand(
      runCommandOk({ command: 'git', args: ['-C', cwd, ...args], maxOutputBytes: maxBuffer })
    );
    return { ok: true, stdout };
  } catch {
    return { ok: false };
  }
}

function settledOrAborted(work: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
  const settled = work.then(
    () => undefined,
    () => undefined
  );
  if (!signal) return settled;
  if (signal.aborted) return Promise.resolve();
  return Promise.race([
    settled,
    new Promise<void>((resolve) =>
      signal.addEventListener('abort', () => resolve(), { once: true })
    ),
  ]);
}
