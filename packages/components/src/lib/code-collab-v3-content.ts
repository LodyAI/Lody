import {
  MAIN_SESSION_FILE_ROOT_ID,
  type CodeCollabV2TextFormat,
  type SessionId,
} from '@lody/shared';
import {
  CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
  CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES,
  CODE_COLLAB_V3_MAX_DIFF_BATCH_PATHS,
  CODE_COLLAB_V3_MAX_DIFF_BLOB_BYTES,
  CODE_COLLAB_V3_MAX_DIFF_READS,
  CODE_COLLAB_V3_MAX_FILE_READ_BYTES,
  CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
  CODE_COLLAB_V3_MAX_READ_LENGTH,
  CODE_COLLAB_V3_MAX_READ_WINDOWS,
  CODE_COLLAB_V3_MAX_SAVE_BLOCKS,
  CODE_COLLAB_V3_MAX_TEXT_BYTES,
  CODE_COLLAB_V3_MAX_TEXT_SAVE_BYTES,
  decodeCodeCollabV3Base64,
  encodeCodeCollabV3Base64,
  isCodeCollabV3BitmapBitSet,
  measureCodeCollabV3MessageBytes,
  validateCodeCollabV3ReceivedBitmap,
  type CodeCollabV3AcceptEncodings,
  type CodeCollabV3Block,
  type CodeCollabV3DiffFileDetail,
  type CodeCollabV3DiffPatchSegmentDescriptor,
  type CodeCollabV3DiffReadItem,
  type CodeCollabV3DiffSideDescriptor,
  type CodeCollabV3DiffSource,
  type CodeCollabV3ErrorCode,
  type CodeCollabV3FileDescriptor,
  type CodeCollabV3InlineRange,
  type CodeCollabV3SaveCommitOk,
  type CodeCollabV3SaveConflictDiskRef,
  type CodeCollabV3SaveConflictResponse,
  type CodeCollabV3SaveId,
  type CodeCollabV3SaveResponse,
  type CodeCollabV3Sha256Digest,
} from '@lody/shared/code-collab-v3';
import {
  CodeCollabV3ContextClient,
  runWithConcurrency,
  type CodeCollabV3RootId,
} from './code-collab-v3';
import { toSessionFileRequestPath, type SessionFileRootMounts } from './session-file-root-mounts';
import type { PagedFileSource } from './paged-file-source';

export const CODE_COLLAB_V3_DEFAULT_VIEW_READ_CONCURRENCY = 2;
export const CODE_COLLAB_V3_DEFAULT_SAVE_PUT_CONCURRENCY = 2;
export const CODE_COLLAB_V3_MAX_LOCATE_LINE_STEPS = 32;
export const CODE_COLLAB_V3_MAX_SAVE_STATUS_POLLS = 4;
/** Conservative headroom for outer Local IPC / Streams / E2EE envelope framing. */
const CODE_COLLAB_V3_DEFAULT_OUTER_ENVELOPE_OVERHEAD_BYTES = 4096;

const utf8Encoder = new TextEncoder();
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Standard IEEE 802.3 CRC-32 table for RFC 1952 single-member gzip verification.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export class CodeCollabV3ContentError extends Error {
  constructor(
    readonly code: CodeCollabV3ErrorCode | 'decode_error',
    message: string
  ) {
    super(message);
    this.name = 'CodeCollabV3ContentError';
  }
}

export async function sha256V3Digest(bytes: Uint8Array): Promise<CodeCollabV3Sha256Digest> {
  const input: BufferSource =
    bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : Uint8Array.from(bytes);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  const hex = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
  return `sha256:${hex}`;
}

export function generateCodeCollabV3SaveId(): CodeCollabV3SaveId {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function decodeV3Utf8Strict(bytes: Uint8Array): string {
  return utf8FatalDecoder.decode(bytes);
}

export function encodeV3TextBytes(text: string, format?: CodeCollabV2TextFormat): Uint8Array {
  const withBom = format?.bom === true && !text.startsWith('\uFEFF') ? `\uFEFF${text}` : text;
  return utf8Encoder.encode(withBom);
}

/**
 * Parses an RFC 1952 single-member gzip buffer, decompresses its deflate-raw payload
 * with a strict streaming byte cap (`expectedRawLength`), and verifies CRC-32 and ISIZE.
 * Rejects concatenated gzip members, trailing bytes, oversized output, or corrupted headers.
 */
async function decompressSingleMemberGzip(
  compressed: Uint8Array,
  expectedRawLength: number
): Promise<Uint8Array> {
  if (compressed.byteLength < 18) {
    throw new CodeCollabV3ContentError('decode_error', 'Gzip block is truncated.');
  }
  if (compressed[0] !== 0x1f || compressed[1] !== 0x8b || compressed[2] !== 0x08) {
    throw new CodeCollabV3ContentError('decode_error', 'Invalid gzip header.');
  }
  const flg = compressed[3]!;
  if ((flg & 0xe0) !== 0) {
    throw new CodeCollabV3ContentError('decode_error', 'Reserved gzip header flags set.');
  }
  let pos = 10;
  const trailerStart = compressed.byteLength - 8;
  if ((flg & 0x04) !== 0) {
    if (pos + 2 > trailerStart) {
      throw new CodeCollabV3ContentError('decode_error', 'Truncated gzip FEXTRA.');
    }
    const xlen = compressed[pos]! | (compressed[pos + 1]! << 8);
    pos += 2 + xlen;
  }
  if ((flg & 0x08) !== 0) {
    while (pos < trailerStart && compressed[pos] !== 0) pos += 1;
    pos += 1;
  }
  if ((flg & 0x10) !== 0) {
    while (pos < trailerStart && compressed[pos] !== 0) pos += 1;
    pos += 1;
  }
  if ((flg & 0x02) !== 0) {
    pos += 2;
  }
  if (pos > trailerStart) {
    throw new CodeCollabV3ContentError('decode_error', 'Gzip header overlaps trailer.');
  }

  const deflatePayload = compressed.subarray(pos, trailerStart);
  const trailerView = new DataView(compressed.buffer, compressed.byteOffset + trailerStart, 8);
  const expectedCrc32 = trailerView.getUint32(0, true);
  const expectedIsize = trailerView.getUint32(4, true);

  const output = new Uint8Array(expectedRawLength);
  let consumed = 0;
  const stream = new Blob([
    deflatePayload.buffer instanceof ArrayBuffer
      ? new Uint8Array(deflatePayload.buffer, deflatePayload.byteOffset, deflatePayload.byteLength)
      : Uint8Array.from(deflatePayload),
  ])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if (consumed + next.value.byteLength > expectedRawLength) {
        throw new CodeCollabV3ContentError(
          'decode_error',
          'Gzip block expanded beyond declared rawLength.'
        );
      }
      output.set(next.value, consumed);
      consumed += next.value.byteLength;
    }
  } catch (error) {
    if (error instanceof CodeCollabV3ContentError) throw error;
    throw new CodeCollabV3ContentError(
      'decode_error',
      'Gzip block decompression failed or contained trailing data.'
    );
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  if (consumed !== expectedRawLength) {
    throw new CodeCollabV3ContentError(
      'decode_error',
      'Gzip block decompressed to fewer bytes than declared rawLength.'
    );
  }
  if (consumed >>> 0 !== expectedIsize) {
    throw new CodeCollabV3ContentError('decode_error', 'Gzip ISIZE mismatch.');
  }
  if (crc32(output) !== expectedCrc32) {
    throw new CodeCollabV3ContentError('decode_error', 'Gzip CRC-32 mismatch.');
  }
  return output;
}

export async function decodeAndVerifyV3Block(block: CodeCollabV3Block): Promise<Uint8Array> {
  if (block.encoding === 'zstd') {
    throw new CodeCollabV3ContentError(
      'unsupported_encoding',
      'zstd block decoding is not enabled in Code Collab v3 first edition.'
    );
  }
  let encodedBytes: Uint8Array;
  try {
    encodedBytes = decodeCodeCollabV3Base64(block.data);
  } catch {
    throw new CodeCollabV3ContentError('decode_error', 'Invalid base64 in v3 block.');
  }
  if (encodedBytes.byteLength !== block.encodedLength) {
    throw new CodeCollabV3ContentError(
      'decode_error',
      'Decoded v3 block byte length does not match encodedLength.'
    );
  }
  const rawBytes =
    block.encoding === 'raw'
      ? encodedBytes
      : await decompressSingleMemberGzip(encodedBytes, block.rawLength);
  if (rawBytes.byteLength !== block.rawLength) {
    throw new CodeCollabV3ContentError('decode_error', 'Decoded v3 block rawLength mismatch.');
  }
  const actualDigest = await sha256V3Digest(rawBytes);
  if (actualDigest !== block.blockDigest) {
    throw new CodeCollabV3ContentError(
      'digest_mismatch',
      'Block SHA-256 digest does not match blockDigest.'
    );
  }
  return rawBytes;
}

export async function decodeAndVerifyV3Blocks(
  blocks: readonly CodeCollabV3Block[],
  signal?: AbortSignal
): Promise<Uint8Array> {
  let total = 0;
  for (const block of blocks) total += block.rawLength;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const block of blocks) {
    signal?.throwIfAborted();
    const decoded = await decodeAndVerifyV3Block(block);
    out.set(decoded, cursor);
    cursor += decoded.byteLength;
  }
  return out;
}

export function resolveV3FileTarget(
  filePath: string,
  mounts: SessionFileRootMounts
): { readonly rootId: CodeCollabV3RootId; readonly path: string } {
  const routed = toSessionFileRequestPath(filePath, mounts);
  return {
    rootId: (routed.rootId ?? MAIN_SESSION_FILE_ROOT_ID) as CodeCollabV3RootId,
    path: routed.path,
  };
}

export function defaultV3AcceptEncodings(
  plane: 'local' | 'streams' | 'e2ee'
): CodeCollabV3AcceptEncodings {
  return plane === 'local' ? ['raw', 'gzip'] : ['raw', 'gzip'];
}

export type V3ReadRangeResult =
  | { readonly status: 'ok'; readonly bytes: Uint8Array; readonly version: string }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode | 'decode_error' }
  | null;

export async function readV3FileRange(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly rootId: CodeCollabV3RootId;
  readonly handle: string;
  readonly expectedVersion: string;
  readonly expectedTotalBytes: number;
  readonly offset: number;
  readonly length: number;
  readonly expectedEpoch?: number;
  readonly acceptEncodings?: CodeCollabV3AcceptEncodings;
  readonly signal?: AbortSignal;
}): Promise<V3ReadRangeResult> {
  const { client, sessionId, rootId, handle, expectedVersion, expectedTotalBytes, signal } = input;
  if (
    expectedTotalBytes < 0 ||
    expectedTotalBytes > CODE_COLLAB_V3_MAX_FILE_READ_BYTES ||
    input.length <= 0 ||
    input.length > CODE_COLLAB_V3_MAX_READ_LENGTH
  ) {
    return { status: 'error', code: 'too_large' };
  }
  if (input.offset < 0 || input.offset > expectedTotalBytes) {
    return { status: 'error', code: 'range_out_of_bounds' };
  }
  const endOffset = Math.min(expectedTotalBytes, input.offset + input.length);
  const targetLength = endOffset - input.offset;
  if (targetLength === 0) {
    return { status: 'ok', bytes: new Uint8Array(0), version: expectedVersion };
  }

  const startEpoch = input.expectedEpoch ?? client.getContextEpoch();
  const output = new Uint8Array(targetLength);
  let cursor = input.offset;
  let cumulativeDecoded = 0;
  let steps = 0;
  const acceptEncodings = input.acceptEncodings ?? defaultV3AcceptEncodings(client.getPlane());

  while (cursor < endOffset) {
    if (signal?.aborted) return null;
    if (client.getContextEpoch() !== startEpoch || !client.hasFeature('files')) {
      return { status: 'error', code: 'context_mismatch' };
    }
    steps += 1;
    if (steps > CODE_COLLAB_V3_MAX_READ_WINDOWS) {
      return { status: 'error', code: 'busy' };
    }
    const reqLength = Math.min(CODE_COLLAB_V3_MAX_READ_LENGTH, endOffset - cursor);
    const res = await client.runRead(
      (ctx) => ({
        sessionId,
        rootId,
        hostInstance: ctx.hostInstance,
        capabilityGeneration: ctx.capabilityGeneration,
        handle,
        offset: cursor,
        length: reqLength,
        acceptEncodings,
      }),
      signal
    );
    if (signal?.aborted) return null;
    if (client.getContextEpoch() !== startEpoch || !client.hasFeature('files')) {
      return { status: 'error', code: 'context_mismatch' };
    }
    if (!res) return null;
    if (res.status === 'error') {
      return { status: 'error', code: res.code };
    }
    if (res.blocks.length === 0) {
      return { status: 'error', code: 'stale' };
    }
    for (const block of res.blocks) {
      if (block.version !== expectedVersion || block.totalBytes !== expectedTotalBytes) {
        return { status: 'error', code: 'stale' };
      }
      if (block.offset !== cursor) {
        return { status: 'error', code: 'decode_error' };
      }
      try {
        const decoded = await decodeAndVerifyV3Block(block);
        cumulativeDecoded += decoded.byteLength;
        if (cumulativeDecoded > targetLength) {
          return { status: 'error', code: 'decode_error' };
        }
        output.set(decoded, cursor - input.offset);
        cursor += decoded.byteLength;
      } catch (error) {
        return {
          status: 'error',
          code: error instanceof CodeCollabV3ContentError ? error.code : 'decode_error',
        };
      }
    }
    if (res.nextOffset === null) {
      if (cursor < Math.min(endOffset, cursor + reqLength) && cursor < endOffset) {
        return { status: 'error', code: 'stale' };
      }
    } else if (res.nextOffset !== cursor) {
      return { status: 'error', code: 'decode_error' };
    }
  }
  return { status: 'ok', bytes: output, version: expectedVersion };
}

export type V3PreviewFileResult =
  | {
      readonly status: 'complete';
      readonly rootId: CodeCollabV3RootId;
      readonly relativePath: string;
      readonly file: CodeCollabV3FileDescriptor;
      readonly bytes: Uint8Array;
      readonly computedDigest: CodeCollabV3Sha256Digest;
      readonly digestVerified: boolean;
      readonly text?: string;
    }
  | {
      readonly status: 'paged';
      readonly rootId: CodeCollabV3RootId;
      readonly relativePath: string;
      readonly file: CodeCollabV3FileDescriptor;
      readonly initialBytes: Uint8Array;
      readonly contextEpoch: number;
    }
  | { readonly status: 'unchanged'; readonly version: string }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode | 'decode_error' }
  | null;

/**
 * Lazy first-screen preview: sends a single `query(kind:'file')` without forcing
 * `requireDigest: true` and without allocating or draining the whole file.
 * Small files that arrive completely in `inlineBlocks` return `complete`; larger
 * files return `paged` with only the verified prefix for `createV3PagedFileSource`.
 */
export async function previewV3File(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly filePath: string;
  readonly mounts: SessionFileRootMounts;
  readonly knownDigest?: CodeCollabV3Sha256Digest;
  readonly inlineBudgetBytes?: number;
  readonly acceptEncodings?: CodeCollabV3AcceptEncodings;
  readonly signal?: AbortSignal;
}): Promise<V3PreviewFileResult> {
  const target = resolveV3FileTarget(input.filePath, input.mounts);
  const acceptEncodings =
    input.acceptEncodings ?? defaultV3AcceptEncodings(input.client.getPlane());
  const inlineBudgetBytes = input.inlineBudgetBytes ?? 192 * 1024;
  const queryRes = await input.client.runQuery(
    'files',
    (ctx) => ({
      sessionId: input.sessionId,
      rootId: target.rootId,
      hostInstance: ctx.hostInstance,
      capabilityGeneration: ctx.capabilityGeneration,
      kind: 'file',
      path: target.path,
      ...(input.knownDigest === undefined ? {} : { knownDigest: input.knownDigest }),
      acceptEncodings,
      ...(inlineBudgetBytes > 0 ? { inlineBudgetBytes } : {}),
    }),
    input.signal
  );
  if (input.signal?.aborted) return null;
  if (!queryRes) return null;
  if (queryRes.status === 'error') {
    return { status: 'error', code: queryRes.code };
  }
  if (queryRes.status === 'unchanged') {
    if (!('version' in queryRes)) return null;
    return { status: 'unchanged', version: queryRes.version };
  }
  if (!('file' in queryRes)) return null;

  const file = queryRes.file;
  const maxBytes =
    file.kind === 'binary'
      ? CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES
      : CODE_COLLAB_V3_MAX_TEXT_BYTES;
  if (file.rawBytes > maxBytes) {
    return { status: 'error', code: 'too_large' };
  }

  let initialBytes: Uint8Array = new Uint8Array(0);
  if (queryRes.inlineBlocks && queryRes.inlineBlocks.length > 0) {
    try {
      initialBytes = await decodeAndVerifyV3Blocks(queryRes.inlineBlocks, input.signal);
      if (initialBytes.byteLength > file.rawBytes) {
        return { status: 'error', code: 'decode_error' };
      }
    } catch (error) {
      if (input.signal?.aborted) return null;
      return {
        status: 'error',
        code: error instanceof CodeCollabV3ContentError ? error.code : 'decode_error',
      };
    }
  }

  if (initialBytes.byteLength === file.rawBytes && (queryRes.nextOffset ?? null) === null) {
    const computedDigest = await sha256V3Digest(initialBytes);
    if (file.digest !== undefined && computedDigest !== file.digest) {
      return { status: 'error', code: 'digest_mismatch' };
    }
    if (file.kind === 'binary') {
      return {
        status: 'complete',
        rootId: target.rootId,
        relativePath: target.path,
        file,
        bytes: initialBytes,
        computedDigest,
        digestVerified: file.digest !== undefined,
      };
    }
    try {
      const text = decodeV3Utf8Strict(initialBytes);
      return {
        status: 'complete',
        rootId: target.rootId,
        relativePath: target.path,
        file,
        bytes: initialBytes,
        computedDigest,
        digestVerified: file.digest !== undefined,
        text,
      };
    } catch {
      return { status: 'error', code: 'invalid_utf8' };
    }
  }

  return {
    status: 'paged',
    rootId: target.rootId,
    relativePath: target.path,
    file,
    initialBytes,
    contextEpoch: input.client.getContextEpoch(),
  };
}

/**
 * Bounded, random-access `PagedFileSource` backed by `code-collab/v3-read` and
 * `query(kind:'file', locateLine)`. Page 0 reuses already-verified `inlineBlocks`
 * when covered, avoiding extra RPCs on first screen.
 */
export function createV3PagedFileSource(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly rootId: CodeCollabV3RootId;
  readonly filePath: string;
  readonly mounts: SessionFileRootMounts;
  readonly file: CodeCollabV3FileDescriptor;
  readonly initialBytes: Uint8Array;
  readonly contextEpoch: number;
}): PagedFileSource {
  const pageBytes = CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES;
  const sizeBytes = input.file.rawBytes;
  return {
    sizeBytes,
    pageBytes,
    async readPage(page, signal) {
      if (!Number.isSafeInteger(page) || page < 0 || page * pageBytes >= sizeBytes) {
        throw new Error('Invalid page.');
      }
      if (
        input.client.getContextEpoch() !== input.contextEpoch ||
        !input.client.hasFeature('files')
      ) {
        throw new Error('File context changed. Reopen the preview.');
      }
      const start = page * pageBytes;
      const end = Math.min(sizeBytes, start + pageBytes);
      const readEnd = Math.min(sizeBytes, end + 3);
      let bytes: Uint8Array;
      if (start === 0 && input.initialBytes.byteLength >= readEnd) {
        bytes = input.initialBytes.subarray(0, readEnd);
      } else {
        const res = await readV3FileRange({
          client: input.client,
          sessionId: input.sessionId,
          rootId: input.rootId,
          handle: input.file.handle,
          expectedVersion: input.file.version,
          expectedTotalBytes: sizeBytes,
          offset: start,
          length: readEnd - start,
          expectedEpoch: input.contextEpoch,
          signal,
        });
        signal.throwIfAborted();
        if (!res || res.status !== 'ok') {
          throw new Error(
            res?.status === 'error'
              ? `File changed or is unavailable (${res.code}).`
              : 'File changed or is unavailable. Reopen the preview.'
          );
        }
        bytes = res.bytes;
      }
      let from = 0;
      if (start > 0) {
        while (from < 3 && from < bytes.byteLength && (bytes[from]! & 0xc0) === 0x80) from += 1;
      }
      let to = end - start;
      while (to < bytes.byteLength && (bytes[to]! & 0xc0) === 0x80) to += 1;
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: start !== 0 }).decode(
        bytes.subarray(from, to)
      );
    },
    async locateLine(line, signal) {
      if (
        input.client.getContextEpoch() !== input.contextEpoch ||
        !input.client.hasFeature('files')
      ) {
        return null;
      }
      const res = await locateV3FileLine({
        client: input.client,
        sessionId: input.sessionId,
        filePath: input.filePath,
        mounts: input.mounts,
        line,
        signal,
      });
      if (!res || res.status !== 'found') return null;
      if (res.version !== input.file.version) return null;
      return res.offset;
    },
  };
}

export type V3OpenFileResult =
  | {
      readonly status: 'ok';
      readonly rootId: CodeCollabV3RootId;
      readonly relativePath: string;
      readonly file: CodeCollabV3FileDescriptor;
      readonly bytes: Uint8Array;
      readonly digest?: CodeCollabV3Sha256Digest;
      readonly text?: string;
    }
  | { readonly status: 'unchanged'; readonly version: string }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode | 'decode_error' }
  | null;

export async function openV3File(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly filePath: string;
  readonly mounts: SessionFileRootMounts;
  readonly knownDigest?: CodeCollabV3Sha256Digest;
  readonly requireDigest?: boolean;
  readonly maxBytes?: number;
  readonly inlineBudgetBytes?: number;
  readonly inlineRange?: CodeCollabV3InlineRange;
  readonly acceptEncodings?: CodeCollabV3AcceptEncodings;
  readonly maxReadConcurrency?: number;
  readonly signal?: AbortSignal;
}): Promise<V3OpenFileResult> {
  const target = resolveV3FileTarget(input.filePath, input.mounts);
  const acceptEncodings =
    input.acceptEncodings ?? defaultV3AcceptEncodings(input.client.getPlane());
  const inlineBudgetBytes = input.inlineBudgetBytes ?? 192 * 1024;
  const queryRes = await input.client.runQuery(
    'files',
    (ctx) => ({
      sessionId: input.sessionId,
      rootId: target.rootId,
      hostInstance: ctx.hostInstance,
      capabilityGeneration: ctx.capabilityGeneration,
      kind: 'file',
      path: target.path,
      ...(input.knownDigest === undefined ? {} : { knownDigest: input.knownDigest }),
      ...(input.requireDigest === undefined ? {} : { requireDigest: input.requireDigest }),
      acceptEncodings,
      ...(inlineBudgetBytes > 0 ? { inlineBudgetBytes } : {}),
      ...(inlineBudgetBytes > 0 && input.inlineRange !== undefined
        ? { inlineRange: input.inlineRange }
        : {}),
    }),
    input.signal
  );
  if (input.signal?.aborted) return null;
  if (!queryRes) return null;
  if (queryRes.status === 'error') {
    return { status: 'error', code: queryRes.code };
  }
  if (queryRes.status === 'unchanged') {
    if (!('version' in queryRes)) return null;
    return { status: 'unchanged', version: queryRes.version };
  }
  if (!('file' in queryRes)) return null;

  const queryEpoch = input.client.getContextEpoch();
  const file = queryRes.file;
  const defaultMaxBytes =
    file.kind === 'binary'
      ? input.requireDigest === false
        ? CODE_COLLAB_V3_MAX_FILE_READ_BYTES
        : CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES
      : CODE_COLLAB_V3_MAX_TEXT_BYTES;
  const maxAllowedBytes =
    input.maxBytes === undefined ? defaultMaxBytes : Math.min(defaultMaxBytes, input.maxBytes);
  if (file.rawBytes > maxAllowedBytes) {
    return { status: 'error', code: 'too_large' };
  }
  const totalBytes = file.rawBytes;
  const fullBuffer = new Uint8Array(totalBytes);
  let loadedOffset = 0;
  let cumulativeDecoded = 0;

  if (
    queryRes.inlineBlocks &&
    queryRes.inlineBlocks.length > 0 &&
    (input.inlineRange?.offset ?? 0) === 0
  ) {
    try {
      const inlineBytes = await decodeAndVerifyV3Blocks(queryRes.inlineBlocks, input.signal);
      if (inlineBytes.byteLength > totalBytes) {
        return { status: 'error', code: 'decode_error' };
      }
      fullBuffer.set(inlineBytes, 0);
      loadedOffset = inlineBytes.byteLength;
      cumulativeDecoded += inlineBytes.byteLength;
    } catch (error) {
      if (input.signal?.aborted) return null;
      return {
        status: 'error',
        code: error instanceof CodeCollabV3ContentError ? error.code : 'decode_error',
      };
    }
  }

  if (loadedOffset < totalBytes) {
    const windowSize = Math.min(
      CODE_COLLAB_V3_MAX_READ_LENGTH,
      Math.max(file.blockBytes, CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES)
    );
    const maxWindows = Math.max(
      CODE_COLLAB_V3_MAX_READ_WINDOWS,
      Math.ceil(maxAllowedBytes / windowSize)
    );
    const windows: Array<{ readonly offset: number; readonly length: number }> = [];
    for (let off = loadedOffset; off < totalBytes; off += windowSize) {
      windows.push({ offset: off, length: Math.min(windowSize, totalBytes - off) });
      if (windows.length > maxWindows) {
        return { status: 'error', code: 'too_large' };
      }
    }
    const concurrency = Math.max(
      1,
      input.maxReadConcurrency ?? CODE_COLLAB_V3_DEFAULT_VIEW_READ_CONCURRENCY
    );
    const settled = await runWithConcurrency(
      windows,
      concurrency,
      async (win) =>
        await readV3FileRange({
          client: input.client,
          sessionId: input.sessionId,
          rootId: target.rootId,
          handle: file.handle,
          expectedVersion: file.version,
          expectedTotalBytes: totalBytes,
          offset: win.offset,
          length: win.length,
          expectedEpoch: queryEpoch,
          acceptEncodings,
          signal: input.signal,
        }),
      input.signal
    );
    if (input.signal?.aborted) return null;
    if (input.client.getContextEpoch() !== queryEpoch || !input.client.hasFeature('files')) {
      return { status: 'error', code: 'context_mismatch' };
    }
    for (let i = 0; i < windows.length; i += 1) {
      const item = settled[i]!;
      if (item.status === 'rejected') {
        return { status: 'error', code: 'unavailable' };
      }
      const rangeRes = item.value;
      if (!rangeRes) return null;
      if (rangeRes.status === 'error') {
        return { status: 'error', code: rangeRes.code };
      }
      cumulativeDecoded += rangeRes.bytes.byteLength;
      if (cumulativeDecoded > totalBytes) {
        return { status: 'error', code: 'decode_error' };
      }
      fullBuffer.set(rangeRes.bytes, windows[i]!.offset);
    }
  }

  if (file.kind === 'binary' && file.digest === undefined && input.requireDigest === false) {
    return {
      status: 'ok',
      rootId: target.rootId,
      relativePath: target.path,
      file,
      bytes: fullBuffer,
    };
  }

  const computedDigest = await sha256V3Digest(fullBuffer);
  if (file.digest !== undefined && computedDigest !== file.digest) {
    return { status: 'error', code: 'digest_mismatch' };
  }

  if (file.kind === 'binary') {
    return {
      status: 'ok',
      rootId: target.rootId,
      relativePath: target.path,
      file,
      bytes: fullBuffer,
      digest: file.digest ?? computedDigest,
    };
  }

  try {
    const text = decodeV3Utf8Strict(fullBuffer);
    return {
      status: 'ok',
      rootId: target.rootId,
      relativePath: target.path,
      file,
      bytes: fullBuffer,
      digest: file.digest ?? computedDigest,
      text,
    };
  } catch {
    if (input.requireDigest === false) {
      return {
        status: 'ok',
        rootId: target.rootId,
        relativePath: target.path,
        file: { ...file, kind: 'binary', format: undefined },
        bytes: fullBuffer,
        digest: file.digest ?? computedDigest,
      };
    }
    return { status: 'error', code: 'invalid_utf8' };
  }
}

export type V3LocateLineResult =
  | {
      readonly status: 'found';
      readonly version: string;
      readonly line: number;
      readonly offset: number;
    }
  | { readonly status: 'out_of_bounds'; readonly version: string }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode }
  | null;

export async function locateV3FileLine(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly filePath: string;
  readonly mounts: SessionFileRootMounts;
  readonly line: number;
  readonly maxSteps?: number;
  readonly signal?: AbortSignal;
}): Promise<V3LocateLineResult> {
  const target = resolveV3FileTarget(input.filePath, input.mounts);
  const maxSteps = Math.max(1, input.maxSteps ?? CODE_COLLAB_V3_MAX_LOCATE_LINE_STEPS);
  let seekCursor: string | undefined;

  for (let step = 0; step < maxSteps; step += 1) {
    if (input.signal?.aborted) return null;
    const res = await input.client.runQuery(
      'files',
      (ctx) => ({
        sessionId: input.sessionId,
        rootId: target.rootId,
        hostInstance: ctx.hostInstance,
        capabilityGeneration: ctx.capabilityGeneration,
        kind: 'file',
        path: target.path,
        locateLine: input.line,
        ...(seekCursor === undefined ? {} : { seekCursor }),
      }),
      input.signal
    );
    if (input.signal?.aborted) return null;
    if (!res) return null;
    if (res.status === 'error') {
      if (res.code === 'line_out_of_range' || res.code === 'range_out_of_bounds') {
        return { status: 'out_of_bounds', version: '' };
      }
      return { status: 'error', code: res.code };
    }
    if (res.status !== 'ok') return null;
    if ('offset' in res && 'line' in res) {
      return { status: 'found', version: res.version, line: res.line, offset: res.offset };
    }
    if ('outOfBounds' in res) {
      return { status: 'out_of_bounds', version: res.version };
    }
    if ('seekCursor' in res) {
      if (res.seekCursor === seekCursor) {
        return { status: 'error', code: 'stale' };
      }
      seekCursor = res.seekCursor;
      continue;
    }
    return null;
  }
  return { status: 'error', code: 'busy' };
}

export type V3DiffOpenFileResult =
  | {
      readonly status: 'ok';
      readonly comparisonId: string;
      readonly base?: string;
      readonly detail: CodeCollabV3DiffFileDetail;
      readonly inlinePatchText?: string;
      readonly inlineSideBytes?: Readonly<{ base?: Uint8Array; head?: Uint8Array }>;
      readonly nextCursor: string | null;
    }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode | 'decode_error' }
  | null;

export function validateV3PatchSegment(
  segment: CodeCollabV3DiffPatchSegmentDescriptor,
  expected: {
    readonly expectedIndex: number;
    readonly expectedPath: string;
    readonly expectedComparisonId: string;
  }
):
  | { readonly ok: true }
  | { readonly ok: false; readonly code: CodeCollabV3ErrorCode | 'decode_error' } {
  if (
    !Number.isSafeInteger(segment.rawBytes) ||
    segment.rawBytes < 0 ||
    segment.rawBytes > CODE_COLLAB_V3_MAX_DIFF_BLOB_BYTES
  ) {
    return { ok: false, code: 'too_large' };
  }
  if (segment.segmentIndex !== expected.expectedIndex) {
    return { ok: false, code: 'decode_error' };
  }
  if (segment.path !== undefined && segment.path !== expected.expectedPath) {
    return { ok: false, code: 'decode_error' };
  }
  if (
    segment.comparisonId !== undefined &&
    segment.comparisonId !== expected.expectedComparisonId
  ) {
    return { ok: false, code: 'stale' };
  }
  return { ok: true };
}

export async function decodeVerifiedV3DiffInlinePayloads(input: {
  readonly detail: CodeCollabV3DiffFileDetail;
  readonly expectedComparisonId: string;
  readonly signal?: AbortSignal;
}): Promise<
  | {
      readonly status: 'ok';
      readonly inlinePatchText?: string;
      readonly inlineSideBytes?: Readonly<{ base?: Uint8Array; head?: Uint8Array }>;
    }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode | 'decode_error' }
  | null
> {
  const { detail } = input;
  if (
    (detail.base && detail.base.rawBytes > CODE_COLLAB_V3_MAX_DIFF_BLOB_BYTES) ||
    (detail.head && detail.head.rawBytes > CODE_COLLAB_V3_MAX_DIFF_BLOB_BYTES) ||
    (detail.inlinePatch && detail.inlinePatch.segment.rawBytes > CODE_COLLAB_V3_MAX_DIFF_BLOB_BYTES)
  ) {
    return { status: 'error', code: 'too_large' };
  }

  let inlinePatchText: string | undefined;
  if (detail.inlinePatch) {
    const segCheck = validateV3PatchSegment(detail.inlinePatch.segment, {
      expectedIndex: 0,
      expectedPath: detail.path,
      expectedComparisonId: input.expectedComparisonId,
    });
    if (!segCheck.ok) {
      return { status: 'error', code: segCheck.code };
    }
    try {
      const patchBytes = await decodeAndVerifyV3Blocks(detail.inlinePatch.blocks, input.signal);
      if (patchBytes.byteLength !== detail.inlinePatch.segment.rawBytes) {
        return { status: 'error', code: 'decode_error' };
      }
      if ((await sha256V3Digest(patchBytes)) !== detail.inlinePatch.segment.digest) {
        return { status: 'error', code: 'digest_mismatch' };
      }
      inlinePatchText = decodeV3Utf8Strict(patchBytes);
    } catch (error) {
      if (input.signal?.aborted) return null;
      return {
        status: 'error',
        code: error instanceof CodeCollabV3ContentError ? error.code : 'decode_error',
      };
    }
  }

  let inlineSideBytes: { base?: Uint8Array; head?: Uint8Array } | undefined;
  if (detail.inlineBlocks) {
    const sideInline = detail.inlineBlocks;
    const descriptor = sideInline.side === 'base' ? detail.base : detail.head;
    if (!descriptor) return { status: 'error', code: 'decode_error' };
    try {
      const bytes = await decodeAndVerifyV3Blocks(sideInline.blocks, input.signal);
      if (bytes.byteLength > descriptor.rawBytes) {
        return { status: 'error', code: 'decode_error' };
      }
      if ((sideInline.nextOffset ?? null) === null) {
        if (bytes.byteLength !== descriptor.rawBytes) {
          return { status: 'error', code: 'decode_error' };
        }
        if ((await sha256V3Digest(bytes)) !== descriptor.digest) {
          return { status: 'error', code: 'digest_mismatch' };
        }
        inlineSideBytes = { [sideInline.side]: bytes };
      }
    } catch (error) {
      if (input.signal?.aborted) return null;
      return {
        status: 'error',
        code: error instanceof CodeCollabV3ContentError ? error.code : 'decode_error',
      };
    }
  }

  return {
    status: 'ok',
    ...(inlinePatchText === undefined ? {} : { inlinePatchText }),
    ...(inlineSideBytes === undefined ? {} : { inlineSideBytes }),
  };
}

export async function openV3DiffFile(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly rootId: CodeCollabV3RootId;
  readonly relativePath: string;
  readonly source: CodeCollabV3DiffSource;
  readonly comparisonId?: string;
  readonly cursor?: string;
  readonly inlineBudgetBytes?: number;
  readonly knownKeys?: readonly string[];
  readonly acceptEncodings?: CodeCollabV3AcceptEncodings;
  readonly signal?: AbortSignal;
}): Promise<V3DiffOpenFileResult> {
  const acceptEncodings =
    input.acceptEncodings ?? defaultV3AcceptEncodings(input.client.getPlane());
  const inlineBudgetBytes = input.inlineBudgetBytes ?? 192 * 1024;
  const res = await input.client.runDiff(
    'diff',
    (ctx) => ({
      sessionId: input.sessionId,
      rootId: input.rootId,
      hostInstance: ctx.hostInstance,
      capabilityGeneration: ctx.capabilityGeneration,
      source: input.source,
      path: input.relativePath,
      ...(input.comparisonId === undefined ? {} : { comparisonId: input.comparisonId }),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      ...(inlineBudgetBytes > 0 ? { inlineBudgetBytes } : {}),
      ...(input.knownKeys && input.knownKeys.length > 0 ? { knownKeys: [...input.knownKeys] } : {}),
      acceptEncodings,
    }),
    input.signal
  );
  if (input.signal?.aborted) return null;
  if (!res) return null;
  if (res.status === 'error') return { status: 'error', code: res.code };
  if (res.status !== 'ok' || !('details' in res)) return null;
  const detail = res.details[0];
  if (!detail) return { status: 'error', code: 'not_found' };
  const postQueryEpoch = input.client.getContextEpoch();

  const decoded = await decodeVerifiedV3DiffInlinePayloads({
    detail,
    expectedComparisonId: res.comparisonId,
    signal: input.signal,
  });
  if (input.signal?.aborted || !decoded) return null;
  if (decoded.status === 'error') return { status: 'error', code: decoded.code };

  if (input.client.getContextEpoch() !== postQueryEpoch || !input.client.hasFeature('diff')) {
    return { status: 'error', code: 'context_mismatch' };
  }

  return {
    status: 'ok',
    comparisonId: res.comparisonId,
    ...(res.base === undefined ? {} : { base: res.base }),
    detail,
    ...(decoded.inlinePatchText === undefined ? {} : { inlinePatchText: decoded.inlinePatchText }),
    ...(decoded.inlineSideBytes === undefined ? {} : { inlineSideBytes: decoded.inlineSideBytes }),
    nextCursor: res.nextCursor,
  };
}

export type V3DiffBatchDetailEntry = {
  readonly detail: CodeCollabV3DiffFileDetail;
  readonly inlinePatchText?: string;
  readonly inlineSideBytes?: Readonly<{ base?: Uint8Array; head?: Uint8Array }>;
};

export type V3DiffBatchDetailsResult =
  | {
      readonly status: 'ok';
      readonly comparisonId: string;
      readonly details: readonly CodeCollabV3DiffFileDetail[];
      readonly entries: readonly V3DiffBatchDetailEntry[];
      readonly nextCursor: string | null;
    }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode | 'decode_error' }
  | null;

export async function batchOpenV3DiffFiles(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly rootId: CodeCollabV3RootId;
  readonly source: CodeCollabV3DiffSource;
  readonly comparisonId: string;
  readonly relativePaths: readonly string[];
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}): Promise<V3DiffBatchDetailsResult> {
  const uniquePaths = [...new Set(input.relativePaths)].slice(
    0,
    CODE_COLLAB_V3_MAX_DIFF_BATCH_PATHS
  );
  if (uniquePaths.length === 0) {
    return {
      status: 'ok',
      comparisonId: input.comparisonId,
      details: [],
      entries: [],
      nextCursor: null,
    };
  }
  const res = await input.client.runDiff(
    'diff',
    (ctx) => ({
      sessionId: input.sessionId,
      rootId: input.rootId,
      hostInstance: ctx.hostInstance,
      capabilityGeneration: ctx.capabilityGeneration,
      source: input.source,
      comparisonId: input.comparisonId,
      paths: uniquePaths,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    }),
    input.signal
  );
  if (input.signal?.aborted) return null;
  if (!res) return null;
  if (res.status === 'error') return { status: 'error', code: res.code };
  if (res.status !== 'ok' || !('details' in res)) return null;
  if (res.comparisonId !== input.comparisonId) {
    return { status: 'error', code: 'stale' };
  }
  const entries: V3DiffBatchDetailEntry[] = [];
  for (const detail of res.details) {
    const decoded = await decodeVerifiedV3DiffInlinePayloads({
      detail,
      expectedComparisonId: res.comparisonId,
      signal: input.signal,
    });
    if (input.signal?.aborted || !decoded) return null;
    if (decoded.status === 'error') {
      return { status: 'error', code: decoded.code };
    }
    entries.push({
      detail,
      ...(decoded.inlinePatchText === undefined
        ? {}
        : { inlinePatchText: decoded.inlinePatchText }),
      ...(decoded.inlineSideBytes === undefined
        ? {}
        : { inlineSideBytes: decoded.inlineSideBytes }),
    });
  }
  return {
    status: 'ok',
    comparisonId: res.comparisonId,
    details: res.details,
    entries,
    nextCursor: res.nextCursor,
  };
}

export type V3DiffReadItemOutcome =
  | { readonly status: 'ok'; readonly bytes: Uint8Array }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode | 'decode_error' };

export type V3DiffReadBatchResult =
  | { readonly status: 'ok'; readonly outcomes: readonly V3DiffReadItemOutcome[] }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode | 'decode_error' }
  | null;

/**
 * Reads 1..16 ordered ranges from one diff comparison, automatically continuing
 * short reads via `nextIndex` + `nextOffset` while isolating per-item errors and
 * refusing the whole batch on auth/comparison/revocation errors.
 */
export async function readV3DiffRanges(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly rootId: CodeCollabV3RootId;
  readonly comparisonId: string;
  readonly reads: readonly CodeCollabV3DiffReadItem[];
  readonly expectedEpoch?: number;
  readonly acceptEncodings?: CodeCollabV3AcceptEncodings;
  readonly signal?: AbortSignal;
}): Promise<V3DiffReadBatchResult> {
  if (input.reads.length === 0) {
    return { status: 'ok', outcomes: [] };
  }
  if (input.reads.length > CODE_COLLAB_V3_MAX_DIFF_READS) {
    return { status: 'error', code: 'invalid_request' };
  }

  let totalRequestedBytes = 0;
  for (const r of input.reads) {
    if (
      !Number.isSafeInteger(r.offset) ||
      !Number.isSafeInteger(r.length) ||
      r.offset < 0 ||
      r.length < 1 ||
      r.offset + r.length > CODE_COLLAB_V3_MAX_DIFF_BLOB_BYTES
    ) {
      return { status: 'error', code: 'too_large' };
    }
    totalRequestedBytes += r.length;
  }

  const fenceEpoch = input.expectedEpoch ?? input.client.getContextEpoch();
  const acceptEncodings =
    input.acceptEncodings ?? defaultV3AcceptEncodings(input.client.getPlane());
  const buffers: Array<Uint8Array[]> = input.reads.map(() => []);
  const offsets: number[] = input.reads.map((r) => r.offset);
  const ends: number[] = input.reads.map((r) => r.offset + r.length);
  const outcomes: Array<V3DiffReadItemOutcome | undefined> = new Array(input.reads.length);

  let nextItemIndex = 0;
  let guardSteps = 0;
  let cumulativeDecoded = 0;
  const maxSteps = Math.min(input.reads.length * 16, CODE_COLLAB_V3_MAX_READ_WINDOWS);

  while (nextItemIndex < input.reads.length) {
    if (input.signal?.aborted) return null;
    if (input.client.getContextEpoch() !== fenceEpoch || !input.client.hasFeature('diff')) {
      return { status: 'error', code: 'context_mismatch' };
    }
    guardSteps += 1;
    if (guardSteps > maxSteps) {
      return { status: 'error', code: 'busy' };
    }

    const batchIndices: number[] = [];
    const batchReads: CodeCollabV3DiffReadItem[] = [];
    let batchBytes = 0;
    for (let i = nextItemIndex; i < input.reads.length; i += 1) {
      const remaining = ends[i]! - offsets[i]!;
      if (remaining <= 0) {
        if (!outcomes[i]) {
          outcomes[i] = { status: 'ok', bytes: concatChunks(buffers[i]!) };
        }
        continue;
      }
      if (batchReads.length > 0 && batchBytes + remaining > CODE_COLLAB_V3_MAX_READ_LENGTH) {
        break;
      }
      const chunkLen = Math.min(remaining, CODE_COLLAB_V3_MAX_READ_LENGTH - batchBytes);
      batchIndices.push(i);
      batchReads.push({
        handle: input.reads[i]!.handle,
        offset: offsets[i]!,
        length: chunkLen,
      });
      batchBytes += chunkLen;
      if (batchBytes >= CODE_COLLAB_V3_MAX_READ_LENGTH) break;
    }

    if (batchReads.length === 0) break;

    const res = await input.client.runDiffRead(
      (ctx) => ({
        sessionId: input.sessionId,
        rootId: input.rootId,
        hostInstance: ctx.hostInstance,
        capabilityGeneration: ctx.capabilityGeneration,
        comparisonId: input.comparisonId,
        reads: batchReads,
        acceptEncodings,
      }),
      input.signal
    );
    if (input.signal?.aborted) return null;
    if (input.client.getContextEpoch() !== fenceEpoch || !input.client.hasFeature('diff')) {
      return { status: 'error', code: 'context_mismatch' };
    }
    if (!res) return null;
    if (res.status === 'error') {
      return { status: 'error', code: res.code };
    }

    let madeProgress = false;
    for (const item of res.results) {
      const origIndex = batchIndices[item.index]!;
      if (item.error) {
        outcomes[origIndex] = { status: 'error', code: item.error.code };
        offsets[origIndex] = ends[origIndex]!;
        madeProgress = true;
        continue;
      }
      if (item.blocks) {
        try {
          const decoded = await decodeAndVerifyV3Blocks(item.blocks, input.signal);
          cumulativeDecoded += decoded.byteLength;
          if (
            cumulativeDecoded > totalRequestedBytes ||
            offsets[origIndex]! + decoded.byteLength > ends[origIndex]!
          ) {
            return { status: 'error', code: 'decode_error' };
          }
          if (decoded.byteLength > 0) {
            buffers[origIndex]!.push(decoded);
            offsets[origIndex]! += decoded.byteLength;
            madeProgress = true;
          }
          if (item.nextOffset === null) {
            const reqChunkEnd = batchReads[item.index]!.offset + batchReads[item.index]!.length;
            if (offsets[origIndex]! >= ends[origIndex]! || offsets[origIndex]! < reqChunkEnd) {
              outcomes[origIndex] = { status: 'ok', bytes: concatChunks(buffers[origIndex]!) };
              offsets[origIndex] = ends[origIndex]!;
              madeProgress = true;
            }
          }
        } catch (error) {
          if (input.signal?.aborted) return null;
          outcomes[origIndex] = {
            status: 'error',
            code: error instanceof CodeCollabV3ContentError ? error.code : 'decode_error',
          };
          offsets[origIndex] = ends[origIndex]!;
          madeProgress = true;
        }
      }
    }

    if (!madeProgress) {
      return { status: 'error', code: 'stale' };
    }

    while (nextItemIndex < input.reads.length && outcomes[nextItemIndex] !== undefined) {
      nextItemIndex += 1;
    }
  }

  return {
    status: 'ok',
    outcomes: outcomes.map((o) => o ?? { status: 'error', code: 'unavailable' }),
  };
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

export async function readV3DiffDescriptorBytes(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly rootId: CodeCollabV3RootId;
  readonly comparisonId: string;
  readonly descriptor: CodeCollabV3DiffSideDescriptor | CodeCollabV3DiffPatchSegmentDescriptor;
  readonly expectedEpoch?: number;
  readonly acceptEncodings?: CodeCollabV3AcceptEncodings;
  readonly signal?: AbortSignal;
}): Promise<
  | { readonly status: 'ok'; readonly bytes: Uint8Array }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode | 'decode_error' }
  | null
> {
  const { descriptor } = input;
  if (
    !Number.isSafeInteger(descriptor.rawBytes) ||
    descriptor.rawBytes < 0 ||
    descriptor.rawBytes > CODE_COLLAB_V3_MAX_DIFF_BLOB_BYTES
  ) {
    return { status: 'error', code: 'too_large' };
  }
  if (descriptor.rawBytes === 0) {
    const empty = new Uint8Array(0);
    if ((await sha256V3Digest(empty)) !== descriptor.digest) {
      return { status: 'error', code: 'digest_mismatch' };
    }
    return { status: 'ok', bytes: empty };
  }

  const fenceEpoch = input.expectedEpoch ?? input.client.getContextEpoch();
  const out = new Uint8Array(descriptor.rawBytes);
  let offset = 0;
  let windowsRead = 0;
  while (offset < descriptor.rawBytes) {
    if (input.signal?.aborted) return null;
    if (input.client.getContextEpoch() !== fenceEpoch || !input.client.hasFeature('diff')) {
      return { status: 'error', code: 'context_mismatch' };
    }
    windowsRead += 1;
    if (windowsRead > CODE_COLLAB_V3_MAX_READ_WINDOWS) {
      return { status: 'error', code: 'too_large' };
    }
    const len = Math.min(CODE_COLLAB_V3_MAX_READ_LENGTH, descriptor.rawBytes - offset);
    const batch = await readV3DiffRanges({
      client: input.client,
      sessionId: input.sessionId,
      rootId: input.rootId,
      comparisonId: input.comparisonId,
      reads: [{ handle: descriptor.handle, offset, length: len }],
      expectedEpoch: fenceEpoch,
      acceptEncodings: input.acceptEncodings,
      signal: input.signal,
    });
    if (input.signal?.aborted) return null;
    if (input.client.getContextEpoch() !== fenceEpoch || !input.client.hasFeature('diff')) {
      return { status: 'error', code: 'context_mismatch' };
    }
    if (!batch) return null;
    if (batch.status === 'error') return { status: 'error', code: batch.code };
    const item = batch.outcomes[0];
    if (!item) return { status: 'error', code: 'unavailable' };
    if (item.status === 'error') return { status: 'error', code: item.code };
    if (item.bytes.byteLength !== len) {
      return { status: 'error', code: 'stale' };
    }
    out.set(item.bytes, offset);
    offset += item.bytes.byteLength;
  }

  if ((await sha256V3Digest(out)) !== descriptor.digest) {
    return { status: 'error', code: 'digest_mismatch' };
  }
  return { status: 'ok', bytes: out };
}

export type V3SaveOutcome =
  | {
      readonly status: 'ok';
      readonly receipt: CodeCollabV3SaveCommitOk;
      readonly saveId: CodeCollabV3SaveId;
    }
  | {
      readonly status: 'conflict';
      readonly conflict: CodeCollabV3SaveConflictResponse;
      readonly saveId: CodeCollabV3SaveId;
    }
  | {
      readonly status: 'unknown' | 'content_matches';
      readonly saveId: CodeCollabV3SaveId;
      readonly version?: string;
      readonly digest?: CodeCollabV3Sha256Digest;
      readonly rawBytes?: number;
    }
  | {
      readonly status: 'error';
      readonly code: CodeCollabV3ErrorCode;
      readonly saveId: CodeCollabV3SaveId;
    }
  | null;

export async function reconcileV3SaveStatus(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly rootId: CodeCollabV3RootId;
  readonly saveId: CodeCollabV3SaveId;
  readonly signal?: AbortSignal;
}): Promise<CodeCollabV3SaveResponse | null> {
  return await input.client.runSave(
    (ctx) => ({
      sessionId: input.sessionId,
      rootId: input.rootId,
      hostInstance: ctx.hostInstance,
      capabilityGeneration: ctx.capabilityGeneration,
      op: 'status',
      saveId: input.saveId,
    }),
    input.signal
  );
}

/**
 * Conditional save orchestrator:
 * - Uses `save(single)` when `rawBytes <= 65,536` and complete message fits <= 262,144 bytes.
 * - Uses `save(begin) -> save(put) × N -> save(commit)` otherwise.
 * - On transient/reconnect/context_mismatch errors after sending a write, reconciles
 *   using `save(status)` with the SAME `saveId` and resumes only missing blocks from
 *   the LSB-first `receivedBitmap`.
 * - Never blindly retries with a new `saveId` when outcome is `unknown` or `content_matches`.
 */
export async function saveV3Text(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly filePath: string;
  readonly mounts: SessionFileRootMounts;
  readonly baseVersion: string;
  readonly baseDigest: CodeCollabV3Sha256Digest;
  readonly text: string;
  readonly format: CodeCollabV2TextFormat;
  readonly saveId?: CodeCollabV3SaveId;
  readonly maxBlockBytes?: number;
  readonly maxPutConcurrency?: number;
  readonly outerEnvelopeOverheadBytes?: number;
  readonly signal?: AbortSignal;
}): Promise<V3SaveOutcome> {
  const target = resolveV3FileTarget(input.filePath, input.mounts);
  const saveId = input.saveId ?? generateCodeCollabV3SaveId();
  const startEpoch = input.client.getContextEpoch();
  const remoteContextChanged = () =>
    input.client.getPlane() !== 'local' &&
    (input.client.getContextEpoch() !== startEpoch || !input.client.hasFeature('save'));
  const rawBytesBuffer = encodeV3TextBytes(input.text, input.format);
  const rawBytes = rawBytesBuffer.byteLength;
  if (rawBytes > CODE_COLLAB_V3_MAX_TEXT_SAVE_BYTES) {
    return { status: 'error', code: 'too_large', saveId };
  }
  const newDigest = await sha256V3Digest(rawBytesBuffer);
  if (remoteContextChanged()) return { status: 'error', code: 'context_mismatch', saveId };
  const envelopeOverhead =
    input.outerEnvelopeOverheadBytes ?? CODE_COLLAB_V3_DEFAULT_OUTER_ENVELOPE_OVERHEAD_BYTES;
  const maxPayloadBytes = CODE_COLLAB_V3_MAX_MESSAGE_BYTES - envelopeOverhead;

  const validateCommitReceipt = (receipt: CodeCollabV3SaveCommitOk): boolean =>
    receipt.digest === newDigest && receipt.rawBytes === rawBytes;

  const validateConflictReceipt = (conflict: CodeCollabV3SaveConflictResponse): boolean =>
    conflict.baseDigest === input.baseDigest;

  let activeUploadId: string | null = null;
  let activeBlockBytes: number | null = null;

  const uploadMissingBlocks = async (
    uploadId: string,
    blockBytes: number,
    expectedEpoch: number,
    receivedBitmap?: Uint8Array
  ): Promise<
    | { readonly status: 'ready' }
    | { readonly status: 'reconcile' }
    | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode }
  > => {
    const totalBlocks = rawBytes === 0 ? 0 : Math.ceil(rawBytes / blockBytes);
    if (totalBlocks > CODE_COLLAB_V3_MAX_SAVE_BLOCKS) {
      return { status: 'error', code: 'budget_too_small' };
    }
    const indices: number[] = [];
    for (let idx = 0; idx < totalBlocks; idx += 1) {
      if (receivedBitmap && isCodeCollabV3BitmapBitSet(receivedBitmap, idx)) continue;
      indices.push(idx);
    }
    if (indices.length === 0) return { status: 'ready' };

    const concurrency = Math.max(
      1,
      input.maxPutConcurrency ?? CODE_COLLAB_V3_DEFAULT_SAVE_PUT_CONCURRENCY
    );
    let fatalError: CodeCollabV3ErrorCode | null = null;
    let needsReconcile = false;

    const settled = await runWithConcurrency(
      indices,
      concurrency,
      async (blockIndex) => {
        if (fatalError || needsReconcile || input.signal?.aborted) return;
        if (input.client.getContextEpoch() !== expectedEpoch || !input.client.hasFeature('save')) {
          needsReconcile = true;
          return;
        }
        const start = blockIndex * blockBytes;
        const slice = rawBytesBuffer.subarray(start, Math.min(rawBytes, start + blockBytes));
        const blockDigest = await sha256V3Digest(slice);
        if (remoteContextChanged()) {
          needsReconcile = true;
          return;
        }
        const data = encodeCodeCollabV3Base64(slice);
        const res = await input.client.runSave(
          (ctx) => ({
            sessionId: input.sessionId,
            rootId: target.rootId,
            hostInstance: ctx.hostInstance,
            capabilityGeneration: ctx.capabilityGeneration,
            op: 'put',
            saveId,
            uploadId,
            index: blockIndex,
            data,
            blockDigest,
          }),
          input.signal
        );
        if (!res) {
          needsReconcile = true;
          return;
        }
        if (res.status === 'error') {
          if (
            res.code === 'unavailable' ||
            res.code === 'busy' ||
            res.code === 'context_mismatch'
          ) {
            needsReconcile = true;
          } else {
            fatalError ??= res.code;
          }
        }
      },
      input.signal
    );

    for (const item of settled) {
      if (item.status === 'rejected') {
        needsReconcile = true;
      }
    }

    if (fatalError) return { status: 'error', code: fatalError };
    if (
      needsReconcile ||
      input.client.getContextEpoch() !== expectedEpoch ||
      !input.client.hasFeature('save')
    ) {
      return { status: 'reconcile' };
    }
    return { status: 'ready' };
  };

  const commitUpload = async (
    uploadId: string,
    expectedEpoch: number
  ): Promise<V3SaveOutcome | 'reconcile'> => {
    if (input.client.getContextEpoch() !== expectedEpoch || !input.client.hasFeature('save')) {
      return 'reconcile';
    }
    const res = await input.client.runSave(
      (ctx) => ({
        sessionId: input.sessionId,
        rootId: target.rootId,
        hostInstance: ctx.hostInstance,
        capabilityGeneration: ctx.capabilityGeneration,
        op: 'commit',
        saveId,
        uploadId,
      }),
      input.signal
    );
    if (input.signal?.aborted) return null;
    if (!res) return 'reconcile';
    if (res.status === 'ok' && 'version' in res) {
      if (!validateCommitReceipt(res)) {
        return { status: 'error', code: 'digest_mismatch', saveId };
      }
      return { status: 'ok', receipt: res, saveId };
    }
    if (res.status === 'conflict') {
      if (!validateConflictReceipt(res)) {
        return { status: 'error', code: 'digest_mismatch', saveId };
      }
      return { status: 'conflict', conflict: res, saveId };
    }
    if (res.status === 'error') {
      if (res.code === 'unavailable' || res.code === 'busy' || res.code === 'context_mismatch') {
        return 'reconcile';
      }
      return { status: 'error', code: res.code, saveId };
    }
    return 'reconcile';
  };

  const reconcile = async (allowResumeUpload: boolean): Promise<V3SaveOutcome> => {
    for (let poll = 0; poll < CODE_COLLAB_V3_MAX_SAVE_STATUS_POLLS; poll += 1) {
      if (input.signal?.aborted) return null;
      const statusRes = await reconcileV3SaveStatus({
        client: input.client,
        sessionId: input.sessionId,
        rootId: target.rootId,
        saveId,
        signal: input.signal,
      });
      if (input.signal?.aborted) return null;
      if (!statusRes) {
        return { status: 'unknown', saveId };
      }
      if (statusRes.status === 'ok' && 'version' in statusRes) {
        if (!validateCommitReceipt(statusRes)) {
          return { status: 'error', code: 'digest_mismatch', saveId };
        }
        return { status: 'ok', receipt: statusRes, saveId };
      }
      if (statusRes.status === 'conflict') {
        if (!validateConflictReceipt(statusRes)) {
          return { status: 'error', code: 'digest_mismatch', saveId };
        }
        return { status: 'conflict', conflict: statusRes, saveId };
      }
      if (statusRes.status === 'upload_expired') {
        return { status: 'error', code: 'upload_expired', saveId };
      }
      if (statusRes.status === 'aborted') {
        return { status: 'error', code: 'unavailable', saveId };
      }
      if (statusRes.status === 'content_matches') {
        if (
          (statusRes.digest !== undefined && statusRes.digest !== newDigest) ||
          (statusRes.rawBytes !== undefined && statusRes.rawBytes !== rawBytes)
        ) {
          return { status: 'error', code: 'digest_mismatch', saveId };
        }
        return {
          status: 'content_matches',
          saveId,
          ...(statusRes.version === undefined ? {} : { version: statusRes.version }),
          ...(statusRes.digest === undefined ? {} : { digest: statusRes.digest }),
          ...(statusRes.rawBytes === undefined ? {} : { rawBytes: statusRes.rawBytes }),
        };
      }
      if (statusRes.status === 'unknown') {
        return { status: 'unknown', saveId };
      }
      if (statusRes.status === 'error') {
        if (
          statusRes.code === 'context_mismatch' &&
          poll < CODE_COLLAB_V3_MAX_SAVE_STATUS_POLLS - 1
        ) {
          continue;
        }
        // A remote timeout can surface as an authenticated busy/unavailable reply
        // or a transport error. Neither proves that a lost commit did not land.
        if (
          input.client.getPlane() !== 'local' &&
          (statusRes.code === 'busy' ||
            statusRes.code === 'unavailable' ||
            statusRes.code === 'context_mismatch')
        ) {
          return { status: 'unknown', saveId };
        }
        return { status: 'error', code: statusRes.code, saveId };
      }
      if (statusRes.status === 'committing') {
        continue;
      }
      if (statusRes.status === 'uploading') {
        if (!allowResumeUpload || remoteContextChanged()) {
          return { status: 'unknown', saveId };
        }
        if (
          (activeUploadId !== null && statusRes.uploadId !== activeUploadId) ||
          (activeBlockBytes !== null && statusRes.blockBytes !== activeBlockBytes)
        ) {
          return { status: 'error', code: 'intent_mismatch', saveId };
        }
        const totalBlocks = rawBytes === 0 ? 0 : Math.ceil(rawBytes / statusRes.blockBytes);
        if (totalBlocks > CODE_COLLAB_V3_MAX_SAVE_BLOCKS) {
          return { status: 'error', code: 'budget_too_small', saveId };
        }
        let bitmap: Uint8Array;
        try {
          bitmap = decodeCodeCollabV3Base64(statusRes.receivedBitmap);
        } catch {
          return { status: 'error', code: 'invalid_request', saveId };
        }
        if (!validateCodeCollabV3ReceivedBitmap(bitmap, totalBlocks)) {
          return { status: 'error', code: 'invalid_request', saveId };
        }
        activeUploadId = statusRes.uploadId;
        activeBlockBytes = statusRes.blockBytes;
        const resumeEpoch = input.client.getContextEpoch();
        const putOutcome = await uploadMissingBlocks(
          statusRes.uploadId,
          statusRes.blockBytes,
          resumeEpoch,
          bitmap
        );
        if (input.signal?.aborted) return null;
        if (putOutcome.status === 'error') {
          return { status: 'error', code: putOutcome.code, saveId };
        }
        if (putOutcome.status === 'reconcile') {
          continue;
        }
        const commitOutcome = await commitUpload(statusRes.uploadId, resumeEpoch);
        if (commitOutcome === 'reconcile') continue;
        return commitOutcome;
      }
    }
    return { status: 'unknown', saveId };
  };

  const ctx = input.client.getContext();
  if (!ctx || !input.client.hasFeature('save')) return null;

  if (rawBytes <= CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES) {
    const data = encodeCodeCollabV3Base64(rawBytesBuffer);
    const candidateSingle = {
      sessionId: input.sessionId,
      rootId: target.rootId,
      hostInstance: ctx.hostInstance,
      capabilityGeneration: ctx.capabilityGeneration,
      op: 'single' as const,
      saveId,
      path: target.path,
      baseVersion: input.baseVersion,
      baseDigest: input.baseDigest,
      newDigest,
      rawBytes,
      format: input.format,
      data,
    };
    if (measureCodeCollabV3MessageBytes(candidateSingle) <= maxPayloadBytes) {
      const singleRes = await input.client.runSave(
        (currentCtx) => ({
          ...candidateSingle,
          hostInstance: currentCtx.hostInstance,
          capabilityGeneration: currentCtx.capabilityGeneration,
        }),
        input.signal
      );
      if (input.signal?.aborted) return null;
      if (!singleRes) {
        return await reconcile(false);
      }
      if (singleRes.status === 'ok' && 'version' in singleRes) {
        if (!validateCommitReceipt(singleRes)) {
          return { status: 'error', code: 'digest_mismatch', saveId };
        }
        return { status: 'ok', receipt: singleRes, saveId };
      }
      if (singleRes.status === 'conflict') {
        if (!validateConflictReceipt(singleRes)) {
          return { status: 'error', code: 'digest_mismatch', saveId };
        }
        return { status: 'conflict', conflict: singleRes, saveId };
      }
      if (singleRes.status === 'error') {
        if (
          singleRes.code === 'unavailable' ||
          singleRes.code === 'busy' ||
          singleRes.code === 'context_mismatch'
        ) {
          return await reconcile(false);
        }
        return { status: 'error', code: singleRes.code, saveId };
      }
      return await reconcile(false);
    }
  }

  const maxBlockBytes = Math.min(
    CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES,
    Math.max(1, input.maxBlockBytes ?? CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES)
  );
  const beginRes = await input.client.runSave(
    (currentCtx) => ({
      sessionId: input.sessionId,
      rootId: target.rootId,
      hostInstance: currentCtx.hostInstance,
      capabilityGeneration: currentCtx.capabilityGeneration,
      op: 'begin',
      saveId,
      path: target.path,
      baseVersion: input.baseVersion,
      baseDigest: input.baseDigest,
      newDigest,
      rawBytes,
      format: input.format,
      maxBlockBytes,
    }),
    input.signal
  );
  if (input.signal?.aborted) return null;
  if (!beginRes) return await reconcile(true);
  if (beginRes.status === 'conflict') {
    if (!validateConflictReceipt(beginRes)) {
      return { status: 'error', code: 'digest_mismatch', saveId };
    }
    return { status: 'conflict', conflict: beginRes, saveId };
  }
  if (beginRes.status === 'error') {
    if (
      beginRes.code === 'unavailable' ||
      beginRes.code === 'busy' ||
      beginRes.code === 'context_mismatch'
    ) {
      return await reconcile(true);
    }
    return { status: 'error', code: beginRes.code, saveId };
  }
  if (beginRes.status !== 'ok' || !('uploadId' in beginRes)) {
    return await reconcile(true);
  }

  if (remoteContextChanged()) return { status: 'unknown', saveId };
  activeUploadId = beginRes.uploadId;
  activeBlockBytes = beginRes.blockBytes;
  const uploadEpoch = input.client.getContextEpoch();

  const putOutcome = await uploadMissingBlocks(beginRes.uploadId, beginRes.blockBytes, uploadEpoch);
  if (input.signal?.aborted) return null;
  if (putOutcome.status === 'error') {
    return { status: 'error', code: putOutcome.code, saveId };
  }
  if (putOutcome.status === 'reconcile') {
    return await reconcile(true);
  }

  const commitOutcome = await commitUpload(beginRes.uploadId, uploadEpoch);
  if (commitOutcome === 'reconcile') {
    return await reconcile(true);
  }
  return commitOutcome;
}

export type V3ReadConflictDiskTextResult =
  | {
      readonly status: 'ok';
      readonly text: string;
      readonly bytes: Uint8Array;
      readonly version: string;
      readonly digest: CodeCollabV3Sha256Digest;
    }
  | { readonly status: 'stale' }
  | { readonly status: 'error'; readonly code: CodeCollabV3ErrorCode | 'decode_error' }
  | null;

/**
 * On-demand reader for `conflict.diskRef` when the user chooses to compare, merge,
 * or load conflict markers. Verifies per-block SHA-256 and optional `diskRef.digest`.
 * Returns `stale` if the file changed again on disk (e.g., B -> C).
 */
export async function readV3ConflictDiskText(input: {
  readonly client: CodeCollabV3ContextClient;
  readonly sessionId: SessionId;
  readonly rootId: CodeCollabV3RootId;
  readonly diskRef: CodeCollabV3SaveConflictDiskRef;
  readonly expectedEpoch?: number;
  readonly acceptEncodings?: CodeCollabV3AcceptEncodings;
  readonly signal?: AbortSignal;
}): Promise<V3ReadConflictDiskTextResult> {
  const { diskRef } = input;
  if (
    !Number.isSafeInteger(diskRef.rawBytes) ||
    diskRef.rawBytes < 0 ||
    diskRef.rawBytes > CODE_COLLAB_V3_MAX_TEXT_BYTES
  ) {
    return { status: 'error', code: 'too_large' };
  }
  const fenceEpoch = input.expectedEpoch ?? input.client.getContextEpoch();
  const fullBuffer = new Uint8Array(diskRef.rawBytes);
  const windowSize = Math.min(
    CODE_COLLAB_V3_MAX_READ_LENGTH,
    Math.max(diskRef.blockBytes, CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES)
  );
  let offset = 0;
  let windowsRead = 0;
  while (offset < diskRef.rawBytes) {
    if (input.signal?.aborted) return null;
    if (input.client.getContextEpoch() !== fenceEpoch || !input.client.hasFeature('files')) {
      return { status: 'error', code: 'context_mismatch' };
    }
    windowsRead += 1;
    if (windowsRead > CODE_COLLAB_V3_MAX_READ_WINDOWS) {
      return { status: 'error', code: 'too_large' };
    }
    const len = Math.min(windowSize, diskRef.rawBytes - offset);
    const rangeRes = await readV3FileRange({
      client: input.client,
      sessionId: input.sessionId,
      rootId: input.rootId,
      handle: diskRef.handle,
      expectedVersion: diskRef.version,
      expectedTotalBytes: diskRef.rawBytes,
      offset,
      length: len,
      expectedEpoch: fenceEpoch,
      acceptEncodings: input.acceptEncodings,
      signal: input.signal,
    });
    if (input.signal?.aborted) return null;
    if (input.client.getContextEpoch() !== fenceEpoch || !input.client.hasFeature('files')) {
      return { status: 'error', code: 'context_mismatch' };
    }
    if (!rangeRes) return null;
    if (rangeRes.status === 'error') {
      if (rangeRes.code === 'stale' || rangeRes.code === 'handle_expired') {
        return { status: 'stale' };
      }
      return { status: 'error', code: rangeRes.code };
    }
    if (offset + rangeRes.bytes.byteLength > diskRef.rawBytes) {
      return { status: 'error', code: 'decode_error' };
    }
    fullBuffer.set(rangeRes.bytes, offset);
    offset += rangeRes.bytes.byteLength;
  }

  const computedDigest = await sha256V3Digest(fullBuffer);
  if (diskRef.digest !== undefined && computedDigest !== diskRef.digest) {
    return { status: 'stale' };
  }
  try {
    const text = decodeV3Utf8Strict(fullBuffer);
    return {
      status: 'ok',
      text,
      bytes: fullBuffer,
      version: diskRef.version,
      digest: diskRef.digest ?? computedDigest,
    };
  } catch {
    return { status: 'error', code: 'invalid_utf8' };
  }
}
