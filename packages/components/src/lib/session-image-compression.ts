import {
  planSessionImageCompression,
  SESSION_IMAGE_ALLOWED_MIME_TYPES,
  SESSION_IMAGE_MAX_SIZE_BYTES,
  type SessionImageCompressionPlan,
  type SessionImageFallbackReason,
} from '@lody/shared';

type AllowedMime = (typeof SESSION_IMAGE_ALLOWED_MIME_TYPES)[number];

export type SessionImageCodec = {
  /** Intrinsic pixel dimensions after applying EXIF orientation; `hasAlpha` checked for non-JPEG formats. */
  measure(blob: Blob): Promise<{ width: number; height: number; hasAlpha?: boolean }>;
  /**
   * Optional true bit-exact lossless encoder at original pixel dimensions
   * (e.g. VP8L lossless WebP). Absent on browser Canvas 2D because
   * `canvas.toBlob('image/webp', 1)` produces lossy VP8 rather than lossless.
   */
  encodeLossless?: (blob: Blob) => Promise<Blob | null>;
  /**
   * Lossy re-encode for ordinary opaque photos with EXIF orientation applied,
   * sRGB color space, and metadata stripped. Callers verify `blob.type` because
   * Safari silently answers an `image/webp` request with `image/png`.
   */
  encodeLossy(
    blob: Blob,
    target: {
      width: number;
      height: number;
      mimeType: 'image/webp' | 'image/jpeg';
      quality: number;
    }
  ): Promise<Blob>;
};

export type CompressedSessionImageResult =
  | { kind: 'kept'; file: File; width?: number; height?: number }
  | { kind: 'compressed'; file: File; width: number; height: number }
  | { kind: 'fallback-file'; file: File; reason: SessionImageFallbackReason };

const SCALE_STEP = 0.85;
const MIN_SIDE = 64;
const ANIMATION_SNIFF_BYTES = 64 * 1024;
const ALPHA_SAMPLE_MAX_SIDE = 256;

const allowedMimeSet: ReadonlySet<string> = new Set(SESSION_IMAGE_ALLOWED_MIME_TYPES);

/** First entry is the canonical extension; remaining entries are accepted aliases. */
const EXTENSIONS_BY_MIME: Record<AllowedMime, readonly [string, ...string[]]> = {
  'image/webp': ['webp'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/gif': ['gif'],
};

const isAllowedMime = (mime: string): mime is AllowedMime => allowedMimeSet.has(mime);

const renameImageFileForMime = (fileName: string, mimeType: string): string => {
  const normalizedMime = mimeType.trim().toLowerCase();
  if (!isAllowedMime(normalizedMime)) return fileName;
  const extensions = EXTENSIONS_BY_MIME[normalizedMime];
  const targetExt = extensions[0];

  const trimmed = fileName.trim();
  if (!trimmed) return `image.${targetExt}`;

  const dotIndex = trimmed.lastIndexOf('.');
  if (dotIndex > 0 && dotIndex < trimmed.length - 1) {
    const currentExt = trimmed.slice(dotIndex + 1).toLowerCase();
    if (extensions.includes(currentExt)) return trimmed;
    return `${trimmed.slice(0, dotIndex)}.${targetExt}`;
  }
  return `${trimmed}.${targetExt}`;
};

const matchesAscii = (bytes: Uint8Array, offset: number, ascii: string): boolean => {
  if (offset < 0 || offset + ascii.length > bytes.length) return false;
  for (let i = 0; i < ascii.length; i += 1) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
};

const readUint32BE = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset]! << 24) |
    (bytes[offset + 1]! << 16) |
    (bytes[offset + 2]! << 8) |
    bytes[offset + 3]!) >>>
  0;

const readUint32LE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)) >>>
  0;

/**
 * Sniff container headers for multi-frame animation (GIF, animated WebP, APNG)
 * so animated images are never flattened to a single frame.
 */
const isAnimatedImageBytes = (bytes: Uint8Array, mimeType: string): boolean => {
  const mime = mimeType.trim().toLowerCase();
  if (mime === 'image/gif') return true;

  if (bytes.length >= 12 && matchesAscii(bytes, 0, 'RIFF') && matchesAscii(bytes, 8, 'WEBP')) {
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const chunkSize = readUint32LE(bytes, offset + 4);
      if (matchesAscii(bytes, offset, 'VP8X') && offset + 9 <= bytes.length) {
        if ((bytes[offset + 8]! & 0x02) !== 0) return true;
      } else if (matchesAscii(bytes, offset, 'ANIM')) {
        return true;
      }
      const step = 8 + chunkSize + (chunkSize & 1);
      if (step <= 8) break;
      offset += step;
    }
    return false;
  }

  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    let offset = 8;
    while (offset + 8 <= bytes.length) {
      const chunkLength = readUint32BE(bytes, offset);
      if (matchesAscii(bytes, offset + 4, 'acTL')) return true;
      if (matchesAscii(bytes, offset + 4, 'IDAT')) return false;
      const step = 12 + chunkLength;
      if (step < 12) break;
      offset += step;
    }
  }

  return false;
};

const createCanvas = (width: number, height: number): OffscreenCanvas | HTMLCanvasElement => {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
};

const orientation = { imageOrientation: 'from-image' } as const;

const browserSessionImageCodec: SessionImageCodec = {
  // Deliberately omits `encodeLossless`: browser Canvas `toBlob('image/webp', 1)`
  // runs lossy VP8 encoding rather than bit-exact VP8L lossless compression.
  async measure(blob) {
    if (typeof createImageBitmap !== 'function') {
      throw new Error('Image decoding unavailable');
    }
    const bitmap = await createImageBitmap(blob, orientation);
    try {
      const size = { width: bitmap.width, height: bitmap.height };
      if (blob.type.trim().toLowerCase() === 'image/jpeg') {
        return { ...size, hasAlpha: false };
      }
      const scale = Math.min(1, ALPHA_SAMPLE_MAX_SIDE / Math.max(size.width, size.height));
      const sampleWidth = Math.max(1, Math.round(size.width * scale));
      const sampleHeight = Math.max(1, Math.round(size.height * scale));
      const context = createCanvas(sampleWidth, sampleHeight).getContext(
        '2d'
      ) as CanvasRenderingContext2D | null;
      if (!context) return size;
      context.drawImage(bitmap, 0, 0, sampleWidth, sampleHeight);
      const data = context.getImageData(0, 0, sampleWidth, sampleHeight).data;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i]! < 255) return { ...size, hasAlpha: true };
      }
      return { ...size, hasAlpha: false };
    } finally {
      bitmap.close();
    }
  },

  async encodeLossy(blob, target) {
    if (typeof createImageBitmap !== 'function') {
      throw new Error('Image encoding unavailable');
    }
    const bitmap = await createImageBitmap(blob, {
      ...orientation,
      resizeWidth: target.width,
      resizeHeight: target.height,
      resizeQuality: 'high',
    });
    try {
      const canvas = createCanvas(target.width, target.height);
      const context = canvas.getContext('2d', {
        colorSpace: 'srgb',
      }) as CanvasRenderingContext2D | null;
      if (!context) throw new Error('Image encoding unavailable');
      if (target.mimeType === 'image/jpeg') {
        context.fillStyle = '#fff';
        context.fillRect(0, 0, target.width, target.height);
      }
      context.drawImage(bitmap, 0, 0);
      if ('convertToBlob' in canvas) {
        return await canvas.convertToBlob({ type: target.mimeType, quality: target.quality });
      }
      return await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(
          (result) => (result ? resolve(result) : reject(new Error('Image encoding failed'))),
          target.mimeType,
          target.quality
        )
      );
    } finally {
      bitmap.close();
    }
  },
};

const isWithinSizeLimit = (blob: Blob | null | undefined, maxBytes: number): blob is Blob =>
  Boolean(
    blob && blob.size > 0 && blob.size <= maxBytes && isAllowedMime(blob.type.trim().toLowerCase())
  );

const meetsCompressionTarget = (
  blob: Blob,
  originalBytes: number,
  plan: { originalValid: boolean; minSaving: number }
): boolean => !plan.originalValid || blob.size <= originalBytes * (1 - plan.minSaving);

const buildCompressedFile = (source: File, blob: Blob): File => {
  const mimeType = blob.type.trim().toLowerCase();
  return new File([blob], renameImageFileForMime(source.name, mimeType), {
    type: mimeType,
    lastModified: source.lastModified,
  });
};

/**
 * Lossless-only executor: takes ONLY `encodeLossless` (no access to `encodeLossy`)
 * so screenshots, transparent assets, and long graphics can never be lossy-encoded.
 */
async function executeLosslessPlan(
  file: File,
  plan: Extract<SessionImageCompressionPlan, { action: 'lossless-only' }>,
  encodeLossless: NonNullable<SessionImageCodec['encodeLossless']>,
  signal?: AbortSignal
): Promise<CompressedSessionImageResult> {
  try {
    const encoded = await encodeLossless(file);
    signal?.throwIfAborted();
    if (
      isWithinSizeLimit(encoded, plan.maxBytes) &&
      meetsCompressionTarget(encoded, file.size, plan)
    ) {
      return {
        kind: 'compressed',
        file: buildCompressedFile(file, encoded),
        width: plan.width,
        height: plan.height,
      };
    }
  } catch {
    signal?.throwIfAborted();
  }
  return plan.originalValid
    ? { kind: 'kept', file, width: plan.width, height: plan.height }
    : { kind: 'fallback-file', file, reason: 'screenshot-too-large' };
}

/**
 * Ordinary opaque non-long photo executor: tries `[plan.quality, 0.72, plan.minQuality]`
 * at the target size, then monotonically scales down by `0.85x` at `plan.minQuality`
 * only if the encoded photo still exceeds 5 MiB.
 */
async function executePhotoCompressionPlan(
  file: File,
  plan: Extract<SessionImageCompressionPlan, { action: 'compress-photo' }>,
  encodeLossy: SessionImageCodec['encodeLossy'],
  measured: { width: number; height: number },
  signal?: AbortSignal
): Promise<CompressedSessionImageResult> {
  let targetMime: 'image/webp' | 'image/jpeg' = 'image/webp';

  const tryEncode = async (width: number, height: number, quality: number): Promise<Blob> => {
    let encoded = await encodeLossy(file, { width, height, mimeType: targetMime, quality });
    signal?.throwIfAborted();
    if (targetMime === 'image/webp' && encoded.type.trim().toLowerCase() !== 'image/webp') {
      targetMime = 'image/jpeg';
      encoded = await encodeLossy(file, { width, height, mimeType: targetMime, quality });
      signal?.throwIfAborted();
    }
    return encoded;
  };

  const accept = (
    blob: Blob,
    width: number,
    height: number
  ): CompressedSessionImageResult | null => {
    if (!isWithinSizeLimit(blob, plan.maxBytes)) return null;
    if (!meetsCompressionTarget(blob, file.size, plan)) {
      return { kind: 'kept', file, width: measured.width, height: measured.height };
    }
    return { kind: 'compressed', file: buildCompressedFile(file, blob), width, height };
  };

  try {
    // Phase 1: quality ladder at target dimensions (never repeats higher quality after scaling).
    const initialQualities = [plan.quality, 0.72, plan.minQuality].filter(
      (q, index, arr) => q <= plan.quality && q >= plan.minQuality && arr.indexOf(q) === index
    );
    for (const quality of initialQualities) {
      const result = accept(
        await tryEncode(plan.width, plan.height, quality),
        plan.width,
        plan.height
      );
      if (result) return result;
    }

    // Phase 2: monotonic downscale at minimum quality until within 5 MiB.
    let width = plan.width;
    let height = plan.height;
    for (;;) {
      const nextWidth = Math.floor(width * SCALE_STEP);
      const nextHeight = Math.floor(height * SCALE_STEP);
      if (Math.min(nextWidth, nextHeight) < MIN_SIDE) break;
      width = nextWidth;
      height = nextHeight;
      const result = accept(await tryEncode(width, height, plan.minQuality), width, height);
      if (result) return result;
    }
  } catch {
    signal?.throwIfAborted();
  }

  return plan.originalValid
    ? { kind: 'kept', file, width: measured.width, height: measured.height }
    : { kind: 'fallback-file', file, reason: 'original-exceeds-limit' };
}

/**
 * Read up to `ANIMATION_SNIFF_BYTES` from the start of a file, falling back to
 * `FileReader` in environments (such as older WebViews or jsdom) without
 * `Blob.prototype.arrayBuffer`.
 */
async function readImageHeaderBytes(file: File): Promise<Uint8Array> {
  const slice = file.slice(0, Math.min(file.size, ANIMATION_SNIFF_BYTES));
  if (typeof slice.arrayBuffer === 'function') {
    return new Uint8Array(await slice.arrayBuffer());
  }
  if (typeof FileReader !== 'undefined') {
    return await new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () =>
        resolve(
          new Uint8Array(reader.result instanceof ArrayBuffer ? reader.result : new ArrayBuffer(0))
        );
      reader.onerror = () => reject(reader.error ?? new Error('Failed to read image header'));
      reader.readAsArrayBuffer(slice);
    });
  }
  return new Uint8Array(0);
}

/**
 * Prepare a chat image attachment before upload or local handoff following the
 * conservative `planSessionImageCompression` policy:
 * - PNG / WebP / transparent / long screenshots / animated images keep exact
 *   original pixel dimensions and never use lossy encoding; without a verified
 *   true lossless encoder (or when savings are < 15%), original bytes are kept.
 * - Oversized (> 5 MiB) screenshots or animations return `kind: 'fallback-file'`
 *   so the caller preserves them as intact file attachments instead of silently
 *   dropping frames, alpha, or resolution.
 * - Ordinary opaque non-long photos are moderately compressed (`<= 2048px`,
 *   `q=0.82`) and keep original bytes when savings are < 15%.
 */
export async function compressSessionImage(
  file: File,
  options: {
    signal?: AbortSignal;
    codec?: SessionImageCodec;
  } = {}
): Promise<CompressedSessionImageResult> {
  const { signal, codec = browserSessionImageCodec } = options;
  signal?.throwIfAborted();

  const mime = file.type.trim().toLowerCase();
  const supportsTrueLossless = typeof codec.encodeLossless === 'function';

  let animated = mime === 'image/gif';
  const canSkipAnimationSniff =
    animated ||
    file.size <= 0 ||
    (!supportsTrueLossless &&
      (mime === 'image/png' || mime === 'image/webp') &&
      file.size <= SESSION_IMAGE_MAX_SIZE_BYTES);
  if (!canSkipAnimationSniff) {
    const headerBytes = await readImageHeaderBytes(file);
    signal?.throwIfAborted();
    animated = isAnimatedImageBytes(headerBytes, mime);
  }

  const prePlan = planSessionImageCompression({
    mimeType: mime,
    sizeBytes: file.size,
    animated,
    supportsTrueLossless,
  });

  if (prePlan.action === 'keep') return { kind: 'kept', file };
  if (prePlan.action === 'fallback-file') {
    return { kind: 'fallback-file', file, reason: prePlan.reason };
  }
  if (prePlan.action === 'reject') throw new Error('Image is empty or unreadable');

  let measured: { width: number; height: number; hasAlpha?: boolean };
  try {
    measured = await codec.measure(file);
  } catch {
    signal?.throwIfAborted();
    const isAllowlisted = isAllowedMime(mime);
    if (isAllowlisted && file.size <= SESSION_IMAGE_MAX_SIZE_BYTES) {
      return { kind: 'kept', file };
    }
    return {
      kind: 'fallback-file',
      file,
      reason: isAllowlisted ? 'screenshot-too-large' : 'unsupported-type',
    };
  }
  signal?.throwIfAborted();

  const plan = planSessionImageCompression({
    mimeType: mime,
    sizeBytes: file.size,
    width: measured.width,
    height: measured.height,
    hasAlpha: measured.hasAlpha,
    animated,
    supportsTrueLossless,
  });

  switch (plan.action) {
    case 'keep':
      return { kind: 'kept', file, width: measured.width, height: measured.height };
    case 'fallback-file':
      return { kind: 'fallback-file', file, reason: plan.reason };
    case 'reject':
      throw new Error('Image is empty or unreadable');
    case 'lossless-only':
      return executeLosslessPlan(file, plan, codec.encodeLossless!, signal);
    case 'compress-photo':
      return executePhotoCompressionPlan(file, plan, codec.encodeLossy, measured, signal);
  }
}
