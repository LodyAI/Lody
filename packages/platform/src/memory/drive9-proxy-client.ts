import {
  CloudFsWireErrorBodySchema,
  CloudFsWireListResponseSchema,
  CloudFsWirePresignBatchResponseSchema,
  CloudFsWirePresignedPartSchema,
  CloudFsWireSearchListSchema,
  CloudFsWireUploadPlanV2Schema,
  CloudFsWireWriteResponseSchema,
  CloudMemoryHttpError,
  cloudFsPaths,
  type CloudFsWirePresignedPart,
  type MemoryStorageErrorCode,
} from '@lody/cloud-api';

export type SchemaLike<T> = {
  safeParse(
    input: unknown
  ):
    | { readonly success: true; readonly data: T }
    | {
        readonly success: false;
        readonly error: { readonly issues: readonly { message?: string }[] };
      };
};

export interface Drive9ProxyClientOptions {
  readonly apiBaseUrl: string;
  readonly getBearerToken: () => Promise<string | null> | string | null;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly inlineThresholdBytes?: number;
}

export type Drive9HeadMetadata = {
  readonly isDir: boolean;
  readonly sizeBytes: number;
  readonly revision: number | undefined;
  readonly updatedAt: number;
};

export type Drive9ConsistentRead = {
  readonly content: string;
  readonly revision: number;
  readonly updatedAt: number;
};

export type Drive9DirEntry = {
  readonly name: string;
  readonly size: number;
  readonly isDir: boolean;
  readonly mtime?: number;
  readonly revision?: number;
};

export type Drive9PutOptions = {
  readonly expectedRevision?: number;
  readonly tags?: readonly string[];
  readonly description?: string;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_INLINE_THRESHOLD_BYTES = 50_000;
const PRESIGN_BATCH_WINDOW = 8;
const MAX_CONSISTENT_READ_ATTEMPTS = 3;
const LIST_PAGE_LIMIT = 10_000;
const UTF8_ENCODER = new TextEncoder();

export function sanitizeUrlForError(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '<redacted-url>';
  }
}

export function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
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

export function casRetryDelayMs(attempt: number): number {
  const base = Math.min(200, 15 * (1 << attempt));
  return base + Math.floor(Math.random() * 15);
}

export function assertSecureOrigin(
  rawUrl: string,
  label: string,
  rejectGlobalDrive9 = false
): string {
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

export function encodeRemotePath(absolutePath: string): string {
  const trimmed = absolutePath.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '/';
  return `/${trimmed
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')}`;
}

export function normalizeMtimeMs(raw: string | number | null | undefined): number {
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

function isDirHeader(headers: Headers): boolean {
  const raw = headers.get('x-dat9-isdir') ?? headers.get('x-dat9-is-dir') ?? '';
  return raw.toLowerCase() === 'true' || raw === '1';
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

export function mapHttpError(status: number, rawBody: unknown): CloudMemoryHttpError {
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

export function parseJsonWithSchema<T>(raw: string, schema: SchemaLike<T>, label: string): T {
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

/**
 * Executes `worker` over `items` with bounded concurrency. Stops pulling new items after the
 * first error and drains already-started workers so no detached writes keep running after failure.
 */
export async function runBoundedPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  let firstError: unknown = null;
  let hasError = false;

  const runWorker = async () => {
    while (!hasError) {
      if (signal?.aborted) {
        hasError = true;
        firstError = signal.reason ?? new Error('Aborted');
        return;
      }
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index]!, index);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  if (hasError) throw firstError;
  return results;
}

/**
 * Reusable Drive9 / TiDB Cloud Filesystem proxy transport (`/cloudfs/{status,token,proxy/*}`).
 *
 * Encapsulates control-plane calls, `GET`-first consistent CAS reads (falling back to
 * `HEAD -> GET -> HEAD` only when GET omits `X-Dat9-Revision`), tiered inline vs `/v2/uploads/*`
 * presigned multipart uploads (`202 Accepted` on initiate), and safe abort cleanup.
 */
export function createDrive9ProxyClient(options: Drive9ProxyClientOptions) {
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
        error instanceof Error ? error.message : 'CloudFS control request failed'
      );
    }
    const raw = await response.json().catch(() => null);
    if (!response.ok) {
      throw mapHttpError(response.status, raw);
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new CloudMemoryHttpError('unavailable', 'Malformed CloudFS control response');
    }
    return parsed.data;
  }

  async function fetchProxy(
    workspaceId: string,
    pathAndQuery: string,
    init: {
      readonly method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE';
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

  async function fetchProxyJson<T>(
    workspaceId: string,
    pathAndQuery: string,
    init: {
      readonly method: 'GET' | 'POST';
      readonly body?: unknown;
      readonly signal?: AbortSignal;
      /** True only for endpoints whose Drive9 contract returns 202 Accepted (e.g. `/v2/uploads/initiate`). */
      readonly allowAccepted?: boolean;
    },
    schema: SchemaLike<T>,
    label: string
  ): Promise<T> {
    const response = await fetchProxy(workspaceId, pathAndQuery, {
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

  async function abortUploadV2BestEffort(workspaceId: string, uploadId: string): Promise<void> {
    try {
      await fetchProxy(workspaceId, `/v2/uploads/${encodeURIComponent(uploadId)}/abort`, {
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
      const refreshed = await fetchProxyJson(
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
    putOptions?: Drive9PutOptions,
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
    const plan = await fetchProxyJson(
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
          const batch = await fetchProxyJson(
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
    const completeResponse = await fetchProxy(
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
      if (completeResponse.status >= 400 && completeResponse.status < 500) {
        await abortUploadV2BestEffort(workspaceId, plan.upload_id);
      }
      await ensureOk(completeResponse, true);
    }
    return { revision: await parseWriteRevision(completeResponse) };
  }

  async function head(
    workspaceId: string,
    absolutePath: string,
    signal?: AbortSignal
  ): Promise<Drive9HeadMetadata | null> {
    const response = await fetchProxy(workspaceId, `/v1/fs${encodeRemotePath(absolutePath)}`, {
      method: 'HEAD',
      signal,
    });
    if (response.status === 404) return null;
    await ensureOk(response);
    return {
      isDir: isDirHeader(response.headers),
      sizeBytes: parseOptionalIntHeader(response.headers, 'content-length') ?? 0,
      revision: parseOptionalIntHeader(response.headers, 'x-dat9-revision'),
      updatedAt: normalizeMtimeMs(response.headers.get('x-dat9-mtime')),
    };
  }

  async function readText(
    workspaceId: string,
    absolutePath: string,
    signal?: AbortSignal
  ): Promise<string | null> {
    const response = await fetchProxy(workspaceId, `/v1/fs${encodeRemotePath(absolutePath)}`, {
      method: 'GET',
      signal,
    });
    if (response.status === 404) return null;
    await ensureOk(response);
    return await response.text();
  }

  /**
   * `GET`-first consistent read: resolves in 1 RTT whenever `GET /v1/fs/*` carries a valid
   * `X-Dat9-Revision` header, and falls back to `HEAD -> GET -> HEAD` consistency bracketing
   * only when the server omits revision metadata on GET.
   */
  async function readConsistent(
    workspaceId: string,
    absolutePath: string,
    displayPath: string,
    signal?: AbortSignal
  ): Promise<Drive9ConsistentRead | null> {
    const firstGet = await fetchProxy(workspaceId, `/v1/fs${encodeRemotePath(absolutePath)}`, {
      method: 'GET',
      signal,
    });
    if (firstGet.status === 404) return null;
    await ensureOk(firstGet);
    if (isDirHeader(firstGet.headers)) {
      throw new CloudMemoryHttpError(
        'invalid_path',
        `Expected file but found directory: ${displayPath}`
      );
    }
    const firstContent = await firstGet.text();
    const firstRev = parseOptionalIntHeader(firstGet.headers, 'x-dat9-revision');
    if (firstRev !== undefined && firstRev >= 1) {
      return {
        content: firstContent,
        revision: firstRev,
        updatedAt: normalizeMtimeMs(firstGet.headers.get('x-dat9-mtime')) || now(),
      };
    }

    // Fallback: GET omitted X-Dat9-Revision; bracket a fresh read with HEAD -> GET -> HEAD.
    for (let attempt = 0; attempt < MAX_CONSISTENT_READ_ATTEMPTS; attempt += 1) {
      const headBefore = await head(workspaceId, absolutePath, signal);
      if (headBefore === null) return null;
      if (headBefore.isDir) {
        throw new CloudMemoryHttpError(
          'invalid_path',
          `Expected file but found directory: ${displayPath}`
        );
      }

      const getResponse = await fetchProxy(workspaceId, `/v1/fs${encodeRemotePath(absolutePath)}`, {
        method: 'GET',
        signal,
      });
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

      const headAfter = await head(workspaceId, absolutePath, signal);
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

  async function putText(
    workspaceId: string,
    absolutePath: string,
    content: string,
    putOptions?: Drive9PutOptions,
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
    const response = await fetchProxy(workspaceId, `/v1/fs${encodeRemotePath(absolutePath)}`, {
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

  async function rename(
    workspaceId: string,
    fromAbs: string,
    toAbs: string,
    optionsArg?: { readonly ignoreNotFound?: boolean; readonly signal?: AbortSignal }
  ): Promise<boolean> {
    const headers: Record<string, string> = {};
    attachSourcePathHeader(headers, 'X-Dat9-Rename-Source', fromAbs);
    const response = await fetchProxy(workspaceId, `/v1/fs${encodeRemotePath(toAbs)}?rename=1`, {
      method: 'POST',
      headers,
      signal: optionsArg?.signal,
    });
    if (optionsArg?.ignoreNotFound && response.status === 404) return false;
    await ensureOk(response, true);
    return true;
  }

  async function remove(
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
    const response = await fetchProxy(workspaceId, `/v1/fs${encodeRemotePath(absPath)}${query}`, {
      method: 'DELETE',
      headers,
      signal: optionsArg?.signal,
    });
    if (optionsArg?.ignoreNotFound && response.status === 404) return false;
    await ensureOk(response, true);
    return true;
  }

  async function listDir(
    workspaceId: string,
    remoteDir: string,
    signal?: AbortSignal
  ): Promise<Drive9DirEntry[]> {
    const out: Drive9DirEntry[] = [];
    let cursor = '';
    const seenCursors = new Set<string>();

    for (;;) {
      const query = cursor
        ? `?list=1&limit=${LIST_PAGE_LIMIT}&after=${encodeURIComponent(cursor)}`
        : `?list=1&limit=${LIST_PAGE_LIMIT}`;
      const response = await fetchProxy(workspaceId, `/v1/fs${encodeRemotePath(remoteDir)}${query}`, {
        method: 'GET',
        signal,
      });
      if (response.status === 404) return out;
      await ensureOk(response);
      const parsed = CloudFsWireListResponseSchema.safeParse(
        await response.json().catch(() => null)
      );
      if (!parsed.success) {
        throw new CloudMemoryHttpError('unavailable', 'Malformed Drive9 list response');
      }
      for (const entry of parsed.data.entries) {
        out.push(entry);
      }
      if (!parsed.data.next) return out;
      if (seenCursors.has(parsed.data.next)) {
        throw new CloudMemoryHttpError('unavailable', 'Drive9 list pagination cursor repeated');
      }
      seenCursors.add(parsed.data.next);
      cursor = parsed.data.next;
    }
  }

  async function grep(
    workspaceId: string,
    remotePrefix: string,
    query: string,
    limit: number | undefined,
    signal?: AbortSignal
  ) {
    const queryParams = new URLSearchParams({ grep: query });
    if (limit !== undefined) {
      queryParams.set('limit', String(limit));
    }
    const response = await fetchProxy(
      workspaceId,
      `/v1/fs${encodeRemotePath(remotePrefix)}?${queryParams.toString()}`,
      { method: 'GET', signal }
    );
    if (response.status === 404) return [];
    await ensureOk(response);
    const parsed = CloudFsWireSearchListSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) {
      throw new CloudMemoryHttpError('unavailable', 'Malformed Drive9 search response');
    }
    return parsed.data ?? [];
  }

  return {
    now,
    sleep,
    callControl,
    head,
    readText,
    readConsistent,
    putText,
    rename,
    remove,
    listDir,
    grep,
  };
}
