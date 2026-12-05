// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionId, SessionImagePayload, WorkspaceId } from '@lody/shared';
import * as sessionImageCache from '../src/lib/session-image-cache';
import {
  collectShareCardImageRequests,
  planShareCardImageHeights,
  resolveShareCardImages,
  SHARE_CARD_IMAGE_HEIGHT_BUDGET_PX,
  type ShareCardImageRequest,
} from '../src/lib/share-card-images';

function image(imageId: string, width?: number, height?: number): SessionImagePayload {
  return {
    imageId,
    mimeType: 'image/png',
    sizeBytes: 1000,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

function request(
  messageId: string,
  index: number,
  payload: SessionImagePayload
): ShareCardImageRequest {
  return { key: `${messageId}:${index}:${payload.imageId}`, messageId, image: payload };
}

function makeRasterBlob(width: number, height: number, mimeType = 'image/png'): Blob {
  return new Blob([`img:${width}x${height}`], { type: mimeType });
}

function makeSizedRasterBlob(
  width: number,
  height: number,
  byteLength: number,
  mimeType = 'image/png'
): Blob {
  const bytes = new Uint8Array(byteLength);
  bytes.set(new TextEncoder().encode(`img:${width}x${height};`));
  return new Blob([bytes], { type: mimeType });
}

function makeRasterDataUrl(width: number, height: number, mimeType = 'image/png'): string {
  return `data:${mimeType};base64,${btoa(`img:${width}x${height}`)}`;
}

async function readBlobHeader(blob: Blob): Promise<string> {
  const slice = blob.slice(0, 64);
  if (typeof slice.arrayBuffer === 'function') {
    return new TextDecoder().decode(await slice.arrayBuffer());
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('Read failed'));
    reader.readAsText(slice);
  });
}

describe('planShareCardImageHeights', () => {
  it('keeps a strict chronological prefix and excludes everything from the first overflow onward', () => {
    const requests = [
      request('m1', 0, image('first', 320, 1000)),
      request('m1', 1, image('tall-overflow', 320, 5500)),
      request('m1', 2, image('small-after-overflow', 320, 100)),
    ];
    const plan = planShareCardImageHeights(requests, 320);
    expect(plan.included).toEqual(['m1:0:first']);
    expect(plan.excluded).toEqual(['m1:1:tall-overflow', 'm1:2:small-after-overflow']);
  });

  it('estimates with a conservative aspect when dimensions are unknown', () => {
    const requests = Array.from({ length: 20 }, (_, index) =>
      request('m1', index, image(`img-${index}`))
    );
    const plan = planShareCardImageHeights(requests, 504);
    expect(plan.included.length).toBeLessThan(requests.length);
    expect(plan.included.length).toBeGreaterThan(10);
  });

  it('hides everything once the first image already exceeds the budget', () => {
    const plan = planShareCardImageHeights(
      [request('m1', 0, image('giant', 100, 10_000)), request('m1', 1, image('tiny', 100, 100))],
      320
    );
    expect(plan.included).toEqual([]);
    expect(plan.excluded).toEqual(['m1:0:giant', 'm1:1:tiny']);
  });
});

describe('collectShareCardImageRequests', () => {
  it('keys requests by message, position and image id, in order', () => {
    const requests = collectShareCardImageRequests([
      { id: 'a', images: [image('x'), image('y')] },
      { id: 'b' },
      { id: 'c', images: [image('z')] },
    ]);
    expect(requests.map((entry) => entry.key)).toEqual(['a:0:x', 'a:1:y', 'c:0:z']);
    expect(requests.map((entry) => entry.messageId)).toEqual(['a', 'a', 'c']);
  });
});

describe('resolveShareCardImages', () => {
  let closedCount: number;
  let canvasExports: Array<{ mimeType: string; width: number; height: number }>;

  beforeEach(() => {
    closedCount = 0;
    canvasExports = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('CSP blocked connect-src');
      })
    );
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (blob: Blob) => {
        const header = await readBlobHeader(blob);
        if (header.startsWith('corrupt')) {
          throw new Error('Corrupt image bytes');
        }
        const match = /^img:(\d+)x(\d+)/.exec(header);
        const width = match ? Number(match[1]) : 100;
        const height = match ? Number(match[2]) : 100;
        return {
          width,
          height,
          close: () => {
            closedCount += 1;
          },
        };
      })
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () =>
        ({
          drawImage: vi.fn(),
        }) as unknown as CanvasRenderingContext2D
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (
      this: HTMLCanvasElement,
      mimeType?: string
    ) {
      const resolvedMime = mimeType || 'image/png';
      canvasExports.push({ mimeType: resolvedMime, width: this.width, height: this.height });
      return makeRasterDataUrl(this.width, this.height, resolvedMime);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('downscales oversized blobs without calling fetch, preserves alpha as webp, and closes bitmaps', async () => {
    const resolved = await resolveShareCardImages(
      [
        request('m1', 0, image('wide-png', 4000, 3000)),
        request('m1', 1, { ...image('wide-jpg', 2048, 1024), mimeType: 'image/jpeg' }),
      ],
      {
        contentWidthPx: 504,
        resolver: async (entry) =>
          entry.image.imageId === 'wide-png'
            ? makeRasterBlob(4000, 3000, 'image/png')
            : makeRasterBlob(2048, 1024, 'image/jpeg'),
      }
    );

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(closedCount).toBe(2);
    expect(canvasExports).toEqual([
      { mimeType: 'image/webp', width: 1024, height: 768 },
      { mimeType: 'image/jpeg', width: 1024, height: 512 },
    ]);
    expect(resolved.get('m1:0:wide-png')).toMatchObject({
      width: 1024,
      height: 768,
    });
    expect(resolved.get('m1:0:wide-png')?.src.startsWith('data:image/webp;base64,')).toBe(true);
    expect(resolved.get('m1:1:wide-jpg')?.src.startsWith('data:image/jpeg;base64,')).toBe(true);
  });

  it('enforces the post-load display-height budget when dimensions are omitted and stops before the next batch', async () => {
    const resolve = vi.fn(async () => makeRasterBlob(900, 2700));
    const requests = Array.from({ length: 8 }, (_, index) =>
      request('m1', index, image(`e2ee-tall-${index}`))
    );

    const resolved = await resolveShareCardImages(requests, {
      contentWidthPx: 504,
      resolver: resolve,
    });

    expect(resolve).toHaveBeenCalledTimes(4);
    expect([...resolved.keys()]).toEqual([
      'm1:0:e2ee-tall-0',
      'm1:1:e2ee-tall-1',
      'm1:2:e2ee-tall-2',
    ]);
  });

  it('enforces the card-wide 16MP decoded-pixel ceiling and stops remaining batches', async () => {
    const resolve = vi.fn(async () => makeRasterBlob(1024, 2048));
    const requests = Array.from({ length: 9 }, (_, index) =>
      request('m1', index, image(`pixel-cap-${index}`, 1024, 2048))
    );

    const resolved = await resolveShareCardImages(requests, {
      contentWidthPx: 320,
      resolver: resolve,
    });

    expect(resolve).toHaveBeenCalledTimes(8);
    expect(resolved.size).toBe(7);
  });

  it('drops images that would overflow the encoded-byte ceiling and skips later batches', async () => {
    const resolve = vi.fn(async () => makeSizedRasterBlob(100, 100, 2_621_440));
    const requests = Array.from({ length: 6 }, (_, index) =>
      request('m1', index, image(`heavy-${index}`, 100, 100))
    );

    const resolved = await resolveShareCardImages(requests, {
      contentWidthPx: 320,
      resolver: resolve,
    });

    expect(resolve).toHaveBeenCalledTimes(4);
    expect([...resolved.keys()]).toEqual(['m1:0:heavy-0', 'm1:1:heavy-1', 'm1:2:heavy-2']);
  });

  it('hides corrupted, unresolvable, or non-data URLs while keeping valid siblings', async () => {
    const resolved = await resolveShareCardImages(
      [
        request('m1', 0, image('good')),
        request('m1', 1, image('corrupt')),
        request('m1', 2, image('bad-url')),
        request('m1', 3, image('null-ref')),
        request('m2', 0, image('throw')),
      ],
      {
        contentWidthPx: 320,
        resolver: async (entry) => {
          switch (entry.image.imageId) {
            case 'good':
              return makeRasterDataUrl(400, 300);
            case 'corrupt':
              return new Blob(['corrupt-bytes'], { type: 'image/png' });
            case 'bad-url':
              return 'https://evil.example/leak.png';
            case 'null-ref':
              return null;
            case 'throw':
              throw new Error('machine offline');
            default:
              return null;
          }
        },
      }
    );

    expect([...resolved.keys()]).toEqual(['m1:0:good']);
    expect(resolved.get('m1:0:good')).toMatchObject({
      src: makeRasterDataUrl(400, 300),
      width: 400,
      height: 300,
    });
  });

  it('fails closed in e2ee mode when an image lacks an encryption manifest', async () => {
    const getBlobSpy = vi
      .spyOn(sessionImageCache, 'getSessionImageBlob')
      .mockResolvedValue(makeRasterBlob(100, 100));

    const resolved = await resolveShareCardImages([request('m1', 0, image('unencrypted'))], {
      contentWidthPx: 320,
      workspaceId: 'ws-1' as WorkspaceId,
      sessionId: 'sess-1' as SessionId,
      contentMode: 'e2ee',
      token: 'should-not-be-used',
    });

    expect(getBlobSpy).not.toHaveBeenCalled();
    expect(resolved.size).toBe(0);
  });

  it('returns empty without workspace context for the cache-backed resolver', async () => {
    const resolved = await resolveShareCardImages([request('m1', 0, image('x'))], {
      contentWidthPx: 320,
    });
    expect(resolved.size).toBe(0);
  });

  it('defaults the budget to the shared constant', () => {
    expect(SHARE_CARD_IMAGE_HEIGHT_BUDGET_PX).toBe(6000);
  });
});
