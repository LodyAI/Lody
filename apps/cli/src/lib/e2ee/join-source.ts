import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
const MAX_SNAPSHOT_RETRIES = 64;
const SNAPSHOT_DOWNLOADS_DB = 'snapshot-downloads.sqlite';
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
  signal: AbortSignal
): Promise<{ readonly bytes: Uint8Array<ArrayBuffer>; readonly overrun: boolean }> {
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  const stop = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', stop, { once: true });
  try {
    for (;;) {
      if (signal.aborted) throw failed('unavailable', 'aborted');
      const { done, value } = await reader.read();
      if (done) break;
      if (signal.aborted) throw failed('unavailable', 'aborted');
      if (total + value.byteLength > limit) {
        stop();
        return { bytes: new Uint8Array(0), overrun: true };
      }
      parts.push(value);
      total += value.byteLength;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    return { bytes: out, overrun: false };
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
  signal: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> {
  if (response.status !== 200) throw await refusal(response, signal);
  const encoding = response.headers.get('content-encoding');
  const identityEncoding = encoding === null || encoding.trim().toLowerCase() === 'identity';
  const lengthHeader = response.headers.get('content-length');
  const declared =
    identityEncoding && lengthHeader !== null && /^(0|[1-9][0-9]{0,15})$/.test(lengthHeader)
      ? Number(lengthHeader)
      : null;
  if (declared !== null && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw failed('oversize');
  }
  if (!response.body) {
    if (declared !== null && declared !== 0) throw failed('truncated');
    return new Uint8Array(0);
  }
  const cap = declared !== null ? declared : maxBytes;
  const { bytes, overrun } = await readCapped(response.body, cap, signal);
  if (overrun) throw failed('oversize');
  if (declared !== null && bytes.byteLength !== declared) throw failed('truncated');
  return bytes;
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
    return readBounded(response, maxSnapshotManifestBytes(budget), signal);
  }).pipe(
    Effect.flatMap((bytes) =>
      Effect.fromResult(
        Result.mapError(
          Result.flatMap(decodeSnapshotManifest(bytes, budget), (manifest: SnapshotManifestV7) =>
            Result.map(makeSnapshotDownload(manifest, expectedStateDigest, budget), (download) => ({
              manifest,
              manifestBytes: new Uint8Array(bytes),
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

function openSnapshotDownloadsDb(directory: string): DatabaseSync {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, SNAPSHOT_DOWNLOADS_DB));
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS downloads(session_id TEXT NOT NULL, state_digest TEXT NOT NULL, budget INTEGER NOT NULL, retries INTEGER NOT NULL DEFAULT 0, manifest BLOB, PRIMARY KEY(session_id, state_digest)); CREATE TABLE IF NOT EXISTS chunks(session_id TEXT NOT NULL, state_digest TEXT NOT NULL, chunk_index INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(session_id, state_digest, chunk_index));'
  );
  const cols = db.prepare('PRAGMA table_info(downloads)').all() as Array<{ name?: string }>;
  if (!cols.some((col) => col.name === 'retries')) {
    db.exec('ALTER TABLE downloads ADD COLUMN retries INTEGER NOT NULL DEFAULT 0');
  }
  return db;
}

export function clearPersistedSnapshotDownloads(directory: string, pairingSessionId: string): void {
  const dbPath = join(directory, SNAPSHOT_DOWNLOADS_DB);
  if (!existsSync(dbPath)) return;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM chunks WHERE session_id=?').run(pairingSessionId);
      db.prepare('DELETE FROM downloads WHERE session_id=?').run(pairingSessionId);
      db.exec('COMMIT');
    } catch {
      db.exec('ROLLBACK');
    }
    db.close();
    db = undefined;
  } catch {
    try {
      db?.close();
    } catch {
      undefined;
    }
  }
}

type PersistedSnapshotStore = {
  readonly directory: string;
  readonly pairingSessionId: string;
};

type ActiveDownload =
  | {
      readonly manifest: SnapshotManifestV7;
      readonly download: SnapshotDownload;
      readonly completed?: undefined;
      readonly budget: number;
      retries: number;
    }
  | {
      readonly completed: Uint8Array<ArrayBuffer>;
      readonly budget: number;
    };

export function makeCliLedgerJoinSource(options: {
  readonly workspaceId: string;
  readonly genesisHex: string;
  readonly credential: string;
  readonly cloud: Pick<CloudE2eePort, 'getHistory' | 'snapshotRoutes'>;
  readonly signal?: AbortSignal;
  readonly persistence?: PersistedSnapshotStore;
}): LedgerJoinSource['Service'] {
  const downloads = new Map<string, ActiveDownload>();

  const persistManifest = (digestHex: string, budget: number, manifestBytes: Uint8Array) => {
    if (!options.persistence) return;
    const db = openSnapshotDownloadsDb(options.persistence.directory);
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          'INSERT INTO downloads(session_id,state_digest,budget,retries,manifest) VALUES(?,?,?,0,?) ON CONFLICT(session_id,state_digest) DO UPDATE SET budget=MAX(downloads.budget, excluded.budget), manifest=COALESCE(excluded.manifest, downloads.manifest)'
        ).run(options.persistence.pairingSessionId, digestHex, budget, manifestBytes);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      db.close();
    }
  };

  const persistChunk = (digestHex: string, index: number, data: Uint8Array) => {
    if (!options.persistence) return;
    const db = openSnapshotDownloadsDb(options.persistence.directory);
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          'INSERT OR REPLACE INTO chunks(session_id,state_digest,chunk_index,data) VALUES(?,?,?,?)'
        ).run(options.persistence.pairingSessionId, digestHex, index, data);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      db.close();
    }
  };

  const recordRetry = (digestHex: string, retries: number) => {
    if (!options.persistence) return;
    const db = openSnapshotDownloadsDb(options.persistence.directory);
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE downloads SET retries=? WHERE session_id=? AND state_digest=?').run(
          retries,
          options.persistence.pairingSessionId,
          digestHex
        );
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      db.close();
    }
  };

  const loadPersisted = (
    digestHex: string,
    digest: Uint8Array,
    cap: number
  ): ActiveDownload | undefined => {
    if (!options.persistence) return undefined;
    const db = openSnapshotDownloadsDb(options.persistence.directory);
    try {
      const row = db
        .prepare(
          'SELECT budget,retries,manifest FROM downloads WHERE session_id=? AND state_digest=?'
        )
        .get(options.persistence.pairingSessionId, digestHex) as
        | { budget: number; retries: number; manifest: Uint8Array | null }
        | undefined;
      if (!row || !(row.manifest instanceof Uint8Array)) return undefined;
      const effectiveBudget = Math.max(row.budget, cap);
      const manifestRes = decodeSnapshotManifest(row.manifest, effectiveBudget);
      if (Result.isFailure(manifestRes)) return undefined;
      const dlRes = makeSnapshotDownload(manifestRes.success, digest, effectiveBudget);
      if (Result.isFailure(dlRes)) return undefined;
      const download = dlRes.success;
      const chunkRows = db
        .prepare(
          'SELECT chunk_index,data FROM chunks WHERE session_id=? AND state_digest=? ORDER BY chunk_index ASC'
        )
        .all(options.persistence.pairingSessionId, digestHex) as Array<{
        chunk_index: number;
        data: Uint8Array;
      }>;
      for (const chunkRow of chunkRows) {
        if (chunkRow.chunk_index !== download.next()) break;
        if (!(chunkRow.data instanceof Uint8Array)) break;
        if (Result.isFailure(download.charge(chunkRow.data.byteLength))) break;
        if (Result.isFailure(download.accept(chunkRow.chunk_index, chunkRow.data))) break;
      }
      return {
        manifest: manifestRes.success,
        download,
        budget: effectiveBudget,
        retries: typeof row.retries === 'number' && row.retries >= 0 ? row.retries : 0,
      };
    } finally {
      db.close();
    }
  };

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
          const cap = Math.min(budget, entry.minBudget);
          let active = downloads.get(digestHex) ?? loadPersisted(digestHex, digest, cap);
          if (active?.completed) {
            if (active.completed.byteLength > budget) return yield* new LedgerLogError({});
            return new Uint8Array(active.completed);
          }
          if (!active) {
            const started = yield* readManifest(routeAccess, cap, digest).pipe(
              Effect.mapError((cause) => new LedgerLogError({ cause }))
            );
            active = {
              manifest: started.manifest,
              download: started.download,
              budget: cap,
              retries: 0,
            };
            downloads.set(digestHex, active);
            persistManifest(digestHex, cap, started.manifestBytes);
          } else {
            downloads.set(digestHex, active);
          }
          if (active.manifest.totalBytes > cap) {
            return yield* new LedgerLogError({ cause: failed('oversize') });
          }
          while (active.download.next() < active.manifest.totalChunks) {
            if (options.signal?.aborted) return yield* new LedgerLogError({});
            if (active.retries >= MAX_SNAPSHOT_RETRIES) {
              return yield* new LedgerLogError({ cause: failed('unavailable', 'retry-limit') });
            }
            const index = active.download.next();
            const expectedLen = active.download.chunkLength(index);
            const fetched = yield* Effect.result(
              attemptRoute(routeAccess, async (signal) => {
                const response = await requestRoute(
                  routeAccess,
                  e2eeSnapshotChunkPath(routeAccess.workspaceId, routeAccess.stateDigest, index),
                  signal
                );
                return readBounded(response, expectedLen, signal);
              })
            );
            if (Result.isFailure(fetched)) {
              active.retries += 1;
              recordRetry(digestHex, active.retries);
              return yield* new LedgerLogError({ cause: fetched.failure });
            }
            const chunk = fetched.success;
            const accepted = active.download.accept(index, chunk);
            if (Result.isFailure(accepted)) {
              active.retries += 1;
              recordRetry(digestHex, active.retries);
              return yield* new LedgerLogError({
                cause: failed('invalid', accepted.failure.code),
              });
            }
            const charged = active.download.charge(chunk.byteLength);
            if (Result.isFailure(charged)) {
              return yield* new LedgerLogError({ cause: failed('oversize') });
            }
            persistChunk(digestHex, index, chunk);
          }
          const completed = yield* Effect.fromResult(active.download.complete()).pipe(
            Effect.mapError((cause) => new LedgerLogError({ cause }))
          );
          if (completed.byteLength > budget) {
            downloads.delete(digestHex);
            return yield* new LedgerLogError({});
          }
          const owned = new Uint8Array(completed);
          if (options.persistence) {
            downloads.set(digestHex, { completed: owned, budget: active.budget });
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
