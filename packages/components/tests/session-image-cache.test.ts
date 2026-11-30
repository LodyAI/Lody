// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionId, WorkspaceId } from '@lody/shared';
import {
  MAX_SHARE_SAFE_DATA_URL_BYTES,
  MAX_SHARE_SAFE_PREVIEW_EDGE,
  clearSessionImageCache,
  getSessionImageBlobUrl,
  getSessionImageDataUrl,
  peekSessionImageUrl,
  seedSessionImageCache,
} from '../src/lib/session-image-cache';

const identity = {
  workspaceId: 'preview-workspace' as WorkspaceId,
  sessionId: 'preview-session' as SessionId,
  imageId: 'preview-image',
};
const blobs = new Map<string, Blob>();
let nextUrl = 0;

beforeEach(() => {
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL(blob: Blob) {
        const url = `blob:cache-${++nextUrl}`;
        blobs.set(url, blob);
        return url;
      }
      static revokeObjectURL(url: string) {
        blobs.delete(url);
      }
    }
  );
  // A seeded upload must work with no network available.
  vi.stubGlobal('fetch', async () => {
    throw new Error('Network unavailable');
  });
});

afterEach(() => {
  clearSessionImageCache();
  blobs.clear();
  vi.unstubAllGlobals();
});

it('makes uploaded bytes synchronously available and reuses them for every thumbnail size', async () => {
  const source = new Blob(['synthetic image'], { type: 'image/png' });
  await seedSessionImageCache(identity, source);
  const url = peekSessionImageUrl(identity);
  expect(blobs.get(url!)).toBe(source);
  for (const thumbnailWidth of [96, 160, 320]) {
    expect(
      await getSessionImageBlobUrl({
        ...identity,
        token: 'token',
        variant: 'thumbnail',
        thumbnailWidth,
      })
    ).toBe(url);
  }
  expect(await getSessionImageBlobUrl({ ...identity, token: 'token' })).toBe(url);
});

it.each([
  { workspaceId: 'other-workspace' as WorkspaceId },
  { sessionId: 'other-session' as SessionId },
  { imageId: 'other-image' },
])('does not reuse uploaded bytes across a different identity: %j', async (change) => {
  await seedSessionImageCache(identity, new Blob(['private source']));
  const other = { ...identity, ...change };
  expect(peekSessionImageUrl(other)).toBeNull();
  await expect(getSessionImageBlobUrl({ ...other, token: 'token' })).rejects.toThrow(
    'Network unavailable'
  );
});

it('prepares the native iOS data URL before releasing the source', async () => {
  // jsdom's FileReader operates on its own Blob implementation.
  await seedSessionImageCache(identity, new window.Blob(['image'], { type: 'image/png' }), true);
  const url = peekSessionImageUrl(identity, true);
  expect(url).toBe('data:image/png;base64,aW1hZ2U=');
  expect(await getSessionImageDataUrl({ ...identity, token: 'token', variant: 'thumbnail' })).toBe(
    url
  );
});

it.each(['clear', 'cancel'] as const)(
  'releases a decoded preview that finishes after %s',
  async (action) => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    vi.stubGlobal(
      'Image',
      class {
        src = '';
        decode() {
          started.resolve();
          return finish.promise;
        }
      }
    );
    const controller = new AbortController();
    const seeding = seedSessionImageCache(identity, new Blob(['source']), false, controller.signal);
    await started.promise;
    if (action === 'clear') clearSessionImageCache();
    else controller.abort();
    finish.resolve();
    await seeding;
    expect(peekSessionImageUrl(identity)).toBeNull();
    expect(blobs.size).toBe(0);
  }
);

it.each(['clear', 'cancel'] as const)(
  'does not publish a late native preview after %s',
  async (action) => {
    const started = Promise.withResolvers<void>();
    let complete!: () => void;
    vi.stubGlobal(
      'FileReader',
      class {
        result = 'data:image/png;base64,aW1hZ2U=';
        onload?: () => void;
        readAsDataURL() {
          complete = () => this.onload?.();
          started.resolve();
        }
      }
    );
    const controller = new AbortController();
    const seeding = seedSessionImageCache(identity, new Blob(['source']), true, controller.signal);
    await started.promise;
    if (action === 'clear') clearSessionImageCache();
    else controller.abort();
    complete();
    await seeding;
    expect(peekSessionImageUrl(identity)).toBeNull();
    expect(blobs.size).toBe(0);
  }
);

const buildSyntheticPngBlob = (width: number, height: number, totalBytes: number): Blob => {
  const bytes = new Uint8Array(Math.max(24, totalBytes));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return new Blob([bytes], { type: 'image/png' });
};

const buildSyntheticJpegBlob = (width: number, height: number, totalBytes: number): Blob => {
  const bytes = new Uint8Array(Math.max(16, totalBytes));
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0xffd8, false);
  view.setUint16(2, 0xffc0, false);
  view.setUint16(4, 11, false);
  view.setUint8(6, 8);
  view.setUint16(7, height, false);
  view.setUint16(9, width, false);
  return new Blob([bytes], { type: 'image/jpeg' });
};

const buildEncryptedImageManifest = (imageId: string, sizeBytes: number) => ({
  v: 1 as const,
  key: 'a'.repeat(64),
  resourceId: 'b'.repeat(32),
  kind: 'image' as const,
  sizeBytes,
  fileName: `${imageId}.jpg`,
  mimeType: 'image/jpeg',
  parts: [imageId],
});

const stubBoundedCanvasRasterizer = (bitmapDimensions: { width: number; height: number }) => {
  const resizeCalls: Array<ImageBitmapOptions | undefined> = [];
  const drawnSizes: Array<{ width: number; height: number }> = [];
  const closedBitmaps: number[] = [];
  const canvasInstances: Array<{ width: number; height: number }> = [];
  const createBitmap = vi.fn(async (_source: Blob, options?: ImageBitmapOptions) => {
    resizeCalls.push(options);
    const id = resizeCalls.length;
    return {
      width: bitmapDimensions.width,
      height: bitmapDimensions.height,
      close: () => {
        closedBitmaps.push(id);
      },
    } as unknown as ImageBitmap;
  });
  vi.stubGlobal('createImageBitmap', createBitmap);

  const originalCreateElement = document.createElement.bind(document);
  const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((
    tagName: string,
    options?: ElementCreationOptions
  ) => {
    if (tagName.toLowerCase() === 'canvas') {
      const fakeCanvas = {
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage: (_image: unknown, _dx: number, _dy: number, dw: number, dh: number) => {
            drawnSizes.push({ width: dw, height: dh });
          },
        }),
        toDataURL: (mimeType = 'image/png') => `data:${mimeType};base64,Ym91bmRlZA==`,
      };
      canvasInstances.push(fakeCanvas);
      return fakeCanvas as unknown as HTMLCanvasElement;
    }
    return originalCreateElement(tagName, options);
  }) as typeof document.createElement);

  return {
    resizeCalls,
    drawnSizes,
    closedBitmaps,
    canvasInstances,
    restore: () => createElementSpy.mockRestore(),
  };
};

it('downscales oversized native iOS uploads to a bounded data URL while keeping the original blob for fullscreen', async () => {
  const rasterizer = stubBoundedCanvasRasterizer({ width: 768, height: 576 });
  const readAsDataUrlSpy = vi.spyOn(FileReader.prototype, 'readAsDataURL');
  const decodedSources: string[] = [];
  vi.stubGlobal(
    'Image',
    class {
      src = '';
      decode() {
        decodedSources.push(this.src);
        return Promise.resolve();
      }
    }
  );
  try {
    const largePhoto = buildSyntheticJpegBlob(4032, 3024, MAX_SHARE_SAFE_DATA_URL_BYTES + 1024);
    await seedSessionImageCache(identity, largePhoto, true);

    expect(readAsDataUrlSpy).not.toHaveBeenCalled();
    expect(rasterizer.resizeCalls).toEqual([
      { resizeWidth: MAX_SHARE_SAFE_PREVIEW_EDGE, resizeQuality: 'medium' },
    ]);
    expect(rasterizer.drawnSizes).toEqual([{ width: 768, height: 576 }]);
    expect(rasterizer.closedBitmaps).toEqual([1]);
    expect(rasterizer.canvasInstances[0]).toMatchObject({ width: 0, height: 0 });
    expect(decodedSources).toEqual(['data:image/jpeg;base64,Ym91bmRlZA==']);

    const inlineUrl = peekSessionImageUrl(identity, true);
    expect(inlineUrl).toBe('data:image/jpeg;base64,Ym91bmRlZA==');
    expect(
      await getSessionImageDataUrl({ ...identity, token: 'token', variant: 'thumbnail' })
    ).toBe(inlineUrl);
    const originalUrl = await getSessionImageBlobUrl({
      ...identity,
      token: 'token',
      variant: 'original',
    });
    expect(blobs.get(originalUrl)).toBe(largePhoto);
  } finally {
    readAsDataUrlSpy.mockRestore();
    rasterizer.restore();
  }
});

it('downscales compressed-small high-resolution PNGs on iOS to bound decoded pixel memory', async () => {
  const rasterizer = stubBoundedCanvasRasterizer({ width: 768, height: 432 });
  const readAsDataUrlSpy = vi.spyOn(FileReader.prototype, 'readAsDataURL');
  try {
    const highResSmallPng = buildSyntheticPngBlob(2560, 1440, 128 * 1024);
    await seedSessionImageCache(identity, highResSmallPng, true);

    expect(readAsDataUrlSpy).not.toHaveBeenCalled();
    expect(rasterizer.resizeCalls).toEqual([
      { resizeWidth: MAX_SHARE_SAFE_PREVIEW_EDGE, resizeQuality: 'medium' },
    ]);
    expect(peekSessionImageUrl(identity, true)).toBe('data:image/png;base64,Ym91bmRlZA==');
  } finally {
    readAsDataUrlSpy.mockRestore();
    rasterizer.restore();
  }
});

it('hands off seeded large encrypted images on iOS offline with a share-safe data URL and no relay fetch', async () => {
  const rasterizer = stubBoundedCanvasRasterizer({ width: 576, height: 768 });
  const encryptedIdentity = {
    ...identity,
    imageId: 'encrypted-image',
    encryption: buildEncryptedImageManifest(
      'encrypted-image',
      MAX_SHARE_SAFE_DATA_URL_BYTES + 2048
    ),
  };
  try {
    const largeEncryptedPhoto = buildSyntheticJpegBlob(
      3024,
      4032,
      MAX_SHARE_SAFE_DATA_URL_BYTES + 2048
    );
    await seedSessionImageCache(encryptedIdentity, largeEncryptedPhoto, true);

    expect(rasterizer.resizeCalls).toEqual([
      { resizeHeight: MAX_SHARE_SAFE_PREVIEW_EDGE, resizeQuality: 'medium' },
    ]);
    const inlineUrl = peekSessionImageUrl(encryptedIdentity, true);
    expect(inlineUrl).toBe('data:image/jpeg;base64,Ym91bmRlZA==');

    expect(
      await getSessionImageDataUrl({
        ...encryptedIdentity,
        token: '',
        variant: 'thumbnail',
      })
    ).toBe(inlineUrl);
    const fullscreenUrl = await getSessionImageBlobUrl({
      ...encryptedIdentity,
      token: '',
      variant: 'original',
    });
    expect(blobs.get(fullscreenUrl)).toBe(largeEncryptedPhoto);
  } finally {
    rasterizer.restore();
  }
});

it('downscales fetched oversized images in getSessionImageDataUrl to preserve iOS long-press data URLs', async () => {
  const rasterizer = stubBoundedCanvasRasterizer({ width: 768, height: 576 });
  const readAsDataUrlSpy = vi.spyOn(FileReader.prototype, 'readAsDataURL');
  const largeFetchedPhoto = buildSyntheticJpegBlob(4032, 3024, MAX_SHARE_SAFE_DATA_URL_BYTES + 1);
  vi.stubGlobal('fetch', async () => ({
    ok: true,
    status: 200,
    blob: async () => largeFetchedPhoto,
  }));
  try {
    const dataUrl = await getSessionImageDataUrl({
      ...identity,
      token: 'token',
      variant: 'original',
    });
    expect(readAsDataUrlSpy).not.toHaveBeenCalled();
    expect(dataUrl).toBe('data:image/jpeg;base64,Ym91bmRlZA==');
    const fullscreenUrl = await getSessionImageBlobUrl({
      ...identity,
      token: 'token',
      variant: 'original',
    });
    expect(blobs.get(fullscreenUrl)).toBe(largeFetchedPhoto);
  } finally {
    readAsDataUrlSpy.mockRestore();
    rasterizer.restore();
  }
});

it('never Base64-encodes or pre-decodes oversized originals when bounded rasterization is unavailable', async () => {
  const readAsDataUrlSpy = vi.spyOn(FileReader.prototype, 'readAsDataURL');
  let decodeUsed = false;
  vi.stubGlobal(
    'Image',
    class {
      src = '';
      decode() {
        decodeUsed = true;
        return Promise.resolve();
      }
    }
  );
  try {
    const largeOriginal = new window.Blob([new Uint8Array(MAX_SHARE_SAFE_DATA_URL_BYTES + 1)], {
      type: 'image/jpeg',
    });
    await seedSessionImageCache(identity, largeOriginal, true);
    expect(readAsDataUrlSpy).not.toHaveBeenCalled();
    expect(decodeUsed).toBe(false);
    expect(peekSessionImageUrl(identity, true)).toBeNull();
    expect(blobs.size).toBe(0);

    const encryptedIdentity = {
      ...identity,
      imageId: 'encrypted-fallback',
      encryption: buildEncryptedImageManifest(
        'encrypted-fallback',
        MAX_SHARE_SAFE_DATA_URL_BYTES + 1
      ),
    };
    await seedSessionImageCache(encryptedIdentity, largeOriginal, true);
    expect(readAsDataUrlSpy).not.toHaveBeenCalled();
    expect(decodeUsed).toBe(false);
    const fallbackUrl = await getSessionImageDataUrl({
      ...encryptedIdentity,
      token: '',
      variant: 'thumbnail',
    });
    expect(blobs.get(fallbackUrl)).toBe(largeOriginal);
  } finally {
    readAsDataUrlSpy.mockRestore();
  }
});
