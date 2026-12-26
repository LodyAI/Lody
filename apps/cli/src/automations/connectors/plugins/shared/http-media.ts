import { inspectSessionImageBytes } from '@lody/shared';
import { ConnectorMediaError, type ConnectorDownloadedMedia } from '../../types';

/** Bounded insertion-order TTL cache shared by connector API clients. */
export class BoundedTtlCache<K, V> {
  private readonly entries = new Map<K, { readonly value: V; readonly expiresAt: number }>();

  constructor(
    private readonly maxEntries: number,
    private readonly now: () => number
  ) {}

  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: K, value: V, ttlMs: number): void {
    const now = this.now();
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      for (const [k, entry] of this.entries) {
        if (entry.expiresAt <= now) this.entries.delete(k);
      }
      if (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
    }
    this.entries.set(key, { value, expiresAt: now + ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * Executes a `fetch` bound to both client disposal and an optional per-request timeout,
 * producing uniform abort/timeout errors without leaking dangling requests on teardown.
 */
export async function fetchWithAbortAndTimeout(args: {
  readonly fetchImpl: typeof fetch;
  readonly url: string;
  readonly init: RequestInit;
  readonly disposeSignal: AbortSignal;
  readonly timeoutMs: number;
  readonly providerLabel: string;
}): Promise<Response> {
  if (args.disposeSignal.aborted) {
    throw new Error(`${args.providerLabel} API client disposed`);
  }
  const timeoutSignal = args.timeoutMs > 0 ? AbortSignal.timeout(args.timeoutMs) : undefined;
  const signal = timeoutSignal
    ? AbortSignal.any([args.disposeSignal, timeoutSignal])
    : args.disposeSignal;
  try {
    return await args.fetchImpl(args.url, { ...args.init, signal });
  } catch (error) {
    if (args.disposeSignal.aborted) {
      throw new Error(`${args.providerLabel} HTTP request aborted on client disposal`, {
        cause: error,
      });
    }
    if (timeoutSignal?.aborted) {
      throw new Error(`${args.providerLabel} HTTP request timed out after ${args.timeoutMs}ms`, {
        cause: error,
      });
    }
    throw error;
  }
}

/**
 * Streams an HTTP response body once under `maxBytes`.
 *
 * Invariant: Pre-checks `Content-Length` AND cancels the underlying body/reader stream
 * whenever the limit is breached so oversized responses never buffer into memory or leak
 * sockets.
 */
export async function readResponseBytesWithLimit(
  response: Response,
  maxBytes: number,
  label: string
): Promise<Buffer> {
  const headerLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(headerLength) && headerLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ConnectorMediaError(
      'too_large',
      `${label} exceeds maximum size of ${maxBytes} bytes (Content-Length: ${headerLength})`
    );
  }

  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw new ConnectorMediaError(
        'too_large',
        `${label} exceeds maximum size of ${maxBytes} bytes`
      );
    }
    return buffer;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ConnectorMediaError(
          'too_large',
          `${label} exceeds maximum size of ${maxBytes} bytes`
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

/**
 * Magic-byte validates downloaded image bytes and builds a `ConnectorDownloadedMedia` image entry.
 */
export function inspectDownloadedImage(args: {
  readonly bytes: Buffer;
  readonly providerLabel: string;
  readonly resolveFileName: (
    mimeType: Extract<ConnectorDownloadedMedia, { kind: 'image' }>['mimeType']
  ) => string;
}): Extract<ConnectorDownloadedMedia, { kind: 'image' }> {
  const sniffed = inspectSessionImageBytes(args.bytes);
  if (sniffed.kind !== 'allowed') {
    throw new ConnectorMediaError(
      'unsupported_format',
      `Unsupported ${args.providerLabel} image format (only PNG, JPG, WebP, GIF are supported)`
    );
  }
  return {
    kind: 'image',
    bytes: args.bytes,
    mimeType: sniffed.mimeType,
    fileName: args.resolveFileName(sniffed.mimeType),
    ...(sniffed.width !== undefined ? { width: sniffed.width } : {}),
    ...(sniffed.height !== undefined ? { height: sniffed.height } : {}),
  };
}
