import {
  inspectSessionImageBytes,
  parseAllowedSessionImageMimeType,
  planSessionImageCompression,
  renameSessionImageFileNameForMime,
  SESSION_IMAGE_PROMPT_MAX_RAW_BYTES,
  SESSION_IMAGE_SNIFF_MAX_BYTES,
  type AllowedSessionImageMimeType,
  type SessionImageCompressionPlan,
  type SessionImageFallbackReason,
} from '@lody/shared';
import { validateSessionImageFile } from './session-image-upload';

declare const canonicalSessionImageBrand: unique symbol;

/**
 * Branded image file whose header bytes, MIME type, canonical filename extension,
 * and upload size ceiling have been reconciled and validated before upload or
 * Electron local handoff. Note: branding does not protect against disk TOCTOU;
 * CLI/daemon boundaries still sniff bytes independently.
 */
export type CanonicalSessionImageFile = File & {
  readonly [canonicalSessionImageBrand]: true;
  readonly type: AllowedSessionImageMimeType;
};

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
  | { kind: 'kept'; file: CanonicalSessionImageFile; width?: number; height?: number }
  | { kind: 'compressed'; file: CanonicalSessionImageFile; width: number; height: number }
  | { kind: 'fallback-file'; file: File; reason: SessionImageFallbackReason };

const SCALE_STEP = 0.85;
const MIN_SIDE = 64;
const ALPHA_SAMPLE_MAX_SIDE = 256;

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
      if (parseAllowedSessionImageMimeType(blob.type) === 'image/jpeg') {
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
    blob && blob.size > 0 && blob.size <= maxBytes && parseAllowedSessionImageMimeType(blob.type)
  );

const meetsCompressionTarget = (
  blob: Blob,
  originalBytes: number,
  plan: { originalValid: boolean; minSaving: number }
): boolean => !plan.originalValid || blob.size <= originalBytes * (1 - plan.minSaving);

const canonicalizeFileForAllowedMime = (
  source: File,
  mimeType: AllowedSessionImageMimeType
): File => {
  const nextName = renameSessionImageFileNameForMime(source.name, mimeType);
  if (source.type === mimeType && nextName === source.name) {
    return source;
  }
  return new File([source], nextName, {
    type: mimeType,
    lastModified: source.lastModified,
  });
};

const buildCompressedFile = (source: File, blob: Blob): CanonicalSessionImageFile => {
  const mimeType = parseAllowedSessionImageMimeType(blob.type);
  if (!mimeType) {
    throw new Error(`Unsupported encoded image type: ${blob.type || 'unknown'}`);
  }
  const file = new File([blob], renameSessionImageFileNameForMime(source.name, mimeType), {
    type: mimeType,
    lastModified: source.lastModified,
  });
  return file as CanonicalSessionImageFile;
};

const brandOrFallback = (
  rawFile: File,
  workingFile: File,
  dimensions?: { width: number; height: number },
  kind: 'kept' | 'compressed' = 'kept'
): CompressedSessionImageResult => {
  if (validateSessionImageFile(workingFile)) {
    return { kind: 'fallback-file', file: rawFile, reason: 'unsupported-type' };
  }
  const branded = workingFile as CanonicalSessionImageFile;
  if (kind === 'compressed' && dimensions) {
    return { kind: 'compressed', file: branded, width: dimensions.width, height: dimensions.height };
  }
  return dimensions
    ? { kind: 'kept', file: branded, width: dimensions.width, height: dimensions.height }
    : { kind: 'kept', file: branded };
};

/**
 * Lossless-only executor: takes ONLY `encodeLossless` (no access to `encodeLossy`)
 * so screenshots, transparent assets, and long graphics can never be lossy-encoded.
 */
async function executeLosslessPlan(
  rawFile: File,
  workingFile: File,
  plan: Extract<SessionImageCompressionPlan, { action: 'lossless-only' }>,
  encodeLossless: NonNullable<SessionImageCodec['encodeLossless']>,
  signal?: AbortSignal
): Promise<CompressedSessionImageResult> {
  try {
    const encoded = await encodeLossless(workingFile);
    signal?.throwIfAborted();
    if (
      isWithinSizeLimit(encoded, plan.maxBytes) &&
      meetsCompressionTarget(encoded, workingFile.size, plan)
    ) {
      return brandOrFallback(
        rawFile,
        buildCompressedFile(workingFile, encoded),
        { width: plan.width, height: plan.height },
        'compressed'
      );
    }
  } catch {
    signal?.throwIfAborted();
  }
  return plan.originalValid
    ? brandOrFallback(rawFile, workingFile, { width: plan.width, height: plan.height })
    : { kind: 'fallback-file', file: rawFile, reason: 'screenshot-too-large' };
}

/**
 * Ordinary opaque non-long photo executor: tries `[plan.quality, 0.72, plan.minQuality]`
 * at the target size, then monotonically scales down by `0.85x` at `plan.minQuality`
 * only if the encoded photo still exceeds the prompt raw ceiling.
 */
async function executePhotoCompressionPlan(
  rawFile: File,
  workingFile: File,
  plan: Extract<SessionImageCompressionPlan, { action: 'compress-photo' }>,
  encodeLossy: SessionImageCodec['encodeLossy'],
  measured: { width: number; height: number },
  signal?: AbortSignal
): Promise<CompressedSessionImageResult> {
  let targetMime: 'image/webp' | 'image/jpeg' = 'image/webp';

  const tryEncode = async (width: number, height: number, quality: number): Promise<Blob> => {
    let encoded = await encodeLossy(workingFile, { width, height, mimeType: targetMime, quality });
    signal?.throwIfAborted();
    if (targetMime === 'image/webp' && encoded.type.trim().toLowerCase() !== 'image/webp') {
      targetMime = 'image/jpeg';
      encoded = await encodeLossy(workingFile, { width, height, mimeType: targetMime, quality });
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
    if (!meetsCompressionTarget(blob, workingFile.size, plan)) {
      return brandOrFallback(rawFile, workingFile, measured);
    }
    return brandOrFallback(rawFile, buildCompressedFile(workingFile, blob), { width, height }, 'compressed');
  };

  try {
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
    ? brandOrFallback(rawFile, workingFile, measured)
    : { kind: 'fallback-file', file: rawFile, reason: 'original-exceeds-limit' };
}

/**
 * Reads up to `SESSION_IMAGE_SNIFF_MAX_BYTES` from the start of a file, falling
 * back to `FileReader` in environments (such as older WebViews or jsdom) without
 * `Blob.prototype.arrayBuffer`.
 */
async function readImageHeaderBytes(file: File): Promise<Uint8Array> {
  const slice = file.slice(0, Math.min(file.size, SESSION_IMAGE_SNIFF_MAX_BYTES));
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
 * Reconciles and validates an image file without compression for direct callers
 * that bypass `compressSessionImage`, returning a branded `CanonicalSessionImageFile`.
 */
export async function prepareSessionImageFile(
  file: File,
  options: { signal?: AbortSignal } = {}
): Promise<CanonicalSessionImageFile> {
  options.signal?.throwIfAborted();
  const headerBytes = file.size > 0 ? await readImageHeaderBytes(file) : new Uint8Array(0);
  options.signal?.throwIfAborted();

  const inspection = inspectSessionImageBytes(headerBytes);
  if (inspection.kind === 'non-image') {
    throw new Error('Unsupported image content');
  }
  if (inspection.kind === 'unsupported-image') {
    throw new Error(`Unsupported image type: ${inspection.mimeType}`);
  }
  const declaredAllowedMime = parseAllowedSessionImageMimeType(file.type);
  const canonicalFile =
    inspection.kind === 'allowed'
      ? canonicalizeFileForAllowedMime(file, inspection.mimeType)
      : declaredAllowedMime && file.type !== declaredAllowedMime
        ? new File([file], file.name, {
            type: declaredAllowedMime,
            lastModified: file.lastModified,
          })
        : file;
  const validationError = validateSessionImageFile(canonicalFile);
  if (validationError) {
    throw new Error(validationError);
  }
  return canonicalFile as CanonicalSessionImageFile;
}

/**
 * Prepare a chat image attachment before upload or local handoff following the
 * conservative `planSessionImageCompression` policy:
 * - Reads leading bytes once (`SESSION_IMAGE_SNIFF_MAX_BYTES`) to detect disguised
 *   non-images, reconcile mismatched allowed rasters, and detect animation.
 * - PNG / WebP / transparent / long screenshots / animated images keep exact
 *   original pixel dimensions and never use lossy encoding.
 * - Oversized (> 5 MiB Base64 / 3.75 MiB raw) screenshots or animations return
 *   `kind: 'fallback-file'` with the original unbranded `File`.
 * - Ordinary opaque non-long photos are moderately compressed (`<= 2048px`, `q=0.82`).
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

  const supportsTrueLossless = typeof codec.encodeLossless === 'function';
  const headerBytes = file.size > 0 ? await readImageHeaderBytes(file) : new Uint8Array(0);
  signal?.throwIfAborted();

  const inspection = inspectSessionImageBytes(headerBytes);
  if (inspection.kind === 'non-image') {
    return { kind: 'fallback-file', file, reason: 'unsupported-type' };
  }

  const declaredAllowedMime = parseAllowedSessionImageMimeType(file.type);
  const effectiveMime =
    inspection.kind === 'allowed' || inspection.kind === 'unsupported-image'
      ? inspection.mimeType
      : (declaredAllowedMime ?? file.type.trim().toLowerCase());
  const allowedEffectiveMime =
    inspection.kind === 'allowed'
      ? inspection.mimeType
      : inspection.kind === 'unknown'
        ? declaredAllowedMime
        : null;
  const workingFile =
    inspection.kind === 'allowed'
      ? canonicalizeFileForAllowedMime(file, inspection.mimeType)
      : inspection.kind === 'unknown' && declaredAllowedMime && file.type !== declaredAllowedMime
        ? new File([file], file.name, {
            type: declaredAllowedMime,
            lastModified: file.lastModified,
          })
        : file;
  const animated =
    inspection.kind === 'allowed' ? inspection.animated : effectiveMime === 'image/gif';

  const prePlan = planSessionImageCompression({
    mimeType: effectiveMime,
    sizeBytes: workingFile.size,
    animated,
    supportsTrueLossless,
  });

  if (prePlan.action === 'keep') return brandOrFallback(file, workingFile);
  if (prePlan.action === 'fallback-file') {
    return { kind: 'fallback-file', file, reason: prePlan.reason };
  }
  if (prePlan.action === 'reject') throw new Error('Image is empty or unreadable');

  let measured: { width: number; height: number; hasAlpha?: boolean };
  try {
    measured = await codec.measure(workingFile);
  } catch {
    signal?.throwIfAborted();
    if (allowedEffectiveMime && workingFile.size <= SESSION_IMAGE_PROMPT_MAX_RAW_BYTES) {
      return brandOrFallback(file, workingFile);
    }
    return {
      kind: 'fallback-file',
      file,
      reason: allowedEffectiveMime ? 'screenshot-too-large' : 'unsupported-type',
    };
  }
  signal?.throwIfAborted();

  const plan = planSessionImageCompression({
    mimeType: effectiveMime,
    sizeBytes: workingFile.size,
    width: measured.width,
    height: measured.height,
    hasAlpha: measured.hasAlpha,
    animated,
    supportsTrueLossless,
  });

  switch (plan.action) {
    case 'keep':
      return brandOrFallback(file, workingFile, measured);
    case 'fallback-file':
      return { kind: 'fallback-file', file, reason: plan.reason };
    case 'reject':
      throw new Error('Image is empty or unreadable');
    case 'lossless-only':
      return executeLosslessPlan(file, workingFile, plan, codec.encodeLossless!, signal);
    case 'compress-photo':
      return executePhotoCompressionPlan(file, workingFile, plan, codec.encodeLossy, measured, signal);
  }
}
