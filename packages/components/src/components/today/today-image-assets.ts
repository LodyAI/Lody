/**
 * Today image assets on Web/desktop (contract §3 of
 * .agents/docs/today-rich-nodes.md): client-side compression, upload through
 * the shared client (cloud) or the desktop daemon store (local-only), and
 * `resolveTodayImage`, which turns a stored ref into a displayable URL through
 * the session image blob cache.
 */
import {
  createTodayAssetId,
  downloadTodayAsset,
  isTodayImageMime,
  planTodayImageUpload,
  TodayAssetError,
  TODAY_IMAGE_MAX_BYTES,
  TODAY_IMAGE_MIN_SAVING,
  uploadTodayAsset,
  type TodayImageMime,
  type TodayAssetId,
  type TodayImageRef,
} from '@lody/shared';
import { createTodayAssetHttpTransport } from '@lody/cloud-api/today-assets';
import { rgbaToThumbHash, thumbHashToDataURL } from 'thumbhash';
import { API_BASE_URL } from '@/lib';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { loadCachedImageUrl, peekCachedImageUrl, seedCachedImage } from '@/lib/session-image-cache';

/** Where this surface keeps Today images, captured from the workspace runtime. */
export type TodayImageEnvironment = {
  workspaceId: string;
  /** Local-only workspaces keep bytes in this machine's daemon store. */
  storage: 'cloud' | 'local';
  encrypted: boolean;
  localMachineId: string | null;
  token(): string | null;
  attachmentToken?: () => Promise<string>;
};

// ---------------------------------------------------------------------------
// Compression

export type TodayImageCodec = {
  /**
   * Intrinsic size after EXIF orientation; `hasAlpha` only needs to be answered
   * for PNG.
   */
  measure(blob: Blob): Promise<{ width: number; height: number; hasAlpha?: boolean }>;
  /**
   * Re-encode at an exact size with EXIF orientation applied and no metadata
   * kept; resolves the blob the platform produced (its type may differ: Safari
   * answers a WebP request with PNG). `quality` 1 asks for lossless.
   */
  encode(
    blob: Blob,
    target: { width: number; height: number; mime: TodayImageMime; quality: number }
  ): Promise<Blob>;
  /** RGBA pixels of the oriented image scaled to fit `maxSide` (for the ThumbHash). */
  pixels(
    blob: Blob,
    maxSide: number
  ): Promise<{ width: number; height: number; rgba: Uint8Array | Uint8ClampedArray }>;
};

export type PreparedTodayImage = {
  blob: Blob;
  mime: TodayImageMime;
  width: number;
  height: number;
  /** Standard base64 ThumbHash of the uploaded image; absent when it could not be computed. */
  thumbhash?: string;
};

/** Each further downscale after the lowest quality still does not fit (§3). */
const SCALE_STEP = 0.85;
/** Quality bisection rounds between `quality.min` and `quality.max`. */
const QUALITY_ROUNDS = 4;
/** Never scale a side below this while looking for a size that fits. */
const MIN_SIDE = 64;
/** ThumbHash input: the image scaled to at most this many pixels a side. */
const THUMBHASH_MAX_SIDE = 100;

/**
 * Apply `planTodayImageUpload` (contract §3): images within the targets go up
 * as they are; others are re-encoded at the plan size (orientation applied,
 * metadata dropped): lossless first for PNG/WebP sources, then lossy WebP —
 * JPEG when the platform's output type shows it cannot encode WebP — with
 * quality bisected in the plan's range, then 0.85 scale steps. The original is
 * kept when it is within the limits and the re-encode saves under 10 %.
 */
export async function prepareTodayImage(
  file: Blob,
  codec: TodayImageCodec = browserTodayImageCodec
): Promise<PreparedTodayImage> {
  const mime = file.type.trim().toLowerCase();
  if (!isTodayImageMime(mime)) throw new TodayAssetError('unsupported-type');
  const measured = await codec.measure(file);
  const plan = planTodayImageUpload({ mime, bytes: file.size, ...measured });
  if (plan.action === 'reject') throw new TodayAssetError(plan.reason);
  const original = { blob: file, mime, width: measured.width, height: measured.height };
  const result = plan.action === 'upload' ? original : await compress(file, mime, plan, codec);
  const keepOriginal =
    result !== original &&
    file.size <= TODAY_IMAGE_MAX_BYTES &&
    plan.action === 'compress' &&
    plan.width === measured.width &&
    plan.height === measured.height &&
    result.blob.size > file.size * (1 - TODAY_IMAGE_MIN_SAVING);
  const chosen = keepOriginal ? original : result;
  if (chosen.blob.size > TODAY_IMAGE_MAX_BYTES) throw new TodayAssetError('too-large');
  const thumbhash = await todayImageThumbHash(chosen.blob, codec).catch(() => undefined);
  return thumbhash ? { ...chosen, thumbhash } : chosen;
}

type CompressPlan = Extract<ReturnType<typeof planTodayImageUpload>, { action: 'compress' }>;

async function compress(
  file: Blob,
  mime: TodayImageMime,
  plan: CompressPlan,
  codec: TodayImageCodec
): Promise<PreparedTodayImage> {
  let width = plan.width;
  let height = plan.height;
  const sized = (blob: Blob) => ({ blob, mime: blob.type as TodayImageMime, width, height });

  if (plan.losslessFirst) {
    const lossless: TodayImageMime = mime === 'image/png' ? 'image/png' : 'image/webp';
    const encoded = await codec.encode(file, { width, height, mime: lossless, quality: 1 });
    if (encoded.type === lossless && encoded.size <= plan.maxBytes) return sized(encoded);
  }

  let target: TodayImageMime = 'image/webp';
  const encode = async (quality: number) => {
    let encoded = await codec.encode(file, { width, height, mime: target, quality });
    if (encoded.type !== target && target === 'image/webp') {
      target = 'image/jpeg';
      encoded = await codec.encode(file, { width, height, mime: target, quality });
    }
    return encoded;
  };
  for (;;) {
    const best = await encode(plan.quality.max);
    if (best.size <= plan.maxBytes) return sized(best);
    const worst = await encode(plan.quality.min);
    if (worst.size <= plan.maxBytes) {
      // The highest quality in range that still fits.
      let fits = worst;
      let low = plan.quality.min;
      let high = plan.quality.max;
      for (let round = 0; round < QUALITY_ROUNDS; round += 1) {
        const quality = Math.round(((low + high) / 2) * 1000) / 1000;
        const encoded = await encode(quality);
        if (encoded.size <= plan.maxBytes) {
          fits = encoded;
          low = quality;
        } else {
          high = quality;
        }
      }
      return sized(fits);
    }
    const nextWidth = Math.floor(width * SCALE_STEP);
    const nextHeight = Math.floor(height * SCALE_STEP);
    if (Math.min(nextWidth, nextHeight) < MIN_SIDE) return sized(worst);
    width = nextWidth;
    height = nextHeight;
  }
}

/** The ThumbHash of an image (scaled to ≤ 100 px a side), as standard base64. */
export async function todayImageThumbHash(
  blob: Blob,
  codec: TodayImageCodec = browserTodayImageCodec
): Promise<string> {
  const { width, height, rgba } = await codec.pixels(blob, THUMBHASH_MAX_SIDE);
  const hash = rgbaToThumbHash(width, height, rgba);
  let binary = '';
  for (const byte of hash) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** A data URL drawing a stored ThumbHash; null when it does not decode. */
export function todayThumbHashDataUrl(thumbhash: string | undefined): string | null {
  if (!thumbhash) return null;
  try {
    const binary = atob(thumbhash);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return thumbHashToDataURL(bytes);
  } catch {
    return null;
  }
}

const orientation = { imageOrientation: 'from-image' } as const;

const browserTodayImageCodec: TodayImageCodec = {
  async measure(blob) {
    const bitmap = await createImageBitmap(blob, orientation);
    try {
      const size = { width: bitmap.width, height: bitmap.height };
      if (blob.type !== 'image/png') return size;
      // Sample alpha on a small copy: any translucent pixel keeps PNG.
      const scale = Math.min(1, 256 / Math.max(size.width, size.height));
      const w = Math.max(1, Math.round(size.width * scale));
      const h = Math.max(1, Math.round(size.height * scale));
      const context = createCanvas(w, h).getContext('2d') as CanvasRenderingContext2D | null;
      if (!context) return size;
      context.drawImage(bitmap, 0, 0, w, h);
      const data = context.getImageData(0, 0, w, h).data;
      for (let index = 3; index < data.length; index += 4) {
        if (data[index]! < 255) return { ...size, hasAlpha: true };
      }
      return { ...size, hasAlpha: false };
    } finally {
      bitmap.close();
    }
  },
  async encode(blob, target) {
    // Drawing the decoded bitmap onto a fresh canvas drops EXIF/GPS and writes sRGB.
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
      if (target.mime === 'image/jpeg') {
        context.fillStyle = '#fff';
        context.fillRect(0, 0, target.width, target.height);
      }
      context.drawImage(bitmap, 0, 0);
      if ('convertToBlob' in canvas)
        return await canvas.convertToBlob({ type: target.mime, quality: target.quality });
      return await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(
          (result) => (result ? resolve(result) : reject(new Error('Image encoding failed'))),
          target.mime,
          target.quality
        )
      );
    } finally {
      bitmap.close();
    }
  },
  async pixels(blob, maxSide) {
    const probe = await createImageBitmap(blob, orientation);
    const scale = Math.min(1, maxSide / Math.max(probe.width, probe.height));
    const width = Math.max(1, Math.round(probe.width * scale));
    const height = Math.max(1, Math.round(probe.height * scale));
    try {
      const context = createCanvas(width, height).getContext(
        '2d'
      ) as CanvasRenderingContext2D | null;
      if (!context) throw new Error('Image decoding unavailable');
      context.drawImage(probe, 0, 0, width, height);
      return { width, height, rgba: context.getImageData(0, 0, width, height).data };
    } finally {
      probe.close();
    }
  },
};

function createCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

// ---------------------------------------------------------------------------
// Transfer

function cloudTransport(env: TodayImageEnvironment) {
  return createTodayAssetHttpTransport({
    apiBaseUrl: API_BASE_URL,
    token: async (kind) => {
      if (kind === 'encrypted') {
        if (!env.attachmentToken) throw new Error('e2ee_attachment_unavailable');
        return env.attachmentToken();
      }
      const token = env.token();
      if (!token) throw new Error('Image transfer requires authentication');
      return token;
    },
  });
}

const cacheKey = (workspaceId: string, image: Pick<TodayImageRef, 'assetId'>) =>
  JSON.stringify(['today-asset', workspaceId, image.assetId]);

/** Upload a picked image and return the ref to store on a node. Nothing is inlined. */
export async function uploadTodayImage(
  env: TodayImageEnvironment,
  file: Blob,
  options: { signal?: AbortSignal; codec?: TodayImageCodec } = {}
): Promise<TodayImageRef> {
  const prepared = await prepareTodayImage(file, options.codec);
  return storeTodayImage(env, prepared, { assetId: createTodayAssetId(), signal: options.signal });
}

export type TodayImageStoreOptions = {
  /** Chosen by the caller, so a retry stores under the same id (the routes are idempotent per id). */
  assetId: TodayAssetId;
  signal?: AbortSignal;
  /** The fraction of the bytes stored, 0–1: request bytes, encrypted chunks, or at once locally. */
  onProgress?: (fraction: number) => void;
};

/** Store a prepared image's bytes and return the ref to write on a node. */
export async function storeTodayImage(
  env: TodayImageEnvironment,
  prepared: PreparedTodayImage,
  options: TodayImageStoreOptions
): Promise<TodayImageRef> {
  const { assetId, onProgress } = options;
  const bytes = new Uint8Array(await prepared.blob.arrayBuffer());
  let ref: TodayImageRef;
  if (env.storage === 'local') {
    const ipc = getIpcServices();
    if (!ipc || !env.localMachineId) throw new TodayAssetError('unavailable');
    const stored = await ipc.localProjects.storeTodayAsset({
      workspaceId: env.workspaceId,
      machineId: env.localMachineId,
      assetId,
      mime: prepared.mime,
      bytes: bytes.buffer,
    });
    if (!stored.ok) throw new TodayAssetError('unavailable', stored.error);
    onProgress?.(1);
    ref = {
      assetId,
      transport: 'local',
      machineId: env.localMachineId,
      mime: prepared.mime,
      bytes: bytes.byteLength,
      width: prepared.width,
      height: prepared.height,
      ...(prepared.thumbhash ? { thumbhash: prepared.thumbhash } : {}),
    };
  } else {
    const { encryption } = await uploadTodayAsset({
      transport: cloudTransport(env),
      workspaceId: env.workspaceId,
      assetId,
      mime: prepared.mime,
      bytes,
      encrypted: env.encrypted,
      signal: options.signal,
      ...(onProgress
        ? { onProgress: (sent: number, total: number) => onProgress(sent / total) }
        : {}),
    });
    ref = {
      assetId,
      transport: 'cloud',
      mime: prepared.mime,
      bytes: bytes.byteLength,
      width: prepared.width,
      height: prepared.height,
      ...(prepared.thumbhash ? { thumbhash: prepared.thumbhash } : {}),
      ...(encryption ? { encryption } : {}),
    };
  }
  seedTodayImage(env.workspaceId, ref, prepared.blob);
  return ref;
}

/** Make an image's bytes displayable without a download (just uploaded, or a story). */
export function seedTodayImage(
  workspaceId: string,
  image: Pick<TodayImageRef, 'assetId'>,
  blob: Blob
): void {
  seedCachedImage(cacheKey(workspaceId, image), blob);
}

/** A local image held by another machine cannot be read here. */
export function isTodayImageElsewhere(env: TodayImageEnvironment, image: TodayImageRef): boolean {
  return image.transport === 'local' && image.machineId !== env.localMachineId;
}

export function peekTodayImage(env: TodayImageEnvironment, image: TodayImageRef): string | null {
  return peekCachedImageUrl(cacheKey(env.workspaceId, image));
}

/** The displayable URL of a stored image (blob URL from the shared image cache). */
export function resolveTodayImage(
  env: TodayImageEnvironment,
  image: TodayImageRef
): Promise<string> {
  return loadCachedImageUrl(cacheKey(env.workspaceId, image), async () => {
    if (image.transport === 'local') {
      const ipc = getIpcServices();
      if (!ipc || !image.machineId || isTodayImageElsewhere(env, image))
        throw new TodayAssetError('unavailable');
      const path = await ipc.localProjects.resolveTodayAsset({
        workspaceId: env.workspaceId,
        machineId: image.machineId,
        assetId: image.assetId,
      });
      const preview = await ipc.machineRpc.previewFile({
        machineId: image.machineId,
        path,
        workspaceRoot: null,
      });
      if (preview?.status !== 'resource' || preview.kind !== 'binary')
        throw new TodayAssetError('unavailable');
      const response = await fetch(preview.url);
      if (!response.ok) throw new TodayAssetError('unavailable');
      return new Blob([await response.arrayBuffer()], { type: image.mime });
    }
    const bytes = await downloadTodayAsset({
      transport: cloudTransport(env),
      workspaceId: env.workspaceId,
      image,
    });
    return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: image.mime });
  });
}

const TODAY_IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/**
 * A download's file name: the alt text (or the asset id) made safe for every
 * file system, plus the extension of the stored type.
 */
export function todayImageFileName(image: Pick<TodayImageRef, 'alt' | 'assetId' | 'mime'>): string {
  const base =
    (image.alt ?? '')
      // Path separators, reserved characters and control characters never reach a file name.
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      // No hidden or relative-looking names: leading dots and spaces go.
      .replace(/^[.\s]+/, '')
      .slice(0, 80)
      .trim() || image.assetId;
  const extension = TODAY_IMAGE_EXTENSIONS[image.mime.toLowerCase()];
  if (!extension) return base;
  // An alt that already names its file ("chart.png") is not doubled.
  return base.toLowerCase().endsWith(`.${extension}`) ? base : `${base}.${extension}`;
}

/** The system file picker for images; resolves the chosen files (none on cancel). */
export function pickTodayImageFiles(ownerDocument: Document = document): Promise<File[]> {
  return new Promise((resolve) => {
    const input = ownerDocument.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/webp,image/gif';
    input.multiple = true;
    input.addEventListener('change', () => resolve(Array.from(input.files ?? [])), { once: true });
    input.addEventListener('cancel', () => resolve([]), { once: true });
    input.click();
  });
}
