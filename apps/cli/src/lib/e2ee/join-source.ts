import { Data, Deferred, Effect, Result } from 'effect';
import {
  E2EE_SNAPSHOT_CLI_TOKEN_HEADER,
  E2EE_SNAPSHOT_CREDENTIAL_HEADER,
  e2eeSnapshotChunkPath,
  e2eeSnapshotManifestPath,
} from '@lody/cloud-api';
import {
  Bytes,
  decodeSnapshotManifest,
  makeSnapshotDownload,
  maxSnapshotManifestBytes,
  type SnapshotDownload,
  type SnapshotManifestV7,
} from '@lody/e2ee-core/protocol';
import { LedgerJoinSource, LedgerLogError } from '@lody/e2ee-core/services';
import type { CloudE2eePort } from '@lody/platform';

export class CliSnapshotReadError extends Data.TaggedError('CliSnapshotReadError')<{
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

const MAX_REFUSAL_BYTES = 1024;
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const raw = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));

const failed = (code: CliSnapshotReadError['code'], detail?: string, cause?: unknown) =>
  new CliSnapshotReadError({
    code,
    ...(detail === undefined ? {} : { detail }),
    ...(cause === undefined ? {} : { cause }),
  });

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

async function refusal(response: Response, signal: AbortSignal): Promise<CliSnapshotReadError> {
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    return failed('not-found');
  }
  let code: string | undefined;
  if (response.body) {
    const { bytes, overrun } = await readCapped(response.body, MAX_REFUSAL_BYTES, signal);
    if (!overrun) {
      try {
        const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        const candidate = (value as { code?: unknown } | null)?.code;
        if (typeof candidate === 'string' && /^[a-z0-9_-]{1,64}$/.test(candidate)) code = candidate;
      } catch {
        code = undefined;
      }
    }
  }
  return failed('refused', code ?? String(response.status));
}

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

type RouteAccess = {
  readonly origin: string;
  readonly workspaceId: string;
  readonly stateDigest: string;
  readonly credential: string;
  readonly cliToken?: string;
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
};

const requestRoute = (access: RouteAccess, path: string, signal: AbortSignal) =>
  (access.fetch ?? fetch)(new URL(path, access.origin), {
    method: 'GET',
    redirect: 'error',
    headers: {
      [E2EE_SNAPSHOT_CREDENTIAL_HEADER]: access.credential,
      ...(access.cliToken ? { [E2EE_SNAPSHOT_CLI_TOKEN_HEADER]: access.cliToken } : {}),
    },
    signal,
  });

const attemptRoute = <A>(access: RouteAccess, work: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: (interrupted) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      for (const source of [interrupted, access.signal]) {
        if (source) {
          if (source.aborted) abort();
          else source.addEventListener('abort', abort, { once: true });
        }
      }
      return work(controller.signal).finally(() => {
        interrupted.removeEventListener('abort', abort);
        access.signal?.removeEventListener('abort', abort);
      });
    },
    catch: (error) => (error instanceof CliSnapshotReadError ? error : failed('unavailable')),
  });

const readManifest = (access: RouteAccess, budget: number, expectedStateDigest: Uint8Array) =>
  attemptRoute(access, async (signal) => {
    const response = await requestRoute(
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

const readChunk = (access: RouteAccess, download: SnapshotDownload) =>
  Effect.suspend(() => {
    const index = download.next();
    if (download.remaining() < download.chunkLength(index)) return Effect.fail(failed('oversize'));
    return attemptRoute(access, async (signal) => {
      const response = await requestRoute(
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
        )
      )
    );
  });

type ActiveDownload =
  | {
      readonly manifest: SnapshotManifestV7;
      readonly download: SnapshotDownload;
      readonly exhausted: false;
      readonly completed?: undefined;
      readonly budget: number;
    }
  | {
      readonly exhausted: true;
      readonly completed?: undefined;
      readonly consumed: number;
      readonly budget: number;
    }
  | {
      readonly exhausted: false;
      readonly completed: Uint8Array<ArrayBuffer>;
      readonly budget: number;
    };

export type CliSnapshotDownloadCache = Map<string, ActiveDownload>;

const pairingSnapshotCaches = new Map<string, CliSnapshotDownloadCache>();
const MAX_PAIRING_SNAPSHOT_CACHES = 16;

export function getPairingSnapshotCache(key: string): CliSnapshotDownloadCache {
  let cache = pairingSnapshotCaches.get(key);
  if (!cache) {
    if (pairingSnapshotCaches.size >= MAX_PAIRING_SNAPSHOT_CACHES) {
      const oldest = pairingSnapshotCaches.keys().next().value;
      if (oldest !== undefined) pairingSnapshotCaches.delete(oldest);
    }
    cache = new Map();
    pairingSnapshotCaches.set(key, cache);
  }
  return cache;
}

export function clearPairingSnapshotCache(key: string): void {
  pairingSnapshotCaches.delete(key);
}

export function makeCliLedgerJoinSource(options: {
  readonly workspaceId: string;
  readonly genesisHex: string;
  readonly credential: string;
  readonly cloud: Pick<CloudE2eePort, 'getHistory' | 'snapshotRoutes'>;
  readonly signal?: AbortSignal;
  readonly downloads?: CliSnapshotDownloadCache;
}): LedgerJoinSource['Service'] {
  const downloads = options.downloads ?? new Map<string, ActiveDownload>();
  const inFlight = new Map<
    string,
    {
      minBudget: number;
      readonly done: Deferred.Deferred<Uint8Array<ArrayBuffer>, LedgerLogError>;
    }
  >();

  return LedgerJoinSource.of({
    readRecords: (fromIndex, limit) =>
      Effect.tryPromise({
        try: (effectSignal) => {
          const merged = options.signal
            ? AbortSignal.any([options.signal, effectSignal])
            : effectSignal;
          return options.cloud.getHistory(
            {
              workspaceId: options.workspaceId,
              credential: options.credential,
              fromIndex,
              limit,
            },
            merged
          );
        },
        catch: (cause) => new LedgerLogError({ cause }),
      }).pipe(
        Effect.flatMap((page) => {
          if (
            page.workspaceId !== options.workspaceId ||
            page.genesisHash !== options.genesisHex ||
            page.startIndex !== fromIndex ||
            page.recordsHex.length > limit ||
            fromIndex + page.recordsHex.length > page.checkpoint.length
          ) {
            return Effect.fail(new LedgerLogError({}));
          }
          const head = Bytes.recordHash(raw(page.checkpoint.headHash));
          if (Result.isFailure(head)) return Effect.fail(new LedgerLogError({}));
          return Effect.succeed({
            records: page.recordsHex.map(raw),
            tip: {
              length: page.checkpoint.length,
              head: head.success,
            },
            nextOffset: page.position,
          });
        })
      ),
    readSnapshot: (stateDigest, budget) => {
      const digest = stateDigest.toBytes();
      const digestHex = hex(digest);
      return Effect.gen(function* () {
        const routes = options.cloud.snapshotRoutes;
        if (!routes?.origin) return yield* new LedgerLogError({});
        if (options.signal?.aborted) return yield* new LedgerLogError({});
        const running = inFlight.get(digestHex);
        if (running) {
          running.minBudget = Math.min(running.minBudget, budget);
          const bytes = yield* Deferred.await(running.done);
          if (options.signal?.aborted || bytes.byteLength > budget) {
            return yield* new LedgerLogError({});
          }
          return bytes;
        }
        const done = Deferred.makeUnsafe<Uint8Array<ArrayBuffer>, LedgerLogError>();
        const entry = { minBudget: budget, done };
        inFlight.set(digestHex, entry);
        const routeAccess: RouteAccess = {
          origin: routes.origin,
          workspaceId: options.workspaceId,
          stateDigest: digestHex,
          credential: options.credential,
          ...(routes.cliToken ? { cliToken: routes.cliToken } : {}),
          ...(routes.fetch ? { fetch: routes.fetch } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        };
        const work = Effect.gen(function* () {
          let active = downloads.get(digestHex);
          if (active?.completed) {
            if (active.completed.byteLength > budget) return yield* new LedgerLogError({});
            return new Uint8Array(active.completed);
          }
          if (active?.exhausted) {
            const cap = Math.min(budget, entry.minBudget);
            if (cap <= active.budget) return yield* new LedgerLogError({});
            const started = yield* readManifest(routeAccess, cap, digest).pipe(
              Effect.mapError((cause) => new LedgerLogError({ cause }))
            );
            if (active.consumed > 0) {
              yield* Effect.fromResult(started.download.charge(active.consumed)).pipe(
                Effect.mapError((cause) => new LedgerLogError({ cause }))
              );
            }
            active = { ...started, exhausted: false, budget: cap };
            downloads.set(digestHex, active);
          } else if (!active) {
            const cap = Math.min(budget, entry.minBudget);
            const started = yield* readManifest(routeAccess, cap, digest).pipe(
              Effect.mapError((cause) => new LedgerLogError({ cause }))
            );
            active = { ...started, exhausted: false, budget: cap };
            downloads.set(digestHex, active);
          }
          while (active.download.next() < active.manifest.totalChunks) {
            if (options.signal?.aborted) return yield* new LedgerLogError({});
            const chunk = yield* Effect.result(readChunk(routeAccess, active.download));
            if (Result.isFailure(chunk)) {
              if (chunk.failure.code === 'oversize') {
                downloads.set(digestHex, {
                  exhausted: true,
                  consumed: active.download.consumed(),
                  budget: active.budget,
                });
              }
              return yield* new LedgerLogError({ cause: chunk.failure });
            }
          }
          const completed = yield* Effect.fromResult(active.download.complete()).pipe(
            Effect.mapError((cause) => new LedgerLogError({ cause }))
          );
          if (completed.byteLength > budget) {
            downloads.delete(digestHex);
            return yield* new LedgerLogError({});
          }
          const owned = new Uint8Array(completed);
          if (options.downloads) {
            downloads.set(digestHex, {
              exhausted: false,
              completed: owned,
              budget: active.budget,
            });
          } else {
            downloads.delete(digestHex);
          }
          return new Uint8Array(owned);
        });
        const result = yield* Effect.result(work).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              inFlight.delete(digestHex);
            })
          )
        );
        if (Result.isFailure(result)) {
          yield* Deferred.fail(done, result.failure);
          return yield* result.failure;
        }
        yield* Deferred.succeed(done, result.success);
        return result.success;
      });
    },
  });
}
