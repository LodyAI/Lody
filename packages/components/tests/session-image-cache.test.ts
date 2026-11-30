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
  await seedSessionImageCache(identity, buildSyntheticPngBlob(64, 64, 32), true);
  const url = peekSessionImageUrl(identity, true);
  expect(url?.startsWith('data:image/png;base64,')).toBe(true);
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
    const readAsDataUrlSpy = vi
      .spyOn(FileReader.prototype, 'readAsDataURL')
      .mockImplementation(function (this: FileReader) {
        Object.defineProperty(this, 'result', {
          value: 'data:image/png;base64,aW1hZ2U=',
          configurable: true,
        });
        complete = () => this.onload?.({} as ProgressEvent<FileReader>);
        started.resolve();
      });
    try {
      const controller = new AbortController();
      const seeding = seedSessionImageCache(
        identity,
        buildSyntheticPngBlob(64, 64, 32),
        true,
        controller.signal
      );
      await started.promise;
      if (action === 'clear') clearSessionImageCache();
      else controller.abort();
      complete();
      await seeding;
      expect(peekSessionImageUrl(identity)).toBeNull();
      expect(blobs.size).toBe(0);
    } finally {
      readAsDataUrlSpy.mockRestore();
    }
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

const buildEncryptedImageManifest = (
  imageId: string,
  sizeBytes: number,
  mimeType = 'image/jpeg'
) => ({
  v: 1 as const,
  key: 'a'.repeat(64),
  resourceId: 'b'.repeat(32),
  kind: 'image' as const,
  sizeBytes,
  fileName: `${imageId}.${mimeType === 'image/png' ? 'png' : 'jpg'}`,
  mimeType,
  parts: [imageId],
});

it.each([
  {
    label: 'over-512KiB JPEG',
    makeBlob: () => buildSyntheticJpegBlob(4032, 3024, MAX_SHARE_SAFE_DATA_URL_BYTES + 1024),
  },
  {
    label: 'under-512KiB high-resolution PNG',
    makeBlob: () => buildSyntheticPngBlob(2560, 1440, 128 * 1024),
  },
])(
  'keeps %s original cached on iOS without decoding at upload completion, uses server thumbnail online, and returns null offline',
  async ({ makeBlob }) => {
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
      const original = makeBlob();
      await seedSessionImageCache(identity, original, true);

      expect(readAsDataUrlSpy).not.toHaveBeenCalled();
      expect(decodeUsed).toBe(false);
      expect(peekSessionImageUrl(identity, true)).toBeNull();
      const cachedOriginalUrl = peekSessionImageUrl(identity, false);
      expect(blobs.get(cachedOriginalUrl!)).toBe(original);

      const offlineInline = await getSessionImageDataUrl({
        ...identity,
        token: 'token',
        variant: 'thumbnail',
        thumbnailWidth: MAX_SHARE_SAFE_PREVIEW_EDGE,
      });
      expect(offlineInline).toBeNull();
      expect(readAsDataUrlSpy).not.toHaveBeenCalled();

      const fullscreenUrl = await getSessionImageBlobUrl({
        ...identity,
        token: 'token',
        variant: 'original',
      });
      expect(blobs.get(fullscreenUrl)).toBe(original);

      const serverThumbnail = buildSyntheticJpegBlob(512, 384, 16 * 1024);
      const fetchSpy = vi.fn(async () => ({
        ok: true,
        status: 200,
        blob: async () => serverThumbnail,
      }));
      vi.stubGlobal('fetch', fetchSpy);

      const onlineInline = await getSessionImageDataUrl({
        ...identity,
        token: 'token',
        variant: 'thumbnail',
        thumbnailWidth: MAX_SHARE_SAFE_PREVIEW_EDGE,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(onlineInline?.startsWith('data:image/jpeg;base64,')).toBe(true);
    } finally {
      readAsDataUrlSpy.mockRestore();
    }
  }
);

it.each([
  {
    label: 'over-512KiB encrypted JPEG',
    mimeType: 'image/jpeg',
    makeBlob: () => buildSyntheticJpegBlob(3024, 4032, MAX_SHARE_SAFE_DATA_URL_BYTES + 2048),
  },
  {
    label: 'under-512KiB high-resolution encrypted PNG',
    mimeType: 'image/png',
    makeBlob: () => buildSyntheticPngBlob(2560, 1440, 128 * 1024),
  },
])(
  'keeps seeded %s cached offline on iOS with no decode, no relay fetch, and null inline data URL',
  async ({ mimeType, makeBlob }) => {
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
      const source = makeBlob();
      const encryptedIdentity = {
        ...identity,
        imageId: `encrypted-${mimeType.replace('/', '-')}`,
        encryption: buildEncryptedImageManifest(
          `encrypted-${mimeType.replace('/', '-')}`,
          source.size,
          mimeType
        ),
      };
      await seedSessionImageCache(encryptedIdentity, source, true);

      expect(readAsDataUrlSpy).not.toHaveBeenCalled();
      expect(decodeUsed).toBe(false);
      expect(peekSessionImageUrl(encryptedIdentity, true)).toBeNull();

      expect(
        await getSessionImageDataUrl({
          ...encryptedIdentity,
          token: '',
          variant: 'thumbnail',
        })
      ).toBeNull();
      expect(readAsDataUrlSpy).not.toHaveBeenCalled();

      const fullscreenUrl = await getSessionImageBlobUrl({
        ...encryptedIdentity,
        token: '',
        variant: 'original',
      });
      expect(blobs.get(fullscreenUrl)).toBe(source);
    } finally {
      readAsDataUrlSpy.mockRestore();
    }
  }
);

it.each([
  {
    label: 'over-512KiB JPEG',
    makeBlob: () => buildSyntheticJpegBlob(4032, 3024, MAX_SHARE_SAFE_DATA_URL_BYTES + 1),
  },
  {
    label: 'under-512KiB high-resolution PNG',
    makeBlob: () => buildSyntheticPngBlob(2560, 1440, 128 * 1024),
  },
])(
  'returns null instead of a blob or full-res data URL for fetched %s in getSessionImageDataUrl while caching fullscreen original',
  async ({ makeBlob }) => {
    const readAsDataUrlSpy = vi.spyOn(FileReader.prototype, 'readAsDataURL');
    const fetchedOriginal = makeBlob();
    const fetchSpy = vi.fn(async (url: string) =>
      url.includes('/thumbnail')
        ? { ok: false, status: 500, blob: async () => fetchedOriginal }
        : { ok: true, status: 200, blob: async () => fetchedOriginal }
    );
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const inlineUrl = await getSessionImageDataUrl({
        ...identity,
        token: 'token',
        variant: 'thumbnail',
      });
      expect(inlineUrl).toBeNull();
      expect(readAsDataUrlSpy).not.toHaveBeenCalled();

      const fullscreenUrl = await getSessionImageBlobUrl({
        ...identity,
        token: 'token',
        variant: 'original',
      });
      expect(blobs.get(fullscreenUrl)).toBe(fetchedOriginal);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      readAsDataUrlSpy.mockRestore();
    }
  }
);

const buildSyntheticAvifBlob = (width: number, height: number): Blob => {
  const writeBox = (type: string, payload: Uint8Array): Uint8Array => {
    const out = new Uint8Array(8 + payload.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, out.length, false);
    for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
  };
  const concat = (...parts: Uint8Array[]): Uint8Array => {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  };
  const ftypPayload = new Uint8Array(12);
  for (let i = 0; i < 4; i += 1) ftypPayload[i] = 'avif'.charCodeAt(i);
  for (let i = 0; i < 4; i += 1) ftypPayload[8 + i] = 'mif1'.charCodeAt(i);
  const ispePayload = new Uint8Array(12);
  const ispeView = new DataView(ispePayload.buffer);
  ispeView.setUint32(4, width, false);
  ispeView.setUint32(8, height, false);
  const metaPayload = concat(
    new Uint8Array(4),
    writeBox('iprp', writeBox('ipco', writeBox('ispe', ispePayload)))
  );
  return new Blob([concat(writeBox('ftyp', ftypPayload), writeBox('meta', metaPayload))], {
    type: 'image/avif',
  });
};

it('fails closed when dimensions cannot be confirmed for a <=512KiB upload on iOS', async () => {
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
    const unparseableSmallBlob = new Blob([new Uint8Array(16 * 1024)], { type: 'image/jpeg' });
    await seedSessionImageCache(identity, unparseableSmallBlob, true);

    expect(readAsDataUrlSpy).not.toHaveBeenCalled();
    expect(decodeUsed).toBe(false);
    expect(peekSessionImageUrl(identity, true)).toBeNull();
    expect(
      await getSessionImageDataUrl({ ...identity, token: 'token', variant: 'thumbnail' })
    ).toBeNull();
    const fullscreenUrl = await getSessionImageBlobUrl({
      ...identity,
      token: 'token',
      variant: 'original',
    });
    expect(blobs.get(fullscreenUrl)).toBe(unparseableSmallBlob);
  } finally {
    readAsDataUrlSpy.mockRestore();
  }
});

it('accepts bounded AVIF thumbnails returned by the server thumbnail route', async () => {
  const avifThumb = buildSyntheticAvifBlob(576, 768);
  vi.stubGlobal('fetch', async () => ({
    ok: true,
    status: 200,
    blob: async () => avifThumb,
  }));
  const dataUrl = await getSessionImageDataUrl({
    ...identity,
    token: 'token',
    variant: 'thumbnail',
    thumbnailWidth: MAX_SHARE_SAFE_PREVIEW_EDGE,
    thumbnailHeight: MAX_SHARE_SAFE_PREVIEW_EDGE,
  });
  expect(dataUrl?.startsWith('data:image/avif;base64,')).toBe(true);
});

it('falls back to the cached original when thumbnail HTTP 200 body reading fails', async () => {
  const original = buildSyntheticJpegBlob(4032, 3024, MAX_SHARE_SAFE_DATA_URL_BYTES + 1024);
  await seedSessionImageCache(identity, original, true);

  vi.stubGlobal('fetch', async () => ({
    ok: true,
    status: 200,
    blob: async () => {
      throw new Error('Body stream interrupted');
    },
  }));

  const inlineUrl = await getSessionImageDataUrl({
    ...identity,
    token: 'token',
    variant: 'thumbnail',
    thumbnailWidth: MAX_SHARE_SAFE_PREVIEW_EDGE,
    thumbnailHeight: MAX_SHARE_SAFE_PREVIEW_EDGE,
  });
  expect(inlineUrl).toBeNull();
  const fullscreenUrl = await getSessionImageBlobUrl({
    ...identity,
    token: 'token',
    variant: 'original',
  });
  expect(blobs.get(fullscreenUrl)).toBe(original);
});

it('deduplicates concurrent thumbnail fallback and fullscreen original loads without revoking the active blob URL', async () => {
  const original = buildSyntheticJpegBlob(4032, 3024, MAX_SHARE_SAFE_DATA_URL_BYTES + 1024);
  const thumbFail = Promise.withResolvers<void>();
  const originalDone = Promise.withResolvers<void>();
  let originalFetchCount = 0;

  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('/thumbnail')) {
      await thumbFail.promise;
      return { ok: false, status: 500, blob: async () => original };
    }
    originalFetchCount += 1;
    await originalDone.promise;
    return { ok: true, status: 200, blob: async () => original };
  });

  const fullscreenPromise = getSessionImageBlobUrl({
    ...identity,
    token: 'token',
    variant: 'original',
  });
  const thumbnailPromise = getSessionImageDataUrl({
    ...identity,
    token: 'token',
    variant: 'thumbnail',
  });

  originalDone.resolve();
  const fullscreenUrl = await fullscreenPromise;
  expect(blobs.get(fullscreenUrl)).toBe(original);

  thumbFail.resolve();
  expect(await thumbnailPromise).toBeNull();
  expect(blobs.get(fullscreenUrl)).toBe(original);
  expect(originalFetchCount).toBe(1);
});

it('isolates cached encrypted originals by resourceId even for the same imageId', async () => {
  const firstBlob = buildSyntheticPngBlob(64, 64, 32);
  const secondBlob = buildSyntheticPngBlob(64, 64, 48);
  const firstIdentity = {
    ...identity,
    imageId: 'shared-enc-id',
    encryption: {
      ...buildEncryptedImageManifest('shared-enc-id', firstBlob.size, 'image/png'),
      resourceId: '1'.repeat(32),
    },
  };
  const secondIdentity = {
    ...identity,
    imageId: 'shared-enc-id',
    encryption: {
      ...buildEncryptedImageManifest('shared-enc-id', secondBlob.size, 'image/png'),
      resourceId: '2'.repeat(32),
    },
  };

  await seedSessionImageCache(firstIdentity, firstBlob, true);
  expect(peekSessionImageUrl(secondIdentity, true)).toBeNull();
  expect(peekSessionImageUrl(secondIdentity, false)).toBeNull();

  await seedSessionImageCache(secondIdentity, secondBlob, true);
  const firstUrl = await getSessionImageBlobUrl({
    ...firstIdentity,
    token: '',
    variant: 'original',
  });
  const secondUrl = await getSessionImageBlobUrl({
    ...secondIdentity,
    token: '',
    variant: 'original',
  });
  expect(firstUrl).not.toBe(secondUrl);
  expect(blobs.get(firstUrl)).toBe(firstBlob);
  expect(blobs.get(secondUrl)).toBe(secondBlob);
});
