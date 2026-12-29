/**
 * Today image asset routes for the self-host backend, mirroring the hosted
 * server (`backend/server/src/today-asset-{route,server}.ts`, loro-dev/lody#4720)
 * and `.agents/docs/today-rich-nodes.md` §3:
 *
 * - `POST /api/workspaces/:ws/today-assets/upload` (workspace bearer): one image
 *   per assetId, first write wins (201 created, 200 for a repeat), 400 for a bad
 *   id, MIME type, extension or magic bytes, 413 above 10 MB.
 * - `GET /api/workspaces/:ws/today-assets/:assetId[/thumbnail]` (workspace bearer).
 *   The self-host backend has no image resizer, so a thumbnail is the original.
 * - `PUT|GET /api/workspaces/:ws/today-assets/:assetId/chunks/:n` (encrypted
 *   attachment grant only): n in 0..2, at most 4 MiB + 16 bytes, overwrites allowed.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

export const TODAY_ASSET_MAX_BYTES = 10 * 1024 * 1024;
export const TODAY_ASSET_CHUNK_MAX_BYTES = 4 * 1024 * 1024 + 16;
const TODAY_ASSET_MAX_CHUNKS = 3;
const TODAY_ASSET_ID_PATTERN = /^ta_[0-9A-HJKMNP-TV-Z]{26}$/;
const ALLOWED_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const ALLOWED_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
const ROUTE = /^\/api\/workspaces\/([^/]+)\/today-assets\/(.+)$/;
const ASSET_PATH = /^([^/]+)(?:\/(thumbnail)|\/chunks\/([^/]+))?$/;

export type TodayAssetRoute =
  | { kind: 'upload'; workspaceId: string }
  | { kind: 'download' | 'thumbnail'; workspaceId: string; assetId: string }
  | { kind: 'chunk'; workspaceId: string; assetId: string; index: number }
  | { kind: 'invalid'; workspaceId: string };

export function parseTodayAssetRoute(pathname: string): TodayAssetRoute | null {
  const match = pathname.match(ROUTE);
  if (!match) return null;
  const workspaceId = decodeURIComponent(match[1]!);
  const rest = match[2]!;
  if (rest === 'upload') return { kind: 'upload', workspaceId };
  const asset = rest.match(ASSET_PATH);
  const assetId = asset?.[1] ?? '';
  if (!asset || !TODAY_ASSET_ID_PATTERN.test(assetId)) return { kind: 'invalid', workspaceId };
  if (asset[2]) return { kind: 'thumbnail', workspaceId, assetId };
  if (asset[3] === undefined) return { kind: 'download', workspaceId, assetId };
  if (!/^\d$/.test(asset[3]) || Number(asset[3]) >= TODAY_ASSET_MAX_CHUNKS) {
    return { kind: 'invalid', workspaceId };
  }
  return { kind: 'chunk', workspaceId, assetId, index: Number(asset[3]) };
}

type StoredAsset = { mime: string; bytes: Buffer };

/** In-memory bucket shared by the plaintext and the chunk routes of one backend. */
export function createTodayAssetStore() {
  const assets = new Map<string, StoredAsset>();
  const chunks = new Map<string, Buffer>();
  return {
    assets,
    chunks,
    clear() {
      assets.clear();
      chunks.clear();
    },
  };
}
export type TodayAssetStore = ReturnType<typeof createTodayAssetStore>;

const send = (res: ServerResponse, status: number, body: unknown) => {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
};
const fail = (res: ServerResponse, status: number, error: string) =>
  send(res, status, { success: false, error });

function magicMatches(bytes: Buffer, mime: string): boolean {
  const at = (offset: number, expected: number[]) =>
    bytes.length >= offset + expected.length && expected.every((b, i) => bytes[offset + i] === b);
  switch (mime) {
    case 'image/png':
      return at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/jpeg':
      return at(0, [0xff, 0xd8, 0xff]);
    case 'image/gif':
      return (
        at(0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || at(0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
      );
    case 'image/webp':
      return at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50]);
    default:
      return false;
  }
}

function extensionAllowed(fileName: string): boolean {
  const lower = fileName.trim().toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0 || dot === lower.length - 1) return true;
  return ALLOWED_EXTENSIONS.has(lower.slice(dot + 1));
}

const assetKey = (workspaceId: string, assetId: string) => `${workspaceId}/${assetId}`;
const chunkKey = (workspaceId: string, assetId: string, index: number) =>
  `${assetKey(workspaceId, assetId)}/c${index}`;

/**
 * Plaintext routes (`upload`, `download`, `thumbnail`) after the caller checked the
 * workspace bearer. `body` is the raw request body (already read for upload).
 */
export async function handleTodayAssetPlaintext(
  store: TodayAssetStore,
  route: TodayAssetRoute,
  req: IncomingMessage,
  res: ServerResponse,
  body: Buffer
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (route.kind === 'invalid') return fail(res, 400, 'Invalid Today asset path');
  if (route.kind === 'upload') {
    if (method !== 'POST') return fail(res, 405, 'Method not allowed');
    if (body.length > TODAY_ASSET_MAX_BYTES + 64 * 1024) {
      return fail(res, 413, 'Image must be <= 10MB');
    }
    let form: FormData;
    try {
      form = await new Request('http://selfhost/today-assets/upload', {
        method: 'POST',
        headers: { 'content-type': String(req.headers['content-type'] ?? '') },
        body: new Uint8Array(body),
      }).formData();
    } catch {
      return fail(res, 400, 'Invalid multipart form data');
    }
    const rawAssetId = form.get('assetId');
    const assetId = typeof rawAssetId === 'string' ? rawAssetId.trim() : '';
    if (!TODAY_ASSET_ID_PATTERN.test(assetId)) {
      return fail(res, 400, assetId ? 'Invalid assetId' : 'Missing assetId');
    }
    const file = form.get('file');
    if (!(file instanceof File)) return fail(res, 400, 'Missing image file');
    const mime = file.type.trim().toLowerCase();
    if (!ALLOWED_MIME.has(mime)) return fail(res, 400, 'Unsupported image mime type');
    if (!extensionAllowed(file.name || 'image')) {
      return fail(res, 400, 'Unsupported image file extension');
    }
    if (file.size <= 0) return fail(res, 400, 'Image is empty');
    if (file.size > TODAY_ASSET_MAX_BYTES) return fail(res, 413, 'Image must be <= 10MB');
    const key = assetKey(route.workspaceId, assetId);
    const existing = store.assets.get(key);
    if (existing) {
      return send(res, 200, {
        success: true,
        asset: { assetId, mime: existing.mime, bytes: existing.bytes.length },
      });
    }
    const bytes = Buffer.from(await file.arrayBuffer());
    if (!magicMatches(bytes, mime)) {
      return fail(res, 400, 'Image content does not match mime type');
    }
    store.assets.set(key, { mime, bytes });
    return send(res, 201, { success: true, asset: { assetId, mime, bytes: bytes.length } });
  }
  if (route.kind === 'chunk') return fail(res, 400, 'Invalid Today asset path');
  if (method !== 'GET') return fail(res, 405, 'Method not allowed');
  const stored = store.assets.get(assetKey(route.workspaceId, route.assetId));
  if (!stored) return fail(res, 404, 'Image not found');
  res.writeHead(200, {
    'content-type': stored.mime,
    'content-length': stored.bytes.length,
    'cache-control': 'private, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
  });
  res.end(stored.bytes);
}

/** Opaque chunk routes after the caller checked the encrypted attachment grant. */
export function handleTodayAssetChunk(
  store: TodayAssetStore,
  route: Extract<TodayAssetRoute, { kind: 'chunk' }>,
  req: IncomingMessage,
  res: ServerResponse,
  body: Buffer
): void {
  const method = (req.method ?? 'GET').toUpperCase();
  const key = chunkKey(route.workspaceId, route.assetId, route.index);
  if (method === 'PUT') {
    if (body.length > TODAY_ASSET_CHUNK_MAX_BYTES) return fail(res, 413, 'Chunk too large');
    if (body.length === 0) return fail(res, 400, 'Chunk is empty');
    store.chunks.set(key, Buffer.from(body));
    return send(res, 201, {
      success: true,
      chunk: { assetId: route.assetId, index: route.index, bytes: body.length },
    });
  }
  if (method !== 'GET') return fail(res, 405, 'Method not allowed');
  const chunk = store.chunks.get(key);
  if (!chunk) return fail(res, 404, 'Chunk not found');
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-disposition': 'attachment',
    'content-length': chunk.length,
  });
  res.end(chunk);
}
