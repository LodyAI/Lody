import { z } from 'zod';
import {
  MEMORY_MAX_PATH_LENGTH,
  MEMORY_REPO_COMMIT_ID_PATTERN,
  type MemoryRepoVisibility,
} from '@lody/shared';

export type MemoryStorageEntry = {
  path: string;
  kind: 'file' | 'directory';
  sizeBytes: number;
  revision?: number;
  updatedAt?: number;
  tags?: string[];
  description?: string;
};

export type MemoryStorageStat = {
  path: string;
  kind: 'file' | 'directory';
  sizeBytes: number;
  revision: number;
  updatedAt: number;
  sha256?: string;
  tags?: string[];
  description?: string;
};

export type MemoryStorageReadResult = {
  path: string;
  content: string;
  sizeBytes: number;
  revision: number;
  updatedAt: number;
  sha256?: string;
  tags?: string[];
  description?: string;
};

export type MemoryStorageWriteMode = 'replace' | 'create' | 'append';

export type MemoryStorageActor = {
  readonly kind: 'user' | 'bot' | 'daemon';
  readonly botId?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly requesterUserId?: string;
};

export type MemoryStorageWriteOptions = {
  mode?: MemoryStorageWriteMode;
  /** Omitted or `-1` performs an unconditional write, `0` requires creation, and a positive integer performs a CAS update. */
  expectedRevision?: number;
  tags?: readonly string[];
  description?: string;
  actor?: MemoryStorageActor;
};

export type MemoryStorageWriteResult = {
  path: string;
  sizeBytes: number;
  revision: number;
  updatedAt: number;
  changed: boolean;
};

export type MemoryStorageMoveOptions = {
  overwrite?: boolean;
  expectedRevision?: number;
  actor?: MemoryStorageActor;
};

export type MemoryStorageDeleteOptions = {
  expectedRevision?: number;
  actor?: MemoryStorageActor;
};

export type MemoryStorageSearchOptions = {
  query: string;
  prefix?: string;
  limit?: number;
};

export type MemoryStorageSearchHit = {
  path: string;
  line?: number;
  snippet: string;
  score?: number;
  metadata?: Record<string, string>;
  links?: string[];
  memoryId?: string;
};

export type MemoryStorageFindOptions = {
  prefix?: string;
  name?: string;
  tag?: string;
};

export type MemoryStorageStatus = {
  available: boolean;
  provisioned: boolean;
  reason?: string;
};

export type MemoryStorageErrorCode =
  | 'not_found'
  | 'conflict'
  | 'invalid_path'
  | 'already_exists'
  | 'access_denied'
  | 'unavailable'
  | 'payload_too_large';

export type MemoryStorageCommit = {
  readonly sha: string;
  readonly shortSha: string;
  readonly message: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly timestamp: string;
};

export type MemoryStorageHistoryOptions = {
  readonly path?: string;
  readonly limit?: number;
};

export type MemoryStorageRevertOptions = {
  readonly path?: string;
  readonly actor?: MemoryStorageActor;
};

export type MemoryStorageRevertResult = {
  readonly restoredFiles: number;
};

export type MemoryStorageInitRepoFile = {
  readonly path: string;
  readonly content: string;
  readonly tags?: readonly string[];
  readonly description?: string;
};

export type MemoryStorageInitRepoInput = {
  readonly workspaceId: string;
  readonly memoryId: string;
  readonly ownerUserId: string;
  readonly visibility: MemoryRepoVisibility;
  readonly files: readonly MemoryStorageInitRepoFile[];
  readonly actor?: MemoryStorageActor;
};

export type MemoryStorageSyncRepoMetaInput = {
  readonly workspaceId: string;
  readonly memoryId: string;
  readonly ownerUserId: string;
  readonly visibility: MemoryRepoVisibility;
  readonly isArchived?: boolean;
};

export type MemoryStorageDeleteRepoInput = {
  readonly workspaceId: string;
  readonly memoryId: string;
};

export type MemoryStorageTransactionOp =
  | {
      op: 'write';
      path: string;
      content: string;
      options?: MemoryStorageWriteOptions;
    }
  | {
      op: 'move';
      fromPath: string;
      toPath: string;
      options?: MemoryStorageMoveOptions;
    }
  | {
      op: 'delete';
      path: string;
      options?: MemoryStorageDeleteOptions;
    };

/**
 * Public HTTP route contract for the hosted Cloud Memory business API.
 *
 * The hosted backend (outside this public repository) owns TiDB Cloud API keys,
 * lazy workspace provisioning, workspace mode (E2EE/unknown fail-closed) checks,
 * repository ownership/visibility authorization, `MEMORY.md` protection, CAS
 * revisions, and immutable `.history/` snapshots.
 */
export const CLOUD_MEMORY_API_PREFIX = '/api/workspaces';

const memoryBase = (workspaceId: string) =>
  `${CLOUD_MEMORY_API_PREFIX}/${encodeURIComponent(workspaceId)}/memory`;

const repoBase = (workspaceId: string, memoryId: string) =>
  `${memoryBase(workspaceId)}/repos/${encodeURIComponent(memoryId)}`;

export const cloudMemoryPaths = {
  status: (workspaceId: string) => `${memoryBase(workspaceId)}/status`,
  provision: (workspaceId: string) => `${memoryBase(workspaceId)}/provision`,
  initRepo: (workspaceId: string, memoryId: string) => `${repoBase(workspaceId, memoryId)}/init`,
  syncRepoMeta: (workspaceId: string, memoryId: string) =>
    `${repoBase(workspaceId, memoryId)}/meta`,
  deleteRepo: (workspaceId: string, memoryId: string) =>
    `${repoBase(workspaceId, memoryId)}/delete-repo`,
  stat: (workspaceId: string, memoryId: string) => `${repoBase(workspaceId, memoryId)}/stat`,
  list: (workspaceId: string, memoryId: string) => `${repoBase(workspaceId, memoryId)}/list`,
  read: (workspaceId: string, memoryId: string) => `${repoBase(workspaceId, memoryId)}/read`,
  write: (workspaceId: string, memoryId: string) => `${repoBase(workspaceId, memoryId)}/write`,
  move: (workspaceId: string, memoryId: string) => `${repoBase(workspaceId, memoryId)}/move`,
  delete: (workspaceId: string, memoryId: string) => `${repoBase(workspaceId, memoryId)}/delete`,
  search: (workspaceId: string, memoryId: string) => `${repoBase(workspaceId, memoryId)}/search`,
  find: (workspaceId: string, memoryId: string) => `${repoBase(workspaceId, memoryId)}/find`,
  history: (workspaceId: string, memoryId: string) => `${repoBase(workspaceId, memoryId)}/history`,
  revert: (workspaceId: string, memoryId: string) => `${repoBase(workspaceId, memoryId)}/revert`,
} as const;

const MemoryStorageErrorCodeValues = [
  'not_found',
  'conflict',
  'invalid_path',
  'already_exists',
  'access_denied',
  'unavailable',
  'payload_too_large',
] as const;

const ErrorCodeSchema = z.enum(MemoryStorageErrorCodeValues);

const StatusResponseSchema = z.object({
  available: z.boolean(),
  provisioned: z.boolean(),
  reason: z.string().optional(),
});

const EntrySchema = z.object({
  path: z.string().min(1).max(MEMORY_MAX_PATH_LENGTH),
  kind: z.enum(['file', 'directory']),
  sizeBytes: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative().optional(),
  updatedAt: z.number().finite().nonnegative().optional(),
  tags: z.array(z.string()).optional(),
  description: z.string().optional(),
});

const StatSchema = z.object({
  path: z.string().min(1).max(MEMORY_MAX_PATH_LENGTH),
  kind: z.enum(['file', 'directory']),
  sizeBytes: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().finite().nonnegative(),
  sha256: z.string().optional(),
  tags: z.array(z.string()).optional(),
  description: z.string().optional(),
});

/** Reads MUST carry a definite revision >= 1 so UI/MCP CAS saves never degrade to create-only (0). */
const ReadResultSchema = z.object({
  path: z.string().min(1).max(MEMORY_MAX_PATH_LENGTH),
  content: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  revision: z.number().int().min(1),
  updatedAt: z.number().finite().nonnegative(),
  sha256: z.string().optional(),
  tags: z.array(z.string()).optional(),
  description: z.string().optional(),
});

const WriteResultSchema = z.object({
  path: z.string().min(1).max(MEMORY_MAX_PATH_LENGTH),
  sizeBytes: z.number().int().nonnegative(),
  revision: z.number().int().min(1),
  updatedAt: z.number().finite().nonnegative(),
  changed: z.boolean(),
});

const SearchHitSchema = z.object({
  path: z.string().min(1).max(MEMORY_MAX_PATH_LENGTH),
  line: z.number().int().nonnegative().optional(),
  snippet: z.string(),
  score: z.number().finite().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  links: z.array(z.string()).optional(),
  memoryId: z.string().optional(),
});

const CommitSchema = z.object({
  sha: z.string().regex(MEMORY_REPO_COMMIT_ID_PATTERN),
  shortSha: z.string().min(1).max(24),
  message: z.string(),
  authorName: z.string(),
  authorEmail: z.string(),
  timestamp: z.string(),
});

const ErrorBodySchema = z.object({
  code: ErrorCodeSchema.optional(),
  errorCode: ErrorCodeSchema.optional(),
  error: z.string().optional(),
  message: z.string().optional(),
  currentRevision: z.number().int().nonnegative().optional(),
  revision: z.number().int().nonnegative().optional(),
});

export class CloudMemoryHttpError extends Error {
  readonly code: MemoryStorageErrorCode;
  readonly status?: number;
  readonly currentRevision?: number;

  constructor(
    code: MemoryStorageErrorCode,
    message: string,
    options?: { readonly status?: number; readonly currentRevision?: number }
  ) {
    super(message);
    this.name = 'CloudMemoryHttpError';
    this.code = code;
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    if (options?.currentRevision !== undefined) {
      this.currentRevision = options.currentRevision;
    }
  }
}

export interface CloudMemoryHttpClientOptions {
  readonly apiBaseUrl: string;
  readonly getBearerToken: () => Promise<string | null> | string | null;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly defaultActor?: MemoryStorageActor;
}

export interface CloudMemoryHttpRepoClient {
  stat(path: string, signal?: AbortSignal): Promise<MemoryStorageStat | null>;
  list(prefix?: string, signal?: AbortSignal): Promise<readonly MemoryStorageEntry[]>;
  read(path: string, signal?: AbortSignal): Promise<MemoryStorageReadResult>;
  write(
    path: string,
    content: string,
    options?: MemoryStorageWriteOptions,
    signal?: AbortSignal
  ): Promise<MemoryStorageWriteResult>;
  move(
    fromPath: string,
    toPath: string,
    options?: MemoryStorageMoveOptions,
    signal?: AbortSignal
  ): Promise<MemoryStorageWriteResult>;
  delete(
    path: string,
    options?: MemoryStorageDeleteOptions,
    signal?: AbortSignal
  ): Promise<{ readonly deleted: boolean }>;
  search(
    options: MemoryStorageSearchOptions,
    signal?: AbortSignal
  ): Promise<readonly MemoryStorageSearchHit[]>;
  find(
    options?: MemoryStorageFindOptions,
    signal?: AbortSignal
  ): Promise<readonly MemoryStorageEntry[]>;
  listHistory(
    options?: MemoryStorageHistoryOptions,
    signal?: AbortSignal
  ): Promise<readonly MemoryStorageCommit[]>;
  revertCommit(
    sha: string,
    options?: MemoryStorageRevertOptions,
    signal?: AbortSignal
  ): Promise<MemoryStorageRevertResult>;
}

export interface CloudMemoryHttpClient {
  getStatus(workspaceId: string, signal?: AbortSignal): Promise<MemoryStorageStatus>;
  ensureProvisioned(workspaceId: string, signal?: AbortSignal): Promise<MemoryStorageStatus>;
  initRepo(input: MemoryStorageInitRepoInput, signal?: AbortSignal): Promise<void>;
  syncRepoMeta(input: MemoryStorageSyncRepoMetaInput, signal?: AbortSignal): Promise<void>;
  deleteRepo(input: MemoryStorageDeleteRepoInput, signal?: AbortSignal): Promise<void>;
  openRepo(input: {
    readonly workspaceId: string;
    readonly memoryId: string;
  }): CloudMemoryHttpRepoClient;
}

const DEFAULT_CLOUD_MEMORY_TIMEOUT_MS = 15_000;

function mapStatusToErrorCode(status: number): MemoryStorageErrorCode {
  if (status === 400 || status === 422) return 'invalid_path';
  if (status === 401 || status === 403) return 'access_denied';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 413) return 'payload_too_large';
  return 'unavailable';
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  return AbortSignal.any([signal, timeoutSignal]);
}

function assertSecureApiBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CloudMemoryHttpError('unavailable', 'Invalid cloud memory API base URL');
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new CloudMemoryHttpError(
      'unavailable',
      'Cloud memory API base URL must use HTTPS (or loopback HTTP for local testing)'
    );
  }
  return rawUrl.replace(/\/+$/, '');
}

/**
 * Vendor-neutral HTTP client for the hosted Lody Cloud Memory API.
 *
 * Shared across Node CLI daemon (`cliToken`) and Desktop/Web (`sessionToken`),
 * enforcing strict response decoding so missing revisions or malformed payloads
 * fail closed instead of corrupting compare-and-swap writes.
 */
export function createCloudMemoryHttpClient(
  options: CloudMemoryHttpClientOptions
): CloudMemoryHttpClient {
  const baseUrl = assertSecureApiBaseUrl(options.apiBaseUrl);
  const runFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLOUD_MEMORY_TIMEOUT_MS;
  const defaultActor = options.defaultActor;

  async function requestJson<T>(
    method: 'GET' | 'POST',
    routePath: string,
    schema: z.ZodType<T>,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<T> {
    const token = await options.getBearerToken();
    if (!token) {
      throw new CloudMemoryHttpError('access_denied', 'Cloud memory authentication is unavailable');
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };
    const init: RequestInit = {
      method,
      headers,
      signal: combineSignal(signal, timeoutMs),
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await runFetch(`${baseUrl}${routePath}`, init);
    } catch (error) {
      throw new CloudMemoryHttpError(
        'unavailable',
        error instanceof Error ? error.message : 'Cloud memory network request failed'
      );
    }

    const rawJson = await response.json().catch(() => null);
    if (!response.ok) {
      const parsedError = ErrorBodySchema.safeParse(rawJson);
      const data = parsedError.success ? parsedError.data : undefined;
      const code = data?.code ?? data?.errorCode ?? mapStatusToErrorCode(response.status);
      const message =
        data?.error ?? data?.message ?? `Cloud memory request failed (HTTP ${response.status})`;
      const currentRevision = data?.currentRevision ?? data?.revision;
      throw new CloudMemoryHttpError(code, message, {
        status: response.status,
        ...(currentRevision !== undefined ? { currentRevision } : {}),
      });
    }

    const decoded = schema.safeParse(rawJson);
    if (!decoded.success) {
      throw new CloudMemoryHttpError(
        'unavailable',
        `Invalid cloud memory response: ${decoded.error.issues[0]?.message ?? 'schema mismatch'}`
      );
    }
    return decoded.data;
  }

  return {
    async getStatus(workspaceId, signal) {
      return await requestJson(
        'GET',
        cloudMemoryPaths.status(workspaceId),
        StatusResponseSchema,
        undefined,
        signal
      );
    },

    async ensureProvisioned(workspaceId, signal) {
      return await requestJson(
        'POST',
        cloudMemoryPaths.provision(workspaceId),
        StatusResponseSchema,
        {},
        signal
      );
    },

    async initRepo(input, signal) {
      await requestJson(
        'POST',
        cloudMemoryPaths.initRepo(input.workspaceId, input.memoryId),
        z.object({ ok: z.literal(true) }),
        {
          ownerUserId: input.ownerUserId,
          visibility: input.visibility,
          files: input.files,
          ...((input.actor ?? defaultActor) ? { actor: input.actor ?? defaultActor } : {}),
        },
        signal
      );
    },

    async syncRepoMeta(input, signal) {
      await requestJson(
        'POST',
        cloudMemoryPaths.syncRepoMeta(input.workspaceId, input.memoryId),
        z.object({ ok: z.literal(true) }),
        {
          ownerUserId: input.ownerUserId,
          visibility: input.visibility,
          ...(input.isArchived !== undefined ? { isArchived: input.isArchived } : {}),
        },
        signal
      );
    },

    async deleteRepo(input, signal) {
      await requestJson(
        'POST',
        cloudMemoryPaths.deleteRepo(input.workspaceId, input.memoryId),
        z.object({ deleted: z.boolean() }),
        {},
        signal
      );
    },

    openRepo({ workspaceId, memoryId }) {
      return {
        async stat(filePath, signal) {
          const result = await requestJson(
            'POST',
            cloudMemoryPaths.stat(workspaceId, memoryId),
            z.object({ stat: StatSchema.nullable() }),
            { path: filePath },
            signal
          );
          return result.stat;
        },

        async list(prefix, signal) {
          const result = await requestJson(
            'POST',
            cloudMemoryPaths.list(workspaceId, memoryId),
            z.object({ entries: z.array(EntrySchema) }),
            prefix !== undefined ? { prefix } : {},
            signal
          );
          return result.entries;
        },

        async read(filePath, signal) {
          const result = await requestJson(
            'POST',
            cloudMemoryPaths.read(workspaceId, memoryId),
            z.object({ file: ReadResultSchema }),
            { path: filePath },
            signal
          );
          return result.file;
        },

        async write(filePath, content, writeOptions, signal) {
          const actor = writeOptions?.actor ?? defaultActor;
          const result = await requestJson(
            'POST',
            cloudMemoryPaths.write(workspaceId, memoryId),
            z.object({ writeResult: WriteResultSchema }),
            {
              path: filePath,
              content,
              ...(writeOptions?.mode !== undefined ? { mode: writeOptions.mode } : {}),
              ...(writeOptions?.expectedRevision !== undefined
                ? { expectedRevision: writeOptions.expectedRevision }
                : {}),
              ...(writeOptions?.tags !== undefined ? { tags: [...writeOptions.tags] } : {}),
              ...(writeOptions?.description !== undefined
                ? { description: writeOptions.description }
                : {}),
              ...(actor ? { actor } : {}),
            },
            signal
          );
          return result.writeResult;
        },

        async move(fromPath, toPath, moveOptions, signal) {
          const actor = moveOptions?.actor ?? defaultActor;
          const result = await requestJson(
            'POST',
            cloudMemoryPaths.move(workspaceId, memoryId),
            z.object({ writeResult: WriteResultSchema }),
            {
              fromPath,
              toPath,
              ...(moveOptions?.overwrite !== undefined ? { overwrite: moveOptions.overwrite } : {}),
              ...(moveOptions?.expectedRevision !== undefined
                ? { expectedRevision: moveOptions.expectedRevision }
                : {}),
              ...(actor ? { actor } : {}),
            },
            signal
          );
          return result.writeResult;
        },

        async delete(filePath, deleteOptions, signal) {
          const actor = deleteOptions?.actor ?? defaultActor;
          return await requestJson(
            'POST',
            cloudMemoryPaths.delete(workspaceId, memoryId),
            z.object({ deleted: z.boolean() }),
            {
              path: filePath,
              ...(deleteOptions?.expectedRevision !== undefined
                ? { expectedRevision: deleteOptions.expectedRevision }
                : {}),
              ...(actor ? { actor } : {}),
            },
            signal
          );
        },

        async search(searchOptions, signal) {
          const result = await requestJson(
            'POST',
            cloudMemoryPaths.search(workspaceId, memoryId),
            z.object({ hits: z.array(SearchHitSchema) }),
            {
              query: searchOptions.query,
              ...(searchOptions.prefix !== undefined ? { prefix: searchOptions.prefix } : {}),
              ...(searchOptions.limit !== undefined ? { limit: searchOptions.limit } : {}),
            },
            signal
          );
          return result.hits;
        },

        async find(findOptions, signal) {
          const result = await requestJson(
            'POST',
            cloudMemoryPaths.find(workspaceId, memoryId),
            z.object({ entries: z.array(EntrySchema) }),
            {
              ...(findOptions?.prefix !== undefined ? { prefix: findOptions.prefix } : {}),
              ...(findOptions?.name !== undefined ? { name: findOptions.name } : {}),
              ...(findOptions?.tag !== undefined ? { tag: findOptions.tag } : {}),
            },
            signal
          );
          return result.entries;
        },

        async listHistory(historyOptions, signal) {
          const result = await requestJson(
            'POST',
            cloudMemoryPaths.history(workspaceId, memoryId),
            z.object({ commits: z.array(CommitSchema) }),
            {
              ...(historyOptions?.path !== undefined ? { path: historyOptions.path } : {}),
              ...(historyOptions?.limit !== undefined ? { limit: historyOptions.limit } : {}),
            },
            signal
          );
          return result.commits;
        },

        async revertCommit(sha, revertOptions, signal) {
          const actor = revertOptions?.actor ?? defaultActor;
          return await requestJson(
            'POST',
            cloudMemoryPaths.revert(workspaceId, memoryId),
            z.object({ restoredFiles: z.number().int().min(0) }),
            {
              sha,
              ...(revertOptions?.path !== undefined ? { path: revertOptions.path } : {}),
              ...(actor ? { actor } : {}),
            },
            signal
          );
        },
      };
    },
  };
}
