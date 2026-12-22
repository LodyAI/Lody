import { describe, expect, it } from 'vitest';
import {
  getSessionImageDraftMaxBytes,
  planSessionImageCompression,
  SESSION_IMAGE_MAX_SIZE_BYTES,
} from '../src/session-image';

const MIB = 1024 * 1024;
const KIB = 1024;

describe('getSessionImageDraftMaxBytes', () => {
  it('allows large JPEG photos up to 50 MiB while gating PNG, WebP, and GIF at 5 MiB', () => {
    expect(getSessionImageDraftMaxBytes('image/jpeg')).toBe(50 * MIB);
    expect(getSessionImageDraftMaxBytes('IMAGE/JPEG')).toBe(50 * MIB);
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
        sizeBytes: SESSION_IMAGE_MAX_SIZE_BYTES + 1,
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
        sizeBytes: SESSION_IMAGE_MAX_SIZE_BYTES + 1,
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
      maxBytes: SESSION_IMAGE_MAX_SIZE_BYTES,
      originalValid: true,
      minSaving: 0.15,
    });

    expect(
      planSessionImageCompression({
        mimeType: 'image/png',
        sizeBytes: SESSION_IMAGE_MAX_SIZE_BYTES + 1024,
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
        sizeBytes: SESSION_IMAGE_MAX_SIZE_BYTES + 1,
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
      maxBytes: SESSION_IMAGE_MAX_SIZE_BYTES,
      originalValid: true,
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
