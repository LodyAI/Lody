/**
 * Image resolution for the chat share card.
 *
 * `collectConversationMessages` carries image *references* (payload metadata,
 * never bytes); this module turns them into data URLs the fixed card template
 * can render and the PNG capture can serialize. Three guards keep a selection
 * full of screenshots from exhausting memory:
 *
 * - A total display-height budget (in CSS pixels at the card's content width)
 *   decided BEFORE fetching, so images that cannot fit are never loaded.
 * - A decoded-pixel and encoded-byte ceiling applied AFTER loading; anything
 *   over the per-image ceiling is downscaled through a canvas, and anything
 *   that pushes the card's totals over the ceiling is dropped.
 * - A concurrency gate over the fetches themselves.
 *
 * Every failure mode — unavailable reference, load error, budget overflow —
 * hides that image and keeps the rest of the card. A share image is a reading
 * material; one missing screenshot must not fail the export.
 */
import type { SessionImagePayload, SessionId, WorkspaceId } from '@lody/shared';
import { getSessionImageDataUrl } from './session-image-cache';
import { createAsyncConcurrencyGate } from './async-concurrency-gate';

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
/** Fetches in flight at once. */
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
  width?: number;
  height?: number;
}

/** Resolves one reference to a data URL, or `null` to hide it. */
export type ShareCardImageResolver = (
  request: ShareCardImageRequest,
  options: { thumbnailWidthPx: number }
) => Promise<string | null>;

interface BudgetPlan {
  /** Keys that fit the height budget, in request order. */
  included: string[];
  /** Hidden keys, in request order. */
  excluded: string[];
}

/**
 * Decide which images fit the display-height budget before fetching anything.
 * Estimation uses the payload's recorded dimensions, or a conservative default
 * aspect when they are absent; the actual measured dimensions are applied to
 * the byte/pixel ceilings during resolution.
 */
export function planShareCardImageHeights(
  requests: readonly ShareCardImageRequest[],
  contentWidthPx: number,
  heightBudgetPx: number = SHARE_CARD_IMAGE_HEIGHT_BUDGET_PX
): BudgetPlan {
  const included: string[] = [];
  const excluded: string[] = [];
  let used = 0;
  for (const request of requests) {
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
      excluded.push(request.key);
    }
  }
  return { included, excluded };
}

async function fetchShareCardImageDataUrl(
  request: ShareCardImageRequest,
  context: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    token: string;
    attachmentToken?: () => Promise<string>;
  },
  thumbnailWidthPx: number
): Promise<string> {
  const { image } = request;
  return getSessionImageDataUrl({
    ...image,
    workspaceId: context.workspaceId,
    // Forked payloads keep the session namespace that owns the blob.
    sessionId: image.storageSessionId ?? context.sessionId,
    token: context.token,
    ...(context.attachmentToken ? { attachmentToken: context.attachmentToken } : {}),
    variant: 'thumbnail',
    thumbnailWidth: thumbnailWidthPx,
    thumbnailFit: 'scale-down',
    thumbnailQuality: 85,
  });
}

/**
 * Enforce the per-image decoded-pixel ceiling and the card-wide byte/pixel
 * totals, sequentially in request order so the running totals are
 * deterministic. The thumbnail route already bounds cloud images, but the
 * encrypted and local-transport paths hand back original bytes (a 5MP phone
 * screenshot decodes to ~20MB of RGBA), so an oversized source is downscaled
 * through a canvas before it ever reaches the DOM. An image that would push
 * the card totals over their ceilings is dropped rather than shrinking
 * everybody else.
 */
async function constrainResolvedImage(
  src: string,
  image: SessionImagePayload,
  totals: { decodedPixels: number; encodedBytes: number },
  ceilings: {
    maxDecodedPixels: number;
    maxTotalDecodedPixels: number;
    maxTotalEncodedBytes: number;
  }
): Promise<{ src: string; width?: number; height?: number } | null> {
  let constrained = src;
  let width = image.width;
  let height = image.height;

  const measured = await measureDataUrl(src);
  if (measured) {
    width = measured.width;
    height = measured.height;
    if (measured.pixels > ceilings.maxDecodedPixels) {
      const scaled = await downscaleDataUrl(src, image.mimeType, ceilings.maxDecodedPixels);
      if (scaled) {
        constrained = scaled.src;
        width = scaled.width;
        height = scaled.height;
      }
    }
  }

  const finalPixels = (width ?? 0) * (height ?? 0);
  if (
    constrained.length > ceilings.maxTotalEncodedBytes - totals.encodedBytes ||
    (finalPixels > 0 && finalPixels > ceilings.maxTotalDecodedPixels - totals.decodedPixels)
  ) {
    return null;
  }
  totals.encodedBytes += constrained.length;
  totals.decodedPixels += finalPixels;
  return { src: constrained, width, height };
}

async function measureDataUrl(
  src: string
): Promise<{ width: number; height: number; pixels: number } | null> {
  try {
    const bitmap = await createImageBitmap(await (await fetch(src)).blob());
    const measured = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return { ...measured, pixels: measured.width * measured.height };
  } catch {
    return null;
  }
}

async function downscaleDataUrl(
  src: string,
  mimeType: string,
  maxDecodedPixels: number
): Promise<{ src: string; width: number; height: number } | null> {
  try {
    const bitmap = await createImageBitmap(await (await fetch(src)).blob());
    const scale = Math.sqrt(maxDecodedPixels / (bitmap.width * bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) {
      bitmap.close();
      return null;
    }
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const downscaled = canvas.toDataURL(
      mimeType === 'image/png' ? 'image/png' : 'image/jpeg',
      0.92
    );
    return { src: downscaled, width, height };
  } catch {
    return null;
  }
}

export interface ResolveShareCardImagesOptions {
  /** Card content width in CSS pixels, for the height-budget estimate. */
  contentWidthPx: number;
  workspaceId?: WorkspaceId | null;
  sessionId?: SessionId | null;
  token?: string | null;
  attachmentToken?: () => Promise<string>;
  /** Injection seam for stories and tests; defaults to the session image cache. */
  resolver?: ShareCardImageResolver;
  signal?: AbortSignal;
}

/**
 * Resolve image references to card-ready data URLs. Returns resolved images
 * keyed by request key; references that fail, exceed the budget, or exhaust
 * the memory ceilings are simply absent. Resolution never rejects for an
 * individual image — only for a missing workspace/session context, which
 * hides everything.
 */
export async function resolveShareCardImages(
  requests: readonly ShareCardImageRequest[],
  options: ResolveShareCardImagesOptions
): Promise<Map<string, ResolvedShareCardImage>> {
  const resolved = new Map<string, ResolvedShareCardImage>();
  if (requests.length === 0) return resolved;
  // The workspace/session context only gates the default cache-backed
  // resolver; an injected resolver (stories, tests) supplies its own access.
  if (!options.resolver && (!options.workspaceId || !options.sessionId)) return resolved;

  const plan = planShareCardImageHeights(requests, options.contentWidthPx);
  const admitted = requests.filter((request) => plan.included.includes(request.key));
  if (admitted.length === 0) return resolved;

  const gate = createAsyncConcurrencyGate(SHARE_CARD_IMAGE_LOAD_CONCURRENCY);
  const totals = { decodedPixels: 0, encodedBytes: 0 };
  const ceilings = {
    maxDecodedPixels: SHARE_CARD_IMAGE_MAX_DECODED_PIXELS,
    maxTotalDecodedPixels: SHARE_CARD_IMAGE_MAX_TOTAL_DECODED_PIXELS,
    maxTotalEncodedBytes: SHARE_CARD_IMAGE_MAX_TOTAL_ENCODED_BYTES,
  };
  const defaultResolver: ShareCardImageResolver = (request, resolverOptions) => {
    if (!options.workspaceId || !options.sessionId) return Promise.resolve(null);
    return fetchShareCardImageDataUrl(
      request,
      {
        workspaceId: options.workspaceId,
        sessionId: options.sessionId,
        token: options.token ?? '',
        ...(options.attachmentToken ? { attachmentToken: options.attachmentToken } : {}),
      },
      resolverOptions.thumbnailWidthPx
    );
  };
  const resolver = options.resolver ?? defaultResolver;

  // Fetch concurrently (gated), then apply the ceilings sequentially in
  // request order so the running totals are deterministic: an image that would
  // overflow them is dropped, and earlier images keep their share.
  const sources = await Promise.all(
    admitted.map(async (request) => {
      if (options.signal?.aborted) return null;
      try {
        return await gate(() =>
          resolver(request, { thumbnailWidthPx: SHARE_CARD_IMAGE_THUMBNAIL_WIDTH_PX })
        );
      } catch {
        return null;
      }
    })
  );
  for (const [index, request] of admitted.entries()) {
    const src = sources[index];
    if (!src || options.signal?.aborted) continue;
    try {
      const constrained = await constrainResolvedImage(src, request.image, totals, ceilings);
      if (!constrained) continue;
      resolved.set(request.key, {
        ...constrained,
        key: request.key,
        messageId: request.messageId,
      });
    } catch {
      // Hidden: the card keeps the prose and drops this image.
    }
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
