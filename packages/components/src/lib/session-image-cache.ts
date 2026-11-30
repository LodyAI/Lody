import { assertEncryptedAttachmentReference } from '@lody/shared';
import { getIpcServices } from './electron-ipc-client';
import { protectedAttachmentBlob } from './encrypted-session-attachment';
import type { SessionId, WorkspaceId } from '@lody/shared';
import type { SessionImageResizeFit } from '@lody/shared';
import { SESSION_IMAGE_RESIZE_DEFAULT_WIDTH } from '@lody/shared';
import {
  buildSessionImageDownloadUrl,
  buildSessionImageThumbnailUrl,
} from './session-image-upload';

type CacheEntry = {
  key: string;
  blob: Blob;
  blobUrl: string;
  dataUrl?: string;
  oversizedForInlineShareSafe?: boolean;
};

const imageCache = new Map<string, CacheEntry>();
const inFlightCache = new Map<string, Promise<CacheEntry>>();
const MAX_CACHE_BYTES = 200 * 1024 * 1024;
export const MAX_SHARE_SAFE_DATA_URL_BYTES = 512 * 1024;
export const MAX_SHARE_SAFE_PREVIEW_EDGE = 768;
const MAX_IMAGE_HEADER_PROBE_BYTES = MAX_SHARE_SAFE_DATA_URL_BYTES;
const PERSISTENT_CACHE_NAME = 'lody-session-image-v1';
// Advertise modern formats so the Worker thumbnail route can transcode to
// AVIF/WebP. `fetch()` otherwise sends `Accept: */*`, which disables that
// server-side negotiation and ships the larger original format.
const SESSION_IMAGE_FETCH_ACCEPT = 'image/avif,image/webp,image/*,*/*';

let totalCachedBytes = 0;
let cacheGeneration = 0;

export type SessionImageLoadVariant = 'original' | 'thumbnail';

const getCacheKey = (
  workspaceId: WorkspaceId,
  sessionId: SessionId,
  imageId: string,
  variant: SessionImageLoadVariant,
  requestUrl: string
): string => `${workspaceId}:${sessionId}:${imageId}:${variant}:${requestUrl}`;

const touchCacheEntry = (entry: CacheEntry): void => {
  imageCache.delete(entry.key);
  imageCache.set(entry.key, entry);
};

const evictIfNeeded = (): void => {
  if (totalCachedBytes <= MAX_CACHE_BYTES) {
    return;
  }

  for (const [key, entry] of imageCache) {
    imageCache.delete(key);
    URL.revokeObjectURL(entry.blobUrl);
    totalCachedBytes = Math.max(0, totalCachedBytes - entry.blob.size);
    if (totalCachedBytes <= MAX_CACHE_BYTES) {
      break;
    }
  }
};

const supportsPersistentCacheStorage = (): boolean => {
  return typeof window !== 'undefined' && typeof window.caches !== 'undefined';
};

const readBlobFromPersistentCache = async (downloadUrl: string): Promise<Blob | null> => {
  if (!supportsPersistentCacheStorage()) {
    return null;
  }

  try {
    const cache = await window.caches.open(PERSISTENT_CACHE_NAME);
    const response = await cache.match(downloadUrl);
    if (!response) {
      return null;
    }
    return await response.blob();
  } catch {
    return null;
  }
};

const writeBlobToPersistentCache = async (downloadUrl: string, blob: Blob): Promise<void> => {
  if (!supportsPersistentCacheStorage()) {
    return;
  }

  try {
    const cache = await window.caches.open(PERSISTENT_CACHE_NAME);
    await cache.put(
      downloadUrl,
      new Response(blob, {
        status: 200,
        headers: {
          'Content-Type': blob.type || 'application/octet-stream',
          'Cache-Control': 'private, max-age=31536000, immutable',
        },
      })
    );
  } catch {
    // Ignore CacheStorage failures and continue using in-memory cache only.
  }
};

const writeBlobToMemoryCache = (key: string, blob: Blob, preparedUrl?: string): CacheEntry => {
  const existingEntry = imageCache.get(key);
  if (existingEntry) {
    URL.revokeObjectURL(existingEntry.blobUrl);
    totalCachedBytes = Math.max(0, totalCachedBytes - existingEntry.blob.size);
    imageCache.delete(key);
  }

  const blobUrl = preparedUrl ?? URL.createObjectURL(blob);
  const entry: CacheEntry = {
    key,
    blob,
    blobUrl,
  };

  imageCache.set(key, entry);
  totalCachedBytes += blob.size;
  evictIfNeeded();
  return entry;
};

const blobToDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
        return;
      }
      reject(new Error('Failed to encode image'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to encode image'));
    reader.readAsDataURL(blob);
  });

type ImageDimensions = { width: number; height: number };

const readAsciiFourCC = (view: DataView, offset: number): string =>
  String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  );

const readExifOrientation = (view: DataView, start: number, length: number): number | null => {
  if (length < 14 || start + length > view.byteLength) return null;
  if (
    view.getUint8(start) !== 0x45 ||
    view.getUint8(start + 1) !== 0x78 ||
    view.getUint8(start + 2) !== 0x69 ||
    view.getUint8(start + 3) !== 0x66 ||
    view.getUint8(start + 4) !== 0x00 ||
    view.getUint8(start + 5) !== 0x00
  ) {
    return null;
  }
  const tiffStart = start + 6;
  const end = start + length;
  const byteOrder = view.getUint16(tiffStart, false);
  const littleEndian = byteOrder === 0x4949;
  if (!littleEndian && byteOrder !== 0x4d4d) return null;
  if (view.getUint16(tiffStart + 2, littleEndian) !== 42) return null;
  const ifdStart = tiffStart + view.getUint32(tiffStart + 4, littleEndian);
  if (ifdStart < tiffStart || ifdStart + 2 > end) return null;
  const entryCount = view.getUint16(ifdStart, littleEndian);
  for (let index = 0; index < entryCount; index += 1) {
    const entryOffset = ifdStart + 2 + index * 12;
    if (entryOffset + 12 > end) break;
    if (view.getUint16(entryOffset, littleEndian) === 0x0112) {
      return view.getUint16(entryOffset + 8, littleEndian);
    }
  }
  return null;
};

const isJpegSofMarker = (marker: number): boolean =>
  (marker >= 0xc0 && marker <= 0xc3) ||
  (marker >= 0xc5 && marker <= 0xc7) ||
  (marker >= 0xc9 && marker <= 0xcb) ||
  (marker >= 0xcd && marker <= 0xcf);

const readIsobmffBoxHeader = (
  view: DataView,
  offset: number,
  end: number
): { type: string; dataStart: number; boxEnd: number } | null => {
  if (offset + 8 > end) return null;
  const size32 = view.getUint32(offset, false);
  const type = readAsciiFourCC(view, offset + 4);
  if (size32 === 0) {
    return { type, dataStart: offset + 8, boxEnd: end };
  }
  if (size32 === 1) {
    if (offset + 16 > end) return null;
    const high = view.getUint32(offset + 8, false);
    const low = view.getUint32(offset + 12, false);
    const size64 = high * 0x100000000 + low;
    if (!Number.isSafeInteger(size64) || size64 < 16 || offset + size64 > end) return null;
    return { type, dataStart: offset + 16, boxEnd: offset + size64 };
  }
  if (size32 < 8 || offset + size32 > end) return null;
  return { type, dataStart: offset + 8, boxEnd: offset + size32 };
};

const parseAvifDimensions = (view: DataView): ImageDimensions | null => {
  const ftyp = readIsobmffBoxHeader(view, 0, view.byteLength);
  if (!ftyp || ftyp.type !== 'ftyp' || ftyp.dataStart + 4 > ftyp.boxEnd) return null;
  let isAvifBrand = false;
  const majorBrand = readAsciiFourCC(view, ftyp.dataStart);
  if (majorBrand === 'avif' || majorBrand === 'avis' || majorBrand === 'mif1') {
    isAvifBrand = true;
  }
  for (let pos = ftyp.dataStart + 8; !isAvifBrand && pos + 4 <= ftyp.boxEnd; pos += 4) {
    const brand = readAsciiFourCC(view, pos);
    if (brand === 'avif' || brand === 'avis') {
      isAvifBrand = true;
    }
  }
  if (!isAvifBrand) return null;

  let maxWidth = 0;
  let maxHeight = 0;
  const scanContainer = (start: number, end: number, depth: number) => {
    if (depth > 4) return;
    let pos = start;
    while (pos < end) {
      const box = readIsobmffBoxHeader(view, pos, end);
      if (!box || box.boxEnd <= pos) break;
      if (box.type === 'meta' && box.dataStart + 4 <= box.boxEnd) {
        scanContainer(box.dataStart + 4, box.boxEnd, depth + 1);
      } else if (box.type === 'iprp' || box.type === 'ipco') {
        scanContainer(box.dataStart, box.boxEnd, depth + 1);
      } else if (box.type === 'ispe' && box.dataStart + 12 <= box.boxEnd) {
        const width = view.getUint32(box.dataStart + 4, false);
        const height = view.getUint32(box.dataStart + 8, false);
        if (width > 0 && height > 0) {
          maxWidth = Math.max(maxWidth, width);
          maxHeight = Math.max(maxHeight, height);
        }
      }
      pos = box.boxEnd;
    }
  };

  scanContainer(ftyp.boxEnd, view.byteLength, 0);
  return maxWidth > 0 && maxHeight > 0 ? { width: maxWidth, height: maxHeight } : null;
};

const parseImageDimensions = (bytes: Uint8Array): ImageDimensions | null => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (
    view.byteLength >= 24 &&
    view.getUint32(0, false) === 0x89504e47 &&
    view.getUint32(4, false) === 0x0d0a1a0a &&
    readAsciiFourCC(view, 12) === 'IHDR'
  ) {
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (
    view.byteLength >= 10 &&
    view.getUint8(0) === 0x47 &&
    view.getUint8(1) === 0x49 &&
    view.getUint8(2) === 0x46 &&
    view.getUint8(3) === 0x38 &&
    (view.getUint8(4) === 0x37 || view.getUint8(4) === 0x39) &&
    view.getUint8(5) === 0x61
  ) {
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (
    view.byteLength >= 25 &&
    readAsciiFourCC(view, 0) === 'RIFF' &&
    readAsciiFourCC(view, 8) === 'WEBP'
  ) {
    const chunk = readAsciiFourCC(view, 12);
    if (chunk === 'VP8X' && view.byteLength >= 30) {
      const width = 1 + (view.getUint8(24) | (view.getUint8(25) << 8) | (view.getUint8(26) << 16));
      const height = 1 + (view.getUint8(27) | (view.getUint8(28) << 8) | (view.getUint8(29) << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (
      chunk === 'VP8 ' &&
      view.byteLength >= 30 &&
      view.getUint8(23) === 0x9d &&
      view.getUint8(24) === 0x01 &&
      view.getUint8(25) === 0x2a
    ) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L' && view.getUint8(20) === 0x2f) {
      const bits = view.getUint32(21, true);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    return null;
  }

  if (view.byteLength >= 4 && view.getUint16(0, false) === 0xffd8) {
    let offset = 2;
    let swapAxes = false;
    while (offset + 1 < view.byteLength) {
      if (view.getUint8(offset) !== 0xff) break;
      while (offset < view.byteLength && view.getUint8(offset) === 0xff) {
        offset += 1;
      }
      if (offset >= view.byteLength) break;
      const marker = view.getUint8(offset);
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        continue;
      }
      if (offset + 2 > view.byteLength) break;
      const segmentLength = view.getUint16(offset, false);
      if (segmentLength < 2 || offset + segmentLength > view.byteLength) break;
      if (marker === 0xe1) {
        const orientation = readExifOrientation(view, offset + 2, segmentLength - 2);
        if (orientation !== null && orientation >= 5 && orientation <= 8) {
          swapAxes = true;
        }
      } else if (isJpegSofMarker(marker)) {
        if (segmentLength < 7) return null;
        const height = view.getUint16(offset + 3, false);
        const width = view.getUint16(offset + 5, false);
        if (width <= 0 || height <= 0) return null;
        return swapAxes ? { width: height, height: width } : { width, height };
      }
      offset += segmentLength;
    }
    return null;
  }

  return parseAvifDimensions(view);
};

const readBlobHeaderBytes = async (blob: Blob): Promise<Uint8Array | null> => {
  const slice = blob.slice(0, Math.min(blob.size, MAX_IMAGE_HEADER_PROBE_BYTES));
  if (typeof slice.arrayBuffer === 'function') {
    return new Uint8Array(await slice.arrayBuffer());
  }
  if (typeof FileReader !== 'undefined') {
    return await new Promise<Uint8Array | null>((resolve) => {
      const reader = new FileReader();
      if (typeof reader.readAsArrayBuffer !== 'function') {
        resolve(null);
        return;
      }
      reader.onload = () => {
        resolve(reader.result instanceof ArrayBuffer ? new Uint8Array(reader.result) : null);
      };
      reader.onerror = () => resolve(null);
      reader.readAsArrayBuffer(slice);
    });
  }
  return null;
};

const readImageDimensionsFromBlob = async (blob: Blob): Promise<ImageDimensions | null> => {
  try {
    const bytes = await readBlobHeaderBytes(blob);
    return bytes ? parseImageDimensions(bytes) : null;
  } catch {
    return null;
  }
};

const isWithinShareSafeBounds = async (
  blob: Blob,
  maxEdge = MAX_SHARE_SAFE_PREVIEW_EDGE
): Promise<boolean> => {
  if (blob.size > MAX_SHARE_SAFE_DATA_URL_BYTES) return false;
  const dimensions = await readImageDimensionsFromBlob(blob);
  return dimensions !== null && dimensions.width <= maxEdge && dimensions.height <= maxEdge;
};

type GetSessionImageCacheEntryArgs = Partial<import('@lody/shared').SessionImagePayload> & {
  attachmentToken?: () => Promise<string>;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  imageId: string;
  token: string;
  variant?: SessionImageLoadVariant;
  thumbnailWidth?: number;
  thumbnailHeight?: number;
  thumbnailFit?: SessionImageResizeFit;
  thumbnailQuality?: number;
};

type SessionImageIdentity = Pick<
  GetSessionImageCacheEntryArgs,
  | 'workspaceId'
  | 'sessionId'
  | 'imageId'
  | 'transport'
  | 'machineId'
  | 'localImageId'
  | 'storageSessionId'
  | 'encryption'
>;

const localImageCacheKey = (identity: SessionImageIdentity) =>
  JSON.stringify([
    'local-image',
    identity.workspaceId,
    identity.storageSessionId ?? identity.sessionId,
    identity.machineId,
    identity.localImageId ?? identity.imageId,
  ]);

const originalCacheKey = (identity: SessionImageIdentity) =>
  identity.transport === 'local' || identity.localImageId
    ? localImageCacheKey(identity)
    : getCacheKey(
        identity.workspaceId,
        identity.sessionId,
        identity.imageId,
        'original',
        buildSessionImageDownloadUrl(identity.workspaceId, identity.sessionId, identity.imageId)
      ) + (identity.encryption ? `:encrypted:${identity.encryption.resourceId}` : '');

/** Keep prepared bytes available before the pending preview releases its source. */
export async function seedSessionImageCache(
  identity: SessionImageIdentity,
  blob: Blob,
  shareSafe = false,
  signal?: AbortSignal
): Promise<void> {
  const generation = cacheGeneration;
  let dataUrl: string | undefined;
  let oversizedForInlineShareSafe = false;
  if (shareSafe) {
    const withinBounds = await isWithinShareSafeBounds(blob);
    if (generation !== cacheGeneration || signal?.aborted) return;
    if (withinBounds) {
      dataUrl = await blobToDataUrl(blob);
      if (generation !== cacheGeneration || signal?.aborted) return;
    } else {
      oversizedForInlineShareSafe = true;
    }
  }
  const blobUrl = URL.createObjectURL(blob);
  const decodeSrc = shareSafe ? dataUrl : blobUrl;
  try {
    if (decodeSrc && typeof Image !== 'undefined' && typeof Image.prototype.decode === 'function') {
      const image = new Image();
      image.src = decodeSrc;
      // A new blob URL still needs decoding. Publish it only once the next
      // image element can paint without a second blank frame.
      await image.decode();
    }
    if (generation !== cacheGeneration || signal?.aborted) {
      URL.revokeObjectURL(blobUrl);
      return;
    }
    const entry = writeBlobToMemoryCache(originalCacheKey(identity), blob, blobUrl);
    entry.dataUrl = dataUrl;
    entry.oversizedForInlineShareSafe = oversizedForInlineShareSafe;
  } catch (error) {
    URL.revokeObjectURL(blobUrl);
    throw error;
  }
}

/** Synchronous first paint for prepared images; misses retain normal loading. */
export function peekSessionImageUrl(
  identity: SessionImageIdentity,
  shareSafe = false
): string | null {
  const entry = imageCache.get(originalCacheKey(identity));
  if (!entry) return null;
  touchCacheEntry(entry);
  return (shareSafe ? entry.dataUrl : entry.blobUrl) ?? null;
}

const getLocalSessionImageCacheEntry = async (
  args: GetSessionImageCacheEntryArgs
): Promise<CacheEntry> => {
  if (!args.machineId || args.encryption) throw new Error('Invalid local image reference');
  const key = localImageCacheKey(args);
  const cached = imageCache.get(key);
  if (cached) {
    touchCacheEntry(cached);
    return cached;
  }
  const pending = inFlightCache.get(key);
  if (pending) return pending;
  const ipc = getIpcServices();
  if (!ipc) throw new Error('Image is awaiting upload from its original desktop');
  const generation = cacheGeneration;
  const request = (async () => {
    if (!args.mimeType || args.sizeBytes === undefined)
      throw new Error('Invalid local image metadata');
    const path = await ipc.localProjects.resolveLocalImage({
      workspaceId: args.workspaceId,
      sessionId: args.sessionId,
      machineId: args.machineId!,
      image: {
        imageId: args.imageId,
        transport: args.transport,
        localImageId: args.localImageId,
        storageSessionId: args.storageSessionId,
        fileName: args.fileName,
        width: args.width,
        height: args.height,
        machineId: args.machineId,
        mimeType: args.mimeType,
        sizeBytes: args.sizeBytes,
      },
    });
    const preview = await ipc.machineRpc.previewFile({
      machineId: args.machineId!,
      path,
      workspaceRoot: null,
    });
    if (preview?.status !== 'resource' || preview.kind !== 'binary')
      throw new Error('Local image preview unavailable');
    const response = await fetch(preview.url);
    if (!response.ok) throw new Error('Local image preview unavailable');
    const blob = await response.blob();
    if (generation !== cacheGeneration) throw new Error('Image request retired');
    return writeBlobToMemoryCache(key, blob);
  })();
  inFlightCache.set(key, request);
  try {
    return await request;
  } finally {
    if (inFlightCache.get(key) === request) inFlightCache.delete(key);
  }
};

const loadOriginalSessionImageEntry = async (
  args: GetSessionImageCacheEntryArgs,
  originalKey: string,
  originalUrl: string
): Promise<CacheEntry> => {
  const cached = imageCache.get(originalKey);
  if (cached) {
    touchCacheEntry(cached);
    return cached;
  }
  const pending = inFlightCache.get(originalKey);
  if (pending) {
    return await pending;
  }
  const requestGeneration = cacheGeneration;
  const requestPromise = (async () => {
    if (args.encryption) {
      const blob = await protectedAttachmentBlob({ ...args, encryption: args.encryption });
      if (requestGeneration !== cacheGeneration) throw new Error('Image request retired');
      const existing = imageCache.get(originalKey);
      if (existing) {
        touchCacheEntry(existing);
        return existing;
      }
      return writeBlobToMemoryCache(originalKey, blob);
    }

    const persistedBlob = await readBlobFromPersistentCache(originalUrl);
    if (requestGeneration !== cacheGeneration) throw new Error('Image request retired');
    if (persistedBlob) {
      const existing = imageCache.get(originalKey);
      if (existing) {
        touchCacheEntry(existing);
        return existing;
      }
      return writeBlobToMemoryCache(originalKey, persistedBlob);
    }

    const response = await fetch(originalUrl, {
      headers: {
        Authorization: `Bearer ${args.token}`,
        Accept: SESSION_IMAGE_FETCH_ACCEPT,
      },
    });
    if (!response.ok) {
      throw new Error(`Failed to load image (${response.status})`);
    }
    const blob = await response.blob();
    if (requestGeneration !== cacheGeneration) throw new Error('Image request retired');
    const existing = imageCache.get(originalKey);
    if (existing) {
      touchCacheEntry(existing);
      return existing;
    }
    const entry = writeBlobToMemoryCache(originalKey, blob);
    void writeBlobToPersistentCache(originalUrl, blob);
    return entry;
  })();

  inFlightCache.set(originalKey, requestPromise);
  try {
    return await requestPromise;
  } finally {
    if (inFlightCache.get(originalKey) === requestPromise) {
      inFlightCache.delete(originalKey);
    }
  }
};

const getSessionImageCacheEntry = async (
  args: GetSessionImageCacheEntryArgs,
  options?: { preferBoundedThumbnail?: boolean }
): Promise<CacheEntry> => {
  const {
    workspaceId,
    sessionId,
    imageId,
    token,
    variant = 'original',
    thumbnailWidth,
    thumbnailHeight,
    thumbnailFit,
    thumbnailQuality,
  } = args;

  if (args.transport === 'local') {
    return getLocalSessionImageCacheEntry(args);
  }
  if (args.transport === 'r2' && args.localImageId && !args.encryption) {
    const generation = cacheGeneration;
    try {
      return await getLocalSessionImageCacheEntry(args);
    } catch (error) {
      // Published images remain readable when the scoped host snapshot is
      // unavailable, including on another device. Pending images never get here.
      if (generation !== cacheGeneration || !token) throw error;
    }
  }
  if (args.encryption) assertEncryptedAttachmentReference('image', args.imageId, args.encryption);
  const originalUrl = buildSessionImageDownloadUrl(workspaceId, sessionId, imageId);
  const originalKey = originalCacheKey(args);

  if (variant !== 'thumbnail' || args.encryption) {
    return loadOriginalSessionImageEntry(args, originalKey, originalUrl);
  }

  const requestUrl = buildSessionImageThumbnailUrl(workspaceId, sessionId, imageId, {
    width: thumbnailWidth ?? SESSION_IMAGE_RESIZE_DEFAULT_WIDTH,
    height: thumbnailHeight,
    fit: thumbnailFit,
    quality: thumbnailQuality,
  });
  const key = getCacheKey(workspaceId, sessionId, imageId, variant, requestUrl);
  const cached = imageCache.get(key);
  if (cached) {
    touchCacheEntry(cached);
    return cached;
  }

  // A just-uploaded original already has the exact bytes the thumbnail depicts.
  // CSS owns the frame's fit; no second request is needed at the send handoff.
  const original = imageCache.get(originalKey);
  const shouldFetchServerThumbnail =
    Boolean(options?.preferBoundedThumbnail) && Boolean(original?.oversizedForInlineShareSafe);
  if (original && !shouldFetchServerThumbnail) {
    touchCacheEntry(original);
    return original;
  }

  const pending = inFlightCache.get(key);
  if (pending) {
    return await pending;
  }

  const requestGeneration = cacheGeneration;
  const requestPromise = (async () => {
    const persistedBlob = await readBlobFromPersistentCache(requestUrl);
    if (requestGeneration !== cacheGeneration) throw new Error('Image request retired');
    if (persistedBlob) {
      return writeBlobToMemoryCache(key, persistedBlob);
    }

    let blob: Blob | null = null;
    try {
      const response = await fetch(requestUrl, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: SESSION_IMAGE_FETCH_ACCEPT,
        },
      });
      if (response.ok) {
        blob = await response.blob();
      }
    } catch {
      blob = null;
    }

    if (requestGeneration !== cacheGeneration) throw new Error('Image request retired');
    if (!blob) {
      return loadOriginalSessionImageEntry(args, originalKey, originalUrl);
    }

    const entry = writeBlobToMemoryCache(key, blob);
    void writeBlobToPersistentCache(requestUrl, blob);
    return entry;
  })();

  inFlightCache.set(key, requestPromise);

  try {
    return await requestPromise;
  } finally {
    if (inFlightCache.get(key) === requestPromise) {
      inFlightCache.delete(key);
    }
  }
};

export const getSessionImageBlobUrl = async (
  args: GetSessionImageCacheEntryArgs
): Promise<string> => {
  const entry = await getSessionImageCacheEntry(args);
  return entry.blobUrl;
};

export const getSessionImageDataUrl = async (
  args: GetSessionImageCacheEntryArgs
): Promise<string | null> => {
  const entry = await getSessionImageCacheEntry(args, { preferBoundedThumbnail: true });
  if (entry.dataUrl) {
    return entry.dataUrl;
  }
  if (entry.oversizedForInlineShareSafe) {
    return null;
  }
  const withinBounds = await isWithinShareSafeBounds(entry.blob);
  if (!withinBounds) {
    const current = imageCache.get(entry.key);
    if (current === entry) {
      current.oversizedForInlineShareSafe = true;
    }
    return null;
  }

  const dataUrl = await blobToDataUrl(entry.blob);
  const current = imageCache.get(entry.key);
  if (current === entry) {
    current.dataUrl = dataUrl;
  }
  return dataUrl;
};

export const clearSessionImageCache = (): void => {
  cacheGeneration += 1;
  for (const entry of imageCache.values()) {
    URL.revokeObjectURL(entry.blobUrl);
  }
  imageCache.clear();
  inFlightCache.clear();
  totalCachedBytes = 0;
  if (supportsPersistentCacheStorage()) {
    void window.caches.delete(PERSISTENT_CACHE_NAME);
  }
};
