/**
 * Today image asset routes (contract §3 of .agents/docs/today-rich-nodes.md)
 * and the HTTP transport the shared `uploadTodayAsset`/`downloadTodayAsset`
 * run over. The hosted service is not in this repository.
 */
import { z } from 'zod';
import {
  TODAY_IMAGE_MAX_BYTES,
  TODAY_IMAGE_MIME_TYPES,
  TodayAssetError,
  type TodayAssetTransport,
} from '@lody/shared';

export const TODAY_ASSET_API_PREFIX = '/api/workspaces';

const base = (workspaceId: string) =>
  `${TODAY_ASSET_API_PREFIX}/${encodeURIComponent(workspaceId)}/today-assets`;

export const todayAssetPaths = {
  /** `POST` multipart `{assetId, file}`; plaintext workspaces. */
  upload: (workspaceId: string) => `${base(workspaceId)}/upload`,
  /** `GET` the original bytes. */
  asset: (workspaceId: string, assetId: string) =>
    `${base(workspaceId)}/${encodeURIComponent(assetId)}`,
  /** `GET` a server-resized copy (plaintext only). */
  thumbnail: (workspaceId: string, assetId: string, width: number) =>
    `${base(workspaceId)}/${encodeURIComponent(assetId)}/thumbnail?width=${Math.max(1, Math.round(width))}`,
  /** `PUT`/`GET` one opaque encrypted chunk. */
  chunk: (workspaceId: string, assetId: string, index: number) =>
    `${base(workspaceId)}/${encodeURIComponent(assetId)}/chunks/${index}`,
};

export const TodayAssetUploadResponseSchema = z.object({
  asset: z.object({
    assetId: z.string(),
    mime: z.enum(TODAY_IMAGE_MIME_TYPES),
    bytes: z.number().int().positive().max(TODAY_IMAGE_MAX_BYTES),
  }),
});
export type TodayAssetUploadResponse = z.infer<typeof TodayAssetUploadResponseSchema>;

/**
 * `token('plaintext')` is the account bearer; `token('encrypted')` is the
 * attachment grant encrypted workspaces use for opaque chunks.
 */
export function createTodayAssetHttpTransport(options: {
  apiBaseUrl: string;
  token: (kind: 'plaintext' | 'encrypted') => Promise<string>;
  fetch?: typeof fetch;
}): TodayAssetTransport {
  const run = options.fetch ?? ((input, init) => fetch(input, init));
  const url = (path: string) => `${options.apiBaseUrl.replace(/\/+$/, '')}${path}`;
  const authorized = async (kind: 'plaintext' | 'encrypted') => ({
    Authorization: `Bearer ${await options.token(kind)}`,
  });
  const ensureOk = (response: Response) => {
    if (response.status === 413) throw new TodayAssetError('too-large');
    if (response.status === 415) throw new TodayAssetError('unsupported-type');
    if (!response.ok)
      throw new TodayAssetError('unavailable', `today_asset_http_${response.status}`);
  };
  return {
    async upload({ workspaceId, assetId, mime, bytes, signal }) {
      const form = new FormData();
      form.set('assetId', assetId);
      form.set('file', new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }), assetId);
      const response = await run(url(todayAssetPaths.upload(workspaceId)), {
        method: 'POST',
        headers: await authorized('plaintext'),
        body: form,
        signal,
      });
      ensureOk(response);
      const parsed = TodayAssetUploadResponseSchema.safeParse(await response.json());
      if (!parsed.success || parsed.data.asset.assetId !== assetId)
        throw new TodayAssetError('unavailable', 'today_asset_invalid_receipt');
    },
    async download({ workspaceId, assetId, signal }) {
      return run(url(todayAssetPaths.asset(workspaceId, assetId)), {
        headers: await authorized('plaintext'),
        signal,
      });
    },
    async putChunk({ workspaceId, assetId, index, bytes, signal }) {
      const response = await run(url(todayAssetPaths.chunk(workspaceId, assetId, index)), {
        method: 'PUT',
        headers: {
          ...(await authorized('encrypted')),
          'Content-Type': 'application/octet-stream',
        },
        body: bytes as Uint8Array<ArrayBuffer>,
        signal,
      });
      ensureOk(response);
    },
    async getChunk({ workspaceId, assetId, index, signal }) {
      return run(url(todayAssetPaths.chunk(workspaceId, assetId, index)), {
        headers: await authorized('encrypted'),
        signal,
      });
    },
  };
}
