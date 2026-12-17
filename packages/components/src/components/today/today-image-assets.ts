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
  uploadTodayAsset,
  type TodayImageMime,
  type TodayImageRef,
} from '@lody/shared';
import { createTodayAssetHttpTransport } from '@lody/cloud-api/today-assets';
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
  /** Intrinsic size; `hasAlpha` only needs to be answered for PNG. */
  measure(blob: Blob): Promise<{ width: number; height: number; hasAlpha?: boolean }>;
  /** Re-encode at an exact size; resolves the blob the platform produced (its type may differ). */
  encode(
    blob: Blob,
    target: { width: number; height: number; mime: TodayImageMime; quality: number }
  ): Promise<Blob>;
};

export type PreparedTodayImage = {
  blob: Blob;
  mime: TodayImageMime;
  width: number;
  height: number;
};

const QUALITY_FLOOR = 0.6;
const QUALITY_STEP = 0.1;
const SCALE_STEP = 0.8;
const MIN_SIDE = 64;

/**
 * Apply `planTodayImageUpload`: small images go up as they are; large ones are
 * re-encoded (PNG kept when it has alpha and fits, else WebP, JPEG where WebP
 * encoding is unavailable), stepping quality then scale down until they fit.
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
  if (plan.action === 'upload') return { blob: file, mime, ...pick(measured) };

  let width = plan.width;
  let height = plan.height;
  if (mime === 'image/png' && measured.hasAlpha) {
    const png = await codec.encode(file, { width, height, mime: 'image/png', quality: 1 });
    if (png.type === 'image/png' && png.size <= plan.maxBytes)
      return { blob: png, mime: 'image/png', width, height };
  }
  let target: TodayImageMime = 'image/webp';
  let quality = plan.quality;
  for (;;) {
    let encoded = await codec.encode(file, { width, height, mime: target, quality });
    if (encoded.type !== target && target === 'image/webp') {
      target = 'image/jpeg';
      encoded = await codec.encode(file, { width, height, mime: target, quality });
    }
    const encodedMime = encoded.type as TodayImageMime;
    if (encoded.size <= plan.maxBytes || Math.min(width, height) * SCALE_STEP < MIN_SIDE) {
      if (encoded.size > TODAY_IMAGE_MAX_BYTES || !isTodayImageMime(encodedMime))
        throw new TodayAssetError('too-large');
      return { blob: encoded, mime: encodedMime, width, height };
    }
    if (quality - QUALITY_STEP >= QUALITY_FLOOR - 1e-9) {
      quality = Math.round((quality - QUALITY_STEP) * 100) / 100;
    } else {
      width = Math.max(1, Math.round(width * SCALE_STEP));
      height = Math.max(1, Math.round(height * SCALE_STEP));
    }
  }
}

const pick = (size: { width: number; height: number }) => ({
  width: size.width,
  height: size.height,
});

const browserTodayImageCodec: TodayImageCodec = {
  async measure(blob) {
    const bitmap = await createImageBitmap(blob);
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
    const bitmap = await createImageBitmap(blob, {
      resizeWidth: target.width,
      resizeHeight: target.height,
      resizeQuality: 'high',
    });
    try {
      const canvas = createCanvas(target.width, target.height);
      const context = canvas.getContext('2d') as CanvasRenderingContext2D | null;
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
  const assetId = createTodayAssetId();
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
    ref = {
      assetId,
      transport: 'local',
      machineId: env.localMachineId,
      mime: prepared.mime,
      bytes: bytes.byteLength,
      width: prepared.width,
      height: prepared.height,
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
    });
    ref = {
      assetId,
      transport: 'cloud',
      mime: prepared.mime,
      bytes: bytes.byteLength,
      width: prepared.width,
      height: prepared.height,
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
