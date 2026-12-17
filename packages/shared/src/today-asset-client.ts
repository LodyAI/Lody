import { WORKSPACE_API_PATH_PREFIX } from './session-image';
import {
  TODAY_IMAGE_MAX_BYTES,
  isTodayAssetId,
  type TodayAssetId,
  type TodayImageMime,
} from './today-rich-node';

/**
 * Today image assets over the cloud protocol (.agents/docs/today-rich-nodes.md §3):
 * plaintext upload and original download. Platform-neutral: callers inject `fetch`
 * and the bearer token. Encrypted workspaces use the chunk routes, not this client.
 */

export const getTodayAssetUploadApiPath = (workspaceId: string): string =>
  `${WORKSPACE_API_PATH_PREFIX}/${encodeURIComponent(workspaceId)}/today-assets/upload`;

export const getTodayAssetApiPath = (workspaceId: string, assetId: TodayAssetId): string =>
  `${WORKSPACE_API_PATH_PREFIX}/${encodeURIComponent(workspaceId)}/today-assets/${encodeURIComponent(assetId)}`;

export type TodayAssetClientOptions = {
  /** API origin, such as the CLI's server URL; no trailing path. */
  baseUrl: string;
  token: () => string | Promise<string>;
  fetch?: typeof fetch;
};

export type TodayAssetClient = {
  upload(input: {
    workspaceId: string;
    assetId: TodayAssetId;
    bytes: Uint8Array;
    mime: TodayImageMime;
    fileName: string;
    signal?: AbortSignal;
  }): Promise<void>;
  /** The original bytes; refuses a body above the 10 MB image limit. */
  download(input: {
    workspaceId: string;
    assetId: TodayAssetId;
    signal?: AbortSignal;
  }): Promise<Uint8Array>;
};

async function failure(response: Response, action: string): Promise<Error> {
  const body = await response.text().catch(() => '');
  const detail = body ? `: ${body.slice(0, 200)}` : '';
  return new Error(`Failed to ${action} Today image (${response.status})${detail}`);
}

export function createTodayAssetClient(options: TodayAssetClientOptions): TodayAssetClient {
  const base = options.baseUrl.trim().replace(/\/+$/u, '');
  if (!base) throw new Error('Today image storage is unavailable: no server URL is configured.');
  const fetchImpl = options.fetch ?? fetch;
  return {
    upload: async ({ workspaceId, assetId, bytes, mime, fileName, signal }) => {
      if (!isTodayAssetId(assetId)) throw new Error(`Invalid Today asset id: ${assetId}`);
      if (bytes.byteLength > TODAY_IMAGE_MAX_BYTES) {
        throw new Error('Today images may not exceed 10 MB.');
      }
      const form = new FormData();
      form.set('assetId', assetId);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      form.set('file', new Blob([copy], { type: mime }), fileName);
      const response = await fetchImpl(`${base}${getTodayAssetUploadApiPath(workspaceId)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await options.token()}` },
        body: form,
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) throw await failure(response, 'upload');
    },
    download: async ({ workspaceId, assetId, signal }) => {
      if (!isTodayAssetId(assetId)) throw new Error(`Invalid Today asset id: ${assetId}`);
      const response = await fetchImpl(`${base}${getTodayAssetApiPath(workspaceId, assetId)}`, {
        headers: { Authorization: `Bearer ${await options.token()}` },
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) throw await failure(response, 'download');
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > TODAY_IMAGE_MAX_BYTES) {
        throw new Error('Downloaded Today image exceeds the 10 MB limit.');
      }
      return bytes;
    },
  };
}

// ---------------------------------------------------------------------------
// Image headers

export type TodayImageInfo = {
  mime: TodayImageMime;
  width: number;
  height: number;
  /** GIF with more than one frame, or an animated WebP. */
  animated: boolean;
};

const startsWith = (bytes: Uint8Array, prefix: readonly number[], at = 0) =>
  prefix.every((value, index) => bytes[at + index] === value);
const ascii = (bytes: Uint8Array, at: number, text: string) =>
  startsWith(
    bytes,
    [...text].map((char) => char.charCodeAt(0)),
    at
  );

function u16be(bytes: Uint8Array, at: number): number {
  return ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
}
function u16le(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
}
function u24le(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8) | ((bytes[at + 2] ?? 0) << 16);
}
function u32be(bytes: Uint8Array, at: number): number {
  return (
    (((bytes[at] ?? 0) << 24) >>> 0) +
    ((bytes[at + 1] ?? 0) << 16) +
    ((bytes[at + 2] ?? 0) << 8) +
    (bytes[at + 3] ?? 0)
  );
}

/** Frame count of a GIF, or null when its block structure is malformed. */
function gifFrameCount(bytes: Uint8Array): number | null {
  let at = 13;
  const flags = bytes[10] ?? 0;
  if (flags & 0x80) at += 3 * 2 ** ((flags & 0x07) + 1);
  const skipSubBlocks = () => {
    while (at < bytes.length) {
      const size = bytes[at]!;
      at += 1;
      if (size === 0) return true;
      at += size;
    }
    return false;
  };
  let frames = 0;
  while (at < bytes.length) {
    const marker = bytes[at]!;
    if (marker === 0x3b) return frames;
    if (marker === 0x21) {
      at += 2;
      if (!skipSubBlocks()) return null;
    } else if (marker === 0x2c) {
      frames += 1;
      if (frames > 1) return frames;
      const local = bytes[at + 9] ?? 0;
      at += 10;
      if (local & 0x80) at += 3 * 2 ** ((local & 0x07) + 1);
      at += 1;
      if (!skipSubBlocks()) return null;
    } else {
      return null;
    }
  }
  return null;
}

/** Type and intrinsic size from an image's header bytes, or null when it is not a supported image. */
export function sniffTodayImage(bytes: Uint8Array): TodayImageInfo | null {
  let info: Omit<TodayImageInfo, 'animated'> & { animated?: boolean };
  if (
    startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) &&
    ascii(bytes, 12, 'IHDR')
  ) {
    info = { mime: 'image/png', width: u32be(bytes, 16), height: u32be(bytes, 20) };
  } else if (ascii(bytes, 0, 'GIF87a') || ascii(bytes, 0, 'GIF89a')) {
    const frames = gifFrameCount(bytes);
    info = {
      mime: 'image/gif',
      width: u16le(bytes, 6),
      height: u16le(bytes, 8),
      // A GIF whose frames cannot be counted is treated as animated (uploaded unchanged).
      animated: frames === null || frames > 1,
    };
  } else if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) {
    if (ascii(bytes, 12, 'VP8X')) {
      info = {
        mime: 'image/webp',
        width: 1 + u24le(bytes, 24),
        height: 1 + u24le(bytes, 27),
        animated: ((bytes[20] ?? 0) & 0x02) !== 0,
      };
    } else if (ascii(bytes, 12, 'VP8L')) {
      const b1 = bytes[22] ?? 0;
      const b2 = bytes[23] ?? 0;
      const b3 = bytes[24] ?? 0;
      info = {
        mime: 'image/webp',
        width: 1 + ((bytes[21] ?? 0) | ((b1 & 0x3f) << 8)),
        height: 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)),
      };
    } else if (ascii(bytes, 12, 'VP8 ')) {
      info = {
        mime: 'image/webp',
        width: u16le(bytes, 26) & 0x3fff,
        height: u16le(bytes, 28) & 0x3fff,
      };
    } else {
      return null;
    }
  } else if (startsWith(bytes, [0xff, 0xd8])) {
    let at = 2;
    let found: { width: number; height: number } | null = null;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) return null;
      const marker = bytes[at + 1]!;
      if (marker === 0xff) {
        at += 1;
        continue;
      }
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        at += 2;
        continue;
      }
      const length = u16be(bytes, at + 2);
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        found = { height: u16be(bytes, at + 5), width: u16be(bytes, at + 7) };
        break;
      }
      if (length < 2) return null;
      at += 2 + length;
    }
    if (!found) return null;
    info = { mime: 'image/jpeg', ...found };
  } else {
    return null;
  }
  if (!(info.width > 0) || !(info.height > 0)) return null;
  return { ...info, animated: info.animated ?? false };
}
