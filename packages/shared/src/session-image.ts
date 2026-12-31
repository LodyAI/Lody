import {
  SESSION_IMAGE_ALLOWED_EXTENSIONS,
  SESSION_IMAGE_ALLOWED_MIME_TYPES,
  SESSION_IMAGE_MAX_COUNT,
  SESSION_IMAGE_MAX_SIZE_BYTES,
} from './ai';
import { normalizeImageMimeHint } from './image-sniff';

/** Anthropic/Bedrock Base64 payload cap (5 MiB encoded string). */
export const SESSION_IMAGE_MAX_BASE64_BYTES = 5 * 1024 * 1024;

/** Maximum raw byte length whose standard Base64 encoding stays <= 5 MiB. */
export const SESSION_IMAGE_PROMPT_MAX_RAW_BYTES =
  Math.floor(SESSION_IMAGE_MAX_BASE64_BYTES / 4) * 3;

export {
  SESSION_IMAGE_ALLOWED_EXTENSIONS,
  SESSION_IMAGE_ALLOWED_MIME_TYPES,
  SESSION_IMAGE_MAX_COUNT,
  SESSION_IMAGE_MAX_SIZE_BYTES,
};

export const WORKSPACE_API_PATH_PREFIX = '/api/workspaces';
export const SESSION_IMAGE_UPLOAD_API_PATH = '/session-images/upload';
export const SESSION_IMAGE_OBJECT_PREFIX = 'session-images';
export const SESSION_IMAGE_DOWNLOAD_CACHE_CONTROL = 'private, max-age=31536000, immutable';
export const SESSION_IMAGE_THUMBNAIL_API_SUFFIX = '/thumbnail';
export const SESSION_IMAGE_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_IMAGE_RESIZE_MIN_DIMENSION = 16;
const SESSION_IMAGE_RESIZE_MAX_DIMENSION = 4096;
export const SESSION_IMAGE_RESIZE_DEFAULT_WIDTH = 512;
const SESSION_IMAGE_RESIZE_MIN_QUALITY = 1;
const SESSION_IMAGE_RESIZE_MAX_QUALITY = 100;
const SESSION_IMAGE_RESIZE_DEFAULT_QUALITY = 85;

export type SessionImageResizeFit = 'cover' | 'contain' | 'scale-down';
export type SessionImageThumbnailOptions = {
  width: number;
  height?: number;
  fit?: SessionImageResizeFit;
  quality?: number;
};
/** Fully normalized resize options — what both ends of the thumbnail wire agree on. */
export type SessionImageResizeOptions = {
  width: number;
  height: number | undefined;
  fit: SessionImageResizeFit;
  quality: number;
};

const trimTrailingSlash = (url: string): string => {
  if (!url.endsWith('/')) {
    return url;
  }
  return url.slice(0, -1);
};

const clampRoundedNumber = (value: number, min: number, max: number): number => {
  return Math.max(min, Math.min(max, Math.round(value)));
};

const normalizeResizeDimension = (value: number | undefined, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return clampRoundedNumber(
    value,
    SESSION_IMAGE_RESIZE_MIN_DIMENSION,
    SESSION_IMAGE_RESIZE_MAX_DIMENSION
  );
};

const normalizeResizeQuality = (value: number | undefined): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return SESSION_IMAGE_RESIZE_DEFAULT_QUALITY;
  }
  return clampRoundedNumber(
    value,
    SESSION_IMAGE_RESIZE_MIN_QUALITY,
    SESSION_IMAGE_RESIZE_MAX_QUALITY
  );
};

const normalizeResizeFit = (
  fit: SessionImageResizeFit | string | null | undefined
): SessionImageResizeFit => {
  if (fit === 'cover' || fit === 'contain' || fit === 'scale-down') {
    return fit;
  }
  return 'scale-down';
};

export const isValidSessionImagePathSegment = (value: string): boolean => {
  return SESSION_IMAGE_PATH_SEGMENT_PATTERN.test(value);
};

export const getSessionImageUploadApiPath = (workspaceId: string): string => {
  return `${WORKSPACE_API_PATH_PREFIX}/${encodeURIComponent(workspaceId)}${SESSION_IMAGE_UPLOAD_API_PATH}`;
};

export const getSessionImageDownloadApiPath = (
  workspaceId: string,
  sessionId: string,
  imageId: string
): string => {
  return `${WORKSPACE_API_PATH_PREFIX}/${encodeURIComponent(
    workspaceId
  )}/session-images/${encodeURIComponent(sessionId)}/${encodeURIComponent(imageId)}`;
};

export const buildSessionImageApiUrl = (apiBaseUrl: string, apiPath: string): string => {
  return `${trimTrailingSlash(apiBaseUrl)}${apiPath}`;
};

/**
 * Clamp caller-supplied resize options. The client normalizes so the thumbnail
 * URL is a stable cache key; the Worker re-normalizes the same way because the
 * query string is untrusted input to a paid transform.
 */
const normalizeThumbnailOptions = (options: {
  width?: number;
  height?: number;
  fit?: SessionImageResizeFit | string | null;
  quality?: number;
}): SessionImageResizeOptions => {
  const width = normalizeResizeDimension(options.width, SESSION_IMAGE_RESIZE_DEFAULT_WIDTH);
  return {
    width,
    height:
      typeof options.height === 'number'
        ? normalizeResizeDimension(options.height, width)
        : undefined,
    fit: normalizeResizeFit(options.fit),
    quality: normalizeResizeQuality(options.quality),
  };
};

const readNumberSearchParam = (searchParams: URLSearchParams, key: string): number | undefined => {
  const rawValue = searchParams.get(key);
  if (rawValue === null || rawValue.trim() === '') {
    return undefined;
  }
  const value = Number(rawValue);
  return Number.isFinite(value) ? value : undefined;
};

/** Inverse of {@link getSessionImageThumbnailApiPath}'s query string. */
export const parseSessionImageThumbnailOptions = (
  searchParams: URLSearchParams
): SessionImageResizeOptions => {
  return normalizeThumbnailOptions({
    width: readNumberSearchParam(searchParams, 'width'),
    // Absent height means "keep the aspect ratio"; a present but unparseable
    // height falls back to the width, matching the builder.
    height: searchParams.has('height')
      ? (readNumberSearchParam(searchParams, 'height') ?? Number.NaN)
      : undefined,
    fit: searchParams.get('fit'),
    quality: readNumberSearchParam(searchParams, 'quality'),
  });
};

export const getSessionImageThumbnailApiPath = (
  workspaceId: string,
  sessionId: string,
  imageId: string,
  options: SessionImageThumbnailOptions
): string => {
  const { width, height, fit, quality } = normalizeThumbnailOptions(options);
  const searchParams = new URLSearchParams();
  searchParams.set('width', String(width));
  if (height !== undefined) {
    searchParams.set('height', String(height));
  }
  searchParams.set('fit', fit);
  searchParams.set('quality', String(quality));
  return `${getSessionImageDownloadApiPath(
    workspaceId,
    sessionId,
    imageId
  )}${SESSION_IMAGE_THUMBNAIL_API_SUFFIX}?${searchParams.toString()}`;
};

export const buildSessionImageObjectKey = (
  workspaceId: string,
  sessionId: string,
  imageId: string
): string => {
  return `${SESSION_IMAGE_OBJECT_PREFIX}/${workspaceId}/${sessionId}/${imageId}`;
};

// ---------------------------------------------------------------------------
// Client-side upload compression policy (conservative: lossless-only for
// screenshots/PNG/WebP/transparent/long images; moderate compression for
// ordinary opaque photos only).

const SESSION_IMAGE_COMPRESS_SKIP_BYTES = 256 * 1024;
const SESSION_IMAGE_COMPRESS_MAX_INPUT_BYTES = 50 * 1024 * 1024;
const SESSION_IMAGE_PHOTO_MAX_SIDE = 2048;
const SESSION_IMAGE_LONG_RATIO = 3;
const SESSION_IMAGE_MIN_SAVING = 0.15;
const SESSION_IMAGE_PHOTO_QUALITY = 0.82;
const SESSION_IMAGE_QUALITY_MIN = 0.62;

/**
 * MIME types considered photographic candidates for moderate lossy compression
 * when opaque, non-animated, and non-long-aspect. PNG, WebP, GIF, and SVG are
 * deliberately excluded so screenshots and graphic assets stay lossless.
 */
const SESSION_IMAGE_PHOTO_MIME_TYPES = [
  'image/jpeg',
  'image/heic',
  'image/heif',
  'image/avif',
  'image/bmp',
  'image/tiff',
] as const;

const sessionImageAllowedMimeSet: ReadonlySet<string> = new Set(SESSION_IMAGE_ALLOWED_MIME_TYPES);
const sessionImagePhotoMimeSet: ReadonlySet<string> = new Set(SESSION_IMAGE_PHOTO_MIME_TYPES);

export type SessionImageFallbackReason =
  | 'animated-too-large'
  | 'screenshot-too-large'
  | 'original-exceeds-limit'
  | 'unsupported-type';

export type SessionImagePreDecodeInput = {
  mimeType: string;
  sizeBytes: number;
  animated?: boolean;
  /**
   * True only when the runtime provides a verified bit-exact lossless encoder
   * (e.g. Android API 30+ `WEBP_LOSSLESS` or native `cwebp -lossless`).
   * Browser Canvas `toBlob('image/webp', 1)` is lossy VP8 and MUST pass false.
   */
  supportsTrueLossless?: boolean;
};

export type SessionImageCompressionInput = SessionImagePreDecodeInput & {
  width: number;
  height: number;
  hasAlpha?: boolean;
};

export type SessionImagePreDecodePlan =
  | { action: 'keep' }
  | { action: 'measure' }
  | { action: 'fallback-file'; reason: SessionImageFallbackReason }
  | { action: 'reject'; reason: 'invalid' };

export type SessionImageCompressionPlan =
  | { action: 'keep' }
  | {
      action: 'lossless-only';
      /** Strictly original pixel dimensions — screenshots/graphics are never downscaled. */
      width: number;
      height: number;
      maxBytes: number;
      originalValid: boolean;
      minSaving: number;
    }
  | {
      action: 'compress-photo';
      width: number;
      height: number;
      quality: number;
      minQuality: number;
      maxBytes: number;
      originalValid: boolean;
      minSaving: number;
    }
  | { action: 'fallback-file'; reason: SessionImageFallbackReason }
  | { action: 'reject'; reason: 'invalid' };

/**
 * Maximum file size accepted into a composer image draft before send-time
 * compression. Compressible allowlisted photos (e.g. `image/jpeg`) are allowed
 * up to 50 MiB so send-time compression can shrink them under the 5 MiB Base64
 * prompt ceiling (`SESSION_IMAGE_PROMPT_MAX_RAW_BYTES`, 3.75 MiB raw).
 * PNG/WebP/GIF stay gated at 5 MiB (`SESSION_IMAGE_MAX_SIZE_BYTES`) so
 * mislabeled JPEGs up to 5 MiB enter draft intake to be sniffed and compressed
 * at send time, while uncompressible screenshots/animations above 3.75 MiB raw
 * degrade cleanly to file attachments without loss.
 */
export function getSessionImageDraftMaxBytes(mimeType: string): number {
  const mime = normalizeImageMimeHint(mimeType) ?? '';
  if (sessionImageAllowedMimeSet.has(mime) && sessionImagePhotoMimeSet.has(mime)) {
    return SESSION_IMAGE_COMPRESS_MAX_INPUT_BYTES;
  }
  return SESSION_IMAGE_MAX_SIZE_BYTES;
}

/**
 * Decide whether and how a client should handle a session image before upload
 * or local handoff.
 *
 * Call without `width`/`height` first to short-circuit animated, > 50 MiB, or
 * non-lossless PNG/WebP inputs before decoding into memory; call with decoded
 * dimensions to obtain the final execution plan.
 *
 * Conservative invariants:
 * - Screenshots, long screenshots (`>= 3:1`), PNG, WebP, transparent images,
 *   and anything not reliably classified as an opaque photo are NEVER
 *   downscaled and NEVER lossy-compressed; only verified bit-exact lossless
 *   re-encoding at original pixel dimensions is allowed when supported.
 * - Animated images (GIF, animated WebP, APNG) are NEVER flattened.
 * - Oversized (> 5 MiB Base64 / 3.75 MiB raw, SESSION_IMAGE_PROMPT_MAX_RAW_BYTES)
 *   screenshots, transparent images, or animations explicitly fall back to file
 *   attachment (`fallback-file`) instead of silently dropping frames, alpha, or resolution.
 * - Ordinary opaque non-long photos (`jpeg`, mobile `heic`/`heif`, etc.) get
 *   moderate compression (`<= 2048px`, `q=0.82`) and keep the original when
 *   already valid and savings are below 15%.
 */
export function planSessionImageCompression(
  input: SessionImageCompressionInput
): SessionImageCompressionPlan;
export function planSessionImageCompression(
  input: SessionImagePreDecodeInput
): SessionImagePreDecodePlan;
export function planSessionImageCompression(
  input: SessionImagePreDecodeInput & { width?: number; height?: number; hasAlpha?: boolean }
): SessionImagePreDecodePlan | SessionImageCompressionPlan {
  if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) {
    return { action: 'reject', reason: 'invalid' };
  }

  const mime = normalizeImageMimeHint(input.mimeType) ?? '';
  const isAllowlisted = sessionImageAllowedMimeSet.has(mime);
  const originalValid = isAllowlisted && input.sizeBytes <= SESSION_IMAGE_PROMPT_MAX_RAW_BYTES;
  const isPhotoMime = sessionImagePhotoMimeSet.has(mime);

  if (input.animated === true || (mime === 'image/gif' && input.animated !== false)) {
    return originalValid
      ? { action: 'keep' }
      : {
          action: 'fallback-file',
          reason: isAllowlisted ? 'animated-too-large' : 'unsupported-type',
        };
  }

  if (input.sizeBytes > SESSION_IMAGE_COMPRESS_MAX_INPUT_BYTES) {
    return {
      action: 'fallback-file',
      reason: isPhotoMime ? 'original-exceeds-limit' : 'screenshot-too-large',
    };
  }

  if (!isPhotoMime && input.supportsTrueLossless !== true) {
    return originalValid
      ? { action: 'keep' }
      : {
          action: 'fallback-file',
          reason: isAllowlisted ? 'screenshot-too-large' : 'unsupported-type',
        };
  }

  // Pre-decode check: dimensions are required for photo scaling/long-aspect
  // classification or lossless-only validation.
  if (input.width === undefined || input.height === undefined) {
    if (!isPhotoMime && originalValid && input.sizeBytes <= SESSION_IMAGE_COMPRESS_SKIP_BYTES) {
      return { action: 'keep' };
    }
    return { action: 'measure' };
  }

  if (
    !Number.isFinite(input.width) ||
    input.width <= 0 ||
    !Number.isFinite(input.height) ||
    input.height <= 0
  ) {
    return { action: 'reject', reason: 'invalid' };
  }

  const longSide = Math.max(input.width, input.height);
  const shortSide = Math.max(1, Math.min(input.width, input.height));
  const isLong = longSide / shortSide >= SESSION_IMAGE_LONG_RATIO;
  const isPhotoCandidate = !isLong && input.hasAlpha !== true && isPhotoMime;

  // Conservative path: PNG, WebP, transparent, long screenshots, and any
  // non-photo format keep original pixel dimensions and never use lossy encoding.
  if (!isPhotoCandidate) {
    if (originalValid && input.sizeBytes <= SESSION_IMAGE_COMPRESS_SKIP_BYTES) {
      return { action: 'keep' };
    }
    if (input.supportsTrueLossless === true) {
      return {
        action: 'lossless-only',
        width: input.width,
        height: input.height,
        maxBytes: SESSION_IMAGE_PROMPT_MAX_RAW_BYTES,
        originalValid,
        minSaving: SESSION_IMAGE_MIN_SAVING,
      };
    }
    return originalValid
      ? { action: 'keep' }
      : {
          action: 'fallback-file',
          reason: isAllowlisted ? 'screenshot-too-large' : 'unsupported-type',
        };
  }

  // Ordinary opaque non-long photo path.
  const scale = Math.min(1, SESSION_IMAGE_PHOTO_MAX_SIDE / longSide);
  const width = Math.max(1, Math.round(input.width * scale));
  const height = Math.max(1, Math.round(input.height * scale));

  if (scale >= 1 && originalValid && input.sizeBytes <= SESSION_IMAGE_COMPRESS_SKIP_BYTES) {
    return { action: 'keep' };
  }

  return {
    action: 'compress-photo',
    width,
    height,
    quality: SESSION_IMAGE_PHOTO_QUALITY,
    minQuality: SESSION_IMAGE_QUALITY_MIN,
    maxBytes: SESSION_IMAGE_PROMPT_MAX_RAW_BYTES,
    originalValid,
    minSaving: SESSION_IMAGE_MIN_SAVING,
  };
}
