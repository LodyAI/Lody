import { SESSION_IMAGE_ALLOWED_MIME_TYPES } from './ai';

/**
 * Pure JavaScript/TypeScript image container sniffing and MIME reconciliation
 * shared across browser, Electron, and Node CLI without Node built-ins.
 *
 * Invariants (keep in parity with `apps/cli-rs/crates/ports/src/image_sniff.rs`):
 * - Inspection reads at most `SESSION_IMAGE_SNIFF_MAX_BYTES` (64 KiB) from the
 *   leading bytes; it cannot prove full-file decode validity or reject polyglots.
 * - Magic bytes matching an allowed raster format (`png`, `jpeg`, `webp`, `gif`)
 *   always override declared MIME hints and canonicalize filename extensions.
 * - Known non-image document/active markup headers (`%PDF-`, ZIP, BOM + whitespace
 *   + `<svg`/`<?xml`/`<!doctype`/`<html`/`<script`) and recognized non-allowlisted
 *   rasters (`bmp`, `tiff`, `avif`, `heic`, `heif`, `x-icon`) are flagged explicitly
 *   so ingress rejects or degrades them before decode or upload.
 * - Unrecognized leading bytes return `{ kind: 'unknown' }` (and
 *   `resolveSessionImageMimeType` falls back to normalized declared hints, then
 *   `'image/png'`) so synthetic test payloads and legacy blobs keep working.
 */

export type AllowedSessionImageMimeType = (typeof SESSION_IMAGE_ALLOWED_MIME_TYPES)[number];

export type UnsupportedRasterImageMimeType =
  | 'image/bmp'
  | 'image/tiff'
  | 'image/avif'
  | 'image/heic'
  | 'image/heif'
  | 'image/x-icon';

export type SessionImageInspection =
  | {
      readonly kind: 'allowed';
      readonly mimeType: AllowedSessionImageMimeType;
      readonly animated: boolean;
      readonly width?: number;
      readonly height?: number;
    }
  | {
      readonly kind: 'unsupported-image';
      readonly mimeType: UnsupportedRasterImageMimeType;
    }
  | { readonly kind: 'non-image' }
  | { readonly kind: 'unknown' };

/** Maximum leading bytes inspected when sniffing headers, dimensions, and animation chunks. */
export const SESSION_IMAGE_SNIFF_MAX_BYTES = 64 * 1024;

export const SESSION_IMAGE_MIME_TYPE_BY_EXTENSION: Readonly<
  Partial<Record<string, AllowedSessionImageMimeType>>
> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

const IMAGE_EXTENSIONS_BY_MIME: Record<
  AllowedSessionImageMimeType,
  readonly [string, ...string[]]
> = {
  'image/webp': ['webp'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/gif': ['gif'],
};

export const SESSION_IMAGE_CANONICAL_EXTENSION_BY_MIME: Readonly<
  Record<AllowedSessionImageMimeType, string>
> = {
  'image/png': IMAGE_EXTENSIONS_BY_MIME['image/png'][0],
  'image/jpeg': IMAGE_EXTENSIONS_BY_MIME['image/jpeg'][0],
  'image/webp': IMAGE_EXTENSIONS_BY_MIME['image/webp'][0],
  'image/gif': IMAGE_EXTENSIONS_BY_MIME['image/gif'][0],
};

const ALLOWED_IMAGE_MIME_SET: ReadonlySet<string> = new Set(SESSION_IMAGE_ALLOWED_MIME_TYPES);
const VALID_DIB_HEADER_SIZES = new Set([12, 40, 52, 56, 64, 108, 124]);

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_DECODE_TABLE = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
  BASE64_DECODE_TABLE[BASE64_ALPHABET.charCodeAt(i)] = i;
}

function bytesStartWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function asciiAt(bytes: Uint8Array, offset: number, expected: string): boolean {
  if (offset < 0 || offset + expected.length > bytes.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[offset + i] !== expected.charCodeAt(i)) return false;
  }
  return true;
}

function asciiLowerAt(bytes: Uint8Array, offset: number, expectedLower: string): boolean {
  if (offset < 0 || offset + expectedLower.length > bytes.length) return false;
  for (let i = 0; i < expectedLower.length; i += 1) {
    let code = bytes[offset + i] ?? 0;
    if (code >= 0x41 && code <= 0x5a) code += 32;
    if (code !== expectedLower.charCodeAt(i)) return false;
  }
  return true;
}

function readAsciiFourCC(bytes: Uint8Array, offset: number): string {
  if (offset < 0 || offset + 4 > bytes.length) return '';
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0
  );
}

function readU16Be(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readU16Le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readU24Le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
}

function readU32Be(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) >>> 0) +
    ((bytes[offset + 1] ?? 0) << 16) +
    ((bytes[offset + 2] ?? 0) << 8) +
    (bytes[offset + 3] ?? 0)
  );
}

function readU32Le(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function isKnownNonImageBytes(bytes: Uint8Array): boolean {
  if (bytesStartWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return true;
  }
  if (
    bytesStartWith(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
    bytesStartWith(bytes, [0x50, 0x4b, 0x05, 0x06])
  ) {
    return true;
  }
  let offset = 0;
  if (bytesStartWith(bytes, [0xef, 0xbb, 0xbf])) {
    offset = 3;
  }
  while (offset < bytes.length) {
    const byte = bytes[offset] ?? 0;
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
      offset += 1;
      continue;
    }
    break;
  }
  return (
    asciiLowerAt(bytes, offset, '<svg') ||
    asciiLowerAt(bytes, offset, '<?xml') ||
    asciiLowerAt(bytes, offset, '<!doctype') ||
    asciiLowerAt(bytes, offset, '<html') ||
    asciiLowerAt(bytes, offset, '<script')
  );
}

function isAnimatedPng(bytes: Uint8Array): boolean {
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const chunkLength = readU32Be(bytes, offset);
    if (asciiAt(bytes, offset + 4, 'acTL')) return true;
    if (asciiAt(bytes, offset + 4, 'IDAT')) return false;
    if (chunkLength > bytes.length - offset - 12) break;
    offset += 12 + chunkLength;
  }
  return false;
}

function isAnimatedWebp(bytes: Uint8Array): boolean {
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkSize = readU32Le(bytes, offset + 4);
    if (asciiAt(bytes, offset, 'VP8X') && offset + 9 <= bytes.length) {
      if (((bytes[offset + 8] ?? 0) & 0x02) !== 0) return true;
    } else if (asciiAt(bytes, offset, 'ANIM')) {
      return true;
    }
    const payload = chunkSize + (chunkSize & 1);
    if (payload > bytes.length - offset - 8) break;
    offset += 8 + payload;
  }
  return false;
}

function sniffAllowedRaster(
  bytes: Uint8Array
): Extract<SessionImageInspection, { kind: 'allowed' }> | null {
  if (bytesStartWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    const animated = isAnimatedPng(bytes);
    if (bytes.length >= 24 && asciiAt(bytes, 12, 'IHDR')) {
      const width = readU32Be(bytes, 16);
      const height = readU32Be(bytes, 20);
      if (width > 0 && height > 0) {
        return { kind: 'allowed', mimeType: 'image/png', animated, width, height };
      }
    }
    return { kind: 'allowed', mimeType: 'image/png', animated };
  }

  if (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')) {
    if (bytes.length >= 10) {
      const width = readU16Le(bytes, 6);
      const height = readU16Le(bytes, 8);
      if (width > 0 && height > 0) {
        return { kind: 'allowed', mimeType: 'image/gif', animated: true, width, height };
      }
    }
    return { kind: 'allowed', mimeType: 'image/gif', animated: true };
  }

  if (bytes.length >= 12 && asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) {
    const animated = isAnimatedWebp(bytes);
    if (bytes.length >= 30 && asciiAt(bytes, 12, 'VP8X')) {
      const width = 1 + readU24Le(bytes, 24);
      const height = 1 + readU24Le(bytes, 27);
      if (width > 0 && height > 0) {
        return { kind: 'allowed', mimeType: 'image/webp', animated, width, height };
      }
    } else if (bytes.length >= 25 && asciiAt(bytes, 12, 'VP8L')) {
      const b1 = bytes[22] ?? 0;
      const b2 = bytes[23] ?? 0;
      const b3 = bytes[24] ?? 0;
      const width = 1 + ((bytes[21] ?? 0) | ((b1 & 0x3f) << 8));
      const height = 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      if (width > 0 && height > 0) {
        return { kind: 'allowed', mimeType: 'image/webp', animated, width, height };
      }
    } else if (bytes.length >= 30 && asciiAt(bytes, 12, 'VP8 ')) {
      const width = readU16Le(bytes, 26) & 0x3fff;
      const height = readU16Le(bytes, 28) & 0x3fff;
      if (width > 0 && height > 0) {
        return { kind: 'allowed', mimeType: 'image/webp', animated, width, height };
      }
    }
    return { kind: 'allowed', mimeType: 'image/webp', animated };
  }

  if (bytesStartWith(bytes, [0xff, 0xd8, 0xff])) {
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) break;
      const marker = bytes[at + 1]!;
      if (marker === 0xff) {
        at += 1;
        continue;
      }
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        at += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const length = readU16Be(bytes, at + 2);
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        const height = readU16Be(bytes, at + 5);
        const width = readU16Be(bytes, at + 7);
        if (width > 0 && height > 0) {
          return { kind: 'allowed', mimeType: 'image/jpeg', animated: false, width, height };
        }
        break;
      }
      if (length < 2) break;
      at += 2 + length;
    }
    return { kind: 'allowed', mimeType: 'image/jpeg', animated: false };
  }

  return null;
}

function sniffUnsupportedRaster(bytes: Uint8Array): UnsupportedRasterImageMimeType | null {
  if (
    bytes.length >= 26 &&
    bytes[0] === 0x42 &&
    bytes[1] === 0x4d &&
    bytes[6] === 0x00 &&
    bytes[7] === 0x00 &&
    bytes[8] === 0x00 &&
    bytes[9] === 0x00 &&
    VALID_DIB_HEADER_SIZES.has(readU32Le(bytes, 14))
  ) {
    return 'image/bmp';
  }

  if (
    bytes.length >= 10 &&
    (bytesStartWith(bytes, [0x49, 0x49, 0x2a, 0x00]) ||
      bytesStartWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])) &&
    !(bytes[8] === 0x43 && bytes[9] === 0x52)
  ) {
    return 'image/tiff';
  }

  if (bytes.length >= 16 && asciiAt(bytes, 4, 'ftyp')) {
    const boxSize = readU32Be(bytes, 0);
    if (boxSize >= 16) {
      const scanEnd = Math.min(bytes.length, boxSize);
      const brands: string[] = [readAsciiFourCC(bytes, 8)];
      for (let offset = 16; offset + 4 <= scanEnd; offset += 4) {
        brands.push(readAsciiFourCC(bytes, offset));
      }
      if (brands.some((brand) => brand === 'avif' || brand === 'avis')) {
        return 'image/avif';
      }
      if (
        brands.some(
          (brand) => brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'hevx'
        )
      ) {
        return 'image/heic';
      }
      if (
        brands.some(
          (brand) =>
            brand === 'mif1' ||
            brand === 'msf1' ||
            brand === 'heif' ||
            brand === 'heim' ||
            brand === 'heis'
        )
      ) {
        return 'image/heif';
      }
    }
  }

  if (
    bytes.length >= 6 &&
    (bytesStartWith(bytes, [0x00, 0x00, 0x01, 0x00]) ||
      bytesStartWith(bytes, [0x00, 0x00, 0x02, 0x00])) &&
    readU16Le(bytes, 4) > 0
  ) {
    return 'image/x-icon';
  }

  return null;
}

function decodeBase64Prefix(base64: string, maxDecodedBytes = 48): Uint8Array {
  if (maxDecodedBytes <= 0) return new Uint8Array(0);
  let start = 0;
  while (start < base64.length) {
    const code = base64.charCodeAt(start);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      start += 1;
      continue;
    }
    break;
  }
  if (start + 5 <= base64.length && base64.slice(start, start + 5).toLowerCase() === 'data:') {
    const commaSearchEnd = Math.min(base64.length, start + 128);
    const commaIndex = base64.indexOf(',', start + 5);
    if (commaIndex >= 0 && commaIndex < commaSearchEnd) {
      start = commaIndex + 1;
    }
  }

  const maxChars = Math.ceil(maxDecodedBytes / 3) * 4;
  const sextets: number[] = [];
  for (let i = start; i < base64.length && sextets.length < maxChars; i += 1) {
    const code = base64.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      continue;
    }
    if (code === 0x3d) {
      break;
    }
    const value = code < 128 ? BASE64_DECODE_TABLE[code] : -1;
    if (value === undefined || value < 0) {
      return new Uint8Array(0);
    }
    sextets.push(value);
  }

  if (sextets.length < 2) return new Uint8Array(0);
  const out: number[] = [];
  for (let i = 0; i + 1 < sextets.length && out.length < maxDecodedBytes; i += 4) {
    const a = sextets[i]!;
    const b = sextets[i + 1]!;
    out.push(((a << 2) | (b >> 4)) & 0xff);
    if (i + 2 < sextets.length && out.length < maxDecodedBytes) {
      const c = sextets[i + 2]!;
      out.push((((b & 0x0f) << 4) | (c >> 2)) & 0xff);
      if (i + 3 < sextets.length && out.length < maxDecodedBytes) {
        const d = sextets[i + 3]!;
        out.push((((c & 0x03) << 6) | d) & 0xff);
      }
    }
  }
  return Uint8Array.from(out);
}

/**
 * Internal MIME hint normalizer shared with `session-image.ts` (not exported from package root).
 * Strips parameters, lowercases, and maps `image/jpg` / `image/pjpeg` to `image/jpeg`.
 */
export function normalizeImageMimeHint(mimeType?: string | null): string | null {
  if (!mimeType) return null;
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!base) return null;
  if (base === 'image/jpg' || base === 'image/pjpeg') return 'image/jpeg';
  return base;
}

/**
 * Parses a declared MIME hint into an allowlisted session image MIME type,
 * returning `null` for empty or non-allowlisted hints.
 */
export function parseAllowedSessionImageMimeType(
  mimeType?: string | null
): AllowedSessionImageMimeType | null {
  const normalized = normalizeImageMimeHint(mimeType);
  if (!normalized || !ALLOWED_IMAGE_MIME_SET.has(normalized)) return null;
  return normalized as AllowedSessionImageMimeType;
}

/**
 * Single deep container sniffer: rejects active/document non-image headers,
 * parses allowed session rasters with dimensions and animation state,
 * classifies common unsupported rasters with structural guards, and returns
 * `{ kind: 'unknown' }` for unrecognized leading bytes.
 */
export function inspectSessionImageBytes(bytes: Uint8Array): SessionImageInspection {
  if (isKnownNonImageBytes(bytes)) {
    return { kind: 'non-image' };
  }
  const allowed = sniffAllowedRaster(bytes);
  if (allowed) {
    return allowed;
  }
  const unsupported = sniffUnsupportedRaster(bytes);
  if (unsupported) {
    return { kind: 'unsupported-image', mimeType: unsupported };
  }
  return { kind: 'unknown' };
}

/**
 * Resolves an allowlisted session image MIME type for storage, download, and
 * wire-egress self-healing. Leading bytes win when they match an allowed raster;
 * otherwise the first allowlisted declared hint is used (skipping generic hints
 * like `application/octet-stream`), defaulting to `'image/png'`.
 */
export function resolveSessionImageMimeType(
  source: Uint8Array | { readonly base64: string },
  ...declaredHints: readonly (string | null | undefined)[]
): AllowedSessionImageMimeType {
  const bytes = source instanceof Uint8Array ? source : decodeBase64Prefix(source.base64, 48);
  const allowed = sniffAllowedRaster(bytes);
  if (allowed) {
    return allowed.mimeType;
  }
  for (const hint of declaredHints) {
    const parsed = parseAllowedSessionImageMimeType(hint);
    if (parsed) return parsed;
  }
  return 'image/png';
}

/** Canonicalizes a filename extension to match an allowlisted session image MIME type. */
export function renameSessionImageFileNameForMime(
  fileName: string,
  mimeType: AllowedSessionImageMimeType
): string {
  const extensions = IMAGE_EXTENSIONS_BY_MIME[mimeType];
  const targetExt = extensions[0];

  const trimmed = fileName.trim();
  if (!trimmed) return `image.${targetExt}`;

  const dotIndex = trimmed.lastIndexOf('.');
  if (dotIndex > 0 && dotIndex < trimmed.length - 1) {
    const currentExt = trimmed.slice(dotIndex + 1).toLowerCase();
    if (extensions.includes(currentExt)) return trimmed;
    return `${trimmed.slice(0, dotIndex)}.${targetExt}`;
  }
  return `${trimmed}.${targetExt}`;
}
