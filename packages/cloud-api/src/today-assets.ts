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
  /** The XHR class plaintext uploads with progress use; `null` disables it. Defaults to the global. */
  xhr?: typeof XMLHttpRequest | null;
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
    async upload({ workspaceId, assetId, mime, bytes, signal, onProgress }) {
      const form = new FormData();
      form.set('assetId', assetId);
      form.set('file', new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }), assetId);
      const target = url(todayAssetPaths.upload(workspaceId));
      const headers = await authorized('plaintext');
      // `fetch` cannot report request-body progress; XHR's upload events can.
      const XHR = options.xhr === undefined ? globalThis.XMLHttpRequest : options.xhr;
      const response =
        onProgress && XHR && !options.fetch
          ? await sendWithProgress(XHR, target, headers, form, onProgress, signal)
          : await run(target, { method: 'POST', headers, body: form, signal });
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

/** A `POST` through XHR that reports body bytes sent, answered as a `Response`. */
function sendWithProgress(
  XHR: typeof XMLHttpRequest,
  target: string,
  headers: Record<string, string>,
  body: FormData,
  onProgress: (sent: number) => void,
  signal?: AbortSignal
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const request = new XHR();
    const abort = () => request.abort();
    const done = () => signal?.removeEventListener('abort', abort);
    request.open('POST', target);
    for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
    request.upload.onprogress = (event) => onProgress(event.loaded);
    request.onload = () => {
      done();
      resolve(
        new Response(request.status === 204 ? null : request.responseText, {
          status: request.status,
          headers: {
            'Content-Type': request.getResponseHeader('Content-Type') ?? 'application/json',
          },
        })
      );
    };
    request.onerror = () => {
      done();
      reject(new TodayAssetError('unavailable', 'today_asset_network'));
    };
    request.onabort = () => {
      done();
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    request.send(body);
  });
}
