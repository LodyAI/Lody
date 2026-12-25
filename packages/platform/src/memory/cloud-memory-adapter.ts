import {
  CloudFsHistoryHeadDocSchema,
  CloudFsSnapshotCommitDocSchema,
  CloudFsStatusResponseSchema,
  CloudFsTokenGrantSchema,
  CloudFsWireErrorBodySchema,
  CloudFsWireListResponseSchema,
  CloudFsWirePresignBatchResponseSchema,
  CloudFsWirePresignedPartSchema,
  CloudFsWireSearchListSchema,
  CloudFsWireUploadPlanV2Schema,
  CloudFsWireWriteResponseSchema,
  CloudMemoryHttpError,
  buildCloudMemoryContentPrefix,
  buildCloudMemoryHistoryPrefix,
  cloudFsPaths,
  type CloudFsHistoryHeadDoc,
  type CloudFsSnapshotCommitDoc,
  type CloudFsWirePresignedPart,
  type MemoryStorageCommit,
  type MemoryStorageEntry,
  type MemoryStorageErrorCode,
  type MemoryStorageReadResult,
  type MemoryStorageRepoRef,
  type MemoryStorageSearchHit,
} from '@lody/cloud-api';
import {
  MEMORY_FILE_MAX_BYTES,
  MEMORY_HISTORY_DIR,
  MEMORY_INDEX_FILE,
  MEMORY_REPO_COMMIT_ID_PATTERN,
  resolveMemoryWriteCondition,
  validateMemoryPrefix,
  validateMemoryRelativePath,
} from '@lody/shared';
import type { CloudMemoryStoragePort } from '../cloud-port';

export interface CloudFsMemoryStoragePortOptions {
  /**
   * Lody backend API base URL hosting `/api/workspaces/:workspaceId/cloudfs/{status,token,proxy/*}`.
   * All Memory data-plane requests route through `/cloudfs/proxy/*` so private repository
   * isolation, immutable `/_history/` append-only guarantees, and `MEMORY.md` protection are
   * enforced server-side without minting workspace-root Drive9 write tokens.
   */
  readonly apiBaseUrl: string;
  readonly getBearerToken: () => Promise<string | null> | string | null;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  /** Optional backoff sleeper for CAS retries (inject a no-op in deterministic tests). */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Byte threshold at or above which writes use Drive9 `/v2/uploads/*` multipart uploads (default 50,000). */
  readonly inlineThresholdBytes?: number;
}

type SchemaLike<T> = {
  safeParse(
    input: unknown
  ):
    | { readonly success: true; readonly data: T }
    | {
        readonly success: false;
        readonly error: { readonly issues: readonly { message?: string }[] };
      };
};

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
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function casRetryDelayMs(attempt: number): number {
  const base = Math.min(200, 15 * (1 << attempt));
  return base + Math.floor(Math.random() * 15);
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
  const isLoopback =
    host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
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
  if (/^[\x20-\x7e]+$/.test(absolutePath)) {
    headers[headerName] = absolutePath;
  } else {
    headers[headerName] = toBase64Url(absolutePath);
    headers['X-Dat9-Path-Encoding'] = 'base64url';
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(text));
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
  const parsed = CloudFsWireErrorBodySchema.safeParse(rawBody);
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

function isConflictError(error: unknown): boolean {
  return (
    error instanceof CloudMemoryHttpError &&
    (error.code === 'conflict' || error.code === 'already_exists' || error.status === 409)
  );
}

function isHiddenMemorySegment(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === '.git' || lower === MEMORY_HISTORY_DIR || name.startsWith('.lody-tmp-');
}

function rebaseFromRepoPrefix(remotePath: string, repoPrefix: string): string | null {
  const clean = remotePath.trim().replace(/^\/+|\/+$/g, '');
  const prefix = repoPrefix.replace(/^\/+|\/+$/g, '');
  if (!clean.startsWith(`${prefix}/`)) return null;
  const validated = validateMemoryRelativePath(clean.slice(prefix.length + 1));
  return validated.ok ? validated.path : null;
}

function parseJsonWithSchema<T>(raw: string, schema: SchemaLike<T>, label: string): T {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new CloudMemoryHttpError('unavailable', `Malformed ${label}`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new CloudMemoryHttpError('unavailable', `Malformed ${label}`);
  }
  return parsed.data;
}

function buildRepoPrefixes(ref: Pick<MemoryStorageRepoRef, 'scope' | 'ownerUserId' | 'memoryId'>) {
  return {
    content: buildCloudMemoryContentPrefix(ref),
    history: buildCloudMemoryHistoryPrefix(ref),
  };
}

function assertValidMemoryPath(rawPath: string): string {
  const validated = validateMemoryRelativePath(rawPath);
  if (!validated.ok) throw new CloudMemoryHttpError('invalid_path', validated.error);
  return validated.path;
}

function assertValidMemoryPrefix(rawPrefix?: string): string {
  const validated = validateMemoryPrefix(rawPrefix);
  if (!validated.ok) throw new CloudMemoryHttpError('invalid_path', validated.error);
  return validated.prefix;
}

function assertWithinMaxBytes(content: string, pathLabel: string): number {
  const sizeBytes = UTF8_ENCODER.encode(content).byteLength;
  if (sizeBytes > MEMORY_FILE_MAX_BYTES) {
    throw new CloudMemoryHttpError(
      'payload_too_large',
      `Memory file ${pathLabel} exceeds ${MEMORY_FILE_MAX_BYTES} bytes`
    );
  }
  return sizeBytes;
}

/**
 * Open-source Lody Memory CloudFS storage adapter talking to Drive9 / TiDB Cloud Filesystem
 * `/v1/fs/*` and `/v2/uploads/*` strictly through the workspace CloudFS proxy boundary.
 *
 * Maintains `MEMORY.md` protection, `HEAD -> GET -> HEAD` consistent CAS reads, Drive9
 * `/v2/uploads/*` multipart uploads (`>= inlineThresholdBytes` and `202 Accepted` fallback),
 * ordered CAS `/_history/memories/<scope>/<owner>/<id>/HEAD.json` snapshots, forward-commit
 * restore, and `.git`/`.history` filtering without requiring business tables in Convex.
 */
export function createCloudFsMemoryStoragePort(
  options: CloudFsMemoryStoragePortOptions
): CloudMemoryStoragePort {
  const baseOrigin = assertSecureOrigin(options.apiBaseUrl, 'CloudFS API base');
  const getBearerToken = options.getBearerToken;
  const runFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const inlineThresholdBytes = Math.max(
    1,
    Math.floor(options.inlineThresholdBytes ?? DEFAULT_INLINE_THRESHOLD_BYTES)
  );

  async function requireBearer(): Promise<string> {
    const bearer = await getBearerToken();
    if (!bearer) {
      throw new CloudMemoryHttpError('access_denied', 'CloudFS authentication is unavailable');
    }
    return bearer;
  }

  async function callControl<T>(
    method: 'GET' | 'POST',
    routePath: string,
    schema: SchemaLike<T>,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<T> {
    const bearer = await requireBearer();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${bearer}`,
      Accept: 'application/json',
    };
    const init: RequestInit = { method, headers, signal: combineSignal(signal, timeoutMs) };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response: Response;
    try {
      response = await runFetch(`${baseOrigin}${routePath}`, init);
    } catch (error) {
      throw new CloudMemoryHttpError(
        'unavailable',
        error instanceof Error ? error.message : 'CloudFS control-plane request failed'
      );
    }
    const json = await response.json().catch(() => null);
    if (!response.ok) throw mapHttpError(response.status, json);
    const decoded = schema.safeParse(json);
    if (!decoded.success) {
      throw new CloudMemoryHttpError(
        'unavailable',
        `Invalid CloudFS control-plane response: ${decoded.error.issues[0]?.message ?? 'schema mismatch'}`
      );
    }
    return decoded.data;
  }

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
    const bearer = await requireBearer();
    const targetUrl = `${baseOrigin}${cloudFsPaths.proxyBase(workspaceId)}${pathAndQuery}`;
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

  async function drive9Json<T>(
    workspaceId: string,
    pathAndQuery: string,
    init: {
      readonly method: 'GET' | 'POST';
      readonly body?: unknown;
      readonly signal?: AbortSignal;
      /** True only for endpoints whose real Drive9 contract returns 202 Accepted (e.g. `/v2/uploads/initiate`). */
      readonly allowAccepted?: boolean;
    },
    schema: SchemaLike<T>,
    label: string
  ): Promise<T> {
    const response = await drive9Fetch(workspaceId, pathAndQuery, {
      method: init.method,
      ...(init.body !== undefined
        ? {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(init.body),
          }
        : {}),
      signal: init.signal,
    });
    await ensureOk(response, init.method === 'POST' && !init.allowAccepted);
    const decoded = schema.safeParse(await response.json().catch(() => null));
    if (!decoded.success) {
      throw new CloudMemoryHttpError('unavailable', `Malformed ${label}`);
    }
    return decoded.data;
  }

  async function parseWriteRevision(response: Response): Promise<number> {
    const headerRev = parseOptionalIntHeader(response.headers, 'x-dat9-revision');
    const parsedBody = CloudFsWireWriteResponseSchema.safeParse(
      await response.json().catch(() => null)
    );
    const bodyRev = parsedBody.success ? parsedBody.data.revision : undefined;
    return Math.max(1, bodyRev ?? headerRev ?? 1);
  }

  async function renameRaw(
    workspaceId: string,
    fromAbs: string,
    toAbs: string,
    optionsArg?: { readonly ignoreNotFound?: boolean; readonly signal?: AbortSignal }
  ): Promise<boolean> {
    const headers: Record<string, string> = {};
    attachSourcePathHeader(headers, 'X-Dat9-Rename-Source', fromAbs);
    const response = await drive9Fetch(workspaceId, `/v1/fs${encodeRemotePath(toAbs)}?rename=1`, {
      method: 'POST',
      headers,
      signal: optionsArg?.signal,
    });
    if (optionsArg?.ignoreNotFound && response.status === 404) return false;
    await ensureOk(response, true);
    return true;
  }

  async function deleteRaw(
    workspaceId: string,
    absPath: string,
    optionsArg?: {
      readonly recursive?: boolean;
      readonly expectedRevision?: number;
      readonly ignoreNotFound?: boolean;
      readonly signal?: AbortSignal;
    }
  ): Promise<boolean> {
    const headers: Record<string, string> = {};
    let query = '';
    if (optionsArg?.recursive) {
      query = '?recursive=1';
    } else if (optionsArg?.expectedRevision !== undefined) {
      headers['X-Dat9-Expected-Revision'] = String(optionsArg.expectedRevision);
      query = '?kind=file';
    }
    const response = await drive9Fetch(workspaceId, `/v1/fs${encodeRemotePath(absPath)}${query}`, {
      method: 'DELETE',
      headers,
      signal: optionsArg?.signal,
    });
    if (optionsArg?.ignoreNotFound && response.status === 404) return false;
    await ensureOk(response, true);
    return true;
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

  async function putPresignedPartV2(
    workspaceId: string,
    uploadId: string,
    part: CloudFsWirePresignedPart,
    data: Uint8Array,
    signal?: AbortSignal
  ): Promise<string> {
    const sendPut = async (target: CloudFsWirePresignedPart): Promise<Response> => {
      const headers: Record<string, string> = {};
      if (target.headers) {
        for (const [key, value] of Object.entries(target.headers)) {
          if (key.toLowerCase() !== 'host' && typeof value === 'string') {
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
      const refreshed = await drive9Json(
        workspaceId,
        `/v2/uploads/${encodeURIComponent(uploadId)}/presign`,
        { method: 'POST', body: { part_number: part.number }, signal },
        CloudFsWirePresignedPartSchema,
        'Drive9 v2 presign response'
      );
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
      ...(putOptions?.expectedRevision !== undefined && putOptions.expectedRevision >= 0
        ? { expected_revision: putOptions.expectedRevision }
        : {}),
      ...(putOptions?.description !== undefined ? { description: putOptions.description } : {}),
    };
    const plan = await drive9Json(
      workspaceId,
      '/v2/uploads/initiate',
      { method: 'POST', body: initPayload, signal, allowAccepted: true },
      CloudFsWireUploadPlanV2Schema,
      'Drive9 v2 upload initiate response'
    );

    const completedParts: Array<{ readonly number: number; readonly etag: string }> = [];
    try {
      let offset = 0;
      let nextBatchStart = 1;
      let presignedQueue: CloudFsWirePresignedPart[] = [];

      for (let partNumber = 1; partNumber <= plan.total_parts; partNumber += 1) {
        signal?.throwIfAborted();
        if (presignedQueue.length === 0 && nextBatchStart <= plan.total_parts) {
          const end = Math.min(plan.total_parts, nextBatchStart + PRESIGN_BATCH_WINDOW - 1);
          const parts: Array<{ readonly part_number: number }> = [];
          for (let n = nextBatchStart; n <= end; n += 1) parts.push({ part_number: n });
          const batch = await drive9Json(
            workspaceId,
            `/v2/uploads/${encodeURIComponent(plan.upload_id)}/presign-batch`,
            { method: 'POST', body: { parts }, signal },
            CloudFsWirePresignBatchResponseSchema,
            'Drive9 v2 presign-batch response'
          );
          presignedQueue = [...batch.parts].sort((a, b) => a.number - b.number);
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
    } catch (error) {
      await abortUploadV2BestEffort(workspaceId, plan.upload_id);
      throw error;
    }

    const completePayload: Record<string, unknown> = {
      parts: completedParts,
      ...(putOptions?.tags && putOptions.tags.length > 0 ? { tags: [...putOptions.tags] } : {}),
    };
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
    if (!completeResponse.ok || completeResponse.status === 202) {
      // Only abort when the server definitively rejected `/complete` with 4xx; on 5xx or
      // transport ambiguity the commit may already have succeeded server-side.
      if (completeResponse.status >= 400 && completeResponse.status < 500) {
        await abortUploadV2BestEffort(workspaceId, plan.upload_id);
      }
      await ensureOk(completeResponse, true);
    }
    return { revision: await parseWriteRevision(completeResponse) };
  }

  async function listRawDir(workspaceId: string, remoteDir: string, signal?: AbortSignal) {
    const out: Array<{
      readonly name: string;
      readonly size: number;
      readonly isDir: boolean;
      readonly mtime?: number;
      readonly revision?: number;
    }> = [];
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
      const decoded = CloudFsWireListResponseSchema.safeParse(
        await response.json().catch(() => null)
      );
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
      return await callControl(
        'GET',
        cloudFsPaths.status(workspaceId),
        CloudFsStatusResponseSchema,
        undefined,
        signal
      );
    },

    async ensureProvisioned(workspaceId, signal) {
      const grant = await callControl(
        'POST',
        cloudFsPaths.token(workspaceId),
        CloudFsTokenGrantSchema,
        { provision: true, prefix: '/memories/shared', access: 'read' },
        signal
      );
      const endpoint = assertSecureOrigin(grant.endpoint, 'TiDB Cloud Filesystem endpoint', true);
      return { available: true, provisioned: true, region: grant.region, endpoint };
    },

    async deleteRepo(ref, signal) {
      const prefixes = buildRepoPrefixes(ref);
      await deleteRaw(ref.workspaceId, prefixes.content, {
        recursive: true,
        ignoreNotFound: true,
        signal,
      });
      await deleteRaw(ref.workspaceId, prefixes.history, {
        recursive: true,
        ignoreNotFound: true,
        signal,
      });
    },

    async moveRepoScope(input, signal) {
      if (input.fromScope === input.toScope) return;
      const from = buildRepoPrefixes({
        scope: input.fromScope,
        ownerUserId: input.ownerUserId,
        memoryId: input.memoryId,
      });
      const to = buildRepoPrefixes({
        scope: input.toScope,
        ownerUserId: input.ownerUserId,
        memoryId: input.memoryId,
      });

      await renameRaw(input.workspaceId, from.content, to.content, { signal });
      try {
        await renameRaw(input.workspaceId, from.history, to.history, {
          ignoreNotFound: true,
          signal,
        });
      } catch (primaryError) {
        try {
          await renameRaw(input.workspaceId, to.content, from.content);
        } catch (rollbackError) {
          const primaryMsg =
            primaryError instanceof Error ? primaryError.message : String(primaryError);
          const rollbackMsg =
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          throw new CloudMemoryHttpError(
            'unavailable',
            `Failed to move cloud memory history (${primaryMsg}); rollback of content move also failed (${rollbackMsg})`
          );
        }
        throw primaryError;
      }
    },

    openRepo(ref) {
      const workspaceId = ref.workspaceId;
      const { content: repoPrefix, history: historyPrefix } = buildRepoPrefixes(ref);
      const headFile = `${historyPrefix}/HEAD.json`;
      const blobsDir = `${historyPrefix}/blobs`;
      const commitsDir = `${historyPrefix}/commits`;
      const remoteFile = (relPath: string) => `${repoPrefix}/${relPath}`;

      async function headRaw(absolutePath: string, signal?: AbortSignal) {
        const response = await drive9Fetch(workspaceId, `/v1/fs${encodeRemotePath(absolutePath)}`, {
          method: 'HEAD',
          signal,
        });
        if (response.status === 404) return null;
        await ensureOk(response);
        const isDirRaw = response.headers.get('x-dat9-isdir') ?? '';
        const isDir = isDirRaw.toLowerCase() === 'true' || isDirRaw === '1';
        return {
          isDir,
          sizeBytes: parseOptionalIntHeader(response.headers, 'content-length') ?? 0,
          revision: parseOptionalIntHeader(response.headers, 'x-dat9-revision'),
          updatedAt: normalizeMtimeMs(response.headers.get('x-dat9-mtime')),
        };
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
       * Guarantees a consistent `(content, revision)` pair via `HEAD -> GET -> HEAD` when Drive9
       * omits `X-Dat9-Revision` on GET, retrying if a concurrent write raced in flight.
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
          if (attempt + 1 < MAX_CONSISTENT_READ_ATTEMPTS) {
            await sleep(casRetryDelayMs(attempt), signal);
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

        const headers: Record<string, string> = { 'Content-Type': 'text/plain; charset=utf-8' };
        if (putOptions?.expectedRevision !== undefined && putOptions.expectedRevision >= 0) {
          headers['X-Dat9-Expected-Revision'] = String(putOptions.expectedRevision);
        }
        if (putOptions?.description) headers['X-Dat9-Description'] = putOptions.description;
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
        return { revision: await parseWriteRevision(response) };
      }

      async function readHistoryHeadDoc(
        signal?: AbortSignal
      ): Promise<{ readonly head: CloudFsHistoryHeadDoc; readonly revision: number } | null> {
        const raw = await readRawWithConsistentRevision(headFile, 'HEAD.json', signal);
        if (!raw) return null;
        return {
          head: parseJsonWithSchema(
            raw.content,
            CloudFsHistoryHeadDocSchema,
            'cloud memory history HEAD'
          ),
          revision: raw.revision,
        };
      }

      async function* walkHistoryCommits(
        headSha: string,
        signal?: AbortSignal
      ): AsyncGenerator<CloudFsSnapshotCommitDoc> {
        const visited = new Set<string>();
        let cursorSha: string | undefined = headSha;
        let scanned = 0;
        while (cursorSha && scanned < MAX_HISTORY_CHAIN_SCAN) {
          if (visited.has(cursorSha)) break;
          visited.add(cursorSha);
          scanned += 1;
          const text = await readRawText(`${commitsDir}/${cursorSha}.json`, signal);
          if (!text) break;
          let doc: CloudFsSnapshotCommitDoc;
          try {
            doc = parseJsonWithSchema(text, CloudFsSnapshotCommitDocSchema, 'history commit');
          } catch {
            break;
          }
          yield doc;
          cursorSha = doc.parentSha;
        }
      }

      async function writeBlobImmutable(
        blobHash: string,
        content: string,
        signal?: AbortSignal
      ): Promise<void> {
        try {
          await putRawText(`${blobsDir}/${blobHash}`, content, { expectedRevision: 0 }, signal);
        } catch (error) {
          if (isConflictError(error)) return;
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
          const commitDoc: CloudFsSnapshotCommitDoc = {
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
          const nextHead: CloudFsHistoryHeadDoc = { v: 1, headSha: sha, tree: nextTree };
          try {
            await putRawText(
              headFile,
              JSON.stringify(nextHead),
              { expectedRevision: expectedHeadRevision },
              signal
            );
            return;
          } catch (error) {
            if (isConflictError(error)) {
              if (attempt + 1 < MAX_HISTORY_CAS_ATTEMPTS) {
                await sleep(casRetryDelayMs(attempt), signal);
              }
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
        const startRel = assertValidMemoryPrefix(prefix);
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
        results.sort((left, right) =>
          left.path < right.path ? -1 : left.path > right.path ? 1 : 0
        );
        return results;
      }

      async function readFileInternal(
        filePath: string,
        signal?: AbortSignal
      ): Promise<MemoryStorageReadResult> {
        const relPath = assertValidMemoryPath(filePath);
        const result = await readRawWithConsistentRevision(remoteFile(relPath), relPath, signal);
        if (!result) {
          throw new CloudMemoryHttpError('not_found', `Memory file not found: ${relPath}`);
        }
        return {
          path: relPath,
          content: result.content,
          sizeBytes: UTF8_ENCODER.encode(result.content).byteLength,
          revision: result.revision,
          updatedAt: result.updatedAt,
          sha256: await sha256Hex(result.content),
        };
      }

      return {
        async stat(filePath, signal) {
          const relPath = assertValidMemoryPath(filePath);
          const meta = await headRaw(remoteFile(relPath), signal);
          if (!meta) return null;
          return {
            path: relPath,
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
          const relPath = assertValidMemoryPath(filePath);
          const mode = writeOptions?.mode ?? 'replace';
          const condition = resolveMemoryWriteCondition(writeOptions?.expectedRevision, mode);
          let finalContent = content;
          let expectedRevision: number | undefined =
            condition.kind === 'create_only'
              ? 0
              : condition.kind === 'if_revision'
                ? condition.revision
                : undefined;

          if (mode === 'append') {
            try {
              const existing = await readFileInternal(relPath, signal);
              if (
                condition.kind === 'create_only' ||
                (condition.kind === 'if_revision' && existing.revision !== condition.revision)
              ) {
                throw new CloudMemoryHttpError('conflict', 'Revision mismatch', {
                  currentRevision: existing.revision,
                });
              }
              finalContent = `${existing.content}${content}`;
              expectedRevision = existing.revision;
            } catch (error) {
              if (error instanceof CloudMemoryHttpError && error.code === 'not_found') {
                if (condition.kind === 'if_revision') {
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

          const sizeBytes = assertWithinMaxBytes(finalContent, relPath);
          const { revision } = await putRawText(
            remoteFile(relPath),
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
              message: `Update ${relPath}`,
              touchedPaths: [relPath],
              applyTree: (tree) => {
                tree[relPath] = blobHash;
              },
            },
            signal
          );

          return { path: relPath, sizeBytes, revision, updatedAt: now(), changed: true };
        },

        async move(fromPath, toPath, moveOptions, signal) {
          const fromRel = assertValidMemoryPath(fromPath);
          const toRel = assertValidMemoryPath(toPath);
          if (fromRel === MEMORY_INDEX_FILE) {
            throw new CloudMemoryHttpError('invalid_path', 'MEMORY.md cannot be moved');
          }
          if (fromRel === toRel) {
            throw new CloudMemoryHttpError(
              'invalid_path',
              'Source and destination paths must differ'
            );
          }

          const srcMeta = await headRaw(remoteFile(fromRel), signal);
          if (!srcMeta || srcMeta.isDir) {
            throw new CloudMemoryHttpError('not_found', `Memory file not found: ${fromRel}`);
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
          if (!moveOptions?.overwrite && (await headRaw(remoteFile(toRel), signal))) {
            throw new CloudMemoryHttpError(
              'already_exists',
              `Destination file already exists: ${toRel}`
            );
          }

          await renameRaw(workspaceId, remoteFile(fromRel), remoteFile(toRel), { signal });

          const movedContent = await readRawText(remoteFile(toRel), signal);
          const blobHash = movedContent !== null ? await sha256Hex(movedContent) : null;
          if (blobHash && movedContent !== null) {
            await writeBlobImmutable(blobHash, movedContent, signal);
          }
          await appendSnapshot(
            {
              message: `Move ${fromRel} -> ${toRel}`,
              touchedPaths: [fromRel, toRel],
              applyTree: (tree) => {
                const existingHash = blobHash ?? tree[fromRel];
                delete tree[fromRel];
                if (existingHash) tree[toRel] = existingHash;
              },
            },
            signal
          );

          const dstMeta = await headRaw(remoteFile(toRel), signal);
          return {
            path: toRel,
            sizeBytes: dstMeta?.sizeBytes ?? srcMeta.sizeBytes,
            revision: Math.max(1, dstMeta?.revision ?? (srcMeta.revision ?? 0) + 1),
            updatedAt: now(),
            changed: true,
          };
        },

        async delete(filePath, deleteOptions, signal) {
          const relPath = assertValidMemoryPath(filePath);
          if (relPath === MEMORY_INDEX_FILE) {
            throw new CloudMemoryHttpError('invalid_path', 'MEMORY.md cannot be deleted');
          }
          const expectedRevision = deleteOptions?.expectedRevision;
          if (
            expectedRevision !== undefined &&
            expectedRevision !== -1 &&
            (!Number.isInteger(expectedRevision) || expectedRevision < 1)
          ) {
            throw new CloudMemoryHttpError(
              'conflict',
              `Delete expectedRevision must be a positive integer (got ${expectedRevision})`
            );
          }
          const hasPositiveCas = expectedRevision !== undefined && expectedRevision > 0;
          const deleted = await deleteRaw(workspaceId, remoteFile(relPath), {
            ...(hasPositiveCas ? { expectedRevision } : { ignoreNotFound: true }),
            signal,
          });
          if (!deleted) return { deleted: false };

          await appendSnapshot(
            {
              message: `Delete ${relPath}`,
              touchedPaths: [relPath],
              applyTree: (tree) => {
                delete tree[relPath];
              },
            },
            signal
          );
          return { deleted: true };
        },

        async search(searchOptions, signal) {
          const normalizedPrefix = assertValidMemoryPrefix(searchOptions.prefix);
          const remotePrefix = normalizedPrefix ? `${repoPrefix}/${normalizedPrefix}` : repoPrefix;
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
          const parsed = CloudFsWireSearchListSchema.safeParse(
            await response.json().catch(() => null)
          );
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

        async listHistory(historyOptions, signal) {
          const filterPath =
            historyOptions?.path !== undefined
              ? assertValidMemoryPath(historyOptions.path)
              : undefined;
          const limit = Math.min(
            MAX_HISTORY_LIMIT,
            Math.max(1, Math.floor(historyOptions?.limit ?? DEFAULT_HISTORY_LIMIT))
          );
          const headState = await readHistoryHeadDoc(signal);
          if (!headState) return [];
          const commits: MemoryStorageCommit[] = [];
          for await (const doc of walkHistoryCommits(headState.head.headSha, signal)) {
            if (!filterPath || doc.touchedPaths.includes(filterPath)) {
              commits.push({
                sha: doc.sha,
                shortSha: doc.shortSha,
                message: doc.message,
                authorName: doc.authorName,
                authorEmail: doc.authorEmail,
                timestamp: doc.timestamp,
              });
              if (commits.length >= limit) break;
            }
          }
          return commits;
        },

        async revertCommit(sha, revertOptions, signal) {
          if (!MEMORY_REPO_COMMIT_ID_PATTERN.test(sha)) {
            throw new CloudMemoryHttpError('invalid_path', `Invalid snapshot identifier: ${sha}`);
          }
          const targetPath =
            revertOptions?.path !== undefined
              ? assertValidMemoryPath(revertOptions.path)
              : undefined;
          const headState = await readHistoryHeadDoc(signal);
          if (!headState) {
            throw new CloudMemoryHttpError('not_found', `Snapshot not found: ${sha}`);
          }
          let snapshot: CloudFsSnapshotCommitDoc | null = null;
          for await (const candidate of walkHistoryCommits(headState.head.headSha, signal)) {
            if (candidate.sha === sha) {
              snapshot = candidate;
              break;
            }
          }
          if (!snapshot) {
            throw new CloudMemoryHttpError('not_found', `Snapshot not found: ${sha}`);
          }

          const restoreTargets: Array<readonly [string, string]> = [];
          const deleteTargets: string[] = [];

          if (targetPath !== undefined) {
            const blobHash = snapshot.tree[targetPath];
            if (blobHash) {
              restoreTargets.push([targetPath, blobHash]);
            } else if (targetPath !== MEMORY_INDEX_FILE) {
              deleteTargets.push(targetPath);
            }
          } else {
            const currentFiles = await listFilesInternal(undefined, signal);
            const targetKeys = new Set(Object.keys(snapshot.tree));
            for (const [rel, blobHash] of Object.entries(snapshot.tree)) {
              const validated = validateMemoryRelativePath(rel);
              if (validated.ok) restoreTargets.push([validated.path, blobHash]);
            }
            for (const existing of currentFiles) {
              if (!targetKeys.has(existing.path) && existing.path !== MEMORY_INDEX_FILE) {
                deleteTargets.push(existing.path);
              }
            }
          }

          const touched: string[] = [];
          const nextTreePatch: Record<string, string | null> = {};

          for (const [rel, blobHash] of restoreTargets) {
            signal?.throwIfAborted();
            const content = await readRawText(`${blobsDir}/${blobHash}`, signal);
            if (content === null) {
              throw new CloudMemoryHttpError('not_found', `Snapshot blob missing for ${rel}`);
            }
            assertWithinMaxBytes(content, rel);
            await putRawText(remoteFile(rel), content, undefined, signal);
            nextTreePatch[rel] = blobHash;
            touched.push(rel);
          }

          for (const rel of deleteTargets) {
            signal?.throwIfAborted();
            const deleted = await deleteRaw(workspaceId, remoteFile(rel), {
              ignoreNotFound: true,
              signal,
            });
            if (deleted) {
              nextTreePatch[rel] = null;
              touched.push(rel);
            }
          }

          if (touched.length > 0) {
            await appendSnapshot(
              {
                message: targetPath
                  ? `Restore ${targetPath} from ${snapshot.shortSha}`
                  : `Restore snapshot ${snapshot.shortSha}`,
                touchedPaths: touched,
                applyTree: (tree) => {
                  for (const [rel, hash] of Object.entries(nextTreePatch)) {
                    if (hash === null) delete tree[rel];
                    else tree[rel] = hash;
                  }
                },
              },
              signal
            );
          }

          return { restoredFiles: touched.length };
        },
      };
    },
  };
}
