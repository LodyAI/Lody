import {
  FILE_DOWNLOAD_CHUNK_BYTES,
  FILE_DOWNLOAD_MAX_BYTES,
  FileDownloadResponseSchema,
  type FileDownloadRequest,
  type FileDownloadResponse,
} from '@lody/shared';

export type FileDownloadRange = Pick<FileDownloadRequest, 'offset' | 'revision'>;
type DownloadResult =
  | { status: 'ok'; bytes: Uint8Array }
  | { status: 'error'; code: 'unsupported_protocol' | 'paid_plan_required' | 'too_large' };

/** Read one range at a time. An in-flight RPC can finish after abort, but its
 * response must never start another read or deliver a partial file. */
export async function collectFileDownload(
  request: (range: FileDownloadRange) => Promise<FileDownloadResponse>,
  { signal, maxBytes = FILE_DOWNLOAD_MAX_BYTES }: { signal?: AbortSignal; maxBytes?: number } = {}
): Promise<DownloadResult> {
  let bytes: Uint8Array | undefined;
  let revision: string | undefined;
  let offset = 0;
  do {
    signal?.throwIfAborted();
    const result = FileDownloadResponseSchema.parse(await request({ offset, revision }));
    signal?.throwIfAborted();
    if (result.status === 'error') {
      const { code } = result;
      if (code === 'paid_plan_required' || code === 'unsupported_protocol' || code === 'too_large')
        return { status: 'error', code };
      throw new Error(result.code);
    }
    if (
      result.offset !== offset ||
      (revision !== undefined &&
        (revision !== result.revision || bytes?.length !== result.sizeBytes))
    )
      throw new Error('Invalid file download range');
    // Enforce the viewer budget against the first actual range before allocating.
    if (result.sizeBytes > maxBytes) return { status: 'error', code: 'too_large' };
    revision = result.revision;
    bytes ??= new Uint8Array(result.sizeBytes);
    const raw = atob(result.data);
    const expected = Math.min(FILE_DOWNLOAD_CHUNK_BYTES, bytes.length - offset);
    if (raw.length !== expected) throw new Error('Incomplete file download range');
    for (let index = 0; index < raw.length; index++) bytes[offset + index] = raw.charCodeAt(index);
    offset += raw.length;
  } while (offset < bytes.length);
  return { status: 'ok', bytes };
}
