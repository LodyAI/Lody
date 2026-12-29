import {
  resolveMemoryRepoScope,
  type MemoryStorageErrorCode,
  type MemoryStorageRepoRef,
  type MemoryStorageSearchHit,
  type MemoryStorageStatus,
} from '@lody/cloud-api';
import {
  MEMORY_FILE_MAX_BYTES,
  MEMORY_INDEX_FILE,
  MEMORY_REPO_COMMIT_ID_PATTERN,
  MemoryRepoErrorCodeSchema,
  isMemoryRepoAccessibleToUser,
  validateMemoryPrefix,
  validateMemoryRelativePath,
  type MachineMemoryRepoRequest,
  type MachineMemoryRepoResponse,
  type MemoryRepoDoc,
  type MemoryRepoId,
  type WorkspaceId,
} from '@lody/shared';
import type { CloudMemoryRepoBackend } from '../cloud-port';

/** Subset of `machine/memory-repo` actions that read/write content, search, history, or cloud status. */
export type MemoryContentAction =
  | 'cloudStatus'
  | 'listFiles'
  | 'readFile'
  | 'writeFile'
  | 'moveFile'
  | 'deleteFile'
  | 'search'
  | 'searchAll'
  | 'listHistory'
  | 'revertCommit';

export type MemoryContentActionRequest = Extract<
  MachineMemoryRepoRequest,
  { action: MemoryContentAction }
>;

export type MemoryContentActionDeps = {
  readonly requesterUserId: string;
  readonly getCloudStatus: (signal?: AbortSignal) => Promise<MemoryStorageStatus>;
  readonly getRepoDoc: (
    memoryId: MemoryRepoId
  ) => Promise<MemoryRepoDoc | null> | MemoryRepoDoc | null;
  readonly listAccessibleRepos: () => Promise<readonly MemoryRepoDoc[]> | readonly MemoryRepoDoc[];
  readonly resolveBackend: (
    repo: MemoryRepoDoc,
    action: MemoryContentAction
  ) => CloudMemoryRepoBackend | null;
  /** Optional mutation pre-check (e.g., blocking writes while a repo migration/control op is active). */
  readonly assertWritable?: (memoryId: MemoryRepoId) => void;
  readonly onSearchRepoError?: (repo: MemoryRepoDoc, error: unknown) => void;
};

const VALID_ERROR_CODES = new Set<string>(MemoryRepoErrorCodeSchema.options);
const UTF8_ENCODER = new TextEncoder();
const DEFAULT_SEARCH_ALL_LIMIT = 30;
const MAX_SEARCH_ALL_LIMIT = 100;

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function readOptionalNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** Builds the canonical CloudFS repository reference for a workspace-scoped Memory repository. */
export function toCloudMemoryRepoRef(
  workspaceId: WorkspaceId,
  repo: Pick<MemoryRepoDoc, 'id' | 'ownerUserId' | 'visibility' | 'isArchived'>
): MemoryStorageRepoRef & { readonly workspaceId: WorkspaceId } {
  return {
    workspaceId,
    memoryId: repo.id,
    ownerUserId: repo.ownerUserId,
    scope: resolveMemoryRepoScope(repo),
  };
}

/** Projects any thrown error into the canonical Lody Memory error taxonomy and optional revision. */
export function normalizeMemoryError(error: unknown): {
  readonly code: MemoryStorageErrorCode;
  readonly message: string;
  readonly currentRevision?: number;
} {
  const message =
    error instanceof Error && error.message
      ? error.message
      : error &&
          typeof error === 'object' &&
          typeof (error as { message?: unknown }).message === 'string' &&
          (error as { message: string }).message
        ? (error as { message: string }).message
        : 'Memory storage request failed.';

  if (error && typeof error === 'object') {
    const record = error as {
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      name?: unknown;
      currentRevision?: unknown;
      revision?: unknown;
    };
    const currentRevision =
      readOptionalNonNegativeInt(record.currentRevision) ??
      readOptionalNonNegativeInt(record.revision);
    if (typeof record.code === 'string' && VALID_ERROR_CODES.has(record.code)) {
      return {
        code: record.code as MemoryStorageErrorCode,
        message,
        ...(currentRevision !== undefined ? { currentRevision } : {}),
      };
    }
    const status = typeof record.status === 'number' ? record.status : record.statusCode;
    if (record.name === 'ConflictError' || status === 409) {
      return {
        code: 'conflict',
        message,
        ...(currentRevision !== undefined ? { currentRevision } : {}),
      };
    }
    if (status === 404) return { code: 'not_found', message };
    if (status === 403) return { code: 'access_denied', message };
    if (status === 413) return { code: 'payload_too_large', message };
  }
  return { code: 'unavailable', message };
}

export function memoryErrorResponse(
  errorCode: MemoryStorageErrorCode,
  error: string,
  revision?: number
): Extract<MachineMemoryRepoResponse, { ok: false }> {
  return {
    type: 'machine/memory-repo',
    ok: false,
    errorCode,
    error,
    ...(revision !== undefined ? { revision } : {}),
  };
}

/**
 * Shared dispatcher for the 10 content, search, history, and status Lody Memory actions.
 *
 * Enforces `isMemoryRepoAccessibleToUser`, relative-path/prefix validation, `MEMORY.md` move/delete
 * protection, `MEMORY_FILE_MAX_BYTES`, deterministic `searchAll` ordering, and canonical error
 * normalization uniformly across both the CLI daemon and direct Cloud Memory UI paths.
 */
export async function executeMemoryContentAction(
  request: MemoryContentActionRequest,
  deps: MemoryContentActionDeps,
  signal?: AbortSignal
): Promise<MachineMemoryRepoResponse> {
  const requireAccessibleBackend = async (
    memoryId: MemoryRepoId,
    action: MemoryContentAction
  ): Promise<
    | { readonly ok: true; readonly backend: CloudMemoryRepoBackend }
    | { readonly ok: false; readonly response: Extract<MachineMemoryRepoResponse, { ok: false }> }
  > => {
    const repo = await deps.getRepoDoc(memoryId);
    if (!repo) {
      return {
        ok: false,
        response: memoryErrorResponse('not_found', `Memory repository not found: ${memoryId}`),
      };
    }
    if (!isMemoryRepoAccessibleToUser(repo, deps.requesterUserId)) {
      return {
        ok: false,
        response: memoryErrorResponse(
          'access_denied',
          `Access denied to memory repository: ${memoryId}`
        ),
      };
    }
    const backend = deps.resolveBackend(repo, action);
    if (!backend) {
      return {
        ok: false,
        response: memoryErrorResponse('unavailable', 'Memory storage backend is unavailable'),
      };
    }
    return { ok: true, backend };
  };

  try {
    switch (request.action) {
      case 'cloudStatus':
        return {
          type: 'machine/memory-repo',
          ok: true,
          cloudStatus: await deps.getCloudStatus(signal),
        };

      case 'listFiles': {
        const prefix = validateMemoryPrefix(request.prefix);
        if (!prefix.ok) return memoryErrorResponse('invalid_path', prefix.error);
        const resolved = await requireAccessibleBackend(request.memoryId, request.action);
        if (!resolved.ok) return resolved.response;
        const entries = await resolved.backend.list(prefix.prefix || undefined, signal);
        return { type: 'machine/memory-repo', ok: true, entries: [...entries] };
      }

      case 'readFile': {
        const path = validateMemoryRelativePath(request.path);
        if (!path.ok) return memoryErrorResponse('invalid_path', path.error);
        const resolved = await requireAccessibleBackend(request.memoryId, request.action);
        if (!resolved.ok) return resolved.response;
        const file = await resolved.backend.read(path.path, signal);
        return { type: 'machine/memory-repo', ok: true, file };
      }

      case 'writeFile': {
        deps.assertWritable?.(request.memoryId);
        const path = validateMemoryRelativePath(request.path);
        if (!path.ok) return memoryErrorResponse('invalid_path', path.error);
        if (UTF8_ENCODER.encode(request.content).byteLength > MEMORY_FILE_MAX_BYTES) {
          return memoryErrorResponse(
            'payload_too_large',
            `Memory file ${path.path} exceeds ${MEMORY_FILE_MAX_BYTES} bytes`
          );
        }
        const resolved = await requireAccessibleBackend(request.memoryId, request.action);
        if (!resolved.ok) return resolved.response;
        const writeResult = await resolved.backend.write(
          path.path,
          request.content,
          {
            ...(request.mode !== undefined ? { mode: request.mode } : {}),
            ...(request.expectedRevision !== undefined
              ? { expectedRevision: request.expectedRevision }
              : {}),
            ...(request.tags !== undefined ? { tags: request.tags } : {}),
            ...(request.description !== undefined ? { description: request.description } : {}),
          },
          signal
        );
        return { type: 'machine/memory-repo', ok: true, writeResult };
      }

      case 'moveFile': {
        deps.assertWritable?.(request.memoryId);
        const from = validateMemoryRelativePath(request.fromPath);
        if (!from.ok) return memoryErrorResponse('invalid_path', from.error);
        const to = validateMemoryRelativePath(request.toPath);
        if (!to.ok) return memoryErrorResponse('invalid_path', to.error);
        if (from.path === MEMORY_INDEX_FILE) {
          return memoryErrorResponse('invalid_path', 'MEMORY.md cannot be moved');
        }
        if (from.path === to.path) {
          return memoryErrorResponse('invalid_path', 'Source and destination paths must differ');
        }
        const resolved = await requireAccessibleBackend(request.memoryId, request.action);
        if (!resolved.ok) return resolved.response;
        const writeResult = await resolved.backend.move(
          from.path,
          to.path,
          {
            ...(request.overwrite !== undefined ? { overwrite: request.overwrite } : {}),
            ...(request.expectedRevision !== undefined
              ? { expectedRevision: request.expectedRevision }
              : {}),
          },
          signal
        );
        return { type: 'machine/memory-repo', ok: true, writeResult };
      }

      case 'deleteFile': {
        deps.assertWritable?.(request.memoryId);
        const path = validateMemoryRelativePath(request.path);
        if (!path.ok) return memoryErrorResponse('invalid_path', path.error);
        if (path.path === MEMORY_INDEX_FILE) {
          return memoryErrorResponse('invalid_path', 'MEMORY.md cannot be deleted');
        }
        const resolved = await requireAccessibleBackend(request.memoryId, request.action);
        if (!resolved.ok) return resolved.response;
        const { deleted } = await resolved.backend.delete(
          path.path,
          {
            ...(request.expectedRevision !== undefined
              ? { expectedRevision: request.expectedRevision }
              : {}),
          },
          signal
        );
        return { type: 'machine/memory-repo', ok: true, deleted };
      }

      case 'search': {
        const prefix = validateMemoryPrefix(request.prefix);
        if (!prefix.ok) return memoryErrorResponse('invalid_path', prefix.error);
        const resolved = await requireAccessibleBackend(request.memoryId, request.action);
        if (!resolved.ok) return resolved.response;
        const hits = await resolved.backend.search(
          {
            query: request.query,
            ...(prefix.prefix ? { prefix: prefix.prefix } : {}),
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
          },
          signal
        );
        return { type: 'machine/memory-repo', ok: true, hits: [...hits] };
      }

      case 'searchAll': {
        const query = request.query.trim();
        if (!deps.requesterUserId || !query) {
          return { type: 'machine/memory-repo', ok: true, hits: [] };
        }
        const limit = Math.min(
          MAX_SEARCH_ALL_LIMIT,
          Math.max(1, Math.floor(request.limit ?? DEFAULT_SEARCH_ALL_LIMIT))
        );
        const repos = (await deps.listAccessibleRepos()).filter((repo) =>
          isMemoryRepoAccessibleToUser(repo, deps.requesterUserId)
        );
        const hits: MemoryStorageSearchHit[] = [];
        for (const repo of repos) {
          if (signal?.aborted) {
            return memoryErrorResponse('unavailable', 'Memory search aborted');
          }
          const backend = deps.resolveBackend(repo, 'searchAll');
          if (!backend) continue;
          try {
            const repoHits = await backend.search({ query, limit }, signal);
            for (const hit of repoHits) {
              hits.push({ ...hit, memoryId: repo.id });
            }
          } catch (error) {
            if (signal?.aborted) {
              return memoryErrorResponse('unavailable', 'Memory search aborted');
            }
            deps.onSearchRepoError?.(repo, error);
          }
        }
        hits.sort(
          (left, right) =>
            (right.score ?? 0) - (left.score ?? 0) ||
            compareCodeUnits(left.memoryId ?? '', right.memoryId ?? '') ||
            compareCodeUnits(left.path, right.path) ||
            (left.line ?? 0) - (right.line ?? 0)
        );
        return { type: 'machine/memory-repo', ok: true, hits: hits.slice(0, limit) };
      }

      case 'listHistory': {
        const path = request.path !== undefined ? validateMemoryRelativePath(request.path) : null;
        if (path && !path.ok) return memoryErrorResponse('invalid_path', path.error);
        const resolved = await requireAccessibleBackend(request.memoryId, request.action);
        if (!resolved.ok) return resolved.response;
        const commits = await resolved.backend.listHistory(
          {
            ...(path ? { path: path.path } : {}),
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
          },
          signal
        );
        return { type: 'machine/memory-repo', ok: true, commits: [...commits] };
      }

      case 'revertCommit': {
        deps.assertWritable?.(request.memoryId);
        if (!MEMORY_REPO_COMMIT_ID_PATTERN.test(request.sha)) {
          return memoryErrorResponse('invalid_path', `Invalid commit identifier: ${request.sha}`);
        }
        const path = request.path !== undefined ? validateMemoryRelativePath(request.path) : null;
        if (path && !path.ok) return memoryErrorResponse('invalid_path', path.error);
        const resolved = await requireAccessibleBackend(request.memoryId, request.action);
        if (!resolved.ok) return resolved.response;
        const { restoredFiles } = await resolved.backend.revertCommit(
          request.sha,
          path ? { path: path.path } : undefined,
          signal
        );
        return { type: 'machine/memory-repo', ok: true, restoredFiles };
      }
    }
  } catch (error) {
    const normalized = normalizeMemoryError(error);
    return memoryErrorResponse(normalized.code, normalized.message, normalized.currentRevision);
  }
}
