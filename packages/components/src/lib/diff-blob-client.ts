import { parsePatchFiles } from '@pierre/diffs';
import {
  CODE_COLLAB_DIFF_BLOB_LIMITS,
  type CodeCollabDiffBlob,
  type CodeCollabDiffBlobKey,
  type CodeCollabDiffManifestEntry,
  type CodeCollabReadBlobResponse,
  type CodeCollabV2Error,
} from '@lody/shared';
import type { SessionFileDiffResult, SessionFileSnapshot } from './session-file-provider';
import { DiffBlobCache } from './diff-blob-cache';

export class DiffBlobReadError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

const sharedTextEncoder = new TextEncoder();
const sharedUtf8FatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const BLOB_PAGE_CONCURRENCY = 4;
/** Only byte arrays verified by `readDiffBlob` for the exact blob key skip re-hashing on memory hits. */
const verifiedMemoryBlobs = new WeakMap<Uint8Array, CodeCollabDiffBlobKey>();

function decodeBase64Bytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function decompressPageInto(
  page: CodeCollabReadBlobResponse,
  expectedOffset: number,
  totalRawBytes: number,
  target: Uint8Array
): Promise<number> {
  if (
    page.offset !== expectedOffset ||
    page.totalBytes !== totalRawBytes ||
    page.length < 1 ||
    page.length > CODE_COLLAB_DIFF_BLOB_LIMITS.pageBytes ||
    expectedOffset + page.length > target.length
  )
    throw new DiffBlobReadError('stale', 'Invalid diff blob page.');
  const compressed = decodeBase64Bytes(page.data);
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  let consumed = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if (consumed + next.value.length > page.length)
        throw new DiffBlobReadError(
          'decode_error',
          'Diff blob page expanded beyond its declared size.'
        );
      target.set(next.value, expectedOffset + consumed);
      consumed += next.value.length;
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  if (consumed !== page.length)
    throw new DiffBlobReadError('decode_error', 'Incomplete diff blob page.');
  return page.length;
}

export async function verifyDiffBlob(
  key: CodeCollabDiffBlobKey,
  bytes: Uint8Array
): Promise<boolean> {
  const [kind, hash] = key.split(':');
  const algorithm = kind === 'git' && hash?.length === 40 ? 'SHA-1' : 'SHA-256';
  let content = bytes;
  if (kind === 'git') {
    const header = sharedTextEncoder.encode(`blob ${bytes.length}\0`);
    content = new Uint8Array(header.length + bytes.length);
    content.set(header);
    content.set(bytes, header.length);
  }
  const digestInput: BufferSource =
    content.buffer instanceof ArrayBuffer
      ? new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
      : Uint8Array.from(content);
  const digest = new Uint8Array(await crypto.subtle.digest(algorithm, digestInput));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') === hash;
}

export async function readDiffBlob(input: {
  signal?: AbortSignal;
  blob: CodeCollabDiffBlob;
  scope: string;
  persist: boolean;
  cache: DiffBlobCache;
  read: (
    key: CodeCollabDiffBlobKey,
    offset: number,
    length: number
  ) => Promise<CodeCollabReadBlobResponse | CodeCollabV2Error | null>;
}): Promise<Uint8Array> {
  const { blob, cache, scope, persist, read, signal } = input;
  signal?.throwIfAborted();
  const cacheEpoch = cache.epoch;
  // Skip redundant SHA-256 only for buffers previously verified by `readDiffBlob` for this exact key.
  const memoryHit = cache.getMemory(scope, blob.key);
  if (
    memoryHit &&
    memoryHit.length === blob.rawBytes &&
    verifiedMemoryBlobs.get(memoryHit) === blob.key
  ) {
    return memoryHit;
  }
  const cached = memoryHit ?? (await cache.get(scope, blob.key, persist));
  signal?.throwIfAborted();
  if (cached) {
    if (cached.length === blob.rawBytes && (await verifyDiffBlob(blob.key, cached))) {
      verifiedMemoryBlobs.set(cached, blob.key);
      return cached;
    }
    await cache.delete(scope, blob.key, persist);
  }
  if (blob.rawBytes > CODE_COLLAB_DIFF_BLOB_LIMITS.maxRawBytes)
    throw new DiffBlobReadError('too_large', 'Diff blob exceeds its raw byte limit.');
  const bytes = new Uint8Array(blob.rawBytes);
  const readPageAt = async (pageOffset: number, requestLength: number): Promise<number> => {
    signal?.throwIfAborted();
    const page = await read(blob.key, pageOffset, requestLength);
    signal?.throwIfAborted();
    if (!page) throw new DiffBlobReadError('transient_io', 'Diff blob request timed out.');
    if ('status' in page)
      throw new DiffBlobReadError(page.code, page.message ?? 'Diff blob is unavailable.');
    return await decompressPageInto(page, pageOffset, blob.rawBytes, bytes);
  };

  let offset = 0;
  if (bytes.length > 0) {
    const firstLength = await readPageAt(0, CODE_COLLAB_DIFF_BLOB_LIMITS.pageBytes);
    offset += firstLength;
    // When page 0 fills the full page size (typical local/unclamped remote read),
    // pipeline remaining fixed-stride pages in bounded parallel batches.
    if (offset < bytes.length && firstLength === CODE_COLLAB_DIFF_BLOB_LIMITS.pageBytes) {
      const stride = CODE_COLLAB_DIFF_BLOB_LIMITS.pageBytes;
      const remainingOffsets: number[] = [];
      for (let cursor = offset; cursor < bytes.length; cursor += stride) {
        remainingOffsets.push(cursor);
      }
      let clampedFallbackOffset: number | null = null;
      let nextIdx = 0;
      const runWorker = async (): Promise<void> => {
        while (nextIdx < remainingOffsets.length && clampedFallbackOffset === null) {
          const idx = nextIdx;
          nextIdx += 1;
          const pageOffset = remainingOffsets[idx]!;
          const expectedMax = Math.min(stride, bytes.length - pageOffset);
          const actualLength = await readPageAt(pageOffset, stride);
          if (actualLength < expectedMax) {
            clampedFallbackOffset =
              clampedFallbackOffset === null
                ? pageOffset + actualLength
                : Math.min(clampedFallbackOffset, pageOffset + actualLength);
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(BLOB_PAGE_CONCURRENCY, remainingOffsets.length) }, () =>
          runWorker()
        )
      );
      offset = clampedFallbackOffset ?? bytes.length;
    }
    while (offset < bytes.length) {
      offset += await readPageAt(offset, CODE_COLLAB_DIFF_BLOB_LIMITS.pageBytes);
    }
  }
  if (!(await verifyDiffBlob(blob.key, bytes)))
    throw new DiffBlobReadError('digest_mismatch', 'File changed while its diff was being read.');
  verifiedMemoryBlobs.set(bytes, blob.key);
  signal?.throwIfAborted();
  if (cache.epoch === cacheEpoch) await cache.put(scope, blob.key, bytes, persist);
  return bytes;
}

export async function manifestEntryToDiff(
  entry: CodeCollabDiffManifestEntry,
  read: (blob: CodeCollabDiffBlob, signal?: AbortSignal) => Promise<Uint8Array>,
  renew?: (signal?: AbortSignal) => Promise<CodeCollabDiffManifestEntry>
): Promise<SessionFileDiffResult> {
  const contentKey = JSON.stringify([entry.base?.key ?? null, entry.head?.key ?? null]);
  if (entry.status === 'unavailable')
    return {
      status: 'unavailable',
      path: entry.path,
      reason: entry.error?.code === 'permission_denied' ? 'permission-denied' : 'transient-io',
      ...(entry.error?.message === undefined ? { messageCode: 'diff-unavailable' as const } : {}),
      message: entry.error?.message ?? 'Diff is unavailable for this file.',
    };
  if (entry.status === 'not_changed' || entry.status === 'missing')
    return {
      status: 'unavailable',
      path: entry.path,
      reason: 'metadata-only',
      messageCode: 'no-changed-content',
      message: 'No changed content is available.',
    };
  if (entry.status === 'binary' || entry.status === 'too_large') {
    const snapshot: SessionFileSnapshot =
      entry.status === 'binary'
        ? { kind: 'binary' }
        : { kind: 'unavailable', reason: 'text-too-large' };
    return { status: 'ready', path: entry.path, oldSnapshot: snapshot, newSnapshot: snapshot };
  }
  const text = async (blob: CodeCollabDiffBlob | null, signal?: AbortSignal) =>
    blob ? sharedUtf8FatalDecoder.decode(await read(blob, signal)) : '';
  if (entry.hunks !== undefined) {
    const fileDiff = parsePatchFiles(entry.hunks, `${contentKey}:${entry.path}`, true)[0]?.files[0];
    if (!fileDiff) throw new DiffBlobReadError('decode_error', 'Invalid remote diff patch.');
    return {
      status: 'ready-parsed',
      path: entry.path,
      fileDiff,
      contentKey,
      oldTextLength: entry.base?.rawBytes ?? 0,
      newTextLength: entry.head?.rawBytes ?? 0,
      loadDiffFiles: async (_diff, signal) => {
        let selected = entry;
        for (let attempt = 0; ; attempt++) {
          try {
            const [oldContents, newContents] = await Promise.all([
              text(selected.base, signal),
              text(selected.head, signal),
            ]);
            const files = {
              oldFile: {
                name: selected.path,
                contents: oldContents,
                cacheKey: selected.base ? `${selected.base.key}:${selected.path}` : undefined,
              },
              newFile: {
                name: selected.path,
                contents: newContents,
                cacheKey: selected.head ? `${selected.head.key}:${selected.path}` : undefined,
              },
            };
            signal?.throwIfAborted();
            return files;
          } catch (error) {
            if (
              attempt !== 0 ||
              !renew ||
              !(error instanceof DiffBlobReadError) ||
              !['stale', 'digest_mismatch'].includes(error.code)
            )
              throw error;
            signal?.throwIfAborted();
            selected = await renew(signal);
            if (
              selected.status !== entry.status ||
              selected.base?.key !== entry.base?.key ||
              selected.head?.key !== entry.head?.key
            )
              throw new DiffBlobReadError(
                'diff_changed',
                'The file or comparison changed. Reloading the diff.'
              );
          }
        }
      },
    };
  }
  const snapshot = async (blob: CodeCollabDiffBlob | null): Promise<SessionFileSnapshot> =>
    blob ? { kind: 'text', text: await text(blob) } : { kind: 'unavailable', reason: 'deleted' };
  const [oldSnapshot, newSnapshot] = await Promise.all([
    snapshot(entry.base),
    snapshot(entry.head),
  ]);
  return {
    status: 'ready',
    path: entry.path,
    contentKey,
    oldSnapshot,
    newSnapshot,
  };
}
