/**
 * Image resolution for the chat share card.
 *
 * `collectConversationMessages` carries image *references* (payload metadata,
 * never bytes); this module resolves them as thumbnails, decodes them without
 * `fetch('data:...')` (which Electron's `connect-src` CSP rejects), downscales
 * oversized sources in a single decode pass, and enforces display-height,
 * decoded-pixel, and encoded-byte ceilings before any `<img>` enters the DOM.
 *
 * Every failure mode — unavailable reference, undecodable bytes, or budget
 * overflow — hides that image and keeps the rest of the card.
 */
import {
  assertEncryptedAttachmentReference,
  type SessionId,
  type SessionImagePayload,
  type WorkspaceId,
} from '@lody/shared';
import { getSessionImageBlob } from './session-image-cache';

/** Total image display height the card accepts, in CSS pixels. */
export const SHARE_CARD_IMAGE_HEIGHT_BUDGET_PX = 6000;
/** Thumbnail request width; covers both card sizes at the export's 2x scale. */
export const SHARE_CARD_IMAGE_THUMBNAIL_WIDTH_PX = 1024;
/** Per-image decoded-pixel ceiling; larger sources are downscaled. */
const SHARE_CARD_IMAGE_MAX_DECODED_PIXELS = 8_000_000;
/** Total decoded pixels one card may hold. */
const SHARE_CARD_IMAGE_MAX_TOTAL_DECODED_PIXELS = 16_000_000;
/** Total encoded data-URL bytes one card may hold. */
const SHARE_CARD_IMAGE_MAX_TOTAL_ENCODED_BYTES = 12 * 1024 * 1024;
/** Batch size for concurrent fetches, bounding in-flight blob memory. */
const SHARE_CARD_IMAGE_LOAD_CONCURRENCY = 4;
/** Height/width assumed for budget planning when the payload lacks dimensions. */
const SHARE_CARD_IMAGE_FALLBACK_ASPECT = 0.75;

export interface ShareCardImageRequest {
  /** Stable per message+image identity, e.g. `${messageId}:${index}:${imageId}`. */
  key: string;
  messageId: string;
  image: SessionImagePayload;
}

export interface ResolvedShareCardImage {
  key: string;
  messageId: string;
  /** Data URL, safe for SVG serialization during PNG capture. */
  src: string;
  width: number;
  height: number;
}

/** Resolves one reference to a Blob or data URL, or `null` to hide it. */
export type ShareCardImageResolver = (
  request: ShareCardImageRequest,
  options: { thumbnailWidthPx: number }
) => Promise<Blob | string | null>;

interface BudgetPlan {
  /** Strict prefix of requests that fit the height budget, in request order. */
  included: string[];
  /** Overflowing request and every subsequent request, in request order. */
  excluded: string[];
}

interface DecodedImageSource {
  width: number;
  height: number;
  draw: (context: CanvasRenderingContext2D, width: number, height: number) => void;
  close: () => void;
}

type ConstrainOutcome =
  | { status: 'admitted'; image: { src: string; width: number; height: number } }
  | { status: 'invalid' }
  | { status: 'overflow' };

/**
 * Decide which leading images fit the display-height budget before fetching.
 * Stops at the first overflow so the card keeps a chronological prefix with no
 * silent gaps in the middle; actual decoded dimensions are rechecked after load.
 */
export function planShareCardImageHeights(
  requests: readonly ShareCardImageRequest[],
  contentWidthPx: number,
  heightBudgetPx: number = SHARE_CARD_IMAGE_HEIGHT_BUDGET_PX
): BudgetPlan {
  const included: string[] = [];
  const excluded: string[] = [];
  let used = 0;
  let overflowed = false;
  for (const request of requests) {
    if (overflowed) {
      excluded.push(request.key);
      continue;
    }
    const { width, height } = request.image;
    const aspect =
      width && height && width > 0 && height > 0
        ? height / width
        : SHARE_CARD_IMAGE_FALLBACK_ASPECT;
    const displayHeight = contentWidthPx * aspect;
    if (used + displayHeight <= heightBudgetPx) {
      used += displayHeight;
      included.push(request.key);
    } else {
      overflowed = true;
      excluded.push(request.key);
    }
  }
  return { included, excluded };
}

function dataUrlToBlob(src: string): Blob | null {
  if (!src.startsWith('data:image/')) return null;
  const comma = src.indexOf(',');
  if (comma < 0) return null;
  const header = src.slice(5, comma);
  const body = src.slice(comma + 1);
  const parts = header.split(';');
  const mimeType = parts[0]?.trim().toLowerCase();
  if (!mimeType || !mimeType.startsWith('image/')) return null;
  const isBase64 = parts.slice(1).some((part) => part.trim().toLowerCase() === 'base64');
  try {
    if (isBase64) {
      const binary = atob(body);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
      }
      return new Blob([bytes], { type: mimeType });
    }
    return new Blob([decodeURIComponent(body)], { type: mimeType });
  } catch {
    return null;
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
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
}

async function decodeImageElement(url: string): Promise<DecodedImageSource> {
  const img = new Image();
  img.decoding = 'async';
  if (typeof img.decode === 'function') {
    img.src = url;
    await img.decode();
  } else {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Image decode failed'));
      img.src = url;
    });
  }
  if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
    throw new Error('Invalid image dimensions');
  }
  return {
    width: img.naturalWidth,
    height: img.naturalHeight,
    draw: (context, width, height) => {
      context.drawImage(img, 0, 0, width, height);
    },
    close: () => {},
  };
}

async function decodeSource(source: Blob | string): Promise<{
  decoded: DecodedImageSource;
  mimeType: string;
  blob?: Blob;
  dataUrl?: string;
}> {
  if (typeof source !== 'string') {
    if (source.size <= 0) throw new Error('Empty image blob');
    if (typeof createImageBitmap === 'function' && source.type !== 'image/svg+xml') {
      const bitmap = await createImageBitmap(source);
      if (bitmap.width <= 0 || bitmap.height <= 0) {
        bitmap.close();
        throw new Error('Invalid image dimensions');
      }
      return {
        decoded: {
          width: bitmap.width,
          height: bitmap.height,
          draw: (context, width, height) => {
            context.drawImage(bitmap, 0, 0, width, height);
          },
          close: () => bitmap.close(),
        },
        mimeType: source.type,
        blob: source,
      };
    }
    const objectUrl = URL.createObjectURL(source);
    try {
      const decoded = await decodeImageElement(objectUrl);
      return {
        decoded: {
          ...decoded,
          close: () => {
            decoded.close();
            URL.revokeObjectURL(objectUrl);
          },
        },
        mimeType: source.type,
        blob: source,
      };
    } catch (error) {
      URL.revokeObjectURL(objectUrl);
      throw error;
    }
  }

  if (!source.startsWith('data:image/')) {
    throw new Error('Share card requires data:image URLs');
  }
  const match = /^data:(image\/[^;,]+)/i.exec(source);
  const mimeType = match?.[1]?.toLowerCase() ?? '';
  if (!mimeType) throw new Error('Invalid image data URL');

  if (mimeType !== 'image/svg+xml' && typeof createImageBitmap === 'function') {
    const blob = dataUrlToBlob(source);
    if (!blob) throw new Error('Invalid image data URL');
    const bitmap = await createImageBitmap(blob);
    if (bitmap.width <= 0 || bitmap.height <= 0) {
      bitmap.close();
      throw new Error('Invalid image dimensions');
    }
    return {
      decoded: {
        width: bitmap.width,
        height: bitmap.height,
        draw: (context, width, height) => {
          context.drawImage(bitmap, 0, 0, width, height);
        },
        close: () => bitmap.close(),
      },
      mimeType,
      dataUrl: source,
    };
  }

  const decoded = await decodeImageElement(source);
  return { decoded, mimeType, dataUrl: source };
}

async function fetchShareCardImageBlob(
  request: ShareCardImageRequest,
  context: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    contentMode?: 'plaintext' | 'e2ee';
    getToken?: () => string | null;
    attachmentToken?: () => Promise<string>;
  },
  thumbnailWidthPx: number
): Promise<Blob> {
  const { image } = request;
  const targetSessionId = image.storageSessionId ?? context.sessionId;
  if (context.contentMode === 'e2ee') {
    const encryption = assertEncryptedAttachmentReference('image', image.imageId, image.encryption);
    return getSessionImageBlob({
      imageId: image.imageId,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      width: image.width,
      height: image.height,
      fileName: image.fileName,
      storageSessionId: image.storageSessionId,
      encryption,
      workspaceId: context.workspaceId,
      sessionId: targetSessionId,
      token: '',
      ...(context.attachmentToken ? { attachmentToken: context.attachmentToken } : {}),
      variant: 'thumbnail',
      thumbnailWidth: thumbnailWidthPx,
      thumbnailFit: 'scale-down',
      thumbnailQuality: 85,
    });
  }
  return getSessionImageBlob({
    ...image,
    workspaceId: context.workspaceId,
    sessionId: targetSessionId,
    token: context.getToken?.() ?? '',
    ...(context.attachmentToken ? { attachmentToken: context.attachmentToken } : {}),
    variant: 'thumbnail',
    thumbnailWidth: thumbnailWidthPx,
    thumbnailFit: 'scale-down',
    thumbnailQuality: 85,
  });
}

async function constrainImageSource(
  source: Blob | string,
  image: SessionImagePayload,
  contentWidthPx: number,
  totals: { displayHeightPx: number; decodedPixels: number; encodedBytes: number },
  ceilings: {
    heightBudgetPx: number;
    maxDecodedPixels: number;
    maxTotalDecodedPixels: number;
    maxTotalEncodedBytes: number;
  }
): Promise<ConstrainOutcome> {
  let loaded: Awaited<ReturnType<typeof decodeSource>>;
  try {
    loaded = await decodeSource(source);
  } catch {
    return { status: 'invalid' };
  }

  try {
    const { decoded, mimeType, blob, dataUrl } = loaded;
    const actualDisplayHeight = contentWidthPx * (decoded.height / decoded.width);
    if (totals.displayHeightPx + actualDisplayHeight > ceilings.heightBudgetPx) {
      return { status: 'overflow' };
    }

    const widthScale =
      decoded.width > SHARE_CARD_IMAGE_THUMBNAIL_WIDTH_PX
        ? SHARE_CARD_IMAGE_THUMBNAIL_WIDTH_PX / decoded.width
        : 1;
    const pixelScale =
      decoded.width * decoded.height > ceilings.maxDecodedPixels
        ? Math.sqrt(ceilings.maxDecodedPixels / (decoded.width * decoded.height))
        : 1;
    const scale = Math.min(widthScale, pixelScale);
    const width = scale < 1 ? Math.max(1, Math.round(decoded.width * scale)) : decoded.width;
    const height = scale < 1 ? Math.max(1, Math.round(decoded.height * scale)) : decoded.height;
    const finalPixels = width * height;

    if (finalPixels > ceilings.maxTotalDecodedPixels - totals.decodedPixels) {
      return { status: 'overflow' };
    }

    let src: string;
    if (scale < 1) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) return { status: 'invalid' };
      try {
        decoded.draw(context, width, height);
        const outputMime =
          (mimeType || image.mimeType) === 'image/jpeg' ? 'image/jpeg' : 'image/webp';
        src = canvas.toDataURL(outputMime, 0.85);
      } catch {
        return { status: 'invalid' };
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
      if (!src.startsWith('data:image/')) {
        return { status: 'invalid' };
      }
    } else if (dataUrl !== undefined) {
      src = dataUrl;
    } else if (blob) {
      if (Math.ceil((blob.size * 4) / 3) > ceilings.maxTotalEncodedBytes - totals.encodedBytes) {
        return { status: 'overflow' };
      }
      try {
        src = await blobToDataUrl(blob);
      } catch {
        return { status: 'invalid' };
      }
    } else {
      return { status: 'invalid' };
    }

    if (src.length > ceilings.maxTotalEncodedBytes - totals.encodedBytes) {
      return { status: 'overflow' };
    }

    totals.displayHeightPx += actualDisplayHeight;
    totals.decodedPixels += finalPixels;
    totals.encodedBytes += src.length;
    return { status: 'admitted', image: { src, width, height } };
  } finally {
    loaded.decoded.close();
  }
}

export interface ResolveShareCardImagesOptions {
  /** Card content width in CSS pixels, for the height-budget estimate. */
  contentWidthPx: number;
  workspaceId?: WorkspaceId | null;
  sessionId?: SessionId | null;
  contentMode?: 'plaintext' | 'e2ee';
  token?: string | null;
  getToken?: () => string | null;
  attachmentToken?: () => Promise<string>;
  /** Injection seam for stories and tests; defaults to the session image cache. */
  resolver?: ShareCardImageResolver;
  signal?: AbortSignal;
}

/**
 * Resolve image references to card-ready data URLs in bounded batches.
 * References that fail, cannot decode, exceed the height budget, or exhaust
 * the memory ceilings are hidden silently; overflow stops subsequent batches.
 */
export async function resolveShareCardImages(
  requests: readonly ShareCardImageRequest[],
  options: ResolveShareCardImagesOptions
): Promise<Map<string, ResolvedShareCardImage>> {
  const resolved = new Map<string, ResolvedShareCardImage>();
  if (requests.length === 0) return resolved;
  if (!options.resolver && (!options.workspaceId || !options.sessionId)) return resolved;

  const plan = planShareCardImageHeights(requests, options.contentWidthPx);
  const includedSet = new Set(plan.included);
  const admitted = requests.filter((request) => includedSet.has(request.key));
  if (admitted.length === 0) return resolved;

  const totals = { displayHeightPx: 0, decodedPixels: 0, encodedBytes: 0 };
  const ceilings = {
    heightBudgetPx: SHARE_CARD_IMAGE_HEIGHT_BUDGET_PX,
    maxDecodedPixels: SHARE_CARD_IMAGE_MAX_DECODED_PIXELS,
    maxTotalDecodedPixels: SHARE_CARD_IMAGE_MAX_TOTAL_DECODED_PIXELS,
    maxTotalEncodedBytes: SHARE_CARD_IMAGE_MAX_TOTAL_ENCODED_BYTES,
  };
  const getToken = options.getToken ?? (() => options.token ?? null);
  const defaultResolver: ShareCardImageResolver = (request, resolverOptions) => {
    if (!options.workspaceId || !options.sessionId) return Promise.resolve(null);
    return fetchShareCardImageBlob(
      request,
      {
        workspaceId: options.workspaceId,
        sessionId: options.sessionId,
        contentMode: options.contentMode,
        getToken,
        ...(options.attachmentToken ? { attachmentToken: options.attachmentToken } : {}),
      },
      resolverOptions.thumbnailWidthPx
    );
  };
  const resolver = options.resolver ?? defaultResolver;

  for (let offset = 0; offset < admitted.length; offset += SHARE_CARD_IMAGE_LOAD_CONCURRENCY) {
    if (options.signal?.aborted) break;
    const batch = admitted.slice(offset, offset + SHARE_CARD_IMAGE_LOAD_CONCURRENCY);
    const batchSources = await Promise.all(
      batch.map(async (request) => {
        if (options.signal?.aborted) return null;
        try {
          return await resolver(request, { thumbnailWidthPx: SHARE_CARD_IMAGE_THUMBNAIL_WIDTH_PX });
        } catch {
          return null;
        }
      })
    );
    let exhausted = false;
    for (const [index, request] of batch.entries()) {
      const source = batchSources[index];
      batchSources[index] = null;
      if (!source || options.signal?.aborted) continue;
      const outcome = await constrainImageSource(
        source,
        request.image,
        options.contentWidthPx,
        totals,
        ceilings
      );
      if (outcome.status === 'admitted') {
        resolved.set(request.key, {
          ...outcome.image,
          key: request.key,
          messageId: request.messageId,
        });
      } else if (outcome.status === 'overflow') {
        exhausted = true;
        break;
      }
    }
    if (exhausted) break;
  }

  return resolved;
}

/** Collect the share-card image references from prose messages, in order. */
export function collectShareCardImageRequests(
  messages: ReadonlyArray<{ id: string; images?: SessionImagePayload[] }>
): ShareCardImageRequest[] {
  const requests: ShareCardImageRequest[] = [];
  for (const message of messages) {
    (message.images ?? []).forEach((image, index) => {
      requests.push({
        key: `${message.id}:${index}:${image.imageId}`,
        messageId: message.id,
        image,
      });
    });
  }
  return requests;
}
