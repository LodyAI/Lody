import { describe, expect, it, vi } from 'vitest';
import { SESSION_IMAGE_PROMPT_MAX_RAW_BYTES } from '@lody/shared';
import { compressSessionImage, type SessionImageCodec } from '../src/lib/session-image-compression';
import { validateSessionImageDraftFile } from '../src/lib/session-image-upload';

const makeFile = (bytes: Uint8Array | number, name: string, type: string): File => {
  const payload = typeof bytes === 'number' ? new Uint8Array(bytes) : bytes;
  return new File([new Uint8Array(payload)], name, { type, lastModified: 1234 });
};

const makeApngHeader = (): Uint8Array => {
  const bytes = new Uint8Array(64);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  bytes.set([0x00, 0x00, 0x00, 0x08], 33);
  bytes.set([0x61, 0x63, 0x54, 0x4c], 37); // acTL before IDAT
  return bytes;
};

const makeAnimatedWebpHeader = (): Uint8Array => {
  const bytes = new Uint8Array(32);
  const enc = new TextEncoder();
  bytes.set(enc.encode('RIFF'), 0);
  bytes.set(enc.encode('WEBP'), 8);
  bytes.set(enc.encode('VP8X'), 12);
  bytes[16] = 10;
  bytes[20] = 0x02;
  return bytes;
};

describe('compressSessionImage', () => {
  it('keeps valid PNGs untouched on the default browser path without requiring createImageBitmap', async () => {
    const png = makeFile(1_500_000, 'retina-code.png', 'image/png');
    const result = await compressSessionImage(png);
    expect(result).toEqual({ kind: 'kept', file: png });
  });

  it('uses verified encodeLossless at exact original dimensions and never calls encodeLossy on PNGs', async () => {
    const png = makeFile(2_000_000, 'code.png', 'image/png');
    const encodeLossy = vi.fn();
    const codec: SessionImageCodec = {
      measure: vi.fn(async () => ({ width: 2880, height: 1800, hasAlpha: false })),
      encodeLossless: vi.fn(
        async () => new Blob([new Uint8Array(400_000)], { type: 'image/webp' })
      ),
      encodeLossy,
    };

    const result = await compressSessionImage(png, { codec });
    expect(result.kind).toBe('compressed');
    if (result.kind !== 'compressed') return;
    expect(result.file.name).toBe('code.webp');
    expect(result.file.type).toBe('image/webp');
    expect(result.file.size).toBe(400_000);
    expect(result.width).toBe(2880);
    expect(result.height).toBe(1800);
    expect(encodeLossy).not.toHaveBeenCalled();
  });

  it('falls back to intact file for oversized PNGs when no lossless encoder or lossless still exceeds Base64 cap', async () => {
    const oversized = makeFile(SESSION_IMAGE_PROMPT_MAX_RAW_BYTES + 1024, '4k-ui.png', 'image/png');
    const noLosslessCodec: SessionImageCodec = {
      measure: vi.fn(),
      encodeLossy: vi.fn(),
    };
    const r1 = await compressSessionImage(oversized, { codec: noLosslessCodec });
    expect(r1).toEqual({ kind: 'fallback-file', file: oversized, reason: 'screenshot-too-large' });
    expect(noLosslessCodec.measure).not.toHaveBeenCalled();

    const stillHugeCodec: SessionImageCodec = {
      measure: vi.fn(async () => ({ width: 3840, height: 2160 })),
      encodeLossless: vi.fn(
        async () =>
          new Blob([new Uint8Array(SESSION_IMAGE_PROMPT_MAX_RAW_BYTES + 1)], { type: 'image/webp' })
      ),
      encodeLossy: vi.fn(),
    };
    const r2 = await compressSessionImage(oversized, { codec: stillHugeCodec });
    expect(r2).toEqual({ kind: 'fallback-file', file: oversized, reason: 'screenshot-too-large' });
    expect(stillHugeCodec.encodeLossy).not.toHaveBeenCalled();
  });

  it('short-circuits >50 MiB JPEGs and animated GIF/APNG/WebP before calling codec.measure', async () => {
    const codec: SessionImageCodec = {
      measure: vi.fn(),
      encodeLossy: vi.fn(),
    };

    const hugePhoto = makeFile(50 * 1024 * 1024 + 1, 'huge.jpg', 'image/jpeg');
    expect(await compressSessionImage(hugePhoto, { codec })).toEqual({
      kind: 'fallback-file',
      file: hugePhoto,
      reason: 'original-exceeds-limit',
    });

    const apng = makeFile(makeApngHeader(), 'anim.png', 'image/png');
    expect(await compressSessionImage(apng, { codec })).toEqual({ kind: 'kept', file: apng });

    const animWebp = makeFile(makeAnimatedWebpHeader(), 'anim.webp', 'image/webp');
    expect(await compressSessionImage(animWebp, { codec })).toEqual({
      kind: 'kept',
      file: animWebp,
    });

    const bigGif = makeFile(SESSION_IMAGE_PROMPT_MAX_RAW_BYTES + 1, 'big.gif', 'image/gif');
    expect(await compressSessionImage(bigGif, { codec })).toEqual({
      kind: 'fallback-file',
      file: bigGif,
      reason: 'animated-too-large',
    });

    expect(codec.measure).not.toHaveBeenCalled();
  });

  it('compresses photos, detects Safari WebP->PNG fallback, and preserves original when savings < 15%', async () => {
    const photo = makeFile(4_000_000, 'IMG_001.JPEG', 'image/jpeg');
    const safariCodec: SessionImageCodec = {
      measure: vi.fn(async () => ({ width: 4032, height: 3024, hasAlpha: false })),
      encodeLossy: vi.fn(async (_blob, target) => {
        if (target.mimeType === 'image/webp') {
          return new Blob([new Uint8Array(6_000_000)], { type: 'image/png' });
        }
        return new Blob([new Uint8Array(500_000)], { type: 'image/jpeg' });
      }),
    };
    const compressed = await compressSessionImage(photo, { codec: safariCodec });
    expect(compressed.kind).toBe('compressed');
    if (compressed.kind === 'compressed') {
      expect(compressed.file.name).toBe('IMG_001.JPEG');
      expect(compressed.file.type).toBe('image/jpeg');
      expect(compressed.width).toBe(2048);
      expect(compressed.height).toBe(1536);
    }

    const lowGainPhoto = makeFile(600_000, 'photo.jpg', 'image/jpeg');
    const lowGainCodec: SessionImageCodec = {
      measure: vi.fn(async () => ({ width: 1600, height: 1200, hasAlpha: false })),
      encodeLossy: vi.fn(async () => new Blob([new Uint8Array(550_000)], { type: 'image/webp' })),
    };
    const kept = await compressSessionImage(lowGainPhoto, { codec: lowGainCodec });
    expect(kept).toEqual({ kind: 'kept', file: lowGainPhoto, width: 1600, height: 1200 });
  });

  it('steps through the lossy rescue ladder monotonically without repeating higher qualities after scaling', async () => {
    const hugeJpeg = makeFile(12_000_000, 'panorama.jpg', 'image/jpeg');
    const attempts: Array<{ width: number; height: number; quality: number }> = [];
    const codec: SessionImageCodec = {
      measure: vi.fn(async () => ({ width: 4000, height: 3000, hasAlpha: false })),
      encodeLossy: vi.fn(async (_blob, target) => {
        attempts.push({ width: target.width, height: target.height, quality: target.quality });
        const fits = target.width < 1600;
        return new Blob(
          [new Uint8Array(fits ? 2_000_000 : SESSION_IMAGE_PROMPT_MAX_RAW_BYTES + 10)],
          {
            type: 'image/webp',
          }
        );
      }),
    };

    const result = await compressSessionImage(hugeJpeg, { codec });
    expect(result.kind).toBe('compressed');
    expect(attempts).toEqual([
      { width: 2048, height: 1536, quality: 0.82 },
      { width: 2048, height: 1536, quality: 0.72 },
      { width: 2048, height: 1536, quality: 0.62 },
      { width: 1740, height: 1305, quality: 0.62 },
      { width: 1479, height: 1109, quality: 0.62 },
    ]);
  });

  it('propagates mid-flight AbortSignal cancellations instead of falling back', async () => {
    const controller = new AbortController();
    const photo = makeFile(2_000_000, 'photo.jpg', 'image/jpeg');
    const codec: SessionImageCodec = {
      measure: vi.fn(async () => {
        controller.abort(new DOMException('Cancelled', 'AbortError'));
        throw new Error('decode interrupted');
      }),
      encodeLossy: vi.fn(),
    };
    await expect(
      compressSessionImage(photo, { codec, signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('sniffs JPEG bytes mislabeled as PNG (QQ paste), canonicalizes MIME/name, and compresses oversize photos', async () => {
    const jpegBytes = new Uint8Array(4_200_000);
    jpegBytes.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const qqFile = makeFile(jpegBytes, 'image.png', 'image/png');
    const codec: SessionImageCodec = {
      measure: vi.fn(async (blob) => {
        expect(blob.type).toBe('image/jpeg');
        return { width: 3200, height: 2400, hasAlpha: false };
      }),
      encodeLossy: vi.fn(async () => new Blob([new Uint8Array(400_000)], { type: 'image/jpeg' })),
    };

    const result = await compressSessionImage(qqFile, { codec });
    expect(result.kind).toBe('compressed');
    if (result.kind !== 'compressed') return;
    expect(result.file.type).toBe('image/jpeg');
    expect(result.file.name).toBe('image.jpg');
    expect(result.file.size).toBe(400_000);
  });

  it('transcodes or degrades BMP bytes mislabeled as PNG (Wayland WeChat paste)', async () => {
    const bmpBytes = new Uint8Array(64);
    bmpBytes[0] = 0x42;
    bmpBytes[1] = 0x4d;
    bmpBytes[14] = 40;
    const bmpFile = makeFile(bmpBytes, 'wechat.png', 'image/png');
    const failingCodec: SessionImageCodec = {
      measure: vi.fn(async () => {
        throw new Error('decode unavailable');
      }),
      encodeLossy: vi.fn(),
    };
    expect(await compressSessionImage(bmpFile, { codec: failingCodec })).toEqual({
      kind: 'fallback-file',
      file: bmpFile,
      reason: 'unsupported-type',
    });

    const transcodeCodec: SessionImageCodec = {
      measure: vi.fn(async () => ({ width: 400, height: 300, hasAlpha: false })),
      encodeLossy: vi.fn(async () => new Blob([new Uint8Array(12_000)], { type: 'image/jpeg' })),
    };
    const transcoded = await compressSessionImage(bmpFile, { codec: transcodeCodec });
    expect(transcoded.kind).toBe('compressed');
    if (transcoded.kind !== 'compressed') return;
    expect(transcoded.file.type).toBe('image/jpeg');
    expect(transcoded.file.name).toBe('wechat.jpg');
  });

  it('degrades disguised SVG and PDF payloads declared as image/png without decoding', async () => {
    const enc = new TextEncoder();
    const codec: SessionImageCodec = {
      measure: vi.fn(),
      encodeLossy: vi.fn(),
    };
    const svg = makeFile(
      enc.encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      'a.png',
      'image/png'
    );
    const pdf = makeFile(enc.encode('%PDF-1.7 fake'), 'b.png', 'image/png');
    expect(await compressSessionImage(svg, { codec })).toEqual({
      kind: 'fallback-file',
      file: svg,
      reason: 'unsupported-type',
    });
    expect(await compressSessionImage(pdf, { codec })).toEqual({
      kind: 'fallback-file',
      file: pdf,
      reason: 'unsupported-type',
    });
    expect(codec.measure).not.toHaveBeenCalled();
  });
});

describe('validateSessionImageDraftFile', () => {
  it('accepts >5 MiB JPEGs up to 50 MiB while rejecting >5 MiB PNG/WebP/GIF and >50 MiB JPEGs', () => {
    expect(
      validateSessionImageDraftFile(makeFile(10 * 1024 * 1024, 'cam.jpg', 'image/jpeg'))
    ).toBeNull();
    expect(
      validateSessionImageDraftFile(makeFile(51 * 1024 * 1024, 'huge.jpg', 'image/jpeg'))
    ).toMatch(/50MB/);
    expect(
      validateSessionImageDraftFile(makeFile(6 * 1024 * 1024, 'scr.png', 'image/png'))
    ).toMatch(/5MB/);
    expect(
      validateSessionImageDraftFile(makeFile(6 * 1024 * 1024, 'anim.gif', 'image/gif'))
    ).toMatch(/5MB/);
  });
});
