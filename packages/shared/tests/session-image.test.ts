import { describe, expect, it } from 'vitest';
import {
  getSessionImageDraftMaxBytes,
  planSessionImageCompression,
  SESSION_IMAGE_MAX_SIZE_BYTES,
  SESSION_IMAGE_PROMPT_MAX_RAW_BYTES,
} from '../src/session-image';
import {
  inspectSessionImageBytes,
  parseAllowedSessionImageMimeType,
  renameSessionImageFileNameForMime,
  resolveSessionImageMimeType,
} from '../src/image-sniff';

const MIB = 1024 * 1024;
const KIB = 1024;

describe('getSessionImageDraftMaxBytes', () => {
  it('allows large JPEG photos up to 50 MiB while gating PNG, WebP, and GIF at 5 MiB', () => {
    expect(getSessionImageDraftMaxBytes('image/jpeg')).toBe(50 * MIB);
    expect(getSessionImageDraftMaxBytes('IMAGE/JPEG')).toBe(50 * MIB);
    expect(getSessionImageDraftMaxBytes('image/jpg')).toBe(50 * MIB);
    expect(getSessionImageDraftMaxBytes('image/png')).toBe(SESSION_IMAGE_MAX_SIZE_BYTES);
    expect(getSessionImageDraftMaxBytes('image/webp')).toBe(SESSION_IMAGE_MAX_SIZE_BYTES);
    expect(getSessionImageDraftMaxBytes('image/gif')).toBe(SESSION_IMAGE_MAX_SIZE_BYTES);
    expect(getSessionImageDraftMaxBytes('image/heic')).toBe(SESSION_IMAGE_MAX_SIZE_BYTES);
  });
});

describe('planSessionImageCompression', () => {
  it('short-circuits animated, oversized >50 MiB, and non-lossless PNG/WebP before decode', () => {
    expect(
      planSessionImageCompression({
        mimeType: 'image/gif',
        sizeBytes: 2 * MIB,
      })
    ).toEqual({ action: 'keep' });

    expect(
      planSessionImageCompression({
        mimeType: 'image/webp',
        sizeBytes: SESSION_IMAGE_PROMPT_MAX_RAW_BYTES + 1,
        animated: true,
      })
    ).toEqual({ action: 'fallback-file', reason: 'animated-too-large' });

    expect(
      planSessionImageCompression({
        mimeType: 'image/jpeg',
        sizeBytes: 50 * MIB + 1,
      })
    ).toEqual({ action: 'fallback-file', reason: 'original-exceeds-limit' });

    expect(
      planSessionImageCompression({
        mimeType: 'image/png',
        sizeBytes: 2 * MIB,
        supportsTrueLossless: false,
      })
    ).toEqual({ action: 'keep' });

    expect(
      planSessionImageCompression({
        mimeType: 'image/png',
        sizeBytes: 4 * MIB,
        supportsTrueLossless: false,
      })
    ).toEqual({ action: 'fallback-file', reason: 'screenshot-too-large' });

    expect(
      planSessionImageCompression({
        mimeType: 'image/jpeg',
        sizeBytes: 4 * MIB,
      })
    ).toEqual({ action: 'measure' });

    expect(
      planSessionImageCompression({
        mimeType: 'image/png',
        sizeBytes: 2 * MIB,
        supportsTrueLossless: true,
      })
    ).toEqual({ action: 'measure' });
  });

  it('keeps PNG/WebP/transparent screenshots lossless at exact original dimensions or falls back to file', () => {
    expect(
      planSessionImageCompression({
        mimeType: 'image/png',
        sizeBytes: 2 * MIB,
        width: 2880,
        height: 1800,
        supportsTrueLossless: true,
      })
    ).toEqual({
      action: 'lossless-only',
      width: 2880,
      height: 1800,
      maxBytes: SESSION_IMAGE_PROMPT_MAX_RAW_BYTES,
      originalValid: true,
      minSaving: 0.15,
    });

    expect(
      planSessionImageCompression({
        mimeType: 'image/png',
        sizeBytes: SESSION_IMAGE_PROMPT_MAX_RAW_BYTES + 1024,
        width: 3840,
        height: 2160,
        supportsTrueLossless: false,
      })
    ).toEqual({ action: 'fallback-file', reason: 'screenshot-too-large' });

    expect(
      planSessionImageCompression({
        mimeType: 'image/heic',
        sizeBytes: 2 * MIB,
        width: 1200,
        height: 900,
        hasAlpha: true,
      })
    ).toEqual({ action: 'fallback-file', reason: 'unsupported-type' });
  });

  it('protects long screenshots (>= 3:1 aspect ratio) even when encoded as JPEG', () => {
    expect(
      planSessionImageCompression({
        mimeType: 'image/jpeg',
        sizeBytes: 3 * MIB,
        width: 1200,
        height: 3600,
      })
    ).toEqual({ action: 'keep' });

    expect(
      planSessionImageCompression({
        mimeType: 'image/jpeg',
        sizeBytes: SESSION_IMAGE_PROMPT_MAX_RAW_BYTES + 1,
        width: 1200,
        height: 4000,
      })
    ).toEqual({ action: 'fallback-file', reason: 'screenshot-too-large' });
  });

  it('moderately compresses ordinary opaque photos and skips small photos within 256 KiB / 2048px', () => {
    expect(
      planSessionImageCompression({
        mimeType: 'image/jpeg',
        sizeBytes: 256 * KIB,
        width: 1600,
        height: 1200,
      })
    ).toEqual({ action: 'keep' });

    expect(
      planSessionImageCompression({
        mimeType: 'image/jpeg',
        sizeBytes: 4 * MIB,
        width: 4032,
        height: 3024,
      })
    ).toEqual({
      action: 'compress-photo',
      width: 2048,
      height: 1536,
      quality: 0.82,
      minQuality: 0.62,
      maxBytes: SESSION_IMAGE_PROMPT_MAX_RAW_BYTES,
      originalValid: false,
      minSaving: 0.15,
    });

    expect(
      planSessionImageCompression({
        mimeType: 'image/heic',
        sizeBytes: 120 * KIB,
        width: 1200,
        height: 900,
        hasAlpha: false,
      })
    ).toMatchObject({ action: 'compress-photo', width: 1200, height: 900, originalValid: false });
  });
});

describe('image magic-byte sniffing and reconciliation', () => {
  const enc = new TextEncoder();
  const PNG_HEADER = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x20,
  ]);
  const JPEG_HEADER = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  ]);
  const GIF_HEADER = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x08, 0x00, 0x0c, 0x00]);
  const WEBP_HEADER = new Uint8Array(30);
  WEBP_HEADER.set(enc.encode('RIFF'), 0);
  WEBP_HEADER.set(enc.encode('WEBP'), 8);
  WEBP_HEADER.set(enc.encode('VP8X'), 12);
  WEBP_HEADER[24] = 9;
  WEBP_HEADER[27] = 19;

  it('sniffs allowed session raster formats, animation flags, and resolves MIME hints', () => {
    expect(inspectSessionImageBytes(PNG_HEADER)).toEqual({
      kind: 'allowed',
      mimeType: 'image/png',
      animated: false,
      width: 16,
      height: 32,
    });
    expect(inspectSessionImageBytes(JPEG_HEADER)).toEqual({
      kind: 'allowed',
      mimeType: 'image/jpeg',
      animated: false,
    });
    expect(inspectSessionImageBytes(GIF_HEADER)).toEqual({
      kind: 'allowed',
      mimeType: 'image/gif',
      animated: true,
      width: 8,
      height: 12,
    });
    expect(inspectSessionImageBytes(WEBP_HEADER)).toEqual({
      kind: 'allowed',
      mimeType: 'image/webp',
      animated: false,
      width: 10,
      height: 20,
    });

    const animWebp = WEBP_HEADER.slice();
    animWebp[20] = 0x02;
    expect(inspectSessionImageBytes(animWebp)).toMatchObject({ kind: 'allowed', animated: true });

    const apng = new Uint8Array(33 + 12);
    apng.set(PNG_HEADER, 0);
    apng.set(enc.encode('acTL'), 33 + 4);
    expect(inspectSessionImageBytes(apng)).toMatchObject({
      kind: 'allowed',
      mimeType: 'image/png',
      animated: true,
    });

    expect(resolveSessionImageMimeType(JPEG_HEADER, 'image/png')).toBe('image/jpeg');
    expect(
      resolveSessionImageMimeType(
        new Uint8Array([1, 2, 3]),
        'application/octet-stream',
        'image/jpg'
      )
    ).toBe('image/jpeg');
    expect(resolveSessionImageMimeType(new Uint8Array([1, 2, 3]), undefined)).toBe('image/png');
    expect(parseAllowedSessionImageMimeType('image/pjpeg; charset=binary')).toBe('image/jpeg');
    expect(parseAllowedSessionImageMimeType('image/svg+xml')).toBeNull();
  });

  it('identifies BMP, TIFF, ISOBMFF HEIC/AVIF compatible brands, and ICO while avoiding collisions', () => {
    const bmp = new Uint8Array(26);
    bmp[0] = 0x42;
    bmp[1] = 0x4d;
    bmp[14] = 40;
    expect(inspectSessionImageBytes(bmp)).toEqual({
      kind: 'unsupported-image',
      mimeType: 'image/bmp',
    });

    const bmText = enc.encode('BM this is just plain text longer than 26 bytes');
    expect(inspectSessionImageBytes(bmText)).toEqual({ kind: 'unknown' });

    const tiff = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]);
    expect(inspectSessionImageBytes(tiff)).toEqual({
      kind: 'unsupported-image',
      mimeType: 'image/tiff',
    });

    const cr2 = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x10, 0x00, 0x00, 0x00, 0x43, 0x52]);
    expect(inspectSessionImageBytes(cr2)).toEqual({ kind: 'unknown' });

    const heic = new Uint8Array(24);
    heic[3] = 24;
    heic.set(enc.encode('ftypmif1'), 4);
    heic.set(enc.encode('heic'), 20);
    expect(inspectSessionImageBytes(heic)).toEqual({
      kind: 'unsupported-image',
      mimeType: 'image/heic',
    });

    const avif = new Uint8Array(24);
    avif[3] = 24;
    avif.set(enc.encode('ftypmif1'), 4);
    avif.set(enc.encode('avif'), 16);
    expect(inspectSessionImageBytes(avif)).toEqual({
      kind: 'unsupported-image',
      mimeType: 'image/avif',
    });

    const ico = new Uint8Array([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]);
    expect(inspectSessionImageBytes(ico)).toEqual({
      kind: 'unsupported-image',
      mimeType: 'image/x-icon',
    });
  });

  it('detects known non-image document/markup headers without flagging synthetic test bytes', () => {
    expect(inspectSessionImageBytes(enc.encode('%PDF-1.7'))).toEqual({ kind: 'non-image' });
    expect(inspectSessionImageBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toEqual({
      kind: 'non-image',
    });
    expect(
      inspectSessionImageBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0x20, ...enc.encode('<SVG>')]))
    ).toEqual({ kind: 'non-image' });
    expect(inspectSessionImageBytes(enc.encode('\n  <!DOCTYPE html>'))).toEqual({
      kind: 'non-image',
    });
    expect(inspectSessionImageBytes(enc.encode('<?xml version="1.0"?>'))).toEqual({
      kind: 'non-image',
    });
    expect(inspectSessionImageBytes(enc.encode('<script>alert(1)</script>'))).toEqual({
      kind: 'non-image',
    });
    expect(inspectSessionImageBytes(enc.encode('image'))).toEqual({ kind: 'unknown' });
    expect(inspectSessionImageBytes(new Uint8Array(32))).toEqual({ kind: 'unknown' });
  });

  it('repairs mismatched MIME from Base64 data URLs and whitespace-wrapped payloads', () => {
    const jpegBase64 = '  data:image/png;base64,\n/9j/4AAQ\nSkZJRgAB';
    expect(resolveSessionImageMimeType({ base64: jpegBase64 }, 'image/png')).toBe('image/jpeg');
    expect(resolveSessionImageMimeType({ base64: '!!!not-base64!!!' }, 'image/webp')).toBe(
      'image/webp'
    );
    expect(resolveSessionImageMimeType({ base64: 'AQID' }, 'image/png')).toBe('image/png');
  });

  it('canonicalizes image filenames for the sniffed MIME type', () => {
    expect(renameSessionImageFileNameForMime('qq-copy.png', 'image/jpeg')).toBe('qq-copy.jpg');
    expect(renameSessionImageFileNameForMime('photo.JPEG', 'image/jpeg')).toBe('photo.JPEG');
    expect(renameSessionImageFileNameForMime('clip', 'image/jpeg')).toBe('clip.jpg');
    expect(renameSessionImageFileNameForMime('', 'image/jpeg')).toBe('image.jpg');
  });
});
