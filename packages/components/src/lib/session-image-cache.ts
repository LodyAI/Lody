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
};

const imageCache = new Map<string, CacheEntry>();
const inFlightCache = new Map<string, Promise<CacheEntry>>();
const MAX_CACHE_BYTES = 200 * 1024 * 1024;
export const MAX_SHARE_SAFE_DATA_URL_BYTES = 512 * 1024;
export const MAX_SHARE_SAFE_PREVIEW_EDGE = 768;
const MAX_IMAGE_HEADER_PROBE_BYTES = 256 * 1024;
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
  }

  return null;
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

const estimateDataUrlBytes = (dataUrl: string): number => {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return dataUrl.length;
  return Math.ceil(((dataUrl.length - comma - 1) * 3) / 4);
};

const encodeCanvasToBoundedDataUrl = (
  canvas: HTMLCanvasElement,
  sourceMimeType: string
): string | null => {
  if (sourceMimeType !== 'image/jpeg') {
    const pngDataUrl = canvas.toDataURL('image/png');
    if (
      pngDataUrl.startsWith('data:image/') &&
      estimateDataUrlBytes(pngDataUrl) <= MAX_SHARE_SAFE_DATA_URL_BYTES
    ) {
      return pngDataUrl;
    }
  }
  for (const quality of [0.85, 0.7, 0.55]) {
    const jpegDataUrl = canvas.toDataURL('image/jpeg', quality);
    if (
      jpegDataUrl.startsWith('data:image/') &&
      estimateDataUrlBytes(jpegDataUrl) <= MAX_SHARE_SAFE_DATA_URL_BYTES
    ) {
      return jpegDataUrl;
    }
  }
  return null;
};

const createBoundedPreviewDataUrl = async (
  blob: Blob,
  maxEdge: number,
  dimensions: ImageDimensions | null,
  signal?: AbortSignal
): Promise<string | null> => {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
    return null;
  }
  let bitmap: ImageBitmap | null = null;
  let canvas: HTMLCanvasElement | null = null;
  try {
    const resizeOptions: ImageBitmapOptions =
      dimensions && dimensions.height > dimensions.width
        ? { resizeHeight: Math.min(dimensions.height, maxEdge), resizeQuality: 'medium' }
        : {
            resizeWidth: dimensions ? Math.min(dimensions.width, maxEdge) : maxEdge,
            resizeQuality: 'medium',
          };
    bitmap = await createImageBitmap(blob, resizeOptions);
    if (signal?.aborted || bitmap.width <= 0 || bitmap.height <= 0) {
      return null;
    }
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const targetWidth = Math.max(1, Math.round(bitmap.width * scale));
    const targetHeight = Math.max(1, Math.round(bitmap.height * scale));
    canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
    return encodeCanvasToBoundedDataUrl(canvas, blob.type);
  } catch {
    return null;
  } finally {
    bitmap?.close();
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
};

const createShareSafeDataUrl = async (
  blob: Blob,
  maxEdge = MAX_SHARE_SAFE_PREVIEW_EDGE,
  signal?: AbortSignal
): Promise<string | null> => {
  const dimensions = await readImageDimensionsFromBlob(blob);
  if (signal?.aborted) return null;
  const needsDownscale =
    blob.size > MAX_SHARE_SAFE_DATA_URL_BYTES ||
    (dimensions !== null && (dimensions.width > maxEdge || dimensions.height > maxEdge));
  if (!needsDownscale) {
    return await blobToDataUrl(blob);
  }
  const bounded = await createBoundedPreviewDataUrl(blob, maxEdge, dimensions, signal);
  if (bounded) {
    return bounded;
  }
  if (signal?.aborted) return null;
  return blob.size <= MAX_SHARE_SAFE_DATA_URL_BYTES ? await blobToDataUrl(blob) : null;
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
      );

/** Keep prepared bytes available before the pending preview releases its source. */
export async function seedSessionImageCache(
  identity: SessionImageIdentity,
  blob: Blob,
  shareSafe = false,
  signal?: AbortSignal
): Promise<void> {
  const generation = cacheGeneration;
  const dataUrl = shareSafe
    ? await createShareSafeDataUrl(blob, MAX_SHARE_SAFE_PREVIEW_EDGE, signal)
    : undefined;
  if (generation !== cacheGeneration || signal?.aborted) return;
  if (shareSafe && !dataUrl && !identity.encryption && blob.size > MAX_SHARE_SAFE_DATA_URL_BYTES) {
    return;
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
    entry.dataUrl = dataUrl ?? undefined;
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

const getSessionImageCacheEntry = async (
  args: GetSessionImageCacheEntryArgs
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
  const requestUrl =
    variant === 'thumbnail' && !args.encryption
      ? buildSessionImageThumbnailUrl(workspaceId, sessionId, imageId, {
          width: thumbnailWidth ?? SESSION_IMAGE_RESIZE_DEFAULT_WIDTH,
          height: thumbnailHeight,
          fit: thumbnailFit,
          quality: thumbnailQuality,
        })
      : originalUrl;
  const key =
    getCacheKey(workspaceId, sessionId, imageId, variant, requestUrl) +
    (args.encryption ? `:encrypted:${args.encryption.resourceId}` : '');
  const cached = imageCache.get(key);
  if (cached) {
    touchCacheEntry(cached);
    return cached;
  }

  // A just-uploaded original already has the exact bytes the thumbnail depicts.
  // CSS owns the frame's fit; no second request is needed at the send handoff.
  const original = imageCache.get(originalCacheKey(args));
  if (original) {
    touchCacheEntry(original);
    return original;
  }

  const pending = inFlightCache.get(key);
  if (pending) {
    return await pending;
  }

  const requestGeneration = cacheGeneration;
  const requestPromise = (async () => {
    if (args.encryption) {
      const blob = await protectedAttachmentBlob({ ...args, encryption: args.encryption });
      if (requestGeneration !== cacheGeneration) throw new Error('Image request retired');
      return writeBlobToMemoryCache(key, blob);
    }

    const persistedBlob = await readBlobFromPersistentCache(requestUrl);
    if (persistedBlob) {
      return writeBlobToMemoryCache(key, persistedBlob);
    }

    let response: Response | null = null;
    let requestError: unknown;
    try {
      response = await fetch(requestUrl, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: SESSION_IMAGE_FETCH_ACCEPT,
        },
      });
    } catch (error) {
      requestError = error;
    }

    let blob: Blob;
    let shouldPersistRequestUrl = false;
    if (response?.ok) {
      blob = await response.blob();
      shouldPersistRequestUrl = true;
    } else if (variant === 'thumbnail') {
      // Fallback to the original image when the thumbnail transform is unavailable.
      const persistedOriginalBlob = await readBlobFromPersistentCache(originalUrl);
      if (persistedOriginalBlob) {
        blob = persistedOriginalBlob;
      } else {
        const fallbackResponse = await fetch(originalUrl, {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });
        if (!fallbackResponse.ok) {
          throw new Error(`Failed to load image (${fallbackResponse.status})`);
        }
        blob = await fallbackResponse.blob();
        void writeBlobToPersistentCache(originalUrl, blob);
      }
    } else {
      if (response) {
        throw new Error(`Failed to load image (${response.status})`);
      }
      throw requestError instanceof Error ? requestError : new Error('Failed to load image');
    }

    const entry = writeBlobToMemoryCache(key, blob);
    if (shouldPersistRequestUrl) {
      void writeBlobToPersistentCache(requestUrl, blob);
    }
    return entry;
  })();

  inFlightCache.set(key, requestPromise);

  try {
    return await requestPromise;
  } finally {
    inFlightCache.delete(key);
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
): Promise<string> => {
  const entry = await getSessionImageCacheEntry(args);
  if (entry.dataUrl) {
    return entry.dataUrl;
  }

  const dataUrl = await createShareSafeDataUrl(entry.blob, MAX_SHARE_SAFE_PREVIEW_EDGE);
  if (!dataUrl) {
    return entry.blobUrl;
  }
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
