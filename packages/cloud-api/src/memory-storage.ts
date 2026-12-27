import { z } from 'zod';
import {
  MEMORY_REPO_COMMIT_ID_PATTERN,
  MemoryRepoErrorCodeSchema,
  MemoryRepoStatusSchema,
  type MemoryRepoCommit,
  type MemoryRepoEntry,
  type MemoryRepoErrorCode,
  type MemoryRepoFile,
  type MemoryRepoSearchHit,
  type MemoryRepoStat,
  type MemoryRepoStatus,
  type MemoryRepoWriteMode,
  type MemoryRepoWriteResult,
} from '@lody/shared/memory-repo';

/** Canonical storage DTO aliases re-exported from `@lody/shared`. */
export type MemoryStorageEntry = MemoryRepoEntry;
export type MemoryStorageStat = MemoryRepoStat;
export type MemoryStorageReadResult = MemoryRepoFile;
export type MemoryStorageWriteMode = MemoryRepoWriteMode;
export type MemoryStorageWriteResult = MemoryRepoWriteResult;
export type MemoryStorageSearchHit = MemoryRepoSearchHit;
export type MemoryStorageStatus = MemoryRepoStatus;
export type MemoryStorageErrorCode = MemoryRepoErrorCode;
export type MemoryStorageCommit = MemoryRepoCommit;

export type MemoryStorageWriteOptions = {
  mode?: MemoryStorageWriteMode;
  /** Omitted or `-1` performs an unconditional write, `0` requires creation, and a positive integer performs a CAS update. */
  expectedRevision?: number;
  tags?: readonly string[];
  description?: string;
};

export type MemoryStorageBatchWriteItem = {
  readonly path: string;
  readonly content: string;
  readonly tags?: readonly string[];
  readonly description?: string;
};

export type MemoryStorageMoveOptions = {
  overwrite?: boolean;
  expectedRevision?: number;
};

export type MemoryStorageDeleteOptions = {
  expectedRevision?: number;
};

export type MemoryStorageSearchOptions = {
  query: string;
  prefix?: string;
  limit?: number;
};

export type MemoryStorageHistoryOptions = {
  readonly path?: string;
  readonly limit?: number;
};

export type MemoryStorageRevertOptions = {
  readonly path?: string;
};

export type MemoryStorageRevertResult = {
  readonly restoredFiles: number;
};

export type MemoryStorageRepoScope = 'private' | 'shared';

export type MemoryStorageRepoRef = {
  readonly workspaceId: string;
  readonly memoryId: string;
  readonly ownerUserId: string;
  readonly scope: MemoryStorageRepoScope;
};

export type MemoryStorageMoveScopeInput = {
  readonly workspaceId: string;
  readonly memoryId: string;
  readonly ownerUserId: string;
  readonly fromScope: MemoryStorageRepoScope;
  readonly toScope: MemoryStorageRepoScope;
};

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

/** Maps a repository's visibility and archive state to its CloudFS isolation namespace. */
export function resolveMemoryRepoScope(repo: {
  readonly visibility: 'private' | 'workspace';
  readonly isArchived?: boolean;
}): MemoryStorageRepoScope {
  return repo.isArchived === true || repo.visibility === 'private' ? 'private' : 'shared';
}

const SAFE_NAMESPACE_SEGMENT_PATTERN = /^[^\s/\\:\x00-\x1f\x7f]{1,128}$/;

function formatMemoryNamespaceSuffix(
  ref: Pick<MemoryStorageRepoRef, 'scope' | 'ownerUserId' | 'memoryId'>
): string {
  const scope = ref.scope === 'shared' ? 'shared' : 'private';
  const ownerUserId = ref.ownerUserId.trim();
  if (
    !ownerUserId ||
    ownerUserId === '.' ||
    ownerUserId === '..' ||
    !SAFE_NAMESPACE_SEGMENT_PATTERN.test(ownerUserId)
  ) {
    throw new CloudMemoryHttpError('invalid_path', 'Invalid memory ownerUserId');
  }
  const memoryId = ref.memoryId.trim();
  if (
    !memoryId ||
    memoryId === '.' ||
    memoryId === '..' ||
    !SAFE_NAMESPACE_SEGMENT_PATTERN.test(memoryId)
  ) {
    throw new CloudMemoryHttpError('invalid_path', 'Invalid memoryId');
  }
  return `memories/${scope}/${ownerUserId}/${memoryId}`;
}

/** Builds the canonical CloudFS content directory prefix for a Memory repository. */
export function buildCloudMemoryContentPrefix(
  ref: Pick<MemoryStorageRepoRef, 'scope' | 'ownerUserId' | 'memoryId'>
): string {
  return `/${formatMemoryNamespaceSuffix(ref)}`;
}

/** Builds the canonical CloudFS immutable history prefix for a Memory repository. */
export function buildCloudMemoryHistoryPrefix(
  ref: Pick<MemoryStorageRepoRef, 'scope' | 'ownerUserId' | 'memoryId'>
): string {
  return `/_history/${formatMemoryNamespaceSuffix(ref)}`;
}

/**
 * Minimal CloudFS control-plane and proxy route contract shared across all CloudFS consumers
 * (Bot Memory, Workspace Artifacts, and Device-Unbound Projects).
 */
export const CLOUDFS_API_PREFIX = '/api/workspaces';

const cloudFsBase = (workspaceId: string) =>
  `${CLOUDFS_API_PREFIX}/${encodeURIComponent(workspaceId)}/cloudfs`;

export const cloudFsPaths = {
  /** `GET` → workspace CloudFS availability and provisioning status. */
  status: (workspaceId: string) => `${cloudFsBase(workspaceId)}/status`,
  /** `POST` `{ provision?, prefix?, access? }` → regional endpoint + short-lived TiDB FS token. */
  token: (workspaceId: string) => `${cloudFsBase(workspaceId)}/token`,
  /** Authorized proxy forwarding `/v1/fs/*` and `/v2/uploads/*` to the workspace regional endpoint. */
  proxyBase: (workspaceId: string) => `${cloudFsBase(workspaceId)}/proxy`,
} as const;

export type CloudFsTokenAccess = 'read' | 'read_write';

export type CloudFsTokenGrant = {
  readonly region: string;
  readonly endpoint: string;
  readonly token: string;
  readonly expiresAtMs: number;
};

/** Wire DTO schemas for CloudFS control-plane, Drive9 HTTP, and immutable history payloads. */
export const CloudFsStatusResponseSchema = MemoryRepoStatusSchema;

export const CloudFsTokenGrantSchema = z.object({
  region: z.string().min(1),
  endpoint: z.string().min(1),
  token: z.string().min(1),
  expiresAtMs: z.number().finite().positive(),
});

export const CloudFsWireErrorBodySchema = z.object({
  code: MemoryRepoErrorCodeSchema.optional(),
  error: z.string().optional(),
  message: z.string().optional(),
  server_revision: z.number().int().nonnegative().optional(),
  currentRevision: z.number().int().nonnegative().optional(),
});

export const CloudFsWireListEntrySchema = z.object({
  name: z.string(),
  size: z.number().int().nonnegative().default(0),
  isDir: z.boolean().default(false),
  mtime: z.number().finite().optional(),
  revision: z.number().int().nonnegative().optional(),
});

export const CloudFsWireListResponseSchema = z.object({
  entries: z.array(CloudFsWireListEntrySchema).default([]),
  next: z.string().default(''),
});

export const CloudFsWireSearchItemSchema = z.object({
  path: z.string(),
  size_bytes: z.number().int().nonnegative().default(0),
  score: z.number().finite().optional(),
  snippet: z.string().optional(),
  line: z.number().int().nonnegative().optional(),
});

export const CloudFsWireSearchListSchema = z.array(CloudFsWireSearchItemSchema).nullable();

export const CloudFsWireWriteResponseSchema = z.object({
  revision: z.number().int().nonnegative().optional(),
});

export const CloudFsWireUploadPlanV2Schema = z.object({
  upload_id: z.string().min(1),
  part_size: z.number().int().positive(),
  total_parts: z.number().int().positive(),
});

export const CloudFsWirePartUploadResponseSchema = z.object({
  number: z.number().int().positive(),
  etag: z.string(),
});

export const CloudFsFileMetaSchema = z.object({
  tags: z.array(z.string()).optional(),
  description: z.string().optional(),
});
export type CloudFsFileMeta = z.infer<typeof CloudFsFileMetaSchema>;

export const CloudFsHistoryCommitSummarySchema = z.object({
  sha: z.string().regex(MEMORY_REPO_COMMIT_ID_PATTERN),
  parentSha: z.string().regex(MEMORY_REPO_COMMIT_ID_PATTERN).optional(),
  shortSha: z.string().min(1).max(24),
  message: z.string(),
  authorName: z.string(),
  authorEmail: z.string(),
  timestamp: z.string(),
  touchedPaths: z.array(z.string()).default([]),
});
export type CloudFsHistoryCommitSummary = z.infer<typeof CloudFsHistoryCommitSummarySchema>;

export const CloudFsSnapshotCommitDocSchema = CloudFsHistoryCommitSummarySchema.extend({
  v: z.literal(1),
  tree: z.record(z.string(), z.string()).default({}),
});
export type CloudFsSnapshotCommitDoc = z.infer<typeof CloudFsSnapshotCommitDocSchema>;

export const CloudFsHistoryHeadDocSchema = z.object({
  v: z.literal(1),
  headSha: z.string().regex(MEMORY_REPO_COMMIT_ID_PATTERN),
  tree: z.record(z.string(), z.string()).default({}),
  /** Highest recorded Drive9 file revision per path; prevents out-of-order writers regressing HEAD. */
  treeRevisions: z.record(z.string(), z.number().int().nonnegative()).default({}),
  /** Memory business metadata (`tags`, `description`) stored per path independently of Drive9 headers. */
  fileMeta: z.record(z.string(), CloudFsFileMetaSchema).default({}),
  /** Most recent commit summaries inlined newest-first so `listHistory` resolves in 1 RTT. */
  recentCommits: z.array(CloudFsHistoryCommitSummarySchema).default([]),
});
export type CloudFsHistoryHeadDoc = z.infer<typeof CloudFsHistoryHeadDocSchema>;
