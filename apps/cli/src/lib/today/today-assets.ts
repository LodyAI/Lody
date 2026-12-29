import { promises as fs } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import os from 'node:os';
import path from 'node:path';
import {
  TODAY_IMAGE_COMPRESS_ABOVE_BYTES,
  TODAY_IMAGE_MAX_BYTES,
  TODAY_IMAGE_MAX_INPUT_BYTES,
  TODAY_IMAGE_MAX_SIDE,
  downloadTodayAsset,
  planTodayImageUpload,
  uploadTodayAsset,
  type TodayAssetId,
  type TodayAssetTransport,
  type TodayImageMime,
  type TodayImageRef,
} from '@lody/shared';
import { resolveProxyAgent } from '@/utils/proxy';
import { resolveTodayAsset, storeTodayAsset } from './today-asset-store';

/**
 * Where a workspace's Today images live (.agents/docs/today-rich-nodes.md §3):
 * the cloud asset routes (encrypted chunks in encrypted workspaces), or this
 * machine's daemon store for local-only workspaces.
 */
export type TodayAssetStore =
  | { transport: 'cloud'; assets: TodayAssetTransport; encrypted: boolean }
  | { transport: 'local'; machineId: string; homeDir?: string };

const URL_FETCH_TIMEOUT_MS = 20_000;
const URL_FETCH_MAX_REDIRECTS = 3;
/** MCP returns an inline image only for originals within both bounds (contract §6). */
export const TODAY_INLINE_IMAGE_MAX_BYTES = 1024 * 1024;
export const TODAY_INLINE_IMAGE_MAX_LONG_SIDE = 1568;

const EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const megabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

export type TodayImageSource = { bytes: Uint8Array; fileName: string };

/** Read any local image file the daemon user can read, size-checked before it is read whole. */
export async function readTodayImageFile(
  filePath: string,
  baseDir?: string
): Promise<TodayImageSource> {
  const trimmed = filePath.trim();
  if (!trimmed) throw new Error('Image path is empty.');
  const absolute = baseDir ? path.resolve(baseDir, trimmed) : path.resolve(trimmed);
  let stat;
  try {
    stat = await fs.stat(absolute);
  } catch (error) {
    throw new Error(`Image file not found: ${absolute}`, { cause: error });
  }
  if (!stat.isFile()) throw new Error(`Image path is not a file: ${absolute}`);
  if (stat.size === 0) throw new Error(`Image is empty: ${absolute}`);
  if (stat.size > TODAY_IMAGE_MAX_INPUT_BYTES) {
    throw new Error(`Image is ${megabytes(stat.size)}; inputs over 50 MB are refused: ${absolute}`);
  }
  return { bytes: new Uint8Array(await fs.readFile(absolute)), fileName: path.basename(absolute) };
}

function ipv4Octets(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/u.test(part) ? Number(part) : Number.NaN));
  return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : null;
}

function isPublicIPv4([a, b]: number[]): boolean {
  if (a === undefined || b === undefined) return false;
  if (a === 0 || a === 10 || a === 127) return false; // unspecified, private, loopback
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase().split('%')[0]!;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/u.exec(text);
  if (tail) {
    const octets = ipv4Octets(tail[1]!);
    if (!octets) return null;
    text =
      text.slice(0, -tail[1]!.length) +
      `${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part ? part.split(':') : []);
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...head, ...Array.from({ length: missing }, () => '0'), ...rest].map((group) =>
    /^[0-9a-f]{1,4}$/u.test(group) ? Number.parseInt(group, 16) : Number.NaN
  );
  return groups.length === 8 && groups.every((group) => Number.isFinite(group)) ? groups : null;
}

/**
 * False for loopback, private, link-local, CGNAT, multicast and unspecified
 * addresses, IPv4 and IPv6, including IPv4-mapped/compatible and NAT64 forms.
 */
export function isPublicTodayFetchAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const octets = ipv4Octets(address);
    return octets !== null && isPublicIPv4(octets);
  }
  if (family !== 6) return false;
  const groups = ipv6Groups(address);
  if (!groups) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const embedded = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
  const zeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (zeroPrefix && g5 === 0xffff) return isPublicIPv4(embedded); // IPv4-mapped
  if (zeroPrefix && g5 === 0) {
    if (g6 === 0 && (g7 === 0 || g7 === 1)) return false; // unspecified, loopback
    return isPublicIPv4(embedded); // IPv4-compatible
  }
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPublicIPv4(embedded); // NAT64
  }
  if ((g0 & 0xfe00) === 0xfc00) return false; // unique local (private)
  if ((g0 & 0xffc0) === 0xfe80) return false; // link-local
  if ((g0 & 0xff00) === 0xff00) return false; // multicast
  return true;
}

export type TodayImageFetchOptions = {
  /** Resolves a host to its addresses (default: the system resolver, all addresses). */
  resolve?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  /** Address policy; tests substitute it to reach a loopback server. */
  isAllowedAddress?: (address: string) => boolean;
  timeoutMs?: number;
  proxyFor?: (url: URL) => http.Agent | undefined;
};

const defaultResolve = async (host: string) => await dnsLookup(host, { all: true, verbatim: true });

async function vettedAddress(
  url: URL,
  options: Required<Pick<TodayImageFetchOptions, 'resolve' | 'isAllowedAddress'>>
): Promise<{ address: string; family: number }> {
  const host = url.hostname.replace(/^\[|\]$/gu, '');
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await options.resolve(host);
  if (addresses.length === 0) throw new Error(`Image host did not resolve: ${url.hostname}`);
  const refused = addresses.find((entry) => !options.isAllowedAddress(entry.address));
  if (refused) {
    throw new Error(
      `Image URL host ${url.hostname} resolves to a non-public address (${refused.address}); it is refused.`
    );
  }
  return addresses[0]!;
}

function requestOnce(
  url: URL,
  target: { address: string; family: number },
  signal: AbortSignal,
  proxy: http.Agent | undefined
): Promise<http.IncomingMessage> {
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = client.request(
      url,
      {
        method: 'GET',
        signal,
        // Direct requests are pinned to the vetted address; a proxy resolves the host itself.
        ...(proxy ? { agent: proxy } : { lookup: pinnedLookup(target) }),
        headers: { Accept: 'image/*' },
      },
      resolve
    );
    request.on('error', reject);
    request.end();
  });
}

function pinnedLookup(target: { address: string; family: number }): http.RequestOptions['lookup'] {
  return (_host, options, callback) => {
    if ((options as { all?: boolean }).all) {
      (callback as (error: null, addresses: Array<{ address: string; family: number }>) => void)(
        null,
        [target]
      );
    } else callback(null, target.address, target.family);
  };
}

/** http(s) download under the contract §6 SSRF guards. */
export async function downloadTodayImageUrl(
  rawUrl: string,
  options: TodayImageFetchOptions = {}
): Promise<TodayImageSource> {
  const policy = {
    resolve: options.resolve ?? defaultResolve,
    isAllowedAddress: options.isAllowedAddress ?? isPublicTodayFetchAddress,
  };
  const signal = AbortSignal.timeout(options.timeoutMs ?? URL_FETCH_TIMEOUT_MS);
  const proxyFor =
    options.proxyFor ?? ((target: URL) => resolveProxyAgent(target.toString()).agent);
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid image URL: ${rawUrl}`);
  }
  for (let redirects = 0; ; redirects += 1) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error(`Image URL must use http or https: ${url.toString()}`);
    }
    if (url.username || url.password) throw new Error('Image URL must not carry credentials.');
    const target = await vettedAddress(url, policy);
    const response = await requestOnce(url, target, signal, proxyFor(url));
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400 && response.headers.location) {
      response.resume();
      if (redirects >= URL_FETCH_MAX_REDIRECTS) {
        throw new Error(`Image URL redirected more than ${URL_FETCH_MAX_REDIRECTS} times.`);
      }
      url = new URL(response.headers.location, url);
      continue;
    }
    if (status < 200 || status >= 300) {
      response.resume();
      throw new Error(`Failed to download image (${status}): ${url.toString()}`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      total += chunk.byteLength;
      if (total > TODAY_IMAGE_MAX_INPUT_BYTES) {
        response.destroy();
        throw new Error('Image download exceeds 50 MB; it is refused.');
      }
      chunks.push(chunk);
    }
    if (total === 0) throw new Error(`Downloaded image is empty: ${url.toString()}`);
    let name = '';
    try {
      name = decodeURIComponent(url.pathname.split('/').pop() ?? '').trim();
    } catch {
      name = '';
    }
    return { bytes: new Uint8Array(Buffer.concat(chunks)), fileName: name || 'image' };
  }
}

/** §3 size rules; without an encoder, an image they would compress is refused (owner decision). */
export function checkTodayImageUpload(source: TodayImageSource): TodayImageInfo {
  const info = sniffTodayImage(source.bytes);
  if (!info) {
    throw new Error(`Unsupported image: ${source.fileName} is not a PNG, JPEG, WebP or GIF file.`);
  }
  const plan = planTodayImageUpload({
    mime: info.mime,
    bytes: source.bytes.byteLength,
    width: info.width,
    height: info.height,
    animated: info.animated,
  });
  if (plan.action === 'upload' && source.bytes.byteLength <= TODAY_IMAGE_MAX_BYTES) return info;
  if (plan.action === 'reject' && plan.reason === 'unsupported-type') {
    throw new Error(`Unsupported image type for ${source.fileName}: ${info.mime}`);
  }
  if (plan.action !== 'compress') {
    throw new Error(
      `${source.fileName} is ${megabytes(source.bytes.byteLength)}; Today images may not exceed 10 MB.`
    );
  }
  throw new Error(
    `${source.fileName} is ${megabytes(source.bytes.byteLength)} at ${info.width}×${info.height} px. ` +
      `Images above ${megabytes(TODAY_IMAGE_COMPRESS_ABOVE_BYTES)}, above ${TODAY_IMAGE_MAX_SIDE} px on a side ` +
      '(16384 px for long screenshots) or above 16 megapixels are compressed before upload; ' +
      'the Node lody CLI has no image encoder and refuses them, while the Rust daemon compresses them.'
  );
}

export function isTodayImageInlineable(
  image: Pick<TodayImageRef, 'width' | 'height'>,
  bytes: number
) {
  return (
    bytes <= TODAY_INLINE_IMAGE_MAX_BYTES &&
    Math.max(image.width, image.height) <= TODAY_INLINE_IMAGE_MAX_LONG_SIDE
  );
}

export async function putTodayAsset(
  store: TodayAssetStore,
  input: { workspaceId: string; assetId: TodayAssetId; bytes: Uint8Array; mime: TodayImageMime }
): Promise<{ encryption?: string }> {
  if (store.transport === 'cloud') {
    return await uploadTodayAsset({
      transport: store.assets,
      workspaceId: input.workspaceId,
      assetId: input.assetId,
      mime: input.mime,
      bytes: input.bytes,
      encrypted: store.encrypted,
    });
  }
  await storeTodayAsset({
    workspaceId: input.workspaceId,
    assetId: input.assetId,
    bytes: Buffer.from(input.bytes),
    ...(store.homeDir ? { homeDir: store.homeDir } : {}),
  });
  return {};
}

/**
 * The original bytes of an image and a file that holds them. A local-store image
 * resolves to its store file; a cloud image is downloaded (and decrypted) to
 * `out` or a temp file.
 */
export async function fetchTodayAsset(
  store: TodayAssetStore,
  input: { workspaceId: string; image: TodayImageRef; out?: string }
): Promise<{ path: string; bytes: Uint8Array }> {
  const { image } = input;
  let bytes: Uint8Array;
  let sourcePath: string | undefined;
  if (image.transport === 'local') {
    if (store.transport !== 'local' || store.machineId !== image.machineId) {
      throw new Error(`Image ${image.assetId} is stored on machine ${image.machineId}.`);
    }
    try {
      sourcePath = await resolveTodayAsset({
        workspaceId: input.workspaceId,
        assetId: image.assetId,
        ...(store.homeDir ? { homeDir: store.homeDir } : {}),
      });
      bytes = new Uint8Array(await fs.readFile(sourcePath));
    } catch (error) {
      throw new Error(`Image ${image.assetId} is missing from this machine's store.`, {
        cause: error,
      });
    }
  } else {
    if (store.transport !== 'cloud') {
      throw new Error(`Image ${image.assetId} is stored in Lody cloud, which is not configured.`);
    }
    bytes = await downloadTodayAsset({
      transport: store.assets,
      workspaceId: input.workspaceId,
      image,
    });
  }
  if (input.out) {
    await fs.mkdir(path.dirname(input.out), { recursive: true });
    await fs.writeFile(input.out, bytes, { mode: image.encryption ? 0o600 : 0o644 });
    if (image.encryption && process.platform !== 'win32') await fs.chmod(input.out, 0o600);
    return { path: input.out, bytes };
  }
  if (sourcePath) return { path: sourcePath, bytes };
  const temporary = path.join(
    os.tmpdir(),
    'lody-today-assets',
    input.workspaceId.replace(/[^A-Za-z0-9_-]/gu, '_'),
    `${image.assetId}.${EXTENSION_BY_MIME[image.mime] ?? 'bin'}`
  );
  await fs.mkdir(path.dirname(temporary), { recursive: true, mode: 0o700 });
  await fs.writeFile(temporary, bytes, { mode: 0o600 });
  return { path: temporary, bytes };
}

export function composeTodayAssetContext(input: {
  cloud?: { webOrigin: string; assets?: TodayAssetTransport };
  encrypted: boolean;
  machineId: string | null;
}): { webOrigin?: string; assets?: TodayAssetStore } {
  if (input.cloud) {
    return {
      webOrigin: input.cloud.webOrigin,
      ...(input.cloud.assets
        ? {
            assets: {
              transport: 'cloud' as const,
              assets: input.cloud.assets,
              encrypted: input.encrypted,
            },
          }
        : {}),
    };
  }
  return input.machineId ? { assets: { transport: 'local', machineId: input.machineId } } : {};
}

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
