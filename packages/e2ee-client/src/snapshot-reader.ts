import { Cause, Data, Deferred, Effect, Exit, Result } from 'effect';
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
 * A snapshot route read failed. `missing-length`, `encoded` and `oversize` are refused before or
 * while receiving the body; `truncated` is a body shorter than its `Content-Length`; `not-found`
 * is a `404`; `refused` carries the server's JSON `code` (or the HTTP status) in `detail`;
 * `upgrade-required` is a manifest newer than this client, with the core verdict in `cause` for
 * `upgradeHaltOf`; `invalid` is a body that fails its manifest or digest; `unavailable` is a
 * transport failure or an interrupted read.
 */
export class SnapshotReadError extends Data.TaggedError('SnapshotReadError')<{
  readonly code:
    | 'missing-length'
    | 'encoded'
    | 'oversize'
    | 'truncated'
    | 'not-found'
    | 'refused'
    | 'upgrade-required'
    | 'invalid'
    | 'unavailable';
  readonly detail?: string;
  readonly cause?: unknown;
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

/** Largest refusal body read for its JSON `code`. */
const MAX_REFUSAL_BYTES = 1024;

const failed = (code: SnapshotReadError['code'], detail?: string, cause?: unknown) =>
  new SnapshotReadError({
    code,
    ...(detail === undefined ? {} : { detail }),
    ...(cause === undefined ? {} : { cause }),
  });

/** Reads at most `limit` bytes of `body`, cancelling it once the limit is passed or `signal` aborts. */
async function readCapped(
  body: ReadableStream<Uint8Array>,
  limit: number,
  signal: AbortSignal,
  onBytes: (bytes: number) => boolean = () => true
): Promise<{ readonly bytes: Uint8Array<ArrayBuffer>; readonly overrun: boolean }> {
  const reader = body.getReader();
  const out = new Uint8Array(limit);
  let at = 0;
  const stop = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', stop, { once: true });
  try {
    for (;;) {
      if (signal.aborted) throw failed('unavailable', 'aborted');
      const { done, value } = await reader.read();
      if (done) return { bytes: out.subarray(0, at), overrun: false };
      if (signal.aborted) throw failed('unavailable', 'aborted');
      const accepted = onBytes(value.length);
      if (!accepted || at + value.length > limit) {
        stop();
        return { bytes: out.subarray(0, at), overrun: true };
      }
      out.set(value, at);
      at += value.length;
    }
  } finally {
    signal.removeEventListener('abort', stop);
    reader.releaseLock();
  }
}

async function refusal(response: Response, signal: AbortSignal): Promise<SnapshotReadError> {
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    return failed('not-found');
  }
  let code: string | undefined;
  if (response.body) {
    const { bytes, overrun } = await readCapped(response.body, MAX_REFUSAL_BYTES, signal);
    if (!overrun)
      try {
        const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        const candidate = (value as { code?: unknown } | null)?.code;
        if (typeof candidate === 'string' && /^[a-z0-9_-]{1,64}$/.test(candidate)) code = candidate;
      } catch {
        code = undefined;
      }
  }
  return failed('refused', code ?? String(response.status));
}

/**
 * Reads a `200` body of at most `maxBytes`. A missing or malformed `Content-Length`, one above
 * `maxBytes`, or a `Content-Encoding` other than `identity` is refused before reading. Every
 * received piece is charged through `onBytes` first (which may refuse); the read is cancelled as
 * soon as it is refused or the total passes the declared length, and a short body is refused.
 */
async function readBounded(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  onBytes: (bytes: number) => boolean
): Promise<Uint8Array<ArrayBuffer>> {
  if (response.status !== 200) throw await refusal(response, signal);
  const encoding = response.headers.get('content-encoding');
  if (encoding !== null && encoding.trim().toLowerCase() !== 'identity') {
    await response.body?.cancel().catch(() => undefined);
    throw failed('encoded', encoding);
  }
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
  if (!response.body) {
    if (declared !== 0) throw failed('truncated');
    return new Uint8Array(0);
  }
  const { bytes, overrun } = await readCapped(response.body, declared, signal, onBytes);
  if (overrun) throw failed('oversize');
  if (bytes.length !== declared) throw failed('truncated');
  return new Uint8Array(bytes);
}

const request = (access: SnapshotRouteAccess, path: string, signal: AbortSignal) =>
  (access.fetch ?? fetch)(new URL(path, access.origin), {
    method: 'GET',
    redirect: 'error',
    headers: {
      ...(access.sessionToken ? { authorization: `Bearer ${access.sessionToken}` } : {}),
      ...(access.credential ? { [E2EE_SNAPSHOT_CREDENTIAL_HEADER]: access.credential } : {}),
      ...(access.cliToken ? { [E2EE_SNAPSHOT_CLI_TOKEN_HEADER]: access.cliToken } : {}),
    },
    signal,
  });

/** Runs `work` with one signal that aborts on Effect interruption or the caller's `access.signal`. */
const attempt = <A>(access: SnapshotRouteAccess, work: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: (interrupted) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      for (const source of [interrupted, access.signal])
        if (source)
          if (source.aborted) abort();
          else source.addEventListener('abort', abort, { once: true });
      return work(controller.signal).finally(() => {
        interrupted.removeEventListener('abort', abort);
        access.signal?.removeEventListener('abort', abort);
      });
    },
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
  attempt(access, async (signal) => {
    const response = await request(
      access,
      e2eeSnapshotManifestPath(access.workspaceId, access.stateDigest),
      signal
    );
    return readBounded(response, maxSnapshotManifestBytes(budget), signal, () => true);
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
          (error) =>
            error.code === 'upgrade-required'
              ? failed('upgrade-required', error.code, error)
              : failed(error.code === 'oversize' ? 'oversize' : 'invalid', error.code)
        )
      )
    )
  );

const readSnapshotChunkBytes = (access: SnapshotRouteAccess, download: SnapshotDownload) =>
  Effect.suspend(() => {
    const index = download.next();
    if (download.remaining() < download.chunkLength(index)) return Effect.fail(failed('oversize'));
    return attempt(access, async (signal) => {
      const response = await request(
        access,
        e2eeSnapshotChunkPath(access.workspaceId, access.stateDigest, index),
        signal
      );
      return readBounded(response, download.chunkLength(index), signal, (bytes) =>
        Result.isSuccess(download.charge(bytes))
      );
    }).pipe(
      Effect.flatMap((chunk) =>
        Effect.fromResult(
          Result.mapError(download.accept(index, chunk), (error) => failed('invalid', error.code))
        ).pipe(Effect.as(chunk))
      )
    );
  });

/**
 * Streams chunk `download.next()` and accepts it: the body may not exceed that chunk's exact
 * length, and every received byte is charged to the download first, so a rejected or aborted
 * chunk still counts and the read stops once the download's transfer cap is spent. A chunk the
 * remaining cap cannot cover is refused before any request. Interruption aborts the request and
 * charges nothing further.
 */
export const readSnapshotChunk = (access: SnapshotRouteAccess, download: SnapshotDownload) =>
  readSnapshotChunkBytes(access, download).pipe(Effect.asVoid);

const MAX_CACHED_SNAPSHOTS = 8;
const MAX_CACHED_CHUNK_BYTES = 32 * 1024 * 1024;
const MAX_CHUNK_ATTEMPTS = 3;

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

/** Reusable bounded snapshot downloader with verified-chunk LRU resume and non-tightening coalescing. */
export interface SnapshotDownloader {
  readonly download: (input: {
    readonly key: string;
    readonly access: SnapshotRouteAccess;
    readonly expectedStateDigest: Uint8Array;
    readonly budget: number;
    readonly guard?: () => Effect.Effect<void, SnapshotReadError>;
  }) => Effect.Effect<Uint8Array<ArrayBuffer>, SnapshotReadError>;
  readonly clear: () => void;
}

/**
 * Creates a snapshot downloader shared by a client session. Verified chunks are cached in a
 * bounded LRU for resumability across retries; failures never poison the cache, each retry
 * starts with a fresh transfer cap, and concurrent callers never tighten an in-flight download.
 */
export function createSnapshotDownloader(): SnapshotDownloader {
  type PartialCache = {
    readonly manifest: SnapshotManifestV7;
    readonly chunks: Map<number, Uint8Array<ArrayBuffer>>;
    bytes: number;
  };
  const verifiedCache = new Map<string, PartialCache>();
  const inFlight = new Map<
    string,
    {
      readonly budget: number;
      readonly done: Deferred.Deferred<Uint8Array<ArrayBuffer>, SnapshotReadError>;
    }
  >();
  let totalCachedBytes = 0;

  const deleteCached = (key: string) => {
    const existing = verifiedCache.get(key);
    if (!existing) return;
    totalCachedBytes -= existing.bytes;
    verifiedCache.delete(key);
  };

  const evictCache = () => {
    while (verifiedCache.size > MAX_CACHED_SNAPSHOTS || totalCachedBytes > MAX_CACHED_CHUNK_BYTES) {
      const oldest = verifiedCache.keys().next().value;
      if (oldest === undefined) break;
      deleteCached(oldest);
    }
  };

  const touchCache = (key: string, entry: PartialCache) => {
    verifiedCache.delete(key);
    verifiedCache.set(key, entry);
    evictCache();
  };

  const cacheChunk = (
    key: string,
    manifest: SnapshotManifestV7,
    index: number,
    chunk: Uint8Array<ArrayBuffer>
  ) => {
    let entry = verifiedCache.get(key);
    if (!entry || !bytesEqual(entry.manifest.stateDigest, manifest.stateDigest)) {
      deleteCached(key);
      entry = { manifest, chunks: new Map(), bytes: 0 };
    }
    const prev = entry.chunks.get(index);
    if (!prev) {
      entry.chunks.set(index, chunk);
      entry.bytes += chunk.byteLength;
      totalCachedBytes += chunk.byteLength;
    }
    touchCache(key, entry);
  };

  const runDownload = (input: {
    readonly key: string;
    readonly access: SnapshotRouteAccess;
    readonly expectedStateDigest: Uint8Array;
    readonly budget: number;
    readonly guard?: () => Effect.Effect<void, SnapshotReadError>;
  }): Effect.Effect<Uint8Array<ArrayBuffer>, SnapshotReadError> =>
    Effect.gen(function* () {
      const checkGuard = () => (input.guard ? input.guard() : Effect.void);
      yield* checkGuard();

      const cached = verifiedCache.get(input.key);
      let manifest: SnapshotManifestV7;
      let download: SnapshotDownload;
      if (cached && bytesEqual(cached.manifest.stateDigest, input.expectedStateDigest)) {
        if (cached.manifest.totalBytes > input.budget) return yield* failed('oversize');
        manifest = cached.manifest;
        download = yield* Effect.fromResult(
          Result.mapError(
            makeSnapshotDownload(manifest, input.expectedStateDigest, input.budget),
            (error) => failed(error.code === 'oversize' ? 'oversize' : 'invalid', error.code)
          )
        );
        touchCache(input.key, cached);
        while (download.next() < manifest.totalChunks) {
          const nextChunk = cached.chunks.get(download.next());
          if (!nextChunk) break;
          const accepted = download.accept(download.next(), nextChunk);
          if (Result.isFailure(accepted)) {
            deleteCached(input.key);
            break;
          }
        }
      } else {
        const started = yield* readSnapshotManifest(
          input.access,
          input.budget,
          input.expectedStateDigest
        );
        manifest = started.manifest;
        download = started.download;
      }

      while (download.next() < manifest.totalChunks) {
        yield* checkGuard();
        const index = download.next();
        const cachedChunk = verifiedCache.get(input.key)?.chunks.get(index);
        if (cachedChunk) {
          const accepted = download.accept(index, cachedChunk);
          if (Result.isSuccess(accepted)) continue;
          deleteCached(input.key);
        }
        let lastError: SnapshotReadError | undefined;
        let fetched = false;
        for (let attemptIndex = 0; attemptIndex < MAX_CHUNK_ATTEMPTS; attemptIndex++) {
          yield* checkGuard();
          const result = yield* Effect.result(readSnapshotChunkBytes(input.access, download));
          if (Result.isSuccess(result)) {
            cacheChunk(input.key, manifest, index, result.success);
            fetched = true;
            break;
          }
          lastError = result.failure;
          const retryable =
            (lastError.code === 'unavailable' || lastError.code === 'truncated') &&
            attemptIndex + 1 < MAX_CHUNK_ATTEMPTS &&
            download.remaining() >= download.chunkLength(index);
          if (!retryable) break;
        }
        if (!fetched) return yield* lastError ?? failed('unavailable');
      }

      yield* checkGuard();
      const bytes = yield* Effect.fromResult(
        Result.mapError(download.complete(), (error) => failed('invalid', error.code))
      );
      deleteCached(input.key);
      return bytes;
    });

  return {
    download: (input) =>
      Effect.gen(function* () {
        if (input.guard) yield* input.guard();
        const running = inFlight.get(input.key);
        if (running && running.budget >= input.budget) {
          const bytes = yield* Deferred.await(running.done);
          if (input.guard) yield* input.guard();
          if (bytes.byteLength > input.budget) return yield* failed('oversize');
          return bytes;
        }
        if (running) {
          return yield* runDownload(input);
        }
        const done = Deferred.makeUnsafe<Uint8Array<ArrayBuffer>, SnapshotReadError>();
        const entry = { budget: input.budget, done };
        inFlight.set(input.key, entry);
        return yield* runDownload(input).pipe(
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              if (inFlight.get(input.key) === entry) inFlight.delete(input.key);
              if (Exit.isSuccess(exit)) {
                return Deferred.succeed(done, exit.value).pipe(Effect.asVoid);
              }
              const squashed = Cause.squash(exit.cause);
              return Deferred.fail(
                done,
                squashed instanceof SnapshotReadError ? squashed : failed('unavailable')
              ).pipe(Effect.asVoid);
            })
          )
        );
      }),
    clear: () => {
      verifiedCache.clear();
      inFlight.clear();
      totalCachedBytes = 0;
    },
  };
}
