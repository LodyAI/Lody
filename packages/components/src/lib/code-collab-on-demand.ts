import {
  CODE_COLLAB_ON_DEMAND_QUERY_LIMITS,
  encodeSessionFilePath,
  type CodeCollabV2CheckPathsOk,
  type CodeCollabV2Error,
  type CodeCollabV2ListDirOk,
  type CodeCollabV2SearchFilesOk,
} from '@lody/shared';
import { scoreMentionMatch } from '@/components/mentions/mention-rank';
import {
  toSessionFileDisplayPath,
  toSessionFileRequestPath,
  type SessionFileRootMounts,
} from './session-file-root-mounts';

export type MultiRootPathCheckResult = {
  readonly existing: readonly string[];
  readonly directories: readonly string[];
  readonly checkedMissing: readonly string[];
  readonly anyOk: boolean;
  readonly firstError: CodeCollabV2Error | null;
};

/**
 * Checks display-path existence across the primary workspace root and any extra
 * mounted member roots. Paths are grouped per root, chunked to the wire
 * `maxCheckPaths` ceiling, and queried with `Promise.allSettled` so one
 * unhealthy root or chunk never discards verified answers from healthy roots
 * and never marks timed-out paths as missing.
 */
export async function checkMultiRootSessionPaths(input: {
  readonly paths: readonly string[];
  readonly mounts: SessionFileRootMounts;
  readonly checkRoot: (
    rootId: string | undefined,
    requestPaths: readonly string[]
  ) => Promise<CodeCollabV2CheckPathsOk | CodeCollabV2Error | null>;
  readonly onRootError?: (rootId: string | undefined, error: unknown) => void;
}): Promise<MultiRootPathCheckResult> {
  if (input.paths.length === 0) {
    return { existing: [], directories: [], checkedMissing: [], anyOk: true, firstError: null };
  }

  const byRoot = new Map<
    string | undefined,
    { readonly requestPaths: string[]; readonly displayByRequest: Map<string, string[]> }
  >();
  for (const displayPath of input.paths) {
    const target =
      input.mounts.length === 0
        ? { rootId: undefined, path: displayPath }
        : toSessionFileRequestPath(displayPath, input.mounts);
    let group = byRoot.get(target.rootId);
    if (!group) {
      group = { requestPaths: [], displayByRequest: new Map() };
      byRoot.set(target.rootId, group);
    }
    let list = group.displayByRequest.get(target.path);
    if (!list) {
      list = [];
      group.displayByRequest.set(target.path, list);
      group.requestPaths.push(target.path);
    }
    list.push(displayPath);
  }

  const maxPerRpc = CODE_COLLAB_ON_DEMAND_QUERY_LIMITS.maxCheckPaths;
  const tasks: Array<{
    readonly rootId: string | undefined;
    readonly group: {
      readonly requestPaths: string[];
      readonly displayByRequest: Map<string, string[]>;
    };
    readonly chunk: readonly string[];
  }> = [];
  for (const [rootId, group] of byRoot) {
    for (let offset = 0; offset < group.requestPaths.length; offset += maxPerRpc) {
      tasks.push({
        rootId,
        group,
        chunk: group.requestPaths.slice(offset, offset + maxPerRpc),
      });
    }
  }

  const settled = await Promise.allSettled(
    tasks.map(async (task) => await input.checkRoot(task.rootId, task.chunk))
  );

  const existing: string[] = [];
  const directories: string[] = [];
  const checkedMissing: string[] = [];
  let anyOk = false;
  let firstError: CodeCollabV2Error | null = null;

  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index]!;
    const outcome = settled[index]!;
    if (outcome.status === 'rejected') {
      input.onRootError?.(task.rootId, outcome.reason);
      continue;
    }
    const response = outcome.value;
    if (!response) continue;
    if (response.status !== 'ok') {
      firstError ??= response;
      continue;
    }
    anyOk = true;
    const existingSet = new Set(response.existing);
    const directorySet = new Set(response.directories ?? []);
    for (const reqPath of task.chunk) {
      const displayPaths = task.group.displayByRequest.get(reqPath) ?? [];
      if (existingSet.has(reqPath)) {
        for (const displayPath of displayPaths) existing.push(displayPath);
      } else {
        for (const displayPath of displayPaths) checkedMissing.push(displayPath);
      }
      if (directorySet.has(reqPath)) {
        for (const displayPath of displayPaths) directories.push(displayPath);
      }
    }
  }

  return { existing, directories, checkedMissing, anyOk, firstError };
}

export type MultiRootSearchBucketHit = {
  readonly displayPath: string;
  readonly relativePath: string;
};

/**
 * Merges search hits returned across multiple session roots into a single
 * bounded display-path list. Empty queries round-robin across roots so extra
 * mounts are represented fairly; non-empty queries rank via the shared VS Code
 * Quick Open fuzzy scorer (`scoreMentionMatch`) with per-root rank tie-breaking.
 */
export function mergeMultiRootSearchResults(
  rootBuckets: ReadonlyArray<ReadonlyArray<MultiRootSearchBucketHit>>,
  query: string,
  limit: number
): string[] {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    const result: string[] = [];
    const seen = new Set<string>();
    let round = 0;
    while (result.length < limit) {
      let progressed = false;
      for (const bucket of rootBuckets) {
        const hit = bucket[round];
        if (!hit) continue;
        progressed = true;
        if (seen.has(hit.displayPath)) continue;
        seen.add(hit.displayPath);
        result.push(hit.displayPath);
        if (result.length >= limit) break;
      }
      if (!progressed) break;
      round += 1;
    }
    return result;
  }

  const scored: Array<{
    readonly displayPath: string;
    readonly score: number;
    readonly rank: number;
  }> = [];
  const seen = new Set<string>();
  for (const bucket of rootBuckets) {
    for (let rank = 0; rank < bucket.length; rank += 1) {
      const hit = bucket[rank]!;
      if (seen.has(hit.displayPath)) continue;
      seen.add(hit.displayPath);
      const relScore = scoreMentionMatch(trimmedQuery, hit.relativePath) ?? 0;
      const displayScore =
        hit.displayPath === hit.relativePath
          ? relScore
          : (scoreMentionMatch(trimmedQuery, hit.displayPath) ?? 0);
      scored.push({
        displayPath: hit.displayPath,
        score: Math.max(relScore, displayScore),
        rank,
      });
    }
  }
  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    if (left.rank !== right.rank) return left.rank - right.rank;
    return left.displayPath.localeCompare(right.displayPath);
  });
  return scored.slice(0, limit).map((item) => item.displayPath);
}

/**
 * Queries the primary root and every extra member mount symmetrically using
 * `Promise.allSettled`. Healthy roots still return matches (with `truncated: true`)
 * even if another root (including primary) times out or errors.
 */
export async function searchMultiRootSessionFiles(input: {
  readonly query: string;
  readonly limit?: number;
  readonly mounts: SessionFileRootMounts;
  readonly searchRoot: (
    rootId: string | undefined,
    query: string,
    limit: number
  ) => Promise<CodeCollabV2SearchFilesOk | CodeCollabV2Error | null>;
}): Promise<CodeCollabV2SearchFilesOk | CodeCollabV2Error | null> {
  const boundedLimit = input.limit ?? CODE_COLLAB_ON_DEMAND_QUERY_LIMITS.defaultSearchLimit;
  const rootIds: Array<string | undefined> = [
    undefined,
    ...input.mounts.map((mount) => mount.rootId),
  ];
  const settled = await Promise.allSettled(
    rootIds.map(async (rootId) => await input.searchRoot(rootId, input.query, boundedLimit))
  );
  if (settled.length === 1) {
    const only = settled[0]!;
    if (only.status === 'rejected') throw only.reason;
    return only.value;
  }

  const rootBuckets: Array<Array<MultiRootSearchBucketHit>> = [];
  let truncated = false;
  let partialFailure = false;
  let firstError: CodeCollabV2Error | null = null;
  let firstRejection: unknown = undefined;
  let hasRejection = false;

  for (let index = 0; index < settled.length; index += 1) {
    const outcome = settled[index]!;
    const rootId = rootIds[index];
    if (outcome.status === 'rejected') {
      partialFailure = true;
      if (!hasRejection) {
        hasRejection = true;
        firstRejection = outcome.reason;
      }
      continue;
    }
    const response = outcome.value;
    if (!response) {
      partialFailure = true;
      continue;
    }
    if (response.status !== 'ok') {
      partialFailure = true;
      firstError ??= response;
      continue;
    }
    rootBuckets.push(
      response.paths.map((relativePath) => ({
        displayPath: rootId
          ? toSessionFileDisplayPath(encodeSessionFilePath({ rootId, relativePath }), input.mounts)
          : relativePath,
        relativePath,
      }))
    );
    truncated ||= response.truncated;
  }

  if (rootBuckets.length === 0) {
    if (firstError) return firstError;
    if (hasRejection) throw firstRejection;
    return null;
  }

  const mergedPaths = mergeMultiRootSearchResults(rootBuckets, input.query, boundedLimit);
  const totalCandidates = rootBuckets.reduce((sum, bucket) => sum + bucket.length, 0);
  return {
    status: 'ok',
    paths: mergedPaths,
    truncated: truncated || partialFailure || totalCandidates > boundedLimit,
  };
}

export async function listMultiRootSessionDir(input: {
  readonly dirPath: string;
  readonly mounts: SessionFileRootMounts;
  readonly listRoot: (target: {
    readonly rootId?: string;
    readonly path: string;
  }) => Promise<CodeCollabV2ListDirOk | CodeCollabV2Error | null>;
}): Promise<CodeCollabV2ListDirOk | CodeCollabV2Error | null> {
  const routed = toSessionFileRequestPath(input.dirPath, input.mounts);
  const target =
    routed.rootId === undefined
      ? { path: routed.path }
      : { rootId: routed.rootId, path: routed.path };
  const response = await input.listRoot(target);
  if (!response || response.status !== 'ok') return response;
  const isRoot = routed.rootId === undefined && (routed.path === '' || routed.path === '.');
  if (!isRoot || input.mounts.length === 0) return response;
  const existingNames = new Set(response.entries.map((entry) => entry.name));
  const extraMountDirs = input.mounts
    .map((mount) => mount.mountPath.split('/')[0])
    .filter((name): name is string => Boolean(name) && !existingNames.has(name));
  if (extraMountDirs.length === 0) return response;
  const uniqueMountDirs = [...new Set(extraMountDirs)];
  return {
    ...response,
    entries: [
      ...uniqueMountDirs.map((name) => ({ name, kind: 'dir' as const })),
      ...response.entries,
    ],
  };
}

type PathCheckState =
  | { readonly status: 'seen' }
  | { readonly status: 'pending' }
  | { readonly status: 'in-flight' }
  | { readonly status: 'confirmed' }
  | { readonly status: 'missing'; readonly checkedAtMs: number };

export const FILE_LINK_CHECK_BATCH_DELAY_MS = 16;
export const FILE_LINK_NEGATIVE_CHECK_TTL_MS = 10_000;

export type FileLinkPathCheckController = {
  observe(relativePath?: string): void;
  scheduleUnchecked(): void;
  dispose(): void;
};

/**
 * Coordinates batched on-demand Markdown file-link verification with a single
 * per-path state machine (`seen` -> `pending` -> `in-flight` -> `confirmed` | `missing`).
 * Transient timeouts or errors return paths to `seen` so later interactions retry,
 * while confirmed-absent paths honor a bounded negative TTL before re-checking.
 */
export function createFileLinkPathCheckController(options: {
  readonly canCheckOnDemand: () => boolean;
  readonly checkPaths: (
    paths: readonly string[]
  ) => Promise<Pick<MultiRootPathCheckResult, 'existing' | 'checkedMissing'>>;
  readonly onConfirmed: (paths: readonly string[]) => void;
  readonly onRequireLegacyFallback: () => void;
  readonly batchDelayMs?: number;
  readonly negativeTtlMs?: number;
  readonly now?: () => number;
}): FileLinkPathCheckController {
  const batchDelayMs = options.batchDelayMs ?? FILE_LINK_CHECK_BATCH_DELAY_MS;
  const negativeTtlMs = options.negativeTtlMs ?? FILE_LINK_NEGATIVE_CHECK_TTL_MS;
  const now = options.now ?? Date.now;
  const states = new Map<string, PathCheckState>();
  let disposed = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleFlush = () => {
    if (disposed || flushTimer !== null) return;
    flushTimer = setTimeout(flushPending, batchDelayMs);
  };

  const enqueuePath = (relativePath: string) => {
    if (disposed) return;
    const current = states.get(relativePath);
    if (
      current?.status === 'confirmed' ||
      current?.status === 'in-flight' ||
      current?.status === 'pending'
    ) {
      return;
    }
    if (current?.status === 'missing' && now() - current.checkedAtMs < negativeTtlMs) {
      return;
    }
    states.set(relativePath, { status: 'pending' });
    scheduleFlush();
  };

  const flushPending = () => {
    flushTimer = null;
    if (disposed) return;
    if (!options.canCheckOnDemand()) {
      for (const [path, state] of states) {
        if (state.status === 'pending') {
          states.set(path, { status: 'seen' });
        }
      }
      return;
    }
    const batch: string[] = [];
    for (const [path, state] of states) {
      if (state.status === 'pending') {
        states.set(path, { status: 'in-flight' });
        batch.push(path);
      }
    }
    if (batch.length === 0) return;

    void (async () => {
      try {
        const result = await options.checkPaths(batch);
        if (disposed) return;
        const checkedAtMs = now();
        for (const displayPath of result.existing) {
          states.set(displayPath, { status: 'confirmed' });
        }
        for (const displayPath of result.checkedMissing) {
          if (states.get(displayPath)?.status !== 'confirmed') {
            states.set(displayPath, { status: 'missing', checkedAtMs });
          }
        }
        if (result.existing.length > 0) {
          options.onConfirmed(result.existing);
        }
      } catch {
        // Leave timed-out / failed entries retryable in the finally block below.
      } finally {
        if (!disposed) {
          for (const displayPath of batch) {
            if (states.get(displayPath)?.status === 'in-flight') {
              states.set(displayPath, { status: 'seen' });
            }
          }
        }
      }
    })();
  };

  return {
    observe(relativePath) {
      if (disposed) return;
      if (relativePath && !states.has(relativePath)) {
        states.set(relativePath, { status: 'seen' });
      }
      if (options.canCheckOnDemand() && relativePath) {
        enqueuePath(relativePath);
        return;
      }
      options.onRequireLegacyFallback();
    },
    scheduleUnchecked() {
      if (disposed || !options.canCheckOnDemand()) return;
      for (const [path, state] of states) {
        if (
          state.status === 'seen' ||
          (state.status === 'missing' && now() - state.checkedAtMs >= negativeTtlMs)
        ) {
          enqueuePath(path);
        }
      }
    },
    dispose() {
      disposed = true;
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      states.clear();
    },
  };
}
