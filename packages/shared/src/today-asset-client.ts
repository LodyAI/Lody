/**
 * Platform-neutral Today image asset transfer (contract §3 of
 * .agents/docs/today-rich-nodes.md). The transport owns HTTP and auth; this
 * module owns limits and encryption so Web, desktop and the Node CLI upload
 * and read the same bytes.
 */
import {
  ENCRYPTED_ATTACHMENT_CHUNK_BYTES,
  EncryptedAttachmentSchema,
  readEncryptedAttachment,
  uploadEncryptedAttachment,
  type EncryptedAttachment,
} from './encrypted-attachment';
import {
  isTodayAssetId,
  isTodayImageMime,
  TODAY_IMAGE_MAX_BYTES,
  type TodayImageMime,
  type TodayImageRef,
} from './today-rich-node';

/** An encrypted Today asset is at most this many 4 MB chunks (10 MB limit). */
export const TODAY_ASSET_MAX_CHUNKS = Math.ceil(
  TODAY_IMAGE_MAX_BYTES / ENCRYPTED_ATTACHMENT_CHUNK_BYTES
);

export type TodayAssetTarget = { workspaceId: string; assetId: string; signal?: AbortSignal };

/** The cloud routes of §3; `Response` bodies are read by this module. */
export type TodayAssetTransport = {
  /**
   * Plaintext workspaces: idempotent per asset id. `onProgress` receives the
   * request body bytes sent so far, when the transport can observe them.
   */
  upload(
    args: TodayAssetTarget & {
      mime: TodayImageMime;
      bytes: Uint8Array;
      onProgress?: (sent: number) => void;
    }
  ): Promise<void>;
  download(args: TodayAssetTarget): Promise<Response>;
  /** Encrypted workspaces: one opaque chunk. */
  putChunk(args: TodayAssetTarget & { index: number; bytes: Uint8Array }): Promise<void>;
  getChunk(args: TodayAssetTarget & { index: number }): Promise<Response>;
};

export class TodayAssetError extends Error {
  constructor(
    readonly reason: 'too-large' | 'unsupported-type' | 'invalid-reference' | 'unavailable',
    message?: string
  ) {
    super(message ?? `today_asset_${reason.replace('-', '_')}`);
    this.name = 'TodayAssetError';
  }
}

function assertUploadable(assetId: string, mime: string, size: number): void {
  if (!isTodayAssetId(assetId)) throw new TodayAssetError('invalid-reference');
  if (!isTodayImageMime(mime)) throw new TodayAssetError('unsupported-type');
  if (size <= 0 || size > TODAY_IMAGE_MAX_BYTES) throw new TodayAssetError('too-large');
}

/**
 * Upload one image's final bytes. Encrypted workspaces return the manifest to
 * store as `TodayImageRef.encryption` (protected Today content only); its key
 * never reaches the transport.
 */
export async function uploadTodayAsset(args: {
  transport: TodayAssetTransport;
  workspaceId: string;
  assetId: string;
  mime: TodayImageMime;
  bytes: Uint8Array;
  encrypted: boolean;
  signal?: AbortSignal;
  /**
   * Bytes of the image stored so far, out of `bytes.byteLength`: request bytes
   * for a plaintext upload, whole chunks for an encrypted one.
   */
  onProgress?: (sent: number, total: number) => void;
}): Promise<{ encryption?: string }> {
  assertUploadable(args.assetId, args.mime, args.bytes.byteLength);
  const target = { workspaceId: args.workspaceId, assetId: args.assetId, signal: args.signal };
  const total = args.bytes.byteLength;
  const report = args.onProgress;
  if (!args.encrypted) {
    await args.transport.upload({
      ...target,
      mime: args.mime,
      bytes: args.bytes,
      ...(report ? { onProgress: (sent: number) => report(Math.min(sent, total), total) } : {}),
    });
    report?.(total, total);
    return {};
  }
  let stored = 0;
  const { encryption } = await uploadEncryptedAttachment({
    purpose: 'today-asset',
    workspaceId: args.workspaceId,
    assetId: args.assetId,
    kind: 'file',
    fileName: args.assetId,
    mimeType: args.mime,
    sizeBytes: args.bytes.byteLength,
    signal: args.signal,
    // Copies: the encryptor zeroes what it reads.
    read: async (offset, length) => args.bytes.slice(offset, offset + length),
    upload: async (bytes, index) => {
      await args.transport.putChunk({ ...target, index, bytes });
      // Chunks may finish out of order: count each one's plaintext share once.
      stored += Math.min(ENCRYPTED_ATTACHMENT_CHUNK_BYTES, total - index * ENCRYPTED_ATTACHMENT_CHUNK_BYTES);
      report?.(stored, total);
      return String(index);
    },
  });
  return { encryption: JSON.stringify(encryption) };
}

/** The manifest of an encrypted ref, checked against the ref it is stored in. */
export function readTodayAssetEncryption(
  image: Pick<TodayImageRef, 'assetId' | 'mime' | 'bytes' | 'encryption'>
): EncryptedAttachment | undefined {
  if (!image.encryption) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(image.encryption);
  } catch {
    throw new TodayAssetError('invalid-reference');
  }
  const result = EncryptedAttachmentSchema.safeParse(parsed);
  if (!result.success) throw new TodayAssetError('invalid-reference');
  const manifest = result.data;
  if (
    manifest.kind !== 'file' ||
    manifest.fileName !== image.assetId ||
    manifest.mimeType !== image.mime ||
    manifest.sizeBytes !== image.bytes ||
    manifest.parts.length > TODAY_ASSET_MAX_CHUNKS ||
    manifest.parts.some((part, index) => part !== String(index))
  )
    throw new TodayAssetError('invalid-reference');
  return manifest;
}

async function readBounded(response: Response, signal?: AbortSignal): Promise<Uint8Array> {
  if (!response.ok || !response.body) throw new TodayAssetError('unavailable');
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > TODAY_IMAGE_MAX_BYTES) throw new TodayAssetError('too-large');
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

/** The original bytes of a cloud asset; encrypted ones are authenticated per chunk. */
export async function downloadTodayAsset(args: {
  transport: TodayAssetTransport;
  workspaceId: string;
  image: Pick<TodayImageRef, 'assetId' | 'mime' | 'bytes' | 'encryption'>;
  signal?: AbortSignal;
}): Promise<Uint8Array> {
  const { assetId } = args.image;
  if (!isTodayAssetId(assetId)) throw new TodayAssetError('invalid-reference');
  const target = { workspaceId: args.workspaceId, assetId, signal: args.signal };
  const manifest = readTodayAssetEncryption(args.image);
  if (!manifest) return readBounded(await args.transport.download(target), args.signal);
  const bytes = new Uint8Array(manifest.sizeBytes);
  let offset = 0;
  for await (const part of readEncryptedAttachment({
    purpose: 'today-asset',
    workspaceId: args.workspaceId,
    assetId,
    encryption: manifest,
    signal: args.signal,
    fetchPart: (part) => args.transport.getChunk({ ...target, index: Number(part) }),
  })) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}
