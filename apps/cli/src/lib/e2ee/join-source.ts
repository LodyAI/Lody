import { mkdirSync, unlinkSync } from 'node:fs';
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

type ReserveResult =
  | { readonly status: 'reserved' }
  | { readonly status: 'cached'; readonly data: Uint8Array }
  | { readonly status: 'contended' }
  | { readonly status: 'exhausted' };

const readChunk = (
  access: RouteAccess,
  download: SnapshotDownload,
  hooks?: {
    readonly reserve?: (index: number, expectedLen: number) => ReserveResult;
    readonly settle?: (
      index: number,
      reservedLen: number,
      actualBytes: number,
      accepted?: { readonly index: number; readonly data: Uint8Array },
      exhausted?: boolean
    ) => void;
  }
) =>
  Effect.suspend(() => {
    const index = download.next();
    const expectedLen = download.chunkLength(index);
    if (download.remaining() < expectedLen) return Effect.fail(failed('oversize'));
    const reserved = hooks?.reserve
      ? hooks.reserve(index, expectedLen)
      : { status: 'reserved' as const };
    if (reserved.status === 'cached') {
      const charged = download.charge(reserved.data.byteLength);
      if (Result.isFailure(charged)) return Effect.fail(failed('oversize'));
      return Effect.fromResult(
        Result.mapError(download.accept(index, reserved.data), (error) =>
          failed('invalid', error.code)
        )
      ).pipe(Effect.as(reserved.data));
    }
    if (reserved.status === 'exhausted') return Effect.fail(failed('oversize'));
    if (reserved.status === 'contended') return Effect.fail(failed('unavailable'));
    let actualBytes = 0;
    let settled = false;
    const settleOnce = (
      accepted?: { readonly index: number; readonly data: Uint8Array },
      exhausted?: boolean
    ) => {
      if (settled) return;
      settled = true;
      hooks?.settle?.(index, expectedLen, actualBytes, accepted, exhausted);
    };
    return attemptRoute(access, async (signal) => {
      const response = await requestRoute(
        access,
        e2eeSnapshotChunkPath(access.workspaceId, access.stateDigest, index),
        signal
      );
      return await readBounded(response, expectedLen, signal, (bytes) => {
        actualBytes += bytes;
        return Result.isSuccess(download.charge(bytes));
      });
    }).pipe(
      Effect.flatMap((chunk) =>
        Effect.fromResult(
          Result.mapError(download.accept(index, chunk), (error) => failed('invalid', error.code))
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              settleOnce({ index, data: chunk }, false);
            })
          )
        )
      ),
      Effect.tapError((error) =>
        Effect.sync(() => {
          settleOnce(undefined, error.code === 'oversize');
        })
      ),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          settleOnce(undefined, false);
        })
      )
    );
  });

const SNAPSHOT_DOWNLOADS_DB = 'snapshot-downloads.sqlite';

function openSnapshotDownloadsDb(directory: string): DatabaseSync {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(directory, SNAPSHOT_DOWNLOADS_DB));
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS downloads(session_id TEXT NOT NULL, state_digest TEXT NOT NULL, budget INTEGER NOT NULL, consumed INTEGER NOT NULL, reserved INTEGER NOT NULL DEFAULT 0, exhausted INTEGER NOT NULL DEFAULT 0, manifest BLOB, PRIMARY KEY(session_id, state_digest)); CREATE TABLE IF NOT EXISTS chunks(session_id TEXT NOT NULL, state_digest TEXT NOT NULL, chunk_index INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(session_id, state_digest, chunk_index)); CREATE TABLE IF NOT EXISTS inflight(session_id TEXT NOT NULL, state_digest TEXT NOT NULL, chunk_index INTEGER NOT NULL, reserved_len INTEGER NOT NULL, PRIMARY KEY(session_id, state_digest, chunk_index));'
  );
  const cols = db.prepare('PRAGMA table_info(downloads)').all() as Array<{ name?: string }>;
  if (!cols.some((col) => col.name === 'reserved')) {
    db.exec('ALTER TABLE downloads ADD COLUMN reserved INTEGER NOT NULL DEFAULT 0');
  }
  return db;
}

export function clearPersistedSnapshotDownloads(directory: string, pairingSessionId: string): void {
  const dbPath = join(directory, SNAPSHOT_DOWNLOADS_DB);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM inflight WHERE session_id=?').run(pairingSessionId);
      db.prepare('DELETE FROM chunks WHERE session_id=?').run(pairingSessionId);
      db.prepare('DELETE FROM downloads WHERE session_id=?').run(pairingSessionId);
      db.exec('COMMIT');
    } catch {
      db.exec('ROLLBACK');
    }
    const remaining = db.prepare('SELECT COUNT(*) AS n FROM downloads').get() as
      | { n?: number }
      | undefined;
    db.close();
    db = undefined;
    if (remaining?.n === 0) {
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          unlinkSync(dbPath + suffix);
        } catch {
          undefined;
        }
      }
    }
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

export function makeCliLedgerJoinSource(options: {
  readonly workspaceId: string;
  readonly genesisHex: string;
  readonly credential: string;
  readonly cloud: Pick<CloudE2eePort, 'getHistory' | 'snapshotRoutes'>;
  readonly signal?: AbortSignal;
  readonly persistence?: PersistedSnapshotStore;
}): LedgerJoinSource['Service'] {
  const downloads = new Map<string, ActiveDownload>();
  const persistState = (
    digestHex: string,
    state: { budget: number; consumed: number; exhausted: boolean; manifestBytes?: Uint8Array }
  ) => {
    if (!options.persistence) return;
    const db = openSnapshotDownloadsDb(options.persistence.directory);
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          'INSERT INTO downloads(session_id,state_digest,budget,consumed,reserved,exhausted,manifest) VALUES(?,?,?,?,0,?,?) ON CONFLICT(session_id,state_digest) DO UPDATE SET budget=MAX(downloads.budget, excluded.budget), exhausted=CASE WHEN excluded.exhausted=1 THEN 1 ELSE downloads.exhausted END, manifest=COALESCE(excluded.manifest, downloads.manifest)'
        ).run(
          options.persistence.pairingSessionId,
          digestHex,
          state.budget,
          state.consumed,
          state.exhausted ? 1 : 0,
          state.manifestBytes ?? null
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
  const reserveChunk = (
    digestHex: string,
    index: number,
    expectedLen: number,
    cap: number,
    totalBytes: number
  ): ReserveResult => {
    if (!options.persistence) return { status: 'reserved' };
    const db = openSnapshotDownloadsDb(options.persistence.directory);
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        const cachedRow = db
          .prepare(
            'SELECT data FROM chunks WHERE session_id=? AND state_digest=? AND chunk_index=?'
          )
          .get(options.persistence.pairingSessionId, digestHex, index) as
          | { data?: unknown }
          | undefined;
        if (cachedRow?.data instanceof Uint8Array) {
          db.exec('COMMIT');
          return { status: 'cached', data: new Uint8Array(cachedRow.data) };
        }
        const inflightRow = db
          .prepare('SELECT 1 FROM inflight WHERE session_id=? AND state_digest=? AND chunk_index=?')
          .get(options.persistence.pairingSessionId, digestHex, index);
        if (inflightRow !== undefined) {
          db.exec('COMMIT');
          return { status: 'contended' };
        }
        const row = db
          .prepare(
            'SELECT budget,consumed,reserved,exhausted FROM downloads WHERE session_id=? AND state_digest=?'
          )
          .get(options.persistence.pairingSessionId, digestHex) as
          | { budget: number; consumed: number; reserved: number; exhausted: number }
          | undefined;
        if (!row) {
          db.exec('COMMIT');
          return { status: 'reserved' };
        }
        const effectiveCap = Math.min(row.budget, cap, totalBytes);
        if (row.exhausted === 1 || row.consumed + expectedLen > effectiveCap) {
          db.exec('COMMIT');
          return { status: 'exhausted' };
        }
        if (row.consumed + row.reserved + expectedLen > effectiveCap) {
          db.exec('COMMIT');
          return { status: 'contended' };
        }
        db.prepare(
          'INSERT INTO inflight(session_id,state_digest,chunk_index,reserved_len) VALUES(?,?,?,?)'
        ).run(options.persistence.pairingSessionId, digestHex, index, expectedLen);
        db.prepare(
          'UPDATE downloads SET reserved=reserved+? WHERE session_id=? AND state_digest=?'
        ).run(expectedLen, options.persistence.pairingSessionId, digestHex);
        db.exec('COMMIT');
        return { status: 'reserved' };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      db.close();
    }
  };
  const settleChunk = (
    digestHex: string,
    index: number,
    reservedLen: number,
    actualBytes: number,
    accepted?: { readonly index: number; readonly data: Uint8Array },
    exhausted?: boolean
  ) => {
    if (!options.persistence) return;
    const db = openSnapshotDownloadsDb(options.persistence.directory);
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          'DELETE FROM inflight WHERE session_id=? AND state_digest=? AND chunk_index=?'
        ).run(options.persistence.pairingSessionId, digestHex, index);
        if (accepted) {
          db.prepare(
            'INSERT OR REPLACE INTO chunks(session_id,state_digest,chunk_index,data) VALUES(?,?,?,?)'
          ).run(options.persistence.pairingSessionId, digestHex, accepted.index, accepted.data);
        }
        db.prepare(
          'UPDATE downloads SET reserved=MAX(0, reserved-?), consumed=consumed+?, exhausted=CASE WHEN ?=1 THEN 1 ELSE exhausted END WHERE session_id=? AND state_digest=?'
        ).run(
          reservedLen,
          actualBytes,
          exhausted ? 1 : 0,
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
          'SELECT budget,consumed,reserved,exhausted,manifest FROM downloads WHERE session_id=? AND state_digest=?'
        )
        .get(options.persistence.pairingSessionId, digestHex) as
        | {
            budget: number;
            consumed: number;
            reserved: number;
            exhausted: number;
            manifest: Uint8Array | null;
          }
        | undefined;
      if (!row) return undefined;
      const totalCharged = row.consumed + row.reserved;
      if (row.exhausted === 1) {
        return { exhausted: true, consumed: totalCharged, budget: row.budget };
      }
      if (!(row.manifest instanceof Uint8Array)) {
        return totalCharged > 0
          ? { exhausted: true, consumed: totalCharged, budget: row.budget }
          : undefined;
      }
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
      let chunkBytes = 0;
      for (const chunkRow of chunkRows) {
        if (chunkRow.chunk_index !== download.next()) break;
        if (!(chunkRow.data instanceof Uint8Array)) break;
        if (Result.isFailure(download.charge(chunkRow.data.byteLength))) {
          return { exhausted: true, consumed: totalCharged, budget: row.budget };
        }
        if (Result.isFailure(download.accept(chunkRow.chunk_index, chunkRow.data))) break;
        chunkBytes += chunkRow.data.byteLength;
      }
      const extraConsumed = Math.max(0, row.consumed - chunkBytes);
      if (extraConsumed > 0 && Result.isFailure(download.charge(extraConsumed))) {
        return { exhausted: true, consumed: row.consumed, budget: row.budget };
      }
      return {
        manifest: manifestRes.success,
        download,
        exhausted: false,
        budget: effectiveBudget,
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
          if (active?.exhausted) {
            if (cap <= active.budget) return yield* new LedgerLogError({});
            const started = yield* readManifest(routeAccess, cap, digest).pipe(
              Effect.mapError((cause) => new LedgerLogError({ cause }))
            );
            if (active.consumed > 0) {
              yield* Effect.fromResult(started.download.charge(active.consumed)).pipe(
                Effect.mapError((cause) => new LedgerLogError({ cause }))
              );
            }
            active = {
              manifest: started.manifest,
              download: started.download,
              exhausted: false,
              budget: cap,
            };
            downloads.set(digestHex, active);
            persistState(digestHex, {
              budget: cap,
              consumed: active.download.consumed(),
              exhausted: false,
              manifestBytes: started.manifestBytes,
            });
          } else if (!active) {
            const started = yield* readManifest(routeAccess, cap, digest).pipe(
              Effect.mapError((cause) => new LedgerLogError({ cause }))
            );
            active = {
              manifest: started.manifest,
              download: started.download,
              exhausted: false,
              budget: cap,
            };
            downloads.set(digestHex, active);
            persistState(digestHex, {
              budget: cap,
              consumed: 0,
              exhausted: false,
              manifestBytes: started.manifestBytes,
            });
          } else {
            downloads.set(digestHex, active);
          }
          while (active.download.next() < active.manifest.totalChunks) {
            if (options.signal?.aborted) return yield* new LedgerLogError({});
            const chunk = yield* Effect.result(
              readChunk(routeAccess, active.download, {
                reserve: (index, expectedLen) =>
                  reserveChunk(
                    digestHex,
                    index,
                    expectedLen,
                    active!.budget,
                    active!.manifest.totalBytes
                  ),
                settle: (index, reservedLen, actualBytes, accepted, exhausted) =>
                  settleChunk(digestHex, index, reservedLen, actualBytes, accepted, exhausted),
              })
            );
            if (Result.isFailure(chunk)) {
              if (chunk.failure.code === 'oversize') {
                const exhaustedState = {
                  exhausted: true as const,
                  consumed: active.download.consumed(),
                  budget: active.budget,
                };
                downloads.set(digestHex, exhaustedState);
                persistState(digestHex, {
                  budget: exhaustedState.budget,
                  consumed: exhaustedState.consumed,
                  exhausted: true,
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
          if (options.persistence) {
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
