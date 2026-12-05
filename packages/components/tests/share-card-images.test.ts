import { describe, expect, it, vi } from 'vitest';
import {
  collectShareCardImageRequests,
  planShareCardImageHeights,
  resolveShareCardImages,
  SHARE_CARD_IMAGE_HEIGHT_BUDGET_PX,
  type ShareCardImageRequest,
} from '../src/lib/share-card-images';
import type { SessionImagePayload } from '@lody/shared';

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

describe('planShareCardImageHeights', () => {
  it('fits images in order and hides whatever exceeds the display-height budget', () => {
    // 320px content width; each 800x2400 screenshot estimates to 960px, so
    // six fit inside the 6000px budget and the rest are hidden before fetch.
    const requests = Array.from({ length: 9 }, (_, index) =>
      request('m1', index, image(`img-${index}`, 800, 2400))
    );
    const plan = planShareCardImageHeights(requests, 320);
    expect(plan.included).toHaveLength(6);
    expect(plan.excluded).toHaveLength(3);
    expect(plan.included[0]).toBe('m1:0:img-0');
    expect(plan.excluded).toContain('m1:8:img-8');
  });

  it('estimates with a conservative aspect when dimensions are unknown', () => {
    const requests = Array.from({ length: 20 }, (_, index) =>
      request('m1', index, image(`img-${index}`))
    );
    // Fallback aspect 0.75 at 504px content width => 378px each; ~15 fit.
    const plan = planShareCardImageHeights(requests, 504);
    expect(plan.included.length).toBeLessThan(requests.length);
    expect(plan.included.length).toBeGreaterThan(10);
  });

  it('hides everything once a single image already exceeds the budget', () => {
    const plan = planShareCardImageHeights([request('m1', 0, image('giant', 100, 10_000))], 320);
    expect(plan.included).toHaveLength(0);
    expect(plan.excluded).toEqual(['m1:0:giant']);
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
  it('resolves admitted references and hides failures without rejecting', async () => {
    const resolve = vi.fn(async (entry: ShareCardImageRequest) =>
      entry.image.imageId === 'bad' ? null : `data:image/png;base64,${entry.image.imageId}`
    );
    const resolved = await resolveShareCardImages(
      [
        request('m1', 0, image('good')),
        request('m1', 1, image('bad')),
        request('m2', 0, image('throw')),
      ],
      {
        contentWidthPx: 320,
        resolver: async (entry) => {
          if (entry.image.imageId === 'throw') throw new Error('machine offline');
          return resolve(entry);
        },
      }
    );
    expect([...resolved.keys()]).toEqual(['m1:0:good']);
    expect(resolved.get('m1:0:good')?.src).toBe('data:image/png;base64,good');
  });

  it('never fetches references the height budget excluded', async () => {
    const resolve = vi.fn(async () => 'data:image/png;base64,AA');
    const requests = Array.from({ length: 9 }, (_, index) =>
      request('m1', index, image(`img-${index}`, 800, 2400))
    );
    const resolved = await resolveShareCardImages(requests, {
      contentWidthPx: 320,
      resolver: resolve,
    });
    expect(resolve).toHaveBeenCalledTimes(6);
    expect(resolved.size).toBe(6);
  });

  it('drops images that would overflow the encoded-byte ceiling', async () => {
    // Each data URL is ~11MB of "encoded bytes"; the 12MB card total admits
    // one and drops the second.
    const huge = `data:image/png;base64,${'A'.repeat(11 * 1024 * 1024)}`;
    const resolved = await resolveShareCardImages(
      [request('m1', 0, image('one')), request('m1', 1, image('two'))],
      { contentWidthPx: 320, resolver: async () => huge }
    );
    expect([...resolved.keys()]).toEqual(['m1:0:one']);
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
