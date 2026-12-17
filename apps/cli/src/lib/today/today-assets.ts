import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TODAY_IMAGE_COMPRESS_ABOVE_BYTES,
  TODAY_IMAGE_MAX_BYTES,
  TODAY_IMAGE_MAX_SIDE,
  planTodayImageUpload,
  sniffTodayImage,
  type TodayAssetClient,
  type TodayAssetId,
  type TodayImageInfo,
  type TodayImageRef,
} from '@lody/shared';

/**
 * Where a workspace's Today images live (.agents/docs/today-rich-nodes.md §3):
 * the cloud asset service, or this machine's daemon store for local-only workspaces.
 */
export type TodayAssetStore =
  | { transport: 'cloud'; client: TodayAssetClient }
  | { transport: 'local'; machineId: string; dataDir: string };

const WORKSPACE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/u;
const URL_DOWNLOAD_TIMEOUT_MS = 30_000;

const EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const megabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** `<lodyDataDir>/today-assets/<workspaceId>/<assetId>`. */
export function todayLocalAssetPath(
  dataDir: string,
  workspaceId: string,
  assetId: TodayAssetId
): string {
  if (!WORKSPACE_SEGMENT.test(workspaceId)) {
    throw new Error(`Invalid workspace id for the Today image store: ${workspaceId}`);
  }
  return path.join(dataDir, 'today-assets', workspaceId, assetId);
}

export type TodayImageSource = { bytes: Uint8Array; fileName: string };

/** Read a local image file, refusing anything above the 10 MB image limit. */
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
  if (stat.size > TODAY_IMAGE_MAX_BYTES) {
    throw new Error(
      `Image is ${megabytes(stat.size)}; Today images may not exceed 10 MB: ${absolute}`
    );
  }
  return { bytes: new Uint8Array(await fs.readFile(absolute)), fileName: path.basename(absolute) };
}

/** Download an image over http(s), refusing anything above the 10 MB image limit. */
export async function downloadTodayImageUrl(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<TodayImageSource> {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid image URL: ${rawUrl}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`Image URL must use http or https: ${rawUrl}`);
  }
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(URL_DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`Failed to download image (${response.status}): ${url.toString()}`);
  }
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > TODAY_IMAGE_MAX_BYTES) {
    throw new Error(`Image is ${megabytes(declared)}; Today images may not exceed 10 MB.`);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > TODAY_IMAGE_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error('Image exceeds 10 MB; Today images may not exceed 10 MB.');
      }
      chunks.push(value);
    }
  }
  if (total === 0) throw new Error(`Downloaded image is empty: ${url.toString()}`);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const name = decodeURIComponent(url.pathname.split('/').pop() ?? '').trim();
  return { bytes, fileName: name || 'image' };
}

/**
 * Apply the §3 size rules. This CLI carries no image encoder, so an image the
 * rules would compress is refused with its measurements instead.
 */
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
  if (plan.action === 'upload') return info;
  if (plan.action === 'reject' && plan.reason === 'unsupported-type') {
    throw new Error(`Unsupported image type for ${source.fileName}: ${info.mime}`);
  }
  if (plan.action === 'reject') {
    throw new Error(
      `${source.fileName} is ${megabytes(source.bytes.byteLength)}; Today images may not exceed 10 MB.`
    );
  }
  throw new Error(
    `${source.fileName} is ${megabytes(source.bytes.byteLength)} at ${info.width}×${info.height} px. ` +
      `Still images above ${megabytes(TODAY_IMAGE_COMPRESS_ABOVE_BYTES)} or with a side above ${TODAY_IMAGE_MAX_SIDE} px ` +
      'are compressed before upload, and the lody CLI cannot re-encode images; ' +
      `an image at most ${TODAY_IMAGE_MAX_SIDE} px on its longest side and at most ${megabytes(TODAY_IMAGE_COMPRESS_ABOVE_BYTES)} is accepted as is.`
  );
}

export async function putTodayAsset(
  store: TodayAssetStore,
  input: {
    workspaceId: string;
    assetId: TodayAssetId;
    bytes: Uint8Array;
    info: TodayImageInfo;
    fileName: string;
  }
): Promise<void> {
  if (store.transport === 'cloud') {
    await store.client.upload({
      workspaceId: input.workspaceId,
      assetId: input.assetId,
      bytes: input.bytes,
      mime: input.info.mime,
      fileName: input.fileName,
    });
    return;
  }
  const target = todayLocalAssetPath(store.dataDir, input.workspaceId, input.assetId);
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fs.writeFile(target, input.bytes, { mode: 0o600, flag: 'wx' });
}

/**
 * The original bytes of an image and a file that holds them. A local-store image
 * resolves to its store file; a cloud image is downloaded to `out` or a temp file.
 */
export async function fetchTodayAsset(
  store: TodayAssetStore,
  input: { workspaceId: string; image: TodayImageRef; out?: string }
): Promise<{ path: string; bytes: Uint8Array }> {
  const { image } = input;
  if (image.encryption) {
    throw new Error('Images in encrypted workspaces cannot be downloaded by the lody CLI yet.');
  }
  let bytes: Uint8Array;
  let sourcePath: string | undefined;
  if (image.transport === 'local') {
    if (store.transport !== 'local' || store.machineId !== image.machineId) {
      throw new Error(`Image ${image.assetId} is stored on machine ${image.machineId}.`);
    }
    sourcePath = todayLocalAssetPath(store.dataDir, input.workspaceId, image.assetId);
    try {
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
    bytes = await store.client.download({ workspaceId: input.workspaceId, assetId: image.assetId });
  }
  if (input.out) {
    await fs.mkdir(path.dirname(input.out), { recursive: true });
    await fs.writeFile(input.out, bytes);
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

/**
 * A Today context's Web origin and image store: the cloud half when present,
 * else this machine's daemon store (local-only workspaces).
 */
export function composeTodayAssetContext(input: {
  cloud?: { webOrigin: string; assets?: TodayAssetClient };
  dataDir: string;
  machineId: string | null;
}): { webOrigin?: string; assets?: TodayAssetStore } {
  if (input.cloud) {
    return {
      webOrigin: input.cloud.webOrigin,
      ...(input.cloud.assets
        ? { assets: { transport: 'cloud' as const, client: input.cloud.assets } }
        : {}),
    };
  }
  return input.machineId
    ? { assets: { transport: 'local', machineId: input.machineId, dataDir: input.dataDir } }
    : {};
}
