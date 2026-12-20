import type { TodayImageRef } from '@lody/shared';

/**
 * Copied images as bytes for other apps' clipboards
 * (.agents/docs/today-rich-nodes.md §5): each is scaled to a 2048 px long
 * edge and written as JPEG (q0.85), or PNG when it has transparency, then kept
 * as a data URL by asset id so a copy finds it ready.
 */

export const TODAY_COPY_MAX_SIDE = 2048;
export const TODAY_COPY_JPEG_QUALITY = 0.85;
/** At most this many images, and this many bytes of them, go into one copy. */
export const TODAY_COPY_MAX_IMAGES = 20;
export const TODAY_COPY_MAX_BYTES = 20 * 1024 * 1024;

export type TodayCopyImageData = { dataUrl: string; bytes: number };

export type TodayCopyCodec = {
  /** The image fit within `maxSide`, as JPEG, or PNG when it has transparency (or `png`). */
  encode(blob: Blob, options: { maxSide: number; png: boolean }): Promise<Blob>;
};

export type TodayCopyImages = {
  /** The prepared image, when it is ready. */
  peek(assetId: string): TodayCopyImageData | null;
  /** Prepare one image; a failure is not remembered, so a later copy tries again. */
  prepare(image: TodayImageRef): Promise<TodayCopyImageData>;
  /** The image as PNG, for clipboards that only take a picture. */
  png(image: TodayImageRef): Promise<Blob>;
};

/** Prepared images kept per surface, oldest dropped first. */
const KEEP = 48;

export function createTodayCopyImages(
  load: (image: TodayImageRef) => Promise<Blob>,
  codec: TodayCopyCodec = canvasCopyCodec
): TodayCopyImages {
  const ready = new Map<string, TodayCopyImageData>();
  const inflight = new Map<string, Promise<TodayCopyImageData>>();
  const remember = (assetId: string, data: TodayCopyImageData) => {
    ready.delete(assetId);
    ready.set(assetId, data);
    while (ready.size > KEEP) ready.delete(ready.keys().next().value!);
  };
  return {
    peek: (assetId) => ready.get(assetId) ?? null,
    prepare(image) {
      const done = ready.get(image.assetId);
      if (done) return Promise.resolve(done);
      const running = inflight.get(image.assetId);
      if (running) return running;
      const next = (async () => {
        const encoded = await codec.encode(await load(image), {
          maxSide: TODAY_COPY_MAX_SIDE,
          png: false,
        });
        const data = { dataUrl: await blobDataUrl(encoded), bytes: encoded.size };
        remember(image.assetId, data);
        return data;
      })().finally(() => inflight.delete(image.assetId));
      inflight.set(image.assetId, next);
      return next;
    },
    async png(image) {
      return codec.encode(await load(image), { maxSide: TODAY_COPY_MAX_SIDE, png: true });
    },
  };
}

export async function blobDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
}

/** Whether any pixel is not fully opaque. */
function hasTransparency(rgba: Uint8ClampedArray): boolean {
  for (let index = 3; index < rgba.length; index += 4) if (rgba[index]! < 255) return true;
  return false;
}

/** The browser codec: decode, scale on a canvas, re-encode. */
export const canvasCopyCodec: TodayCopyCodec = {
  async encode(blob, { maxSide, png }) {
    const bitmap = await createImageBitmap(blob);
    try {
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext('2d');
      if (!context) throw new Error('No 2D canvas');
      context.drawImage(bitmap, 0, 0, width, height);
      // Only formats that can be transparent are scanned.
      const alpha =
        !png &&
        blob.type !== 'image/jpeg' &&
        hasTransparency(context.getImageData(0, 0, width, height).data);
      return png || alpha
        ? await canvas.convertToBlob({ type: 'image/png' })
        : await canvas.convertToBlob({ type: 'image/jpeg', quality: TODAY_COPY_JPEG_QUALITY });
    } finally {
      bitmap.close();
    }
  },
};
