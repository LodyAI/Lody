import { z } from 'zod';
import {
  MEMORY_FILE_MAX_BYTES,
  MEMORY_HISTORY_DIR,
  MEMORY_INDEX_FILE,
  MEMORY_REPO_COMMIT_ID_PATTERN,
  validateMemoryPrefix,
  validateMemoryRelativePath,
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
  region?: string;
  endpoint?: string;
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

export type MemoryStorageRepoScope = 'private' | 'shared';

export type MemoryStorageRepoRef = {
  readonly workspaceId: string;
  readonly memoryId: string;
  readonly ownerUserId: string;
  readonly scope: MemoryStorageRepoScope;
};

export type MemoryStorageDeleteRepoInput = MemoryStorageRepoRef;

export type MemoryStorageMoveScopeInput = {
  readonly workspaceId: string;
  readonly memoryId: string;
  readonly ownerUserId: string;
  readonly fromScope: MemoryStorageRepoScope;
  readonly toScope: MemoryStorageRepoScope;
};

/** Maps a repository's visibility and archive state to its CloudFS isolation namespace. */
export function resolveMemoryRepoScope(repo: {
  readonly visibility: 'private' | 'workspace';
  readonly isArchived?: boolean;
}): MemoryStorageRepoScope {
  return repo.isArchived === true || repo.visibility === 'private' ? 'private' : 'shared';
}

const SAFE_NAMESPACE_SEGMENT_PATTERN = /^[^\s/\\:\x00-\x1f\x7f]{1,128}$/;

function assertNamespaceSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    !SAFE_NAMESPACE_SEGMENT_PATTERN.test(trimmed)
  ) {
    throw new CloudMemoryHttpError('invalid_path', `Invalid ${label}`);
  }
  return trimmed;
}

/** Builds the canonical CloudFS content directory prefix for a Memory repository. */
export function buildCloudMemoryContentPrefix(
  ref: Pick<MemoryStorageRepoRef, 'scope' | 'ownerUserId' | 'memoryId'>
): string {
  const scope = ref.scope === 'shared' ? 'shared' : 'private';
  const ownerUserId = assertNamespaceSegment(ref.ownerUserId, 'memory ownerUserId');
  const memoryId = assertNamespaceSegment(ref.memoryId, 'memoryId');
  return `/memories/${scope}/${ownerUserId}/${memoryId}`;
}

/** Builds the canonical CloudFS immutable history prefix for a Memory repository. */
export function buildCloudMemoryHistoryPrefix(
  ref: Pick<MemoryStorageRepoRef, 'scope' | 'ownerUserId' | 'memoryId'>
): string {
  const scope = ref.scope === 'shared' ? 'shared' : 'private';
  const ownerUserId = assertNamespaceSegment(ref.ownerUserId, 'memory ownerUserId');
  const memoryId = assertNamespaceSegment(ref.memoryId, 'memoryId');
  return `/_history/memories/${scope}/${ownerUserId}/${memoryId}`;
}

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
 * Minimal control-plane route contract shared across all CloudFS consumers
 * (Bot Memory, Workspace Artifacts, and Device-Unbound Projects).
 *
 * The private backend owns TiDB Cloud API keys, lazy workspace provisioning,
 * E2EE/unknown-mode rejection, and scoped token minting — with zero business
 * tables or per-domain storage endpoints.
 */
export const CLOUDFS_API_PREFIX = '/api/workspaces';

const cloudFsBase = (workspaceId: string) =>
  `${CLOUDFS_API_PREFIX}/${encodeURIComponent(workspaceId)}/cloudfs`;

export const cloudFsPaths = {
  /** `GET` → workspace CloudFS availability and provisioning status. */
  status: (workspaceId: string) => `${cloudFsBase(workspaceId)}/status`,
  /** `POST` `{ provision?, prefix?, access? }` → regional endpoint + short-lived TiDB FS token. */
  token: (workspaceId: string) => `${cloudFsBase(workspaceId)}/token`,
  /** Optional browser-CORS passthrough forwarding `/v1/fs/*` verbatim to the workspace regional endpoint. */
  proxyBase: (workspaceId: string) => `${cloudFsBase(workspaceId)}/proxy`,
} as const;

export type CloudFsTokenAccess = 'read' | 'read_write';

export type CloudFsTokenGrant = {
  readonly region: string;
  readonly endpoint: string;
  readonly token: string;
  readonly expiresAtMs: number;
};

export interface CloudFsControlClient {
  getStatus(workspaceId: string, signal?: AbortSignal): Promise<MemoryStorageStatus>;
  mintToken(
    input: {
      readonly workspaceId: string;
      readonly provision?: boolean;
      readonly prefix?: string;
      readonly access?: CloudFsTokenAccess;
    },
    signal?: AbortSignal
  ): Promise<CloudFsTokenGrant>;
}

const StatusResponseSchema = z.object({
  available: z.boolean(),
  provisioned: z.boolean(),
  region: z.string().min(1).optional(),
  endpoint: z.string().min(1).optional(),
  reason: z.string().optional(),
});

const TokenGrantSchema = z.object({
  region: z.string().min(1),
  endpoint: z.string().min(1),
  token: z.string().min(1),
  expiresAtMs: z.number().finite().positive(),
});

const WireErrorBodySchema = z.object({
  code: z
    .enum([
      'not_found',
      'conflict',
      'invalid_path',
      'already_exists',
      'access_denied',
      'unavailable',
      'payload_too_large',
    ])
    .optional(),
  error: z.string().optional(),
  message: z.string().optional(),
  server_revision: z.number().int().nonnegative().optional(),
  currentRevision: z.number().int().nonnegative().optional(),
});

const WireListEntrySchema = z.object({
  name: z.string(),
  size: z.number().int().nonnegative().default(0),
  isDir: z.boolean().default(false),
  mtime: z.number().finite().optional(),
  revision: z.number().int().nonnegative().optional(),
});

const WireListResponseSchema = z.object({
  entries: z.array(WireListEntrySchema).default([]),
  next: z.string().default(''),
});

const WireSearchItemSchema = z.object({
  path: z.string(),
  size_bytes: z.number().int().nonnegative().default(0),
  score: z.number().finite().optional(),
  snippet: z.string().optional(),
  line: z.number().int().nonnegative().optional(),
});

const WireWriteResponseSchema = z.object({
  revision: z.number().int().nonnegative().optional(),
});

const WireUploadPlanV2Schema = z.object({
  upload_id: z.string().min(1),
  part_size: z.number().int().positive(),
  total_parts: z.number().int().positive(),
});

const WirePresignedPartSchema = z.object({
  number: z.number().int().positive(),
  url: z.string().min(1),
  size: z.number().int().nonnegative(),
  headers: z.record(z.string(), z.unknown()).optional(),
});

const WirePresignBatchResponseSchema = z.object({
  parts: z.array(WirePresignedPartSchema).default([]),
});

const SnapshotCommitDocSchema = z.object({
  v: z.literal(1),
  sha: z.string().regex(MEMORY_REPO_COMMIT_ID_PATTERN),
  parentSha: z.string().regex(MEMORY_REPO_COMMIT_ID_PATTERN).optional(),
  shortSha: z.string().min(1).max(24),
  message: z.string(),
  authorName: z.string(),
  authorEmail: z.string(),
  timestamp: z.string(),
  touchedPaths: z.array(z.string()).default([]),
  tree: z.record(z.string(), z.string()).default({}),
});

type SnapshotCommitDoc = z.infer<typeof SnapshotCommitDocSchema>;

const HistoryHeadDocSchema = z.object({
  v: z.literal(1),
  headSha: z.string().regex(MEMORY_REPO_COMMIT_ID_PATTERN),
  tree: z.record(z.string(), z.string()).default({}),
});

type HistoryHeadDoc = z.infer<typeof HistoryHeadDocSchema>;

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

export interface CloudFsControlHttpClientOptions {
  readonly apiBaseUrl: string;
  readonly getBearerToken: () => Promise<string | null> | string | null;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface CloudFsMemoryStoragePortOptions {
  /**
   * Lody backend API base URL hosting `/api/workspaces/:workspaceId/cloudfs/{status,token,proxy/*}`.
   * All Memory data-plane requests route through `/cloudfs/proxy/*` so private repository
   * isolation, immutable `/_history/` append-only guarantees, and `MEMORY.md` protection are
   * enforced server-side without minting workspace-root Drive9 write tokens.
   */
  readonly apiBaseUrl?: string;
  readonly getBearerToken?: () => Promise<string | null> | string | null;
  readonly controlPlane?: CloudFsControlClient;
  /** Alternative form supplying the proxy base and bearer provider separately from `controlPlane`. */
  readonly proxy?: {
    readonly apiBaseUrl: string;
    readonly getBearerToken: () => Promise<string | null> | string | null;
  };
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly defaultActor?: MemoryStorageActor;
  /** Byte threshold at or above which writes use Drive9 `/v2/uploads/*` multipart uploads (default 50,000). */
  readonly inlineThresholdBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_INLINE_THRESHOLD_BYTES = 50_000;
const PRESIGN_BATCH_WINDOW = 8;
const MAX_CONSISTENT_READ_ATTEMPTS = 3;
const MAX_HISTORY_CAS_ATTEMPTS = 6;
const MAX_HISTORY_CHAIN_SCAN = 200;
const LIST_PAGE_LIMIT = 10_000;
const DEFAULT_HISTORY_LIMIT = 20;
const MAX_HISTORY_LIMIT = 50;
const MAX_WALK_DEPTH = 32;
const HISTORY_AUTHOR_NAME = 'Lody Memory';
const HISTORY_AUTHOR_EMAIL = 'memory@lody.local';
const UTF8_ENCODER = new TextEncoder();

function sanitizeUrlForError(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '<redacted-url>';
  }
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  return AbortSignal.any([signal, timeoutSignal]);
}

function assertSecureOrigin(rawUrl: string, label: string, rejectGlobalDrive9 = false): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CloudMemoryHttpError('unavailable', `Invalid ${label} URL`);
  }
  const host = parsed.hostname.toLowerCase();
  if (rejectGlobalDrive9 && host === 'api.drive9.ai') {
    throw new CloudMemoryHttpError(
      'unavailable',
      'TiDB Cloud Filesystem requires a regional *.drive9.ai endpoint; https://api.drive9.ai is invalid'
    );
  }
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new CloudMemoryHttpError(
      'unavailable',
      `${label} must use HTTPS (or loopback HTTP for local testing)`
    );
  }
  return rawUrl.replace(/\/+$/, '');
}

function encodeRemotePath(absolutePath: string): string {
  const trimmed = absolutePath.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '/';
  return `/${trimmed
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')}`;
}

function normalizeMtimeMs(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  const parsed = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.abs(parsed) < 10_000_000_000 ? Math.floor(parsed * 1000) : Math.floor(parsed);
}

function parseOptionalIntHeader(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (!raw) return undefined;
  const num = Number(raw.trim());
  return Number.isInteger(num) && num >= 0 ? num : undefined;
}

function toBase64Url(text: string): string {
  const bytes = UTF8_ENCODER.encode(text);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function attachSourcePathHeader(
  headers: Record<string, string>,
  headerName: string,
  absolutePath: string
): void {
  const asciiSafe = /^[\x20-\x7e]+$/.test(absolutePath);
  if (asciiSafe) {
    headers[headerName] = absolutePath;
  } else {
    headers[headerName] = toBase64Url(absolutePath);
    headers['X-Dat9-Path-Encoding'] = 'base64url';
  }
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = UTF8_ENCODER.encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

let snapshotSequence = 0;

function generateSnapshotId(nowMs: number): string {
  const iso = new Date(nowMs).toISOString();
  const compact = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  const millis = String(Math.max(0, Math.floor(nowMs) % 1000)).padStart(3, '0');
  snapshotSequence = (snapshotSequence + 1) & 0xffff;
  const seq = snapshotSequence.toString(16).padStart(4, '0');
  const bytes = new Uint8Array(3);
  globalThis.crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${compact}-${millis}${seq}${rand}`;
}

function mapHttpError(status: number, rawBody: unknown): CloudMemoryHttpError {
  const parsed = WireErrorBodySchema.safeParse(rawBody);
  const data = parsed.success ? parsed.data : undefined;
  const message = data?.error ?? data?.message ?? `Cloud storage request failed (HTTP ${status})`;
  const lower = message.toLowerCase();
  const currentRevision = data?.currentRevision ?? data?.server_revision;

  if (data?.code) {
    return new CloudMemoryHttpError(data.code, message, {
      status,
      ...(currentRevision !== undefined ? { currentRevision } : {}),
    });
  }
  if (status === 401 || status === 403) {
    return new CloudMemoryHttpError('access_denied', message, { status });
  }
  if (status === 404) {
    return new CloudMemoryHttpError('not_found', message, { status });
  }
  if (status === 409) {
    const code: MemoryStorageErrorCode =
      currentRevision !== undefined || lower.includes('revision') ? 'conflict' : 'already_exists';
    return new CloudMemoryHttpError(code, message, {
      status,
      ...(currentRevision !== undefined ? { currentRevision } : {}),
    });
  }
  if (status === 413) {
    return new CloudMemoryHttpError('payload_too_large', message, { status });
  }
  if (status === 400 || status === 422) {
    return new CloudMemoryHttpError('invalid_path', message, { status });
  }
  return new CloudMemoryHttpError('unavailable', message, { status });
}

function isHiddenMemorySegment(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === '.git' || lower === MEMORY_HISTORY_DIR || name.startsWith('.lody-tmp-');
}

function rebaseFromRepoPrefix(remotePath: string, repoPrefix: string): string | null {
  const clean = remotePath.trim().replace(/^\/+|\/+$/g, '');
  const prefix = repoPrefix.replace(/^\/+|\/+$/g, '');
  if (!clean.startsWith(`${prefix}/`)) return null;
  const relative = clean.slice(prefix.length + 1);
  const validated = validateMemoryRelativePath(relative);
  return validated.ok ? validated.path : null;
}

/**
 * Thin HTTP client for the 2-endpoint CloudFS control plane (`status` + `token`).
 *
 * The hosted backend owns only workspace provisioning and token minting; it needs
 * no Memory business tables or per-domain endpoints.
 */
export function createCloudFsControlHttpClient(
  options: CloudFsControlHttpClientOptions
): CloudFsControlClient {
  const baseUrl = assertSecureOrigin(options.apiBaseUrl, 'CloudFS control-plane API base');
  const runFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function callControl<T>(
    method: 'GET' | 'POST',
    routePath: string,
    schema: z.ZodType<T>,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<T> {
    const bearer = await options.getBearerToken();
    if (!bearer) {
      throw new CloudMemoryHttpError('access_denied', 'CloudFS authentication is unavailable');
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${bearer}`,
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
        error instanceof Error ? error.message : 'CloudFS control-plane request failed'
      );
    }
    const json = await response.json().catch(() => null);
    if (!response.ok) {
      throw mapHttpError(response.status, json);
    }
    const decoded = schema.safeParse(json);
    if (!decoded.success) {
      throw new CloudMemoryHttpError(
        'unavailable',
        `Invalid CloudFS control-plane response: ${decoded.error.issues[0]?.message ?? 'schema mismatch'}`
      );
    }
    return decoded.data;
  }

  return {
    async getStatus(workspaceId, signal) {
      return await callControl(
        'GET',
        cloudFsPaths.status(workspaceId),
        StatusResponseSchema,
        undefined,
        signal
      );
    },
    async mintToken(input, signal) {
      const grant = await callControl(
        'POST',
        cloudFsPaths.token(input.workspaceId),
        TokenGrantSchema,
        {
          ...(input.provision !== undefined ? { provision: input.provision } : {}),
          ...(input.prefix !== undefined ? { prefix: input.prefix } : {}),
          ...(input.access !== undefined ? { access: input.access } : {}),
        },
        signal
      );
      return {
        ...grant,
        endpoint: assertSecureOrigin(grant.endpoint, 'TiDB Cloud Filesystem endpoint', true),
      };
    },
  };
}

export interface CloudFsMemoryRepoBackend {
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

export interface CloudFsMemoryStoragePort {
  getStatus(workspaceId: string, signal?: AbortSignal): Promise<MemoryStorageStatus>;
  ensureProvisioned(workspaceId: string, signal?: AbortSignal): Promise<MemoryStorageStatus>;
  deleteRepo(input: MemoryStorageDeleteRepoInput, signal?: AbortSignal): Promise<void>;
  moveRepoScope(input: MemoryStorageMoveScopeInput, signal?: AbortSignal): Promise<void>;
  openRepo(input: MemoryStorageRepoRef): CloudFsMemoryRepoBackend;
}

/**
 * Pure open-source Lody Memory storage adapter talking to Drive9 / TiDB Cloud Filesystem
 * `/v1/fs/*` and `/v2/uploads/*` through the workspace CloudFS proxy boundary.
 *
 * Keeps all Memory business semantics (`MEMORY.md` protection, `HEAD -> GET -> HEAD`
 * consistent CAS revisions, Drive9 `/v2/uploads/*` multipart uploads at >= 50,000 bytes,
 * ordered CAS `.history/HEAD.json` snapshots under `/_history/memories/<scope>/<owner>/<id>`,
 * forward-commit restore, and `.git`/`.history` filtering) in open-source Lody without
 * requiring business tables in Convex.
 */
export function createCloudFsMemoryStoragePort(
  options: CloudFsMemoryStoragePortOptions
): CloudFsMemoryStoragePort {
  const runFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const inlineThresholdBytes = Math.max(
    1,
    Math.floor(options.inlineThresholdBytes ?? DEFAULT_INLINE_THRESHOLD_BYTES)
  );
  const proxyApiBase = options.proxy?.apiBaseUrl ?? options.apiBaseUrl;
  const rawGetBearer = options.proxy?.getBearerToken ?? options.getBearerToken;
  if (!proxyApiBase || !rawGetBearer) {
    throw new CloudMemoryHttpError(
      'unavailable',
      'CloudFS memory storage requires apiBaseUrl and getBearerToken (or proxy configuration)'
    );
  }
  const proxyGetBearer = rawGetBearer;
  const proxyBaseOrigin = assertSecureOrigin(proxyApiBase, 'CloudFS proxy API base');
  const controlPlane: CloudFsControlClient =
    options.controlPlane ??
    createCloudFsControlHttpClient({
      apiBaseUrl: proxyBaseOrigin,
      getBearerToken: proxyGetBearer,
      fetch: runFetch,
      timeoutMs,
    });

  /** Executes one Drive9 HTTP request through the workspace CloudFS proxy boundary. */
  async function drive9Fetch(
    workspaceId: string,
    pathAndQuery: string,
    init: {
      readonly method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE';
      readonly headers?: Record<string, string>;
      readonly body?: string | Uint8Array;
      readonly signal?: AbortSignal;
    }
  ): Promise<Response> {
    const bearer = await proxyGetBearer();
    if (!bearer) {
      throw new CloudMemoryHttpError('access_denied', 'CloudFS authentication is unavailable');
    }
    const targetUrl = `${proxyBaseOrigin}${cloudFsPaths.proxyBase(workspaceId)}${pathAndQuery}`;
    try {
      return await runFetch(targetUrl, {
        method: init.method,
        headers: { ...(init.headers ?? {}), Authorization: `Bearer ${bearer}` },
        ...(init.body !== undefined ? { body: init.body as BodyInit } : {}),
        signal: combineSignal(init.signal, timeoutMs),
      });
    } catch (error) {
      throw new CloudMemoryHttpError(
        'unavailable',
        error instanceof Error ? error.message : 'CloudFS proxy request failed'
      );
    }
  }

  async function ensureOk(response: Response, rejectAccepted = false): Promise<Response> {
    if (response.ok && (!rejectAccepted || response.status !== 202)) {
      return response;
    }
    const raw = await response.json().catch(() => null);
    if (rejectAccepted && response.status === 202) {
      throw new CloudMemoryHttpError(
        'unavailable',
        'Cloud storage returned 202 Accepted instead of completing write',
        { status: 202 }
      );
    }
    throw mapHttpError(response.status, raw);
  }

  async function abortUploadV2BestEffort(workspaceId: string, uploadId: string): Promise<void> {
    try {
      await drive9Fetch(workspaceId, `/v2/uploads/${encodeURIComponent(uploadId)}/abort`, {
        method: 'POST',
      });
    } catch {
      // Best-effort abort so server-side upload reservations are released.
    }
  }

  async function presignSinglePartV2(
    workspaceId: string,
    uploadId: string,
    partNumber: number,
    signal?: AbortSignal
  ): Promise<z.infer<typeof WirePresignedPartSchema>> {
    const response = await drive9Fetch(
      workspaceId,
      `/v2/uploads/${encodeURIComponent(uploadId)}/presign`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ part_number: partNumber }),
        signal,
      }
    );
    await ensureOk(response, true);
    const parsed = WirePresignedPartSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) {
      throw new CloudMemoryHttpError('unavailable', 'Malformed Drive9 v2 presign response');
    }
    return parsed.data;
  }

  async function putPresignedPartV2(
    workspaceId: string,
    uploadId: string,
    part: z.infer<typeof WirePresignedPartSchema>,
    data: Uint8Array,
    signal?: AbortSignal
  ): Promise<string> {
    const sendPut = async (target: z.infer<typeof WirePresignedPartSchema>): Promise<Response> => {
      const headers: Record<string, string> = {};
      if (target.headers) {
        for (const [key, value] of Object.entries(target.headers)) {
          if (key.toLowerCase() === 'host') continue;
          if (typeof value === 'string') {
            headers[key] = value;
          }
        }
      }
      try {
        return await runFetch(target.url, {
          method: 'PUT',
          headers,
          body: data as BodyInit,
          signal: combineSignal(signal, timeoutMs),
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'network error';
        throw new CloudMemoryHttpError(
          'unavailable',
          `Presigned part ${target.number} upload failed (${sanitizeUrlForError(target.url)}): ${msg}`
        );
      }
    };

    let response = await sendPut(part);
    if (response.status === 403) {
      await response.arrayBuffer().catch(() => {});
      const refreshed = await presignSinglePartV2(workspaceId, uploadId, part.number, signal);
      response = await sendPut(refreshed);
    }
    if (!response.ok) {
      await response.arrayBuffer().catch(() => {});
      throw new CloudMemoryHttpError(
        'unavailable',
        `Presigned part ${part.number} upload failed with HTTP ${response.status} (${sanitizeUrlForError(part.url)})`,
        { status: response.status }
      );
    }
    return response.headers.get('etag') ?? '';
  }

  async function uploadMultipartV2(
    workspaceId: string,
    absolutePath: string,
    bytes: Uint8Array,
    putOptions?: {
      readonly expectedRevision?: number;
      readonly tags?: readonly string[];
      readonly description?: string;
    },
    signal?: AbortSignal
  ): Promise<{ readonly revision: number }> {
    const initPayload: Record<string, unknown> = {
      path: absolutePath,
      total_size: bytes.byteLength,
    };
    if (putOptions?.expectedRevision !== undefined && putOptions.expectedRevision >= 0) {
      initPayload.expected_revision = putOptions.expectedRevision;
    }
    if (putOptions?.description !== undefined) {
      initPayload.description = putOptions.description;
    }
    const initResponse = await drive9Fetch(workspaceId, '/v2/uploads/initiate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(initPayload),
      signal,
    });
    await ensureOk(initResponse, true);
    const planParsed = WireUploadPlanV2Schema.safeParse(
      await initResponse.json().catch(() => null)
    );
    if (!planParsed.success) {
      throw new CloudMemoryHttpError('unavailable', 'Malformed Drive9 v2 upload initiate response');
    }
    const plan = planParsed.data;

    try {
      const completedParts: Array<{ readonly number: number; readonly etag: string }> = [];
      let offset = 0;
      let nextBatchStart = 1;
      let presignedQueue: Array<z.infer<typeof WirePresignedPartSchema>> = [];

      for (let partNumber = 1; partNumber <= plan.total_parts; partNumber += 1) {
        if (presignedQueue.length === 0 && nextBatchStart <= plan.total_parts) {
          const end = Math.min(plan.total_parts, nextBatchStart + PRESIGN_BATCH_WINDOW - 1);
          const batchEntries: Array<{ readonly part_number: number }> = [];
          for (let n = nextBatchStart; n <= end; n += 1) {
            batchEntries.push({ part_number: n });
          }
          const batchResponse = await drive9Fetch(
            workspaceId,
            `/v2/uploads/${encodeURIComponent(plan.upload_id)}/presign-batch`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ parts: batchEntries }),
              signal,
            }
          );
          await ensureOk(batchResponse, true);
          const batchParsed = WirePresignBatchResponseSchema.safeParse(
            await batchResponse.json().catch(() => null)
          );
          if (!batchParsed.success) {
            throw new CloudMemoryHttpError(
              'unavailable',
              'Malformed Drive9 v2 presign-batch response'
            );
          }
          presignedQueue = [...batchParsed.data.parts].sort((a, b) => a.number - b.number);
          nextBatchStart = end + 1;
        }

        const partSpec = presignedQueue.shift();
        if (!partSpec || partSpec.number !== partNumber) {
          throw new CloudMemoryHttpError(
            'unavailable',
            `Missing Drive9 presigned part URL for part ${partNumber}`
          );
        }
        const remaining = bytes.byteLength - offset;
        const targetLen =
          partSpec.size > 0
            ? Math.min(partSpec.size, remaining)
            : Math.min(plan.part_size, remaining);
        const slice = bytes.subarray(offset, offset + targetLen);
        offset += targetLen;
        const etag = await putPresignedPartV2(workspaceId, plan.upload_id, partSpec, slice, signal);
        completedParts.push({ number: partSpec.number, etag });
      }

      if (offset !== bytes.byteLength) {
        throw new CloudMemoryHttpError(
          'unavailable',
          `Upload size mismatch for ${absolutePath}: uploaded ${offset} of ${bytes.byteLength} bytes`
        );
      }

      const completePayload: Record<string, unknown> = { parts: completedParts };
      if (putOptions?.tags && putOptions.tags.length > 0) {
        completePayload.tags = [...putOptions.tags];
      }
      const completeResponse = await drive9Fetch(
        workspaceId,
        `/v2/uploads/${encodeURIComponent(plan.upload_id)}/complete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(completePayload),
          signal,
        }
      );
      await ensureOk(completeResponse, true);
      const headerRev = parseOptionalIntHeader(completeResponse.headers, 'x-dat9-revision');
      const parsedBody = WireWriteResponseSchema.safeParse(
        await completeResponse.json().catch(() => null)
      );
      const bodyRev = parsedBody.success ? parsedBody.data.revision : undefined;
      return { revision: Math.max(1, bodyRev ?? headerRev ?? 1) };
    } catch (error) {
      await abortUploadV2BestEffort(workspaceId, plan.upload_id);
      throw error;
    }
  }

  async function listRawDir(
    workspaceId: string,
    remoteDir: string,
    signal?: AbortSignal
  ): Promise<readonly z.infer<typeof WireListEntrySchema>[]> {
    const out: z.infer<typeof WireListEntrySchema>[] = [];
    let cursor = '';
    const seenCursors = new Set<string>();

    for (;;) {
      const encoded = encodeRemotePath(remoteDir);
      const query = cursor
        ? `?list=1&limit=${LIST_PAGE_LIMIT}&after=${encodeURIComponent(cursor)}`
        : `?list=1&limit=${LIST_PAGE_LIMIT}`;
      const response = await drive9Fetch(workspaceId, `/v1/fs${encoded}${query}`, {
        method: 'GET',
        signal,
      });
      if (response.status === 404) return [];
      await ensureOk(response);
      const decoded = WireListResponseSchema.safeParse(await response.json().catch(() => null));
      if (!decoded.success) {
        throw new CloudMemoryHttpError('unavailable', 'Malformed Drive9 list response');
      }
      out.push(...decoded.data.entries);
      if (!decoded.data.next) break;
      if (seenCursors.has(decoded.data.next)) {
        throw new CloudMemoryHttpError('unavailable', 'Drive9 list pagination repeated cursor');
      }
      seenCursors.add(decoded.data.next);
      cursor = decoded.data.next;
    }
    return out;
  }

  return {
    async getStatus(workspaceId, signal) {
      return await controlPlane.getStatus(workspaceId, signal);
    },

    async ensureProvisioned(workspaceId, signal) {
      const grant = await controlPlane.mintToken(
        { workspaceId, provision: true, prefix: '/memories/shared', access: 'read' },
        signal
      );
      const endpoint = assertSecureOrigin(grant.endpoint, 'TiDB Cloud Filesystem endpoint', true);
      return {
        available: true,
        provisioned: true,
        region: grant.region,
        endpoint,
      };
    },

    async deleteRepo(ref, signal) {
      const contentPrefix = buildCloudMemoryContentPrefix(ref);
      const historyPrefix = buildCloudMemoryHistoryPrefix(ref);
      const contentResponse = await drive9Fetch(
        ref.workspaceId,
        `/v1/fs${encodeRemotePath(contentPrefix)}?recursive=1`,
        { method: 'DELETE', signal }
      );
      if (contentResponse.status !== 404) {
        await ensureOk(contentResponse, true);
      }
      const historyResponse = await drive9Fetch(
        ref.workspaceId,
        `/v1/fs${encodeRemotePath(historyPrefix)}?recursive=1`,
        { method: 'DELETE', signal }
      );
      if (historyResponse.status !== 404) {
        await ensureOk(historyResponse, true);
      }
    },

    async moveRepoScope(input, signal) {
      if (input.fromScope === input.toScope) return;
      const fromContent = buildCloudMemoryContentPrefix({
        scope: input.fromScope,
        ownerUserId: input.ownerUserId,
        memoryId: input.memoryId,
      });
      const toContent = buildCloudMemoryContentPrefix({
        scope: input.toScope,
        ownerUserId: input.ownerUserId,
        memoryId: input.memoryId,
      });
      const fromHistory = buildCloudMemoryHistoryPrefix({
        scope: input.fromScope,
        ownerUserId: input.ownerUserId,
        memoryId: input.memoryId,
      });
      const toHistory = buildCloudMemoryHistoryPrefix({
        scope: input.toScope,
        ownerUserId: input.ownerUserId,
        memoryId: input.memoryId,
      });

      const contentHeaders: Record<string, string> = {};
      attachSourcePathHeader(contentHeaders, 'X-Dat9-Rename-Source', fromContent);
      const contentResponse = await drive9Fetch(
        input.workspaceId,
        `/v1/fs${encodeRemotePath(toContent)}?rename=1`,
        { method: 'POST', headers: contentHeaders, signal }
      );
      await ensureOk(contentResponse, true);

      const historyHeaders: Record<string, string> = {};
      attachSourcePathHeader(historyHeaders, 'X-Dat9-Rename-Source', fromHistory);
      try {
        const historyResponse = await drive9Fetch(
          input.workspaceId,
          `/v1/fs${encodeRemotePath(toHistory)}?rename=1`,
          { method: 'POST', headers: historyHeaders, signal }
        );
        if (historyResponse.status !== 404) {
          await ensureOk(historyResponse, true);
        }
      } catch (error) {
        // Roll back the content move if moving history fails so content and history stay paired.
        const rollbackHeaders: Record<string, string> = {};
        attachSourcePathHeader(rollbackHeaders, 'X-Dat9-Rename-Source', toContent);
        await drive9Fetch(input.workspaceId, `/v1/fs${encodeRemotePath(fromContent)}?rename=1`, {
          method: 'POST',
          headers: rollbackHeaders,
        }).catch(() => {});
        throw error;
      }
    },

    openRepo(ref) {
      const workspaceId = ref.workspaceId;
      const repoPrefix = buildCloudMemoryContentPrefix(ref);
      const historyPrefix = buildCloudMemoryHistoryPrefix(ref);
      const headFile = `${historyPrefix}/HEAD.json`;
      const blobsDir = `${historyPrefix}/blobs`;
      const commitsDir = `${historyPrefix}/commits`;

      const remoteFile = (relPath: string) => `${repoPrefix}/${relPath}`;

      async function headRaw(
        absolutePath: string,
        signal?: AbortSignal
      ): Promise<{
        readonly isDir: boolean;
        readonly sizeBytes: number;
        readonly revision?: number;
        readonly updatedAt: number;
      } | null> {
        const response = await drive9Fetch(workspaceId, `/v1/fs${encodeRemotePath(absolutePath)}`, {
          method: 'HEAD',
          signal,
        });
        if (response.status === 404) return null;
        await ensureOk(response);
        const isDirRaw = response.headers.get('x-dat9-isdir') ?? '';
        const isDir = isDirRaw.toLowerCase() === 'true' || isDirRaw === '1';
        const sizeBytes = parseOptionalIntHeader(response.headers, 'content-length') ?? 0;
        const revision = parseOptionalIntHeader(response.headers, 'x-dat9-revision');
        const updatedAt = normalizeMtimeMs(response.headers.get('x-dat9-mtime'));
        return { isDir, sizeBytes, revision, updatedAt };
      }

      async function readRawText(
        absolutePath: string,
        signal?: AbortSignal
      ): Promise<string | null> {
        const response = await drive9Fetch(workspaceId, `/v1/fs${encodeRemotePath(absolutePath)}`, {
          method: 'GET',
          signal,
        });
        if (response.status === 404) return null;
        await ensureOk(response);
        return await response.text();
      }

      /**
       * Reads a file with a proven-consistent `(content, revision)` pair using `HEAD -> GET -> HEAD`
       * when Drive9 omits `X-Dat9-Revision` on GET, retrying if a concurrent write modified the file
       * in flight.
       */
      async function readRawWithConsistentRevision(
        absolutePath: string,
        displayPath: string,
        signal?: AbortSignal
      ): Promise<{
        readonly content: string;
        readonly revision: number;
        readonly updatedAt: number;
      } | null> {
        for (let attempt = 0; attempt < MAX_CONSISTENT_READ_ATTEMPTS; attempt += 1) {
          const headBefore = await headRaw(absolutePath, signal);
          if (headBefore === null) return null;
          if (headBefore.isDir) {
            throw new CloudMemoryHttpError(
              'invalid_path',
              `Expected file but found directory: ${displayPath}`
            );
          }

          const getResponse = await drive9Fetch(
            workspaceId,
            `/v1/fs${encodeRemotePath(absolutePath)}`,
            { method: 'GET', signal }
          );
          if (getResponse.status === 404) return null;
          await ensureOk(getResponse);
          const content = await getResponse.text();

          const getRev = parseOptionalIntHeader(getResponse.headers, 'x-dat9-revision');
          if (getRev !== undefined && getRev >= 1) {
            return {
              content,
              revision: getRev,
              updatedAt:
                normalizeMtimeMs(getResponse.headers.get('x-dat9-mtime')) ||
                headBefore.updatedAt ||
                now(),
            };
          }

          if (headBefore.revision === undefined || headBefore.revision < 1) {
            throw new CloudMemoryHttpError(
              'unavailable',
              `Cloud storage omitted revision metadata for ${displayPath}`
            );
          }

          const headAfter = await headRaw(absolutePath, signal);
          if (headAfter === null) return null;
          if (headAfter.isDir) {
            throw new CloudMemoryHttpError(
              'invalid_path',
              `Expected file but found directory: ${displayPath}`
            );
          }
          if (headAfter.revision === headBefore.revision) {
            return {
              content,
              revision: headAfter.revision,
              updatedAt: headAfter.updatedAt || headBefore.updatedAt || now(),
            };
          }
        }
        throw new CloudMemoryHttpError(
          'conflict',
          `File changed concurrently while reading ${displayPath}; retry`
        );
      }

      async function putRawText(
        absolutePath: string,
        content: string,
        putOptions?: {
          readonly expectedRevision?: number;
          readonly tags?: readonly string[];
          readonly description?: string;
        },
        signal?: AbortSignal
      ): Promise<{ readonly revision: number }> {
        const bytes = UTF8_ENCODER.encode(content);
        if (bytes.byteLength >= inlineThresholdBytes) {
          return await uploadMultipartV2(workspaceId, absolutePath, bytes, putOptions, signal);
        }

        const headers: Record<string, string> = {
          'Content-Type': 'text/plain; charset=utf-8',
        };
        if (putOptions?.expectedRevision !== undefined && putOptions.expectedRevision >= 0) {
          headers['X-Dat9-Expected-Revision'] = String(putOptions.expectedRevision);
        }
        if (putOptions?.description) {
          headers['X-Dat9-Description'] = putOptions.description;
        }
        if (putOptions?.tags && putOptions.tags.length > 0) {
          headers['X-Dat9-Tag'] = putOptions.tags.join(',');
        }
        const response = await drive9Fetch(workspaceId, `/v1/fs${encodeRemotePath(absolutePath)}`, {
          method: 'PUT',
          headers,
          body: content,
          signal,
        });
        if (response.status === 202) {
          await response.arrayBuffer().catch(() => {});
          return await uploadMultipartV2(workspaceId, absolutePath, bytes, putOptions, signal);
        }
        await ensureOk(response, true);
        const headerRev = parseOptionalIntHeader(response.headers, 'x-dat9-revision');
        const parsedBody = WireWriteResponseSchema.safeParse(
          await response.json().catch(() => null)
        );
        const bodyRev = parsedBody.success ? parsedBody.data.revision : undefined;
        const revision = bodyRev ?? headerRev ?? 1;
        return { revision: Math.max(1, revision) };
      }

      async function readHistoryHeadDoc(
        signal?: AbortSignal
      ): Promise<{ readonly head: HistoryHeadDoc; readonly revision: number } | null> {
        const raw = await readRawWithConsistentRevision(headFile, 'HEAD.json', signal);
        if (!raw) return null;
        const parsed = HistoryHeadDocSchema.safeParse(
          (() => {
            try {
              return JSON.parse(raw.content);
            } catch {
              return null;
            }
          })()
        );
        if (!parsed.success) {
          throw new CloudMemoryHttpError('unavailable', 'Corrupt cloud memory history HEAD');
        }
        return { head: parsed.data, revision: raw.revision };
      }

      async function readCommitDoc(
        sha: string,
        signal?: AbortSignal
      ): Promise<SnapshotCommitDoc | null> {
        const text = await readRawText(`${commitsDir}/${sha}.json`, signal);
        if (!text) return null;
        const parsed = SnapshotCommitDocSchema.safeParse(
          (() => {
            try {
              return JSON.parse(text);
            } catch {
              return null;
            }
          })()
        );
        return parsed.success ? parsed.data : null;
      }

      async function writeBlobImmutable(
        blobHash: string,
        content: string,
        signal?: AbortSignal
      ): Promise<void> {
        try {
          await putRawText(`${blobsDir}/${blobHash}`, content, { expectedRevision: 0 }, signal);
        } catch (error) {
          // 409 means this content-addressed immutable blob already exists.
          if (
            error instanceof CloudMemoryHttpError &&
            (error.code === 'conflict' || error.code === 'already_exists' || error.status === 409)
          ) {
            return;
          }
          throw error;
        }
      }

      async function appendSnapshot(
        input: {
          readonly message: string;
          readonly touchedPaths: readonly string[];
          readonly applyTree: (tree: Record<string, string>) => void;
        },
        signal?: AbortSignal
      ): Promise<void> {
        for (let attempt = 0; attempt < MAX_HISTORY_CAS_ATTEMPTS; attempt += 1) {
          const current = await readHistoryHeadDoc(signal);
          const expectedHeadRevision = current?.revision ?? 0;
          const nextTree: Record<string, string> = { ...(current?.head.tree ?? {}) };
          input.applyTree(nextTree);
          const ts = now();
          const sha = generateSnapshotId(ts);
          const commitDoc: SnapshotCommitDoc = {
            v: 1,
            sha,
            ...(current?.head.headSha ? { parentSha: current.head.headSha } : {}),
            shortSha: sha.slice(0, 16),
            message: input.message,
            authorName: HISTORY_AUTHOR_NAME,
            authorEmail: HISTORY_AUTHOR_EMAIL,
            timestamp: new Date(ts).toISOString(),
            touchedPaths: [...input.touchedPaths],
            tree: nextTree,
          };
          await putRawText(
            `${commitsDir}/${sha}.json`,
            JSON.stringify(commitDoc),
            { expectedRevision: 0 },
            signal
          );
          const nextHead: HistoryHeadDoc = {
            v: 1,
            headSha: sha,
            tree: nextTree,
          };
          try {
            await putRawText(
              headFile,
              JSON.stringify(nextHead),
              { expectedRevision: expectedHeadRevision },
              signal
            );
            return;
          } catch (error) {
            if (
              error instanceof CloudMemoryHttpError &&
              (error.code === 'conflict' || error.code === 'already_exists' || error.status === 409)
            ) {
              // Another concurrent writer advanced HEAD.json first; re-read, merge, and retry.
              continue;
            }
            throw error;
          }
        }
        throw new CloudMemoryHttpError(
          'conflict',
          'Concurrent cloud memory history updates conflicted; please retry'
        );
      }

      async function listFilesInternal(
        prefix: string | undefined,
        signal?: AbortSignal
      ): Promise<MemoryStorageEntry[]> {
        const normalizedPrefix = validateMemoryPrefix(prefix);
        if (!normalizedPrefix.ok) {
          throw new CloudMemoryHttpError('invalid_path', normalizedPrefix.error);
        }
        const startRel = normalizedPrefix.prefix;
        const startRemote = startRel ? `${repoPrefix}/${startRel}` : repoPrefix;
        const results: MemoryStorageEntry[] = [];
        const stack: Array<{
          readonly rel: string;
          readonly remote: string;
          readonly depth: number;
        }> = [{ rel: startRel, remote: startRemote, depth: 0 }];

        while (stack.length > 0) {
          const current = stack.pop()!;
          if (current.depth > MAX_WALK_DEPTH) {
            throw new CloudMemoryHttpError(
              'invalid_path',
              'Memory directory nesting exceeds limit'
            );
          }
          const entries = await listRawDir(workspaceId, current.remote, signal);
          for (const entry of entries) {
            const cleanName = entry.name.replace(/^\/+|\/+$/g, '');
            if (!cleanName || isHiddenMemorySegment(cleanName)) continue;
            const childRel = current.rel ? `${current.rel}/${cleanName}` : cleanName;
            const validated = validateMemoryRelativePath(childRel);
            if (!validated.ok) continue;
            if (entry.isDir) {
              stack.push({
                rel: validated.path,
                remote: `${current.remote}/${cleanName}`,
                depth: current.depth + 1,
              });
            } else {
              results.push({
                path: validated.path,
                kind: 'file',
                sizeBytes: entry.size,
                ...(entry.revision !== undefined ? { revision: entry.revision } : {}),
                ...(entry.mtime !== undefined ? { updatedAt: normalizeMtimeMs(entry.mtime) } : {}),
              });
            }
          }
        }
        results.sort((left, right) => left.path.localeCompare(right.path));
        return results;
      }

      async function readFileInternal(
        filePath: string,
        signal?: AbortSignal
      ): Promise<MemoryStorageReadResult> {
        const validated = validateMemoryRelativePath(filePath);
        if (!validated.ok) {
          throw new CloudMemoryHttpError('invalid_path', validated.error);
        }
        const abs = remoteFile(validated.path);
        const result = await readRawWithConsistentRevision(abs, validated.path, signal);
        if (!result) {
          throw new CloudMemoryHttpError('not_found', `Memory file not found: ${validated.path}`);
        }
        return {
          path: validated.path,
          content: result.content,
          sizeBytes: UTF8_ENCODER.encode(result.content).byteLength,
          revision: result.revision,
          updatedAt: result.updatedAt,
          sha256: await sha256Hex(result.content),
        };
      }

      return {
        async stat(filePath, signal) {
          const validated = validateMemoryRelativePath(filePath);
          if (!validated.ok) {
            throw new CloudMemoryHttpError('invalid_path', validated.error);
          }
          const meta = await headRaw(remoteFile(validated.path), signal);
          if (!meta) return null;
          return {
            path: validated.path,
            kind: meta.isDir ? 'directory' : 'file',
            sizeBytes: meta.isDir ? 0 : meta.sizeBytes,
            revision: meta.revision ?? 0,
            updatedAt: meta.updatedAt,
          };
        },

        async list(prefix, signal) {
          return await listFilesInternal(prefix, signal);
        },

        async read(filePath, signal) {
          return await readFileInternal(filePath, signal);
        },

        async write(filePath, content, writeOptions, signal) {
          const validated = validateMemoryRelativePath(filePath);
          if (!validated.ok) {
            throw new CloudMemoryHttpError('invalid_path', validated.error);
          }
          const mode = writeOptions?.mode ?? 'replace';
          let finalContent = content;
          let expectedRevision = writeOptions?.expectedRevision;

          if (mode === 'create') {
            expectedRevision = 0;
          } else if (mode === 'append') {
            try {
              const existing = await readFileInternal(validated.path, signal);
              if (
                expectedRevision !== undefined &&
                expectedRevision >= 0 &&
                existing.revision !== expectedRevision
              ) {
                throw new CloudMemoryHttpError('conflict', 'Revision mismatch', {
                  currentRevision: existing.revision,
                });
              }
              finalContent = `${existing.content}${content}`;
              expectedRevision = existing.revision;
            } catch (error) {
              if (error instanceof CloudMemoryHttpError && error.code === 'not_found') {
                if (expectedRevision !== undefined && expectedRevision > 0) {
                  throw new CloudMemoryHttpError('conflict', 'Target file does not exist', {
                    currentRevision: 0,
                  });
                }
                expectedRevision = 0;
              } else {
                throw error;
              }
            }
          }

          const sizeBytes = UTF8_ENCODER.encode(finalContent).byteLength;
          if (sizeBytes > MEMORY_FILE_MAX_BYTES) {
            throw new CloudMemoryHttpError(
              'payload_too_large',
              `Memory file ${validated.path} exceeds ${MEMORY_FILE_MAX_BYTES} bytes`
            );
          }

          const { revision } = await putRawText(
            remoteFile(validated.path),
            finalContent,
            {
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
              ...(writeOptions?.tags ? { tags: writeOptions.tags } : {}),
              ...(writeOptions?.description !== undefined
                ? { description: writeOptions.description }
                : {}),
            },
            signal
          );

          const blobHash = await sha256Hex(finalContent);
          await writeBlobImmutable(blobHash, finalContent, signal);
          await appendSnapshot(
            {
              message: `Update ${validated.path}`,
              touchedPaths: [validated.path],
              applyTree: (tree) => {
                tree[validated.path] = blobHash;
              },
            },
            signal
          );

          return {
            path: validated.path,
            sizeBytes,
            revision,
            updatedAt: now(),
            changed: true,
          };
        },

        async move(fromPath, toPath, moveOptions, signal) {
          const from = validateMemoryRelativePath(fromPath);
          if (!from.ok) throw new CloudMemoryHttpError('invalid_path', from.error);
          const to = validateMemoryRelativePath(toPath);
          if (!to.ok) throw new CloudMemoryHttpError('invalid_path', to.error);
          if (from.path === MEMORY_INDEX_FILE) {
            throw new CloudMemoryHttpError('invalid_path', 'MEMORY.md cannot be moved');
          }
          if (from.path === to.path) {
            throw new CloudMemoryHttpError(
              'invalid_path',
              'Source and destination paths must differ'
            );
          }

          const srcMeta = await headRaw(remoteFile(from.path), signal);
          if (!srcMeta || srcMeta.isDir) {
            throw new CloudMemoryHttpError('not_found', `Memory file not found: ${from.path}`);
          }
          if (
            moveOptions?.expectedRevision !== undefined &&
            moveOptions.expectedRevision >= 0 &&
            srcMeta.revision !== moveOptions.expectedRevision
          ) {
            throw new CloudMemoryHttpError('conflict', 'Revision mismatch', {
              ...(srcMeta.revision !== undefined ? { currentRevision: srcMeta.revision } : {}),
            });
          }
          if (!moveOptions?.overwrite) {
            const dstMeta = await headRaw(remoteFile(to.path), signal);
            if (dstMeta) {
              throw new CloudMemoryHttpError(
                'already_exists',
                `Destination file already exists: ${to.path}`
              );
            }
          }

          const headers: Record<string, string> = {};
          attachSourcePathHeader(headers, 'X-Dat9-Rename-Source', remoteFile(from.path));
          const response = await drive9Fetch(
            workspaceId,
            `/v1/fs${encodeRemotePath(remoteFile(to.path))}?rename=1`,
            { method: 'POST', headers, signal }
          );
          await ensureOk(response);

          const movedContent = await readRawText(remoteFile(to.path), signal);
          const blobHash = movedContent !== null ? await sha256Hex(movedContent) : null;
          if (blobHash && movedContent !== null) {
            await writeBlobImmutable(blobHash, movedContent, signal);
          }
          await appendSnapshot(
            {
              message: `Move ${from.path} -> ${to.path}`,
              touchedPaths: [from.path, to.path],
              applyTree: (tree) => {
                const existingHash = blobHash ?? tree[from.path];
                delete tree[from.path];
                if (existingHash) {
                  tree[to.path] = existingHash;
                }
              },
            },
            signal
          );

          const dstMeta = await headRaw(remoteFile(to.path), signal);
          return {
            path: to.path,
            sizeBytes: dstMeta?.sizeBytes ?? srcMeta.sizeBytes,
            revision: Math.max(1, dstMeta?.revision ?? (srcMeta.revision ?? 0) + 1),
            updatedAt: now(),
            changed: true,
          };
        },

        async delete(filePath, deleteOptions, signal) {
          const validated = validateMemoryRelativePath(filePath);
          if (!validated.ok) throw new CloudMemoryHttpError('invalid_path', validated.error);
          if (validated.path === MEMORY_INDEX_FILE) {
            throw new CloudMemoryHttpError('invalid_path', 'MEMORY.md cannot be deleted');
          }
          const headers: Record<string, string> = {};
          let query = '';
          if (deleteOptions?.expectedRevision !== undefined && deleteOptions.expectedRevision > 0) {
            headers['X-Dat9-Expected-Revision'] = String(deleteOptions.expectedRevision);
            query = '?kind=file';
          }
          const response = await drive9Fetch(
            workspaceId,
            `/v1/fs${encodeRemotePath(remoteFile(validated.path))}${query}`,
            { method: 'DELETE', headers, signal }
          );
          if (response.status === 404 && !query) {
            return { deleted: false };
          }
          await ensureOk(response);

          await appendSnapshot(
            {
              message: `Delete ${validated.path}`,
              touchedPaths: [validated.path],
              applyTree: (tree) => {
                delete tree[validated.path];
              },
            },
            signal
          );
          return { deleted: true };
        },

        async search(searchOptions, signal) {
          const prefix = validateMemoryPrefix(searchOptions.prefix);
          if (!prefix.ok) throw new CloudMemoryHttpError('invalid_path', prefix.error);
          const remotePrefix = prefix.prefix ? `${repoPrefix}/${prefix.prefix}` : repoPrefix;
          const queryParams = new URLSearchParams({ grep: searchOptions.query });
          if (searchOptions.limit !== undefined) {
            queryParams.set('limit', String(searchOptions.limit));
          }
          const response = await drive9Fetch(
            workspaceId,
            `/v1/fs${encodeRemotePath(remotePrefix)}?${queryParams.toString()}`,
            { method: 'GET', signal }
          );
          if (response.status === 404) return [];
          await ensureOk(response);
          const parsed = z
            .array(WireSearchItemSchema)
            .nullable()
            .safeParse(await response.json().catch(() => null));
          if (!parsed.success) {
            throw new CloudMemoryHttpError('unavailable', 'Malformed Drive9 search response');
          }
          const hits: MemoryStorageSearchHit[] = [];
          for (const item of parsed.data ?? []) {
            const rel = rebaseFromRepoPrefix(item.path, repoPrefix);
            if (!rel) continue;
            hits.push({
              path: rel,
              snippet: item.snippet ?? '',
              ...(item.line !== undefined ? { line: item.line } : {}),
              ...(item.score !== undefined ? { score: item.score } : {}),
            });
          }
          return hits;
        },

        async find(findOptions, signal) {
          const prefix = validateMemoryPrefix(findOptions?.prefix);
          if (!prefix.ok) throw new CloudMemoryHttpError('invalid_path', prefix.error);
          const remotePrefix = prefix.prefix ? `${repoPrefix}/${prefix.prefix}` : repoPrefix;
          const queryParams = new URLSearchParams({ find: '' });
          if (findOptions?.name) queryParams.set('name', findOptions.name);
          if (findOptions?.tag) queryParams.set('tag', findOptions.tag);
          const response = await drive9Fetch(
            workspaceId,
            `/v1/fs${encodeRemotePath(remotePrefix)}?${queryParams.toString()}`,
            { method: 'GET', signal }
          );
          if (response.status === 404) return [];
          await ensureOk(response);
          const parsed = z
            .array(WireSearchItemSchema)
            .nullable()
            .safeParse(await response.json().catch(() => null));
          if (!parsed.success) {
            throw new CloudMemoryHttpError('unavailable', 'Malformed Drive9 find response');
          }
          const entries: MemoryStorageEntry[] = [];
          for (const item of parsed.data ?? []) {
            const rel = rebaseFromRepoPrefix(item.path, repoPrefix);
            if (!rel) continue;
            entries.push({
              path: rel,
              kind: 'file',
              sizeBytes: item.size_bytes,
            });
          }
          return entries;
        },

        async listHistory(historyOptions, signal) {
          const filterPath =
            historyOptions?.path !== undefined
              ? validateMemoryRelativePath(historyOptions.path)
              : null;
          if (filterPath && !filterPath.ok) {
            throw new CloudMemoryHttpError('invalid_path', filterPath.error);
          }
          const limit = Math.min(
            MAX_HISTORY_LIMIT,
            Math.max(1, Math.floor(historyOptions?.limit ?? DEFAULT_HISTORY_LIMIT))
          );
          const headState = await readHistoryHeadDoc(signal);
          if (!headState) return [];
          const commits: MemoryStorageCommit[] = [];
          const visited = new Set<string>();
          let cursorSha: string | undefined = headState.head.headSha;
          let scanned = 0;

          while (cursorSha && commits.length < limit && scanned < MAX_HISTORY_CHAIN_SCAN) {
            if (visited.has(cursorSha)) break;
            visited.add(cursorSha);
            scanned += 1;
            const doc = await readCommitDoc(cursorSha, signal);
            if (!doc) break;
            if (!filterPath || doc.touchedPaths.includes(filterPath.path)) {
              commits.push({
                sha: doc.sha,
                shortSha: doc.shortSha,
                message: doc.message,
                authorName: doc.authorName,
                authorEmail: doc.authorEmail,
                timestamp: doc.timestamp,
              });
            }
            cursorSha = doc.parentSha;
          }
          return commits;
        },

        async revertCommit(sha, revertOptions, signal) {
          if (!MEMORY_REPO_COMMIT_ID_PATTERN.test(sha)) {
            throw new CloudMemoryHttpError('invalid_path', `Invalid snapshot identifier: ${sha}`);
          }
          const targetPath =
            revertOptions?.path !== undefined
              ? validateMemoryRelativePath(revertOptions.path)
              : null;
          if (targetPath && !targetPath.ok) {
            throw new CloudMemoryHttpError('invalid_path', targetPath.error);
          }
          // Only allow reverting snapshots reachable from the CAS-ordered HEAD chain.
          const headState = await readHistoryHeadDoc(signal);
          if (!headState) {
            throw new CloudMemoryHttpError('not_found', `Snapshot not found: ${sha}`);
          }
          let snapshot: SnapshotCommitDoc | null = null;
          const visited = new Set<string>();
          let cursorSha: string | undefined = headState.head.headSha;
          let scanned = 0;
          while (cursorSha && scanned < MAX_HISTORY_CHAIN_SCAN) {
            if (visited.has(cursorSha)) break;
            visited.add(cursorSha);
            scanned += 1;
            const candidate = await readCommitDoc(cursorSha, signal);
            if (!candidate) break;
            if (candidate.sha === sha) {
              snapshot = candidate;
              break;
            }
            cursorSha = candidate.parentSha;
          }
          if (!snapshot) {
            throw new CloudMemoryHttpError('not_found', `Snapshot not found: ${sha}`);
          }
          const touched: string[] = [];
          const nextTreePatch: Record<string, string | null> = {};
          let restoredFiles = 0;

          if (targetPath) {
            const rel = targetPath.path;
            const blobHash = snapshot.tree[rel];
            if (blobHash) {
              const content = await readRawText(`${blobsDir}/${blobHash}`, signal);
              if (content === null) {
                throw new CloudMemoryHttpError('not_found', `Snapshot blob missing for ${rel}`);
              }
              await putRawText(remoteFile(rel), content, undefined, signal);
              nextTreePatch[rel] = blobHash;
              touched.push(rel);
              restoredFiles = 1;
            } else if (rel !== MEMORY_INDEX_FILE) {
              const response = await drive9Fetch(
                workspaceId,
                `/v1/fs${encodeRemotePath(remoteFile(rel))}`,
                { method: 'DELETE', signal }
              );
              if (response.status !== 404) {
                await ensureOk(response);
                nextTreePatch[rel] = null;
                touched.push(rel);
                restoredFiles = 1;
              }
            }
          } else {
            const currentFiles = await listFilesInternal(undefined, signal);
            const targetKeys = new Set(Object.keys(snapshot.tree));

            for (const [rel, blobHash] of Object.entries(snapshot.tree)) {
              const validated = validateMemoryRelativePath(rel);
              if (!validated.ok) continue;
              const content = await readRawText(`${blobsDir}/${blobHash}`, signal);
              if (content === null) {
                throw new CloudMemoryHttpError('not_found', `Snapshot blob missing for ${rel}`);
              }
              if (UTF8_ENCODER.encode(content).byteLength > MEMORY_FILE_MAX_BYTES) {
                throw new CloudMemoryHttpError(
                  'payload_too_large',
                  `Snapshot file ${rel} exceeds ${MEMORY_FILE_MAX_BYTES} bytes`
                );
              }
              await putRawText(remoteFile(validated.path), content, undefined, signal);
              nextTreePatch[validated.path] = blobHash;
              touched.push(validated.path);
              restoredFiles += 1;
            }

            for (const existing of currentFiles) {
              if (targetKeys.has(existing.path) || existing.path === MEMORY_INDEX_FILE) continue;
              const response = await drive9Fetch(
                workspaceId,
                `/v1/fs${encodeRemotePath(remoteFile(existing.path))}`,
                { method: 'DELETE', signal }
              );
              if (response.status !== 404) {
                await ensureOk(response);
                nextTreePatch[existing.path] = null;
                touched.push(existing.path);
                restoredFiles += 1;
              }
            }
          }

          if (touched.length > 0) {
            await appendSnapshot(
              {
                message: targetPath
                  ? `Restore ${targetPath.path} from ${snapshot.shortSha}`
                  : `Restore snapshot ${snapshot.shortSha}`,
                touchedPaths: touched,
                applyTree: (tree) => {
                  for (const [rel, hash] of Object.entries(nextTreePatch)) {
                    if (hash === null) {
                      delete tree[rel];
                    } else {
                      tree[rel] = hash;
                    }
                  }
                },
              },
              signal
            );
          }

          return { restoredFiles };
        },
      };
    },
  };
}
