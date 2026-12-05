import { Data, Effect, Result } from 'effect';
import {
  E2EE_SNAPSHOT_CLI_TOKEN_HEADER,
  E2EE_SNAPSHOT_CREDENTIAL_HEADER,
  e2eeSnapshotChunkPath,
  e2eeSnapshotManifestPath,
} from '@lody/cloud-api';
import {
  decodeSnapshotManifest,
  makeSnapshotDownload,
  maxSnapshotManifestBytes,
  type SnapshotDownload,
  type SnapshotManifestV7,
} from '@lody/e2ee-core/protocol';

/**
 * A snapshot route read failed. `missing-length` and `oversize` are refused before or while
 * receiving the body; `truncated` is a body shorter than its `Content-Length`; `not-found` is a
 * `404`; `refused` carries the server's JSON `code` or HTTP status; `invalid` is a body that
 * fails its manifest or digest; `unavailable` is a transport failure.
 */
export class SnapshotReadError extends Data.TaggedError('SnapshotReadError')<{
  readonly code:
    | 'missing-length'
    | 'oversize'
    | 'truncated'
    | 'not-found'
    | 'refused'
    | 'invalid'
    | 'unavailable';
  readonly detail?: string;
}> {}

/** Where and as whom to read one workspace's checkpoint snapshots. */
export interface SnapshotRouteAccess {
  /** The deployment's HTTP origin, for example `https://<deployment>.convex.site`. */
  readonly origin: string;
  readonly workspaceId: string;
  /** 64 lowercase hex characters from the verified tag 13 checkpoint. */
  readonly stateDigest: string;
  readonly sessionToken?: string;
  readonly credential?: string;
  readonly cliToken?: string;
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
}

const failed = (code: SnapshotReadError['code'], detail?: string) =>
  new SnapshotReadError({ code, ...(detail === undefined ? {} : { detail }) });

async function refusal(response: Response): Promise<SnapshotReadError> {
  if (response.status === 404) return failed('not-found');
  await response.body?.cancel().catch(() => undefined);
  return failed('refused', String(response.status));
}

/**
 * Reads a `200` body of at most `maxBytes`: a missing, malformed or larger `Content-Length` is
 * refused before reading; every received piece is passed to `onBytes` (which may refuse) and the
 * read is cancelled as soon as the total exceeds the declared length or `onBytes` refuses.
 */
async function readBounded(
  response: Response,
  maxBytes: number,
  onBytes: (bytes: number) => boolean
): Promise<Uint8Array<ArrayBuffer>> {
  if (response.status !== 200) throw await refusal(response);
  const header = response.headers.get('content-length');
  if (header === null || !/^(0|[1-9][0-9]{0,15})$/.test(header)) {
    await response.body?.cancel().catch(() => undefined);
    throw failed('missing-length');
  }
  const declared = Number(header);
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw failed('oversize');
  }
  const out = new Uint8Array(declared);
  if (!response.body) {
    if (declared !== 0) throw failed('truncated');
    return out;
  }
  const reader = response.body.getReader();
  let at = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.length > declared || !onBytes(value.length)) {
        await reader.cancel().catch(() => undefined);
        throw failed('oversize');
      }
      out.set(value, at);
      at += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (at !== declared) throw failed('truncated');
  return out;
}

const request = (access: SnapshotRouteAccess, path: string) =>
  (access.fetch ?? fetch)(new URL(path, access.origin), {
    method: 'GET',
    redirect: 'error',
    headers: {
      ...(access.sessionToken ? { authorization: `Bearer ${access.sessionToken}` } : {}),
      ...(access.credential ? { [E2EE_SNAPSHOT_CREDENTIAL_HEADER]: access.credential } : {}),
      ...(access.cliToken ? { [E2EE_SNAPSHOT_CLI_TOKEN_HEADER]: access.cliToken } : {}),
    },
    ...(access.signal ? { signal: access.signal } : {}),
  });

const attempt = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({
    try: work,
    catch: (error) => (error instanceof SnapshotReadError ? error : failed('unavailable')),
  });

/**
 * Streams and decodes the manifest for `access.stateDigest` under download budget `B`, then starts
 * a download that requires that digest; the body is capped at `64 + ceil(B / 2 MiB) * 32` bytes.
 */
export const readSnapshotManifest = (
  access: SnapshotRouteAccess,
  budget: number,
  expectedStateDigest: Uint8Array
) =>
  attempt(async () => {
    const response = await request(
      access,
      e2eeSnapshotManifestPath(access.workspaceId, access.stateDigest)
    );
    return readBounded(response, maxSnapshotManifestBytes(budget), () => true);
  }).pipe(
    Effect.flatMap((bytes) =>
      Effect.fromResult(
        Result.mapError(
          Result.flatMap(decodeSnapshotManifest(bytes, budget), (manifest: SnapshotManifestV7) =>
            Result.map(makeSnapshotDownload(manifest, expectedStateDigest, budget), (download) => ({
              manifest,
              download,
            }))
          ),
          (error) => failed(error.code === 'oversize' ? 'oversize' : 'invalid', error.code)
        )
      )
    )
  );

/**
 * Streams chunk `download.next()` and accepts it: the body may not exceed that chunk's exact
 * length, and every received byte is charged to the download budget, so a rejected or aborted
 * chunk still counts and the read stops once the budget is spent.
 */
export const readSnapshotChunk = (access: SnapshotRouteAccess, download: SnapshotDownload) =>
  Effect.suspend(() => {
    const index = download.next();
    return attempt(async () => {
      const response = await request(
        access,
        e2eeSnapshotChunkPath(access.workspaceId, access.stateDigest, index)
      );
      return readBounded(response, download.chunkLength(index), (bytes) =>
        Result.isSuccess(download.charge(bytes))
      );
    }).pipe(
      Effect.flatMap((chunk) =>
        Effect.fromResult(
          Result.mapError(download.accept(index, chunk), (error) => failed('invalid', error.code))
        )
      )
    );
  });
