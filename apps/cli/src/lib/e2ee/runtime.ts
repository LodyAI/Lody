import { deviceByTransportKey } from '@lody/e2ee-core/protocol';
import { E2EE_HISTORY_MAX_PAGE_RECORDS } from '@lody/cloud-api';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { Context, Data, Effect, Exit, Layer, Result, Scope, Semaphore } from 'effect';
import {
  InstalledEpochHistory,
  InstalledEpochKeys,
  KeyReceiver,
  KeyRepair,
  LedgerFeed,
  VerifiedLedger,
  VerifiedLedgerError,
  EngineKeyringSync,
  upgradeHaltOf,
} from '@lody/e2ee-core';
import {
  epochHistoryPacket,
  Bytes,
  LedgerError,
  decodeRecord,
  deviceIdOf,
  extendLedgerEffect,
  hashRecordBytes,
  getCommittedEpochStagingKey,
  hasVerifiedTip,
  restoreVerifiedState,
  verifyLedgerEffect,
  signExecutionIntent,
  type RetainedLedgerState,
} from '@lody/e2ee-core/protocol';
import type { E2eeIntentSigningRequest } from '@lody/loro-streams-rpc/e2ee-client';
import {
  CandidateProtector,
  DeviceIdentity,
  EngineKeyringSink,
  EngineKeyringSinkError,
  InstalledKeyStore,
  KeyProtector,
  KeyMailbox,
  EpochStagingStore,
  LedgerFeedStore,
  LedgerPinStore,
  LocalStoreError,
  WorkspaceScope,
  type UpgradeHalt,
} from '@lody/e2ee-core/services';
import { type NodeE2eeCustody, type NodeE2eeDevice } from '@lody/e2ee-core/adapters/node-custody';
import {
  sqliteInstalledKeyStore,
  sqliteLedgerFeedStore,
  sqliteLedgerPinStore,
  sqliteReceiveJournal,
  sqliteRepairJournal,
} from '@lody/e2ee-core/adapters/node-sqlite';
import {
  makeStreamsUpdateBinding,
  makeRealtimeContentBinding,
} from '@lody/e2ee-core/adapters/loro-streams';
import { LEDGER_LOOKAHEAD_EPOCHS, type ContentKeyPendingState } from './content-ledger-catch-up';

/** Safe local failures. Raw errors and decrypted material never cross this boundary. */
export class CliE2eeRuntimeError extends Data.TaggedError('CliE2eeRuntimeError')<{
  readonly code:
    | 'invalid-input'
    | 'storage'
    | 'local-evidence-conflict'
    | 'closed'
    | 'local-history-recovery-required'
    | 'trusted-pin-unavailable'
    /** The durable formats-v1 §4.5 authorization halt: update Lody. */
    | 'upgrade-required';
}> {}
const failure = (code: CliE2eeRuntimeError['code']) => new CliE2eeRuntimeError({ code });
const pinFailure = (error: LocalStoreError) =>
  error.store === 'LedgerPinStore' && error.reason === 'corrupt'
    ? failure('trusted-pin-unavailable')
    : error;
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const unhex = (value: string) => {
  if (!/^(?:[0-9a-f]{2})+$/.test(value)) throw failure('invalid-input');
  return new Uint8Array(Buffer.from(value, 'hex'));
};
const sql = <A>(work: () => A) =>
  Effect.try({
    try: work,
    catch: (error) =>
      error instanceof CliE2eeRuntimeError
        ? error
        : failure(
            error instanceof Error &&
              'code' in error &&
              typeof error.code === 'string' &&
              (/^(?:SQLITE_CORRUPT(?:_.*)?|SQLITE_NOTADB)$/.test(error.code) ||
                (error.code === 'ERR_SQLITE_ERROR' &&
                  'errcode' in error &&
                  typeof error.errcode === 'number' &&
                  [11, 26].includes(error.errcode & 0xff)))
              ? 'local-history-recovery-required'
              : 'storage'
          ),
  });
type FeedOrigin = Parameters<typeof LedgerFeed.layer>[0]['origin'];
type HistoryRow = { position: number; record: Uint8Array; locator: string | null };
const SavedOriginSchema = z
  .object({
    bytes: z.string().regex(/^(?:[0-9a-f]{2})+$/),
    genesis: z.string().regex(/^[0-9a-f]{64}$/),
    head: z.string().regex(/^[0-9a-f]{64}$/),
    length: z.number().int().positive(),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    offset: z.string().min(1).max(1024),
  })
  .strict();
const SavedOriginMetaSchema = z
  .object({
    v: z.literal(2),
    genesis: z.string().regex(/^[0-9a-f]{64}$/),
    head: z.string().regex(/^[0-9a-f]{64}$/),
    length: z.number().int().positive(),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    offset: z.string().min(1).max(1024),
    byteLength: z.number().int().positive(),
    chunkCount: z.number().int().positive(),
  })
  .strict();
type SavedOriginMeta = z.infer<typeof SavedOriginMetaSchema>;
const ORIGIN_CHUNK_BYTES = 16 * 1024 * 1024;

export function saveRetainedOrigin(
  db: DatabaseSync,
  origin: Extract<FeedOrigin, { kind: 'retained' }>,
  chunkSize = ORIGIN_CHUNK_BYTES
): void {
  const rawBytes = origin.state.bytes;
  const chunkCount = Math.max(1, Math.ceil(rawBytes.byteLength / chunkSize));
  const meta: SavedOriginMeta = {
    v: 2,
    genesis: hex(origin.state.genesis.toBytes()),
    head: hex(origin.state.head.toBytes()),
    length: origin.state.length,
    digest: hex(origin.state.stateDigest.toBytes()),
    offset: origin.offset,
    byteLength: rawBytes.byteLength,
    chunkCount,
  };
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM origin_chunks').run();
    const insertChunk = db.prepare('INSERT INTO origin_chunks(chunk_index,data) VALUES(?,?)');
    for (let index = 0; index < chunkCount; index++) {
      const start = index * chunkSize;
      const end = Math.min(rawBytes.byteLength, start + chunkSize);
      insertChunk.run(index, rawBytes.subarray(start, end));
    }
    db.prepare('UPDATE cache SET origin=? WHERE id=1').run(JSON.stringify(meta));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function readOriginBytesFromDb(
  db: DatabaseSync,
  value: string
): {
  readonly rawBytes: Uint8Array;
  readonly genesis: string;
  readonly head: string;
  readonly length: number;
  readonly digest: string;
  readonly offset: string;
} {
  const parsedJson: unknown = JSON.parse(value);
  const v2 = SavedOriginMetaSchema.safeParse(parsedJson);
  if (v2.success) {
    const rows = db
      .prepare('SELECT chunk_index,data FROM origin_chunks ORDER BY chunk_index ASC')
      .all() as Array<{ chunk_index: number; data: Uint8Array }>;
    if (rows.length !== v2.data.chunkCount) throw failure('storage');
    const out = new Uint8Array(v2.data.byteLength);
    let offset = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (row.chunk_index !== i || !(row.data instanceof Uint8Array)) throw failure('storage');
      if (offset + row.data.byteLength > out.byteLength) throw failure('storage');
      out.set(row.data, offset);
      offset += row.data.byteLength;
    }
    if (offset !== v2.data.byteLength) throw failure('storage');
    return {
      rawBytes: out,
      genesis: v2.data.genesis,
      head: v2.data.head,
      length: v2.data.length,
      digest: v2.data.digest,
      offset: v2.data.offset,
    };
  }
  const decoded = SavedOriginSchema.parse(parsedJson);
  return {
    rawBytes: unhex(decoded.bytes),
    genesis: decoded.genesis,
    head: decoded.head,
    length: decoded.length,
    digest: decoded.digest,
    offset: decoded.offset,
  };
}

export function loadRetainedOrigin(
  db: DatabaseSync,
  value: string
): Extract<FeedOrigin, { kind: 'retained' }> {
  const loaded = readOriginBytesFromDb(db, value);
  const state: RetainedLedgerState = {
    bytes: loaded.rawBytes,
    genesis: Result.getOrThrow(Bytes.genesisHash(unhex(loaded.genesis))),
    head: Result.getOrThrow(Bytes.recordHash(unhex(loaded.head))),
    length: loaded.length,
    stateDigest: Result.getOrThrow(Bytes.recordHash(unhex(loaded.digest))),
  };
  Result.getOrThrow(
    restoreVerifiedState({
      ...state,
      budget: Math.min(
        CLI_FEED_ORIGIN_MAX_BYTES,
        Math.max(CLI_FEED_SUFFIX_MAX_BYTES, loaded.rawBytes.byteLength)
      ),
    })
  );
  return { kind: 'retained', state, offset: loaded.offset };
}
const CLI_FEED_SUFFIX_MAX_BYTES = 64 * 1024 * 1024;
const CLI_FEED_ORIGIN_MAX_BYTES = 1_000_000_000;
const CLI_FEED_SUFFIX_BUDGET = {
  maxRecords: 1_000_000,
  maxBytes: CLI_FEED_SUFFIX_MAX_BYTES,
} as const;

export function cliFeedBudget(origin: FeedOrigin): {
  readonly origin: FeedOrigin;
  readonly budget: { readonly maxRecords: number; readonly maxBytes: number };
} {
  const originBytes =
    origin.kind === 'checkpoint'
      ? Math.max(origin.checkpoint.join.snapshot.byteLength, origin.checkpoint.join.budget)
      : origin.kind === 'retained'
        ? origin.state.bytes.byteLength
        : origin.kind === 'genesis'
          ? origin.record.byteLength
          : 0;
  const maxBytes = Math.min(
    CLI_FEED_ORIGIN_MAX_BYTES,
    Math.max(CLI_FEED_SUFFIX_MAX_BYTES, originBytes + CLI_FEED_SUFFIX_MAX_BYTES)
  );
  const boundedOrigin: FeedOrigin =
    origin.kind === 'checkpoint'
      ? {
          kind: 'checkpoint',
          checkpoint: {
            ...origin.checkpoint,
            suffixBudget: origin.checkpoint.suffixBudget ?? CLI_FEED_SUFFIX_BUDGET,
          },
        }
      : origin.kind === 'genesis'
        ? {
            ...origin,
            suffixBudget: origin.suffixBudget ?? CLI_FEED_SUFFIX_BUDGET,
          }
        : origin;
  return {
    origin: boundedOrigin,
    budget: { maxRecords: 1_000_000, maxBytes },
  };
}

/** The halt a retained origin written by a newer Lody raises (formats-v1 §4.5), or null.
 * Such a cache is never rebuilt from the originals by this version. */
const newerRetainedOrigin = (db: DatabaseSync, value: string): UpgradeHalt | null => {
  let loaded: ReturnType<typeof readOriginBytesFromDb>;
  try {
    loaded = readOriginBytesFromDb(db, value);
  } catch {
    return null;
  }
  const head = Bytes.recordHash(unhex(loaded.head));
  const genesis = Bytes.genesisHash(unhex(loaded.genesis));
  const digest = Bytes.recordHash(unhex(loaded.digest));
  if (Result.isFailure(head) || Result.isFailure(genesis) || Result.isFailure(digest)) return null;
  const restored = restoreVerifiedState({
    bytes: loaded.rawBytes,
    genesis: genesis.success,
    head: head.success,
    length: loaded.length,
    stateDigest: digest.success,
    budget: Math.min(
      CLI_FEED_ORIGIN_MAX_BYTES,
      Math.max(CLI_FEED_SUFFIX_MAX_BYTES, loaded.rawBytes.byteLength)
    ),
  });
  return Result.isFailure(restored) && restored.failure.code === 'upgrade-required'
    ? { position: loaded.length - 1, head: head.success }
    : null;
};

/** One machine workspace's offline owner. Opening performs only local I/O. Network
 * refresh and key receipt are explicit callers, never prerequisites for local use.
 * The containing Scope must outlive every binding borrowed by a Streams room.
 */
export const makeCliE2eeRuntime = Effect.fn('CliE2eeRuntime.open')(function* (options: {
  directory: string;
  workspaceId: string;
  custody: Pick<NodeE2eeCustody, 'protection' | 'installed' | 'candidate' | 'deviceCredential'>;
  device: NodeE2eeDevice;
  genesisRecord?: Uint8Array;
  genesisHash?: Bytes.GenesisHash;
  checkpointJoin?: {
    readonly genesis: Bytes.GenesisHash;
    readonly origin: Extract<FeedOrigin, { kind: 'checkpoint' }>;
    readonly view: import('@lody/e2ee-core/protocol').LedgerView;
  };
  mailbox?: KeyMailbox['Service'];
  onVerifiedLedger?: (
    view: import('@lody/e2ee-core/protocol').LedgerView,
    generation: number
  ) => void;
  /** The formats-v1 §4.5 halt was recorded: running turns must stop. */
  onUpgradeRequired?: () => void;
  checkWorkspaceUpgradeHalt?: () => number | null;
  staging?: Pick<EpochStagingStore['Service'], 'readGroup'>;
}) {
  const genesisRecord = options.genesisRecord ? new Uint8Array(options.genesisRecord) : undefined;
  const genesis = genesisRecord
    ? yield* Effect.fromResult(Bytes.genesisHash(hashRecordBytes(genesisRecord).toBytes()))
    : options.checkpointJoin
      ? options.checkpointJoin.genesis
      : options.genesisHash;
  if (!genesis) return yield* failure('invalid-input');
  yield* Effect.tryPromise({
    try: () => mkdir(options.directory, { recursive: true, mode: 0o700 }),
    catch: () => failure('storage'),
  });
  const scope = yield* Effect.scope;
  const serial = yield* Semaphore.make(1);
  let closed = false;
  let executionGeneration = 0;
  let executionAuthority = new AbortController();

  const db = yield* Effect.acquireRelease(
    sql(() => {
      const connection = new DatabaseSync(join(options.directory, 'history.sqlite'));
      try {
        connection.exec(
          "PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS records(position INTEGER PRIMARY KEY,record BLOB NOT NULL,locator TEXT); CREATE TABLE IF NOT EXISTS cache(id INTEGER PRIMARY KEY CHECK(id=1),name TEXT NOT NULL,origin TEXT); CREATE TABLE IF NOT EXISTS origin_chunks(chunk_index INTEGER PRIMARY KEY,data BLOB NOT NULL); CREATE TABLE IF NOT EXISTS pending_recovery(position INTEGER PRIMARY KEY,record BLOB NOT NULL,locator TEXT); CREATE TABLE IF NOT EXISTS pending_recovery_meta(id INTEGER PRIMARY KEY CHECK(id=1),batch_id TEXT NOT NULL DEFAULT '',cache_name TEXT NOT NULL,start_position INTEGER NOT NULL DEFAULT 0,record_count INTEGER NOT NULL DEFAULT 0,target_length INTEGER NOT NULL,target_head BLOB NOT NULL CHECK(length(target_head)=32))"
        );
      } catch (error) {
        connection.close();
        throw error;
      }
      if (genesisRecord) {
        connection
          .prepare('INSERT OR IGNORE INTO records(position,record) VALUES(0,?)')
          .run(genesisRecord);
      } else if (options.checkpointJoin) {
        const cp = options.checkpointJoin.origin.checkpoint;
        connection
          .prepare('INSERT OR IGNORE INTO records(position,record,locator) VALUES(?,?,?)')
          .run(cp.join.position, cp.join.checkpointRecord, cp.offset);
      }
      connection
        .prepare('INSERT OR IGNORE INTO cache(id,name) VALUES(1,?)')
        .run('ledger-feed.sqlite');
      if (genesisRecord) {
        const first = connection.prepare('SELECT record FROM records WHERE position=0').get();
        if (!(first?.record instanceof Uint8Array) || hex(first.record) !== hex(genesisRecord)) {
          connection.close();
          throw failure('local-evidence-conflict');
        }
      } else if (options.checkpointJoin) {
        const cp = options.checkpointJoin.origin.checkpoint;
        const anchorRow = connection
          .prepare('SELECT record FROM records WHERE position=?')
          .get(cp.join.position);
        if (
          !(anchorRow?.record instanceof Uint8Array) ||
          hex(anchorRow.record) !== hex(cp.join.checkpointRecord)
        ) {
          connection.close();
          throw failure('local-evidence-conflict');
        }
      }
      return connection;
    }),
    (connection) => Effect.sync(() => connection.close())
  );
  const base = Layer.mergeAll(
    KeyProtector.layerFromPromises(options.custody.installed),
    CandidateProtector.layerFromPromises(options.custody.candidate),
    Layer.succeed(DeviceIdentity, {
      signer: options.device,
      ledgerSigner: options.device.ledgerSigner,
      encryptionKeyPair: options.device.encryption,
    }),
    Layer.succeed(WorkspaceScope, { genesis })
  );
  const stores = Layer.mergeAll(
    sqliteLedgerPinStore({
      path: join(options.directory, 'ledger-pin.sqlite'),
      mode: 'create-or-open',
    }),
    sqliteInstalledKeyStore({
      path: join(options.directory, 'installed-keys.sqlite'),
      mode: 'create-or-open',
    })
  ).pipe(Layer.provideMerge(base));
  const local = yield* Layer.buildWithScope(stores, scope).pipe(Effect.mapError(pinFailure));
  const promoteStagedRecovery = (
    expectedBatchId?: string,
    expectedTarget?: { readonly length: number; readonly head: Bytes.RecordHash }
  ) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const meta = db
        .prepare(
          'SELECT batch_id,cache_name,start_position,record_count,target_length,target_head FROM pending_recovery_meta WHERE id=1'
        )
        .get() as
        | {
            batch_id: string;
            cache_name: string;
            start_position: number;
            record_count: number;
            target_length: number;
            target_head: Uint8Array;
          }
        | undefined;
      if (!meta) {
        if (expectedTarget) {
          const latest = db
            .prepare('SELECT position,record FROM records ORDER BY position DESC LIMIT 1')
            .get() as { position?: unknown; record?: unknown } | undefined;
          if (
            latest &&
            typeof latest.position === 'number' &&
            latest.record instanceof Uint8Array &&
            latest.position + 1 >= expectedTarget.length
          ) {
            const atTarget =
              latest.position + 1 === expectedTarget.length
                ? latest.record
                : (
                    db
                      .prepare('SELECT record FROM records WHERE position=?')
                      .get(expectedTarget.length - 1) as { record?: unknown } | undefined
                  )?.record;
            if (
              atTarget instanceof Uint8Array &&
              hex(hashRecordBytes(atTarget).toBytes()) === hex(expectedTarget.head.toBytes())
            ) {
              db.exec('COMMIT');
              return;
            }
          }
        }
        throw failure('local-evidence-conflict');
      }
      if (expectedBatchId !== undefined && meta.batch_id !== expectedBatchId) {
        throw failure('local-evidence-conflict');
      }
      const startPosition = Number(meta.start_position);
      const expectedCount = Number(meta.record_count);
      const targetLength = Number(meta.target_length);
      const targetHeadHex = hex(new Uint8Array(meta.target_head));
      let count = 0;
      let lastRecord: Uint8Array | undefined;
      const iter = db
        .prepare('SELECT position,record,locator FROM pending_recovery ORDER BY position ASC')
        .iterate() as IterableIterator<HistoryRow>;
      for (const row of iter) {
        if (row.position !== startPosition + count || !(row.record instanceof Uint8Array)) {
          throw failure('local-evidence-conflict');
        }
        const prior = db.prepare('SELECT record FROM records WHERE position=?').get(row.position);
        if (
          prior &&
          (!(prior.record instanceof Uint8Array) || hex(prior.record) !== hex(row.record))
        ) {
          throw failure('local-evidence-conflict');
        }
        db.prepare('INSERT OR IGNORE INTO records(position,record,locator) VALUES(?,?,?)').run(
          row.position,
          row.record,
          row.locator
        );
        if (row.locator !== null) {
          db.prepare('UPDATE records SET locator=? WHERE position=?').run(
            row.locator,
            row.position
          );
        }
        lastRecord = row.record;
        count++;
      }
      if (count !== expectedCount || startPosition + count !== targetLength) {
        throw failure('local-evidence-conflict');
      }
      if (
        count > 0 &&
        (!lastRecord || hex(hashRecordBytes(lastRecord).toBytes()) !== targetHeadHex)
      ) {
        throw failure('local-evidence-conflict');
      }
      db.prepare('UPDATE cache SET name=? WHERE id=1').run(meta.cache_name);
      db.prepare('DELETE FROM pending_recovery').run();
      db.prepare('DELETE FROM pending_recovery_meta').run();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const pins = Context.get(local, LedgerPinStore);
  const pin = yield* pins.read().pipe(Effect.mapError(pinFailure));
  const pendingMeta = yield* sql(
    () =>
      db
        .prepare(
          'SELECT batch_id,cache_name,target_length,target_head FROM pending_recovery_meta WHERE id=1'
        )
        .get() as
        | { batch_id: string; cache_name: string; target_length: number; target_head: Uint8Array }
        | undefined
  );
  if (pendingMeta) {
    if (
      pin &&
      pin.length === Number(pendingMeta.target_length) &&
      hex(pin.head.toBytes()) === hex(new Uint8Array(pendingMeta.target_head))
    ) {
      yield* sql(() =>
        promoteStagedRecovery(pendingMeta.batch_id, {
          length: pin.length,
          head: pin.head,
        })
      );
    } else if (pin && pin.length >= Number(pendingMeta.target_length)) {
      yield* sql(() => {
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare('DELETE FROM pending_recovery').run();
          db.prepare('DELETE FROM pending_recovery_meta').run();
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      });
    }
  }
  const lastOriginal = yield* sql(
    () =>
      db
        .prepare('SELECT position,record,locator FROM records ORDER BY position DESC LIMIT 1')
        .get() as unknown as HistoryRow | undefined
  );
  // Creation journals the genesis original and the cache row; their absence is local damage.
  if (!lastOriginal) return yield* failure('storage');
  const endpoint = {
    head: hashRecordBytes(lastOriginal.record),
    length: lastOriginal.position + 1,
  };
  const cache = yield* sql(() => db.prepare('SELECT name,origin FROM cache WHERE id=1').get());
  if (!cache) return yield* failure('storage');
  const journalStore = (name: string) =>
    Layer.effect(
      LedgerFeedStore,
      Effect.gen(function* () {
        const store = yield* LedgerFeedStore;
        return LedgerFeedStore.of({
          ...store,
          append: (expected, records, tail) =>
            Effect.gen(function* () {
              yield* sql(() => {
                db.exec('BEGIN IMMEDIATE');
                try {
                  for (const [index, record] of records.entries()) {
                    const position = expected.count + index;
                    const prior = db
                      .prepare('SELECT record FROM records WHERE position=?')
                      .get(position);
                    if (
                      prior &&
                      (!(prior.record instanceof Uint8Array) || hex(prior.record) !== hex(record))
                    )
                      throw failure('local-evidence-conflict');
                    db.prepare('INSERT OR IGNORE INTO records(position,record) VALUES(?,?)').run(
                      position,
                      record
                    );
                  }
                  db.prepare('UPDATE records SET locator=? WHERE position=?').run(
                    tail.offset,
                    tail.count - 1
                  );
                  db.exec('COMMIT');
                } catch (error) {
                  db.exec('ROLLBACK');
                  throw error;
                }
              }).pipe(
                Effect.mapError(
                  () => new LocalStoreError({ store: 'LedgerFeedStore', reason: 'storage' })
                )
              );
              yield* store.append(expected, records, tail);
            }),
        });
      })
    ).pipe(
      Layer.provide(
        sqliteLedgerFeedStore({ path: join(options.directory, name), mode: 'create-or-open' })
      )
    );
  const openFeed = Effect.fnUntraced(function* (
    name: string,
    origin: FeedOrigin,
    expected = endpoint,
    persistToHistory = true,
    targetScope: Scope.Scope = scope
  ) {
    if (!/^ledger-feed(?:-[0-9a-f-]{36})?\.sqlite$/.test(name)) return yield* failure('storage');
    const sized = cliFeedBudget(origin);
    const feedScope = yield* Scope.make();
    const storeLayer = persistToHistory
      ? journalStore(name)
      : sqliteLedgerFeedStore({ path: join(options.directory, name), mode: 'create-or-open' });
    const opened = yield* Effect.result(
      Layer.buildWithScope(
        LedgerFeed.layer({
          origin: sized.origin,
          expected,
          budget: sized.budget,
        }).pipe(Layer.provideMerge(storeLayer), Layer.provideMerge(base)),
        feedScope
      )
    );
    if (Result.isFailure(opened)) {
      yield* Scope.close(feedScope, Exit.void);
      return yield* opened.failure;
    }
    yield* Scope.addFinalizer(targetScope, Scope.close(feedScope, Exit.void));
    return Context.get(opened.success, LedgerFeed);
  });
  let compactedAt = 1;
  const cached = yield* Effect.result(
    Effect.gen(function* () {
      const origin = yield* sql(() => {
        if (typeof cache.origin === 'string') return loadRetainedOrigin(db, cache.origin);
        if (options.checkpointJoin) return options.checkpointJoin.origin;
        if (genesisRecord) return { kind: 'genesis' as const, record: genesisRecord };
        throw failure('storage');
      });
      if (origin.kind === 'retained') {
        if (!pin || pin.length < origin.state.length) return yield* failure('storage');
        compactedAt = origin.state.length;
      } else if (origin.kind === 'checkpoint') {
        compactedAt = origin.checkpoint.join.position + 1;
      }
      return yield* openFeed(String(cache.name), origin);
    })
  );
  let feed: LedgerFeed['Service'];
  if (Result.isSuccess(cached)) feed = cached.success;
  else {
    const newer = typeof cache.origin === 'string' ? newerRetainedOrigin(db, cache.origin) : null;
    if (newer) {
      yield* pins.upgradeRequired.record(newer).pipe(Effect.mapError(pinFailure));
      yield* Effect.sync(() => options.onUpgradeRequired?.()).pipe(Effect.ignoreCause);
      return yield* failure('upgrade-required');
    }
    const rebuildFeedChunked = Effect.fnUntraced(function* (params: {
      readonly origin: FeedOrigin;
      readonly startTip: { readonly length: number; readonly head: Bytes.RecordHash };
      readonly startOffset: string;
      readonly afterPosition: number;
      readonly clearOriginChunks: boolean;
      readonly isGenesisBootstrap?: boolean;
    }) {
      const name = `ledger-feed-${randomUUID()}.sqlite`;
      const tempScope = yield* Scope.make();
      return yield* Effect.gen(function* () {
        const tempFeed = yield* openFeed(name, params.origin, params.startTip, false, tempScope);
        let rebuildCompactedAt = params.startTip.length;
        const needsReplay = params.isGenesisBootstrap
          ? Boolean(lastOriginal.locator)
          : endpoint.length > params.startTip.length && Boolean(lastOriginal.locator);
        if (needsReplay && lastOriginal.locator) {
          let currentOffset = params.startOffset;
          let cursorPos = params.afterPosition;
          const selectBatch = db.prepare(
            'SELECT position,record,locator FROM records WHERE position > ? ORDER BY position ASC LIMIT 1000'
          );
          for (;;) {
            const rawRows = yield* sql(() => selectBatch.all(cursorPos) as unknown as HistoryRow[]);
            if (rawRows.length === 0) break;
            let batchIdx = 0;
            while (batchIdx < rawRows.length) {
              const chunkRows: HistoryRow[] = [];
              let chunkBytes = 0;
              while (batchIdx < rawRows.length) {
                const row = rawRows[batchIdx]!;
                if (chunkRows.length > 0 && chunkBytes + row.record.byteLength > 8 * 1024 * 1024)
                  break;
                chunkRows.push(row);
                chunkBytes += row.record.byteLength;
                batchIdx++;
              }
              const chunkRecords = chunkRows.map((row) => row.record);
              const lastChunkRow = chunkRows.at(-1)!;
              const chunkLength = lastChunkRow.position + 1;
              const isFinalChunk = chunkLength === endpoint.length;
              const chunkNextOffset = isFinalChunk
                ? lastOriginal.locator
                : (lastChunkRow.locator ?? `rebuild:${lastChunkRow.position}`);
              yield* tempFeed
                .accept(
                  {
                    requestOffset: currentOffset,
                    nextOffset: chunkNextOffset,
                    records: chunkRecords,
                    upToDate: isFinalChunk,
                  },
                  { length: chunkLength, head: hashRecordBytes(lastChunkRow.record) }
                )
                .pipe(
                  Effect.mapError((error) => {
                    const cause =
                      error && typeof error === 'object' && 'cause' in error
                        ? (error as { cause?: unknown }).cause
                        : undefined;
                    if (
                      cause instanceof LedgerError &&
                      [
                        'native-unavailable',
                        'upgrade-required',
                        'unknown-version',
                        'unknown-operation',
                      ].includes(cause.code)
                    ) {
                      return error;
                    }
                    return failure('local-history-recovery-required');
                  })
                );
              currentOffset = chunkNextOffset;
              cursorPos = lastChunkRow.position;
              if (!isFinalChunk && chunkLength - rebuildCompactedAt >= 64) {
                const acceptedView = (yield* tempFeed.current()).view;
                yield* tempFeed
                  .rebase()
                  .pipe(
                    Effect.provideService(VerifiedLedger, {
                      current: () => Effect.succeed(acceptedView),
                      ensureCurrent: () => Effect.void,
                      upgradeRequired: () => Effect.succeed(null),
                      canWriteRetainedEpoch: () => Effect.succeed(false),
                    })
                  )
                  .pipe(Effect.ignoreCause);
                rebuildCompactedAt = chunkLength;
              }
            }
          }
        }
        const rebuiltView = (yield* tempFeed.current()).view;
        if (
          rebuiltView.length !== endpoint.length ||
          !rebuiltView.head.equals(endpoint.head) ||
          (pin && !Result.getOrThrow(hasVerifiedTip(rebuiltView, pin)))
        ) {
          return yield* failure('local-evidence-conflict');
        }
        yield* Scope.close(tempScope, Exit.void);
        const promotedFeed = yield* openFeed(name, params.origin, endpoint, true, scope);
        compactedAt = rebuildCompactedAt;
        yield* sql(() => {
          if (params.clearOriginChunks) {
            db.prepare('DELETE FROM origin_chunks').run();
            db.prepare('UPDATE cache SET name=?,origin=NULL WHERE id=1').run(name);
          } else {
            db.prepare('UPDATE cache SET name=? WHERE id=1').run(name);
          }
        });
        // A retired cache is disposable. Cleanup must never undo a verified rebuild.
        for (const suffix of /^ledger-feed(?:-[0-9a-f-]{36})?\.sqlite$/.test(String(cache.name))
          ? ['', '-wal', '-shm']
          : [])
          yield* Effect.tryPromise({
            try: () => unlink(join(options.directory, String(cache.name) + suffix)),
            catch: () => failure('storage'),
          }).pipe(Effect.catch(() => Effect.void));
        return promotedFeed;
      }).pipe(Effect.ensuring(Scope.close(tempScope, Exit.void)));
    });
    if (options.checkpointJoin) {
      const cp = options.checkpointJoin.origin.checkpoint;
      feed = yield* rebuildFeedChunked({
        origin: options.checkpointJoin.origin,
        startTip: {
          length: cp.join.position + 1,
          head: cp.join.checkpointHash ?? options.checkpointJoin.view.head,
        },
        startOffset: cp.offset,
        afterPosition: cp.join.position,
        clearOriginChunks: true,
      });
    } else if (!genesisRecord && typeof cache.origin === 'string') {
      const retainedOrigin = yield* sql(() => loadRetainedOrigin(db, cache.origin as string));
      if (!pin || pin.length < retainedOrigin.state.length)
        return yield* failure('local-history-recovery-required');
      const restoredOriginView = yield* Effect.fromResult(
        restoreVerifiedState(retainedOrigin.state)
      ).pipe(Effect.mapError(() => failure('local-history-recovery-required')));
      if (!restoredOriginView.genesis.equals(genesis))
        return yield* failure('local-evidence-conflict');
      feed = yield* rebuildFeedChunked({
        origin: retainedOrigin,
        startTip: { length: retainedOrigin.state.length, head: restoredOriginView.head },
        startOffset: retainedOrigin.offset,
        afterPosition: retainedOrigin.state.length - 1,
        clearOriginChunks: false,
      });
    } else {
      if (!genesisRecord) return yield* failure('local-history-recovery-required');
      feed = yield* rebuildFeedChunked({
        origin: { kind: 'genesis', record: genesisRecord },
        startTip: { length: 1, head: hashRecordBytes(genesisRecord) },
        startOffset: '-1',
        afterPosition: -1,
        clearOriginChunks: true,
        isGenesisBootstrap: true,
      });
    }
  }
  const feedProxy: LedgerFeed['Service'] = {
    current: () => feed.current(),
    accept: (page, checkpoint) => feed.accept(page, checkpoint),
    rebase: () => feed.rebase(),
  };
  const verifiedLayer = VerifiedLedger.layer.pipe(
    Layer.provideMerge(
      LedgerFeed.viewSource.pipe(Layer.provide(Layer.succeed(LedgerFeed, feedProxy)))
    ),
    Layer.provideMerge(Layer.succeed(LedgerPinStore, pins)),
    Layer.provideMerge(base)
  );
  const keysLayer = InstalledEpochKeys.layer.pipe(
    Layer.provideMerge(verifiedLayer),
    Layer.provideMerge(Layer.succeed(InstalledKeyStore, Context.get(local, InstalledKeyStore)))
  );
  const context = yield* Layer.buildWithScope(
    InstalledEpochHistory.layer.pipe(Layer.provideMerge(keysLayer)),
    scope
  );
  const verified = Context.get(context, VerifiedLedger);
  const installed = Context.get(context, InstalledEpochKeys);
  const history = Context.get(context, InstalledEpochHistory);
  // A durably recorded upgrade stop still opens the owner offline: status reports it and
  // every authority read keeps refusing until an upgraded client verifies past it.
  if ((yield* verified.upgradeRequired()) === null) {
    const initialVerifiedView = yield* verified.current();
    if (typeof cache.origin !== 'string' && options.checkpointJoin) {
      const origin = yield* feed.rebase().pipe(Effect.provideService(VerifiedLedger, verified));
      yield* sql(() => saveRetainedOrigin(db, origin));
      compactedAt = origin.state.length;
    }
    options.onVerifiedLedger?.(initialVerifiedView, executionGeneration);
  }
  // Key maintenance journals open on first use, in a child scope created here so they
  // still close after the fence below, as when they were built eagerly.
  const mailbox = options.mailbox;
  const keyScope = mailbox ? yield* Scope.fork(scope) : undefined;
  const keyBuild = yield* Semaphore.make(1);
  let keyPorts:
    | Context.Context<KeyMailbox | InstalledEpochKeys | VerifiedLedger | Layer.Success<typeof base>>
    | undefined;
  let receiver: KeyReceiver['Service'] | undefined;
  let repair: KeyRepair['Service'] | undefined;
  const keyPortsLayer = Effect.fnUntraced(function* (
    owner: Scope.Scope,
    source: KeyMailbox['Service']
  ) {
    keyPorts ??= yield* Layer.buildWithScope(
      Layer.mergeAll(
        Layer.succeed(KeyMailbox, source),
        Layer.succeed(InstalledEpochKeys, installed),
        Layer.succeed(VerifiedLedger, verified),
        base
      ),
      owner
    );
    return Layer.succeedContext(keyPorts);
  });
  const ensureReceiver = (owner: Scope.Scope, source: KeyMailbox['Service']) =>
    keyBuild.withPermit(
      Effect.gen(function* () {
        yield* guard();
        receiver ??= Context.get(
          yield* Layer.buildWithScope(
            KeyReceiver.layer.pipe(
              Layer.provide(
                sqliteReceiveJournal({
                  path: join(options.directory, 'receive.sqlite'),
                  mode: 'create-or-open',
                }).pipe(Layer.provideMerge(yield* keyPortsLayer(owner, source)))
              )
            ),
            owner
          ),
          KeyReceiver
        );
        return receiver;
      })
    );
  const ensureRepair = (owner: Scope.Scope, source: KeyMailbox['Service']) =>
    keyBuild.withPermit(
      Effect.gen(function* () {
        yield* guard();
        repair ??= Context.get(
          yield* Layer.buildWithScope(
            KeyRepair.layer.pipe(
              Layer.provide(
                sqliteRepairJournal({
                  path: join(options.directory, 'repair.sqlite'),
                  mode: 'create-or-open',
                }).pipe(Layer.provideMerge(yield* keyPortsLayer(owner, source)))
              )
            ),
            owner
          ),
          KeyRepair
        );
        return repair;
      })
    );
  const guard = () => (closed ? Effect.fail(failure('closed')) : Effect.void);
  let retainedWriteEpoch: number | undefined;
  let pendingDeferredCompaction = false;
  const pinDbPath = join(options.directory, 'ledger-pin.sqlite');
  const atomicVerifyAndAdvancePin = (view: import('@lody/e2ee-core/protocol').LedgerView) =>
    sql(() => {
      if (!existsSync(pinDbPath)) return;
      const pinDb = new DatabaseSync(pinDbPath);
      try {
        pinDb.exec('BEGIN IMMEDIATE');
        try {
          const hasTable = pinDb
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='upgrade_halts'")
            .get();
          if (hasTable) {
            const rows = pinDb
              .prepare('SELECT position, head FROM upgrade_halts ORDER BY position ASC')
              .all() as Array<{ position: number; head: Uint8Array }>;
            for (const row of rows) {
              const headHash = Bytes.recordHash(new Uint8Array(row.head));
              if (Result.isFailure(headHash)) throw failure('upgrade-required');
              const verifiedPast = hasVerifiedTip(view, {
                head: headHash.success,
                length: Number(row.position) + 1,
              });
              if (Result.isFailure(verifiedPast) || !verifiedPast.success) {
                throw failure('upgrade-required');
              }
            }
            const del = pinDb.prepare('DELETE FROM upgrade_halts WHERE position=? AND head=?');
            for (const row of rows) {
              del.run(row.position, row.head);
            }
          }
          const currentPin = pinDb
            .prepare('SELECT genesis, count, head FROM ledger_pin WHERE id=1')
            .get() as { genesis?: unknown; count?: unknown; head?: unknown } | undefined;
          if (currentPin) {
            if (
              typeof currentPin.genesis !== 'string' ||
              currentPin.genesis !== hex(genesis.toBytes())
            ) {
              throw failure('local-evidence-conflict');
            }
            if (currentPin.head === null && currentPin.count === null) {
              pinDb
                .prepare('UPDATE ledger_pin SET count=?, head=? WHERE id=1')
                .run(view.length, view.head.toBytes());
            } else {
              if (
                typeof currentPin.count !== 'number' ||
                !Number.isSafeInteger(currentPin.count) ||
                currentPin.count < 1 ||
                !(currentPin.head instanceof Uint8Array)
              ) {
                throw failure('local-evidence-conflict');
              }
              const oldHead = Bytes.recordHash(new Uint8Array(currentPin.head));
              if (Result.isFailure(oldHead)) throw failure('local-evidence-conflict');
              if (view.length < currentPin.count) throw failure('local-evidence-conflict');
              const continuesPin = hasVerifiedTip(view, {
                length: currentPin.count,
                head: oldHead.success,
              });
              if (Result.isFailure(continuesPin) || !continuesPin.success) {
                throw failure('local-evidence-conflict');
              }
              if (view.length > currentPin.count) {
                pinDb
                  .prepare('UPDATE ledger_pin SET count=?, head=? WHERE id=1')
                  .run(view.length, view.head.toBytes());
              }
            }
          }
          pinDb.exec('COMMIT');
        } catch (error) {
          pinDb.exec('ROLLBACK');
          throw error;
        }
      } finally {
        pinDb.close();
      }
    });
  const readPinUpgradeHaltSync = (): number | null => {
    if (!existsSync(pinDbPath)) return null;
    try {
      const pinDb = new DatabaseSync(pinDbPath, { readOnly: true });
      try {
        const hasTable = pinDb
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='upgrade_halts'")
          .get();
        if (!hasTable) return null;
        const row = pinDb.prepare('SELECT MIN(position) AS pos FROM upgrade_halts').get() as
          | { pos?: number | null }
          | undefined;
        return typeof row?.pos === 'number' ? row.pos : null;
      } finally {
        pinDb.close();
      }
    } catch {
      return 0;
    }
  };
  let externalHaltNotified = false;
  const checkExternalUpgradeHalt = (): number | null => {
    const external = options.checkWorkspaceUpgradeHalt?.() ?? null;
    const pin = readPinUpgradeHaltSync();
    const stop = external === null ? pin : pin === null ? external : Math.min(external, pin);
    if (stop === null) {
      externalHaltNotified = false;
      return null;
    }
    if (!externalHaltNotified) {
      externalHaltNotified = true;
      executionGeneration += 1;
      executionAuthority.abort(new Error('e2ee_upgrade_required'));
      executionAuthority = new AbortController();
      try {
        options.onUpgradeRequired?.();
      } catch {
        undefined;
      }
    }
    return stop;
  };
  const effectiveUpgradeRequired = () =>
    verified.upgradeRequired().pipe(
      Effect.map((pinStop) => {
        const external = checkExternalUpgradeHalt();
        if (pinStop === null) return external;
        if (external === null) return pinStop;
        return Math.min(pinStop, external);
      })
    );
  const status = Effect.fnUntraced(function* () {
    yield* guard();
    const state = yield* feed.current();
    // After an unsupported capability declaration nothing is authorized; status still
    // describes the last verified state so the host can show "Update Lody".
    const upgradeRequired = yield* effectiveUpgradeRequired();
    if (upgradeRequired !== null) {
      const stopped = state.view.inspectState();
      return {
        writeEpoch: null,
        length: state.view.length,
        headHash: hex(state.view.head.toBytes()),
        position: state.bootstrap ? null : state.offset,
        epoch: stopped.epoch.number,
        rotationRequired: stopped.epoch.rotationRequired,
        hasCurrentKey: false,
        devicePublicKey: hex(options.device.publicKey.toBytes()),
        deviceId: hex(options.device.deviceId),
        membershipId: (() => {
          const device = deviceByTransportKey(stopped, options.device.publicKey);
          return device ? hex(device.membershipId.toBytes()) : null;
        })(),
        protection: options.custody.protection,
        upgradeRequired,
      };
    }
    const view = yield* verified.current();
    const epoch = view.inspectState().epoch.number;
    const key = yield* Effect.result(installed.check(epoch));
    if (Result.isFailure(key) && !['missing-key', 'unauthorized'].includes(key.failure.reason))
      return yield* key.failure;
    let writeEpoch: number | null = Result.isSuccess(key) ? epoch : null;
    if (Result.isFailure(key) && key.failure.reason === 'missing-key') {
      for (let candidate = retainedWriteEpoch ?? epoch - 1; candidate >= 0; candidate -= 1) {
        const packet = epochHistoryPacket(view, candidate);
        if (Result.isFailure(packet) || packet.success.abandoned) continue;
        const older = yield* Effect.result(installed.check(candidate));
        if (Result.isSuccess(older)) {
          writeEpoch = candidate;
          break;
        }
        if (older.failure.reason === 'unauthorized') break;
        if (older.failure.reason !== 'missing-key') return yield* older.failure;
      }
    }
    if (writeEpoch !== null) retainedWriteEpoch = writeEpoch;
    return {
      writeEpoch,
      length: view.length,
      headHash: hex(view.head.toBytes()),
      position: state.bootstrap ? null : state.offset,
      epoch,
      rotationRequired: view.inspectState().epoch.rotationRequired,
      hasCurrentKey: Result.isSuccess(key),
      devicePublicKey: hex(options.device.publicKey.toBytes()),
      deviceId: hex(options.device.deviceId),
      membershipId: (() => {
        const device = deviceByTransportKey(view.inspectState(), options.device.publicKey);
        return device ? hex(device.membershipId.toBytes()) : null;
      })(),
      protection: options.custody.protection,
      upgradeRequired: null as number | null,
    };
  });
  // Fence new callers, then drain admitted local writes before SQLite closes.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      yield* serial.withPermit(Effect.void);
    })
  );
  return {
    status: () => serial.withPermit(status()),
    /** The durable `upgrade-required` stop position, or null; while set nothing is authorized. */
    upgradeRequired: () => effectiveUpgradeRequired(),
    hasExternalUpgradeHalt: () => checkExternalUpgradeHalt() !== null,
    /** Current verified authority only; execution freshness must come from an authenticated read. */
    executionLedger: () =>
      serial.withPermit(
        Effect.gen(function* () {
          yield* guard();
          if ((yield* effectiveUpgradeRequired()) !== null)
            return yield* failure('upgrade-required');
          return yield* verified.current();
        })
      ),
    verifiedViewForMaintenance: () =>
      serial.withPermit(
        Effect.gen(function* () {
          yield* guard();
          return (yield* feed.current()).view;
        })
      ),
    pairingEvidence: () =>
      serial.withPermit(
        Effect.gen(function* () {
          yield* guard();
          const view = yield* verified.current();
          const records = yield* sql(() =>
            db
              .prepare('SELECT record FROM records WHERE position < ? ORDER BY position')
              .all(view.length)
              .map((row) => new Uint8Array(row.record as Uint8Array))
          );
          return { view, records };
        })
      ),
    pairingEvidenceAt: (position: number) =>
      serial.withPermit(
        Effect.gen(function* () {
          yield* guard();
          const view = yield* verified.current();
          const row = yield* sql(() =>
            db.prepare('SELECT record FROM records WHERE position=?').get(position)
          );
          return {
            view,
            admissionRecord: row?.record instanceof Uint8Array ? new Uint8Array(row.record) : null,
            position,
          };
        })
      ),
    findAdmissionRecord: (machineId: string, deviceId: string) =>
      serial.withPermit(
        Effect.gen(function* () {
          yield* guard();
          const view = yield* verified.current();
          const found = yield* sql(() => {
            const selectBatch = db.prepare(
              'SELECT position,record FROM records WHERE position > ? AND position < ? ORDER BY position ASC LIMIT 128'
            );
            let cursorPos = -1;
            for (;;) {
              const rows = selectBatch.all(cursorPos, view.length) as Array<{
                position: number;
                record: Uint8Array;
              }>;
              if (rows.length === 0) return null;
              for (const row of rows) {
                cursorPos = row.position;
                if (!(row.record instanceof Uint8Array)) continue;
                const decoded = decodeRecord(row.record);
                if (Result.isFailure(decoded)) continue;
                const body = decoded.success.body;
                if (
                  body.type === 'ordinary' &&
                  body.operation.type === 'admitDevice' &&
                  body.operation.kind === 'machine' &&
                  body.operation.machineId === machineId &&
                  hex(deviceIdOf(body.operation.keyBundle)) === deviceId
                ) {
                  return {
                    admissionRecord: new Uint8Array(row.record),
                    position: row.position,
                  };
                }
              }
            }
          });
          return {
            view,
            admissionRecord: found ? found.admissionRecord : null,
            position: found ? found.position : null,
          };
        })
      ),
    pendingPinUpgradeStops: () =>
      serial.withPermit(
        Effect.gen(function* () {
          yield* guard();
          return yield* sql(() => {
            const pinDb = new DatabaseSync(join(options.directory, 'ledger-pin.sqlite'), {
              readOnly: true,
            });
            try {
              const hasTable = pinDb
                .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='upgrade_halts'")
                .get();
              if (!hasTable) return [];
              const rows = pinDb
                .prepare('SELECT position, head FROM upgrade_halts ORDER BY position ASC')
                .all() as Array<{ position: number; head: Uint8Array }>;
              return rows.map((row) => ({
                position: Number(row.position),
                headHex: hex(new Uint8Array(row.head)),
              }));
            } finally {
              pinDb.close();
            }
          });
        })
      ),
    commitVerifiedRecoveryPages: (
      readPages: () => Iterable<{
        startIndex: number;
        recordsHex: readonly string[];
        position: string;
        nextCursor: string | null;
        checkpoint: { length: number; headHash: string };
      }>
    ) =>
      serial.withPermit(
        Effect.gen(function* () {
          yield* guard();
          const startState = yield* feed.current();
          const startOrigin = yield* feed.rebase().pipe(
            Effect.provideService(VerifiedLedger, {
              ...verified,
              current: () => Effect.succeed(startState.view),
              ensureCurrent: () => Effect.void,
            })
          );
          const batchId = randomUUID();
          const tempName = `ledger-feed-${randomUUID()}.sqlite`;
          const tempScope = yield* Scope.make();
          let committed = false;
          let pinAdvanced = false;
          const cleanupTemp = () =>
            Effect.gen(function* () {
              yield* sql(() => {
                db.exec('BEGIN IMMEDIATE');
                try {
                  const meta = db
                    .prepare('SELECT batch_id FROM pending_recovery_meta WHERE id=1')
                    .get() as { batch_id?: string } | undefined;
                  if (meta?.batch_id === batchId) {
                    db.prepare('DELETE FROM pending_recovery').run();
                    db.prepare('DELETE FROM pending_recovery_meta').run();
                  }
                  db.exec('COMMIT');
                } catch (error) {
                  db.exec('ROLLBACK');
                  throw error;
                }
              }).pipe(Effect.ignoreCause);
              yield* Effect.forEach(['', '-wal', '-shm'], (suffix) =>
                Effect.tryPromise({
                  try: () => unlink(join(options.directory, tempName + suffix)),
                  catch: () => undefined,
                }).pipe(Effect.ignoreCause)
              );
            });
          yield* Effect.gen(function* () {
            const tempFeed = yield* openFeed(
              tempName,
              startOrigin,
              { length: startState.view.length, head: startState.view.head },
              false,
              tempScope
            );
            let tempCompactedAt = startState.view.length;
            let expectedStart = startState.view.length;
            let currentOffset = startState.offset;
            for (const page of readPages()) {
              if (
                !Number.isSafeInteger(page.startIndex) ||
                page.startIndex < 0 ||
                page.startIndex > expectedStart ||
                page.recordsHex.length > E2EE_HISTORY_MAX_PAGE_RECORDS ||
                !page.position.startsWith(
                  `p1:${options.workspaceId}:${page.startIndex + page.recordsHex.length}:`
                )
              )
                return yield* failure('invalid-input');
              const records = yield* sql(() => page.recordsHex.map(unhex));
              const length = page.startIndex + records.length;
              if (
                length > page.checkpoint.length ||
                (page.nextCursor === null) !== (length === page.checkpoint.length)
              )
                return yield* failure('invalid-input');
              const overlap = Math.max(0, Math.min(length, expectedStart) - page.startIndex);
              if (length <= expectedStart) continue;
              const head = hashRecordBytes(records.at(-1)!);
              if (
                length === page.checkpoint.length &&
                hex(head.toBytes()) !== page.checkpoint.headHash
              )
                return yield* failure('local-evidence-conflict');
              yield* tempFeed.accept(
                {
                  requestOffset: currentOffset,
                  nextOffset: page.position,
                  records: records.slice(overlap),
                  upToDate: page.nextCursor === null,
                },
                { length, head }
              );
              expectedStart = length;
              currentOffset = page.position;
              if (length - tempCompactedAt >= 64) {
                const acceptedView = (yield* tempFeed.current()).view;
                yield* tempFeed
                  .rebase()
                  .pipe(
                    Effect.provideService(VerifiedLedger, {
                      ...verified,
                      current: () => Effect.succeed(acceptedView),
                      ensureCurrent: () => Effect.void,
                    })
                  )
                  .pipe(Effect.ignoreCause);
                tempCompactedAt = length;
              }
            }
            const candidateFinalState = yield* tempFeed.current();
            const finalOrigin = yield* tempFeed.rebase().pipe(
              Effect.provideService(VerifiedLedger, {
                ...verified,
                current: () => Effect.succeed(candidateFinalState.view),
                ensureCurrent: () => Effect.void,
              })
            );
            yield* Scope.close(tempScope, Exit.void);
            yield* sql(() => {
              db.exec('BEGIN IMMEDIATE');
              try {
                db.prepare('DELETE FROM pending_recovery').run();
                db.prepare('DELETE FROM pending_recovery_meta').run();
                let expectedPos = startState.view.length;
                let stagedCount = 0;
                for (const page of readPages()) {
                  const records = page.recordsHex.map(unhex);
                  const overlap = Math.max(
                    0,
                    Math.min(page.startIndex + records.length, expectedPos) - page.startIndex
                  );
                  for (let i = overlap; i < records.length; i++) {
                    const pos = page.startIndex + i;
                    const prior = db
                      .prepare('SELECT record FROM records WHERE position=?')
                      .get(pos);
                    if (
                      prior &&
                      (!(prior.record instanceof Uint8Array) ||
                        hex(prior.record) !== hex(records[i]!))
                    ) {
                      throw failure('local-evidence-conflict');
                    }
                    db.prepare(
                      'INSERT OR REPLACE INTO pending_recovery(position,record,locator) VALUES(?,?,?)'
                    ).run(pos, records[i]!, null);
                    stagedCount++;
                  }
                  const endPos = page.startIndex + records.length;
                  if (endPos > expectedPos) {
                    db.prepare('UPDATE pending_recovery SET locator=? WHERE position=?').run(
                      page.position,
                      endPos - 1
                    );
                    expectedPos = endPos;
                  }
                }
                db.prepare(
                  'INSERT OR REPLACE INTO pending_recovery_meta(id,batch_id,cache_name,start_position,record_count,target_length,target_head) VALUES(1,?,?,?,?,?,?)'
                ).run(
                  batchId,
                  tempName,
                  startState.view.length,
                  stagedCount,
                  candidateFinalState.view.length,
                  candidateFinalState.view.head.toBytes()
                );
                db.exec('COMMIT');
              } catch (error) {
                db.exec('ROLLBACK');
                throw error;
              }
            });
            yield* atomicVerifyAndAdvancePin(candidateFinalState.view);
            pinAdvanced = true;
            const oldCacheRow = yield* sql(() =>
              db.prepare('SELECT name FROM cache WHERE id=1').get()
            );
            yield* sql(() =>
              promoteStagedRecovery(batchId, {
                length: candidateFinalState.view.length,
                head: candidateFinalState.view.head,
              })
            );
            yield* sql(() => saveRetainedOrigin(db, finalOrigin));
            const promotedFeed = yield* openFeed(
              tempName,
              finalOrigin,
              { length: candidateFinalState.view.length, head: candidateFinalState.view.head },
              true,
              scope
            );
            feed = promotedFeed;
            compactedAt = candidateFinalState.view.length;
            pendingDeferredCompaction = false;
            committed = true;
            executionGeneration++;
            executionAuthority.abort();
            executionAuthority = new AbortController();
            const updatedVerifiedView = yield* verified.current();
            options.onVerifiedLedger?.(updatedVerifiedView, executionGeneration);
            const oldName = oldCacheRow?.name ? String(oldCacheRow.name) : '';
            if (oldName && oldName !== tempName) {
              for (const suffix of /^ledger-feed(?:-[0-9a-f-]{36})?\.sqlite$/.test(oldName)
                ? ['', '-wal', '-shm']
                : [])
                yield* Effect.tryPromise({
                  try: () => unlink(join(options.directory, oldName + suffix)),
                  catch: () => undefined,
                }).pipe(Effect.ignoreCause);
            }
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                yield* Scope.close(tempScope, Exit.void);
                if (!committed && !pinAdvanced) {
                  yield* cleanupTemp();
                }
              })
            )
          );
        })
      ),
    reconcilePinUpgradeStops: () =>
      serial.withPermit(
        Effect.gen(function* () {
          yield* guard();
          const currentView = (yield* feed.current()).view;
          yield* atomicVerifyAndAdvancePin(currentView);
          const updatedVerifiedView = yield* verified.current();
          options.onVerifiedLedger?.(updatedVerifiedView, executionGeneration);
        })
      ),
    /** The caller supplies raw, bounded cloud DTO pages. Every suffix is verified locally.
     * `local-handoff` admits one same-user desktop page of at most 2048 untrusted records,
     * verified identically; verification precedes persistence, so a rejection keeps nothing. */
    ingest: (
      page: {
        startIndex: number;
        recordsHex: readonly string[];
        position: string;
        nextCursor: string | null;
        checkpoint: { length: number; headHash: string };
      },
      source: 'cloud' | 'local-handoff' = 'cloud',
      ingestOptions?: {
        readonly deferVerifiedCheck?: boolean;
        readonly atomicPinHaltCheck?: boolean;
      }
    ) =>
      serial.withPermit(
        Effect.gen(function* () {
          yield* guard();
          const state = yield* feed.current();
          const start = state.bootstrap ? 0 : state.view.length;
          if (
            !Number.isSafeInteger(page.startIndex) ||
            page.startIndex < 0 ||
            page.startIndex > start ||
            page.recordsHex.length >
              (source === 'local-handoff' ? 2048 : E2EE_HISTORY_MAX_PAGE_RECORDS) ||
            !page.position.startsWith(
              `p1:${options.workspaceId}:${page.startIndex + page.recordsHex.length}:`
            )
          )
            return yield* failure('invalid-input');
          // A new suffix can revoke an active signer, so fence before any
          // decoding or verification yields. Exact overlap and empty refreshes
          // cannot advance the ledger; they are still checked below.
          if (state.bootstrap || page.startIndex + page.recordsHex.length > start) {
            executionGeneration++;
            executionAuthority.abort();
            executionAuthority = new AbortController();
          }
          const records = yield* sql(() => page.recordsHex.map(unhex));
          const length = page.startIndex + records.length;
          if (
            length > page.checkpoint.length ||
            (page.nextCursor === null) !== (length === page.checkpoint.length)
          )
            return yield* failure('invalid-input');
          const previous =
            records.length === 0 && length < start
              ? yield* sql(() =>
                  db.prepare('SELECT record FROM records WHERE position=?').get(length - 1)
                )
              : undefined;
          const lastRecord = records.at(-1);
          const head = lastRecord
            ? hashRecordBytes(lastRecord)
            : previous
              ? hashRecordBytes(previous.record as Uint8Array)
              : state.view.head;
          if (length === page.checkpoint.length && hex(head.toBytes()) !== page.checkpoint.headHash)
            return yield* failure('local-evidence-conflict');
          const overlap = Math.max(0, Math.min(length, start) - page.startIndex);
          if (overlap) {
            const existing = yield* sql(() =>
              db
                .prepare(
                  'SELECT record FROM records WHERE position>=? AND position<? ORDER BY position'
                )
                .all(page.startIndex, page.startIndex + overlap)
            );
            if (
              existing.length !== overlap ||
              existing.some((row, index) => {
                const incoming = records[index];
                return (
                  !(row.record instanceof Uint8Array) ||
                  incoming === undefined ||
                  hex(row.record) !== hex(incoming)
                );
              })
            )
              return yield* failure('local-evidence-conflict');
          }
          // A concurrent refresh may have already accepted exactly these bytes.
          if (!state.bootstrap && length <= start) {
            if (page.nextCursor === null) {
              options.onVerifiedLedger?.(yield* verified.current(), executionGeneration);
            }
            return yield* status();
          }
          yield* feed
            .accept(
              {
                requestOffset: state.offset,
                nextOffset: page.position,
                records: records.slice(overlap),
                upToDate: page.nextCursor === null,
              },
              { length, head }
            )
            .pipe(
              // A genuine unsupported capability declaration stops all authorization
              // durably, including from the last verified view (core LedgerPinStore).
              Effect.tapError((error) => {
                const halt = upgradeHaltOf(error);
                return halt
                  ? pins.upgradeRequired.record(halt).pipe(
                      Effect.mapError(pinFailure),
                      Effect.andThen(
                        Effect.sync(() => {
                          console.warn('[E2EE] Update Lody to keep using this workspace', {
                            code: 'e2ee_upgrade_required',
                          });
                          options.onUpgradeRequired?.();
                        }).pipe(Effect.ignoreCause)
                      )
                    )
                  : Effect.void;
              })
            );
          if (!ingestOptions?.deferVerifiedCheck) {
            if (ingestOptions?.atomicPinHaltCheck) {
              const candidateFinalView = (yield* feed.current()).view;
              yield* atomicVerifyAndAdvancePin(candidateFinalView);
            }
            const updatedVerifiedView = yield* verified.current();
            options.onVerifiedLedger?.(updatedVerifiedView, executionGeneration);
          }
          if (length - compactedAt >= 64) {
            const compacted = yield* Effect.result(
              Effect.gen(function* () {
                const rebaseVerified = ingestOptions?.deferVerifiedCheck
                  ? (() => {
                      let acceptedView: import('@lody/e2ee-core/protocol').LedgerView | undefined;
                      return {
                        prepare: () =>
                          feed.current().pipe(
                            Effect.map((s) => {
                              acceptedView = s.view;
                            })
                          ),
                        service: {
                          ...verified,
                          current: () =>
                            acceptedView
                              ? Effect.succeed(acceptedView)
                              : Effect.fail(new VerifiedLedgerError({ reason: 'storage' })),
                          ensureCurrent: () => Effect.void,
                        },
                      };
                    })()
                  : undefined;
                if (rebaseVerified) yield* rebaseVerified.prepare();
                const origin = yield* feed
                  .rebase()
                  .pipe(Effect.provideService(VerifiedLedger, rebaseVerified?.service ?? verified));
                if (!ingestOptions?.deferVerifiedCheck) {
                  yield* sql(() => saveRetainedOrigin(db, origin));
                  pendingDeferredCompaction = false;
                } else {
                  pendingDeferredCompaction = true;
                }
              })
            );
            if (Result.isFailure(compacted)) {
              // Only safe diagnostics: the accepted ledger and pin remain durable.
              yield* Effect.sync(() =>
                console.warn('[E2EE] Ledger compaction pending', {
                  code: 'e2ee_ledger_compaction_pending',
                })
              ).pipe(Effect.ignoreCause);
            }
            compactedAt = length;
          } else if (!ingestOptions?.deferVerifiedCheck && pendingDeferredCompaction) {
            const originAfterDeferred = yield* Effect.result(
              Effect.gen(function* () {
                const origin = yield* feed
                  .rebase()
                  .pipe(Effect.provideService(VerifiedLedger, verified));
                yield* sql(() => saveRetainedOrigin(db, origin));
              })
            );
            if (Result.isSuccess(originAfterDeferred)) {
              pendingDeferredCompaction = false;
              compactedAt = length;
            }
          }
          return yield* status();
        })
      ),
    sharingAdmissionHistory: (view: import('@lody/e2ee-core/protocol').LedgerView) =>
      serial.withPermit(
        guard().pipe(
          Effect.andThen(
            sql(() =>
              db
                .prepare('SELECT position,record FROM records WHERE position < ? ORDER BY position')
                .all(view.length)
                .map((row) => ({
                  length: Number(row.position) + 1,
                  record: new Uint8Array(row.record as Uint8Array),
                }))
            )
          )
        )
      ),
    executionGeneration: () => executionGeneration,
    executionAuthoritySignal: () => executionAuthority.signal,
    resolveVerifiedHistoricalHash: (
      position: number
    ): Effect.Effect<
      | { readonly status: 'verified'; readonly hash: Bytes.RecordHash }
      | { readonly status: 'missing' }
      | { readonly status: 'unavailable' },
      never
    > =>
      serial.withPermit(
        Effect.gen(function* () {
          yield* guard();
          const view = yield* verified.current();
          if (!Number.isSafeInteger(position) || position < 0 || position >= view.length)
            return { status: 'missing' as const };
          if (position === view.length - 1) return { status: 'verified' as const, hash: view.head };
          const rows = yield* sql(
            () =>
              db
                .prepare(
                  'SELECT position, record FROM records WHERE position >= ? AND position < ? ORDER BY position DESC'
                )
                .all(position, view.length) as Array<{ position: number; record: unknown }>
          );
          if (rows.length !== view.length - position) return { status: 'missing' as const };
          let cursorHash = view.head;
          for (let index = 0; index < rows.length; index++) {
            const expectedPos = view.length - 1 - index;
            const row = rows[index];
            if (!row || Number(row.position) !== expectedPos || !(row.record instanceof Uint8Array))
              return { status: 'missing' as const };
            const actualHash = hashRecordBytes(row.record);
            if (!actualHash.equals(cursorHash)) return { status: 'missing' as const };
            if (expectedPos === position) return { status: 'verified' as const, hash: actualHash };
            const decoded = decodeRecord(row.record);
            if (Result.isFailure(decoded) || decoded.success.body.type !== 'ordinary')
              return { status: 'missing' as const };
            cursorHash = decoded.success.body.previousHash;
          }
          return { status: 'missing' as const };
        }).pipe(Effect.catch(() => Effect.succeed({ status: 'unavailable' as const })))
      ),
    readSharingEpochKey: (epoch: number) => history.read(epoch),
    /** Pending-key / bounded ledger-lag verdict for a failed content open, matching desktop/portable. */
    keyPending: (
      epoch: number,
      unknownAuthority = false
    ): Effect.Effect<ContentKeyPendingState, unknown> =>
      serial.withPermit(
        Effect.gen(function* () {
          yield* guard();
          const state = (yield* verified.current()).inspectState();
          const own = deviceByTransportKey(state, options.device.publicKey);
          if (
            !Number.isSafeInteger(epoch) ||
            epoch < 0 ||
            !own ||
            !state.members.has(hex(own.membershipId.toBytes()))
          )
            return false;
          const current = state.epoch.number;
          if (
            epoch <= current + LEDGER_LOOKAHEAD_EPOCHS &&
            (epoch > current || (epoch === current && unknownAuthority))
          )
            return 'pending';
          if (unknownAuthority || epoch > current) return false;
          const checked = yield* Effect.result(installed.check(epoch));
          if (Result.isSuccess(checked)) return 'installed';
          return checked.failure.reason === 'missing-key' ? 'pending' : false;
        })
      ),
    binding: (resource: string, model: 'loro' | 'flock', writeEpoch: number | 'current') =>
      makeStreamsUpdateBinding({
        genesis,
        resource,
        model,
        // A cached provider selection cannot authorize new writes at an old epoch.
        writeEpoch: 'current',
        signer: options.device.ledgerSigner,
        ledger: () =>
          Effect.gen(function* () {
            const stop = yield* effectiveUpgradeRequired();
            if (stop !== null) return yield* failure('upgrade-required');
            const view = yield* verified.current();
            if (typeof writeEpoch === 'number' && writeEpoch > view.inspectState().epoch.number) {
              return yield* failure('invalid-input');
            }
            return view;
          }),
        readEpochKey: (epoch) =>
          Effect.gen(function* () {
            const stop = yield* effectiveUpgradeRequired();
            if (stop !== null) return yield* failure('upgrade-required');
            return yield* history.read(epoch);
          }),
      }).pipe(
        Effect.provideService(VerifiedLedger, {
          ...verified,
          current: () =>
            Effect.gen(function* () {
              const stop = yield* effectiveUpgradeRequired();
              if (stop !== null) {
                return yield* new VerifiedLedgerError({ reason: 'upgrade-required' });
              }
              return yield* verified.current();
            }),
          upgradeRequired: () => effectiveUpgradeRequired(),
        })
      ),
    /**
     * Installs this machine's verified state into the native engine keyring through
     * `sink` (core `EngineKeyringSync`): genesis, admitted devices, epoch keys, the seal
     * epoch, and its own writer or a hold. Idempotent; key bytes reach only `sink`.
     */
    syncEngineKeyring: (sink: EngineKeyringSink['Service']) =>
      serial.withPermit(
        Effect.gen(function* () {
          yield* guard();
          const initialStop = yield* effectiveUpgradeRequired();
          if (initialStop !== null) {
            yield* sink.holdSealing().pipe(Effect.ignoreCause);
            return yield* failure('upgrade-required');
          }
          const guardedSink: EngineKeyringSink['Service'] = {
            ...sink,
            installSigner: () =>
              Effect.gen(function* () {
                const stop = yield* effectiveUpgradeRequired().pipe(
                  Effect.mapError(
                    (cause) => new EngineKeyringSinkError({ operation: 'installSigner', cause })
                  )
                );
                if (stop !== null) {
                  yield* sink.holdSealing().pipe(Effect.ignoreCause);
                  return yield* new EngineKeyringSinkError({
                    operation: 'installSigner',
                    cause: failure('upgrade-required'),
                  });
                }
                return yield* sink.installSigner();
              }),
            releaseSealing: () =>
              Effect.gen(function* () {
                const stop = yield* effectiveUpgradeRequired().pipe(
                  Effect.mapError(
                    (cause) => new EngineKeyringSinkError({ operation: 'releaseSealing', cause })
                  )
                );
                if (stop !== null) {
                  yield* sink.holdSealing().pipe(Effect.ignoreCause);
                  return yield* new EngineKeyringSinkError({
                    operation: 'releaseSealing',
                    cause: failure('upgrade-required'),
                  });
                }
                return yield* sink.releaseSealing();
              }),
          };
          return yield* Effect.scoped(
            Effect.flatMap(
              Layer.build(
                EngineKeyringSync.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      Layer.succeedContext(context),
                      Layer.succeed(VerifiedLedger, {
                        ...verified,
                        current: () =>
                          Effect.gen(function* () {
                            const stop = yield* effectiveUpgradeRequired();
                            if (stop !== null) {
                              yield* sink.holdSealing().pipe(Effect.ignoreCause);
                              return yield* new VerifiedLedgerError({
                                reason: 'upgrade-required',
                              });
                            }
                            return yield* verified.current();
                          }),
                        upgradeRequired: () => effectiveUpgradeRequired(),
                      }),
                      Layer.succeed(EngineKeyringSink, guardedSink)
                    )
                  )
                )
              ),
              (built) => Context.get(built, EngineKeyringSync).sync()
            )
          );
        })
      ),
    /** This device's execution intent v2 signature and verified ledger claim (formats-v1 §14). */
    signExecutionIntent: (request: E2eeIntentSigningRequest) =>
      guard().pipe(
        Effect.andThen(effectiveUpgradeRequired()),
        Effect.flatMap((stop) =>
          stop === null ? Effect.void : Effect.fail(failure('upgrade-required'))
        ),
        Effect.andThen(verified.current()),
        Effect.flatMap((view) => {
          const ledgerPosition = view.length - 1;
          return signExecutionIntent({
            ...request,
            genesis,
            ledgerPosition,
            ledgerHead: view.head,
            signer: options.device.ledgerSigner,
          }).pipe(
            Effect.map((signature) => ({
              signerDeviceId: options.device.deviceId,
              ledgerPosition,
              ledgerHead: view.head.toBytes(),
              signature,
            }))
          );
        })
      ),
    realtimeBinding: (resource: string) =>
      makeRealtimeContentBinding({
        genesis,
        resource,
        signer: options.device.ledgerSigner,
        ledger: () =>
          Effect.gen(function* () {
            yield* guard();
            const stop = yield* effectiveUpgradeRequired();
            if (stop !== null) return yield* failure('upgrade-required');
            return yield* verified.current();
          }),
        readEpochKey: (epoch) =>
          Effect.gen(function* () {
            yield* guard();
            const stop = yield* effectiveUpgradeRequired();
            if (stop !== null) return yield* failure('upgrade-required');
            return yield* history.read(epoch);
          }),
      }),
    /** Coalescing belongs to the caller's single background refresh owner. */
    receiveKeys: () =>
      keyScope && mailbox
        ? Effect.gen(function* () {
            yield* guard();
            const receiver = yield* ensureReceiver(keyScope, mailbox);
            const view = yield* verified.current();
            const epoch = view.inspectState().epoch.number;
            const checked = yield* Effect.result(installed.check(epoch));
            if (options.staging && epoch > 0 && Result.isFailure(checked)) {
              if (checked.failure.reason !== 'missing-key') return yield* checked.failure;
              const located = getCommittedEpochStagingKey(view, epoch);
              if (Result.isSuccess(located)) {
                // Staging access is optional (late recipients are denied). Mailbox
                // reception independently authenticates and installs its own envelopes.
                const group = yield* options.staging
                  .readGroup(located.success)
                  .pipe(Effect.catch(() => Effect.succeed(null)));
                if (
                  group?.envelopes.some(
                    (row) => row.recipient === hex(options.device.ledgerSigner.deviceId)
                  )
                )
                  yield* receiver.receiveStagedGroup(group);
              } else if (view.verification !== 'endorsed-snapshot') return yield* located.failure;
            }
            // Repairs queued by an earlier run stay pending in repair.sqlite until flushed.
            if (
              repair ||
              (yield* Effect.sync(() => existsSync(join(options.directory, 'repair.sqlite'))))
            )
              yield* (yield* ensureRepair(keyScope, mailbox)).flush();
            yield* receiver.resume();
            for (let cursor: string | null = null; ;) {
              const page: { readonly processed: number; readonly next: string | null } =
                yield* receiver.fetchAndInstall(cursor, 100).pipe(
                  Effect.catchTag('MailboxInstallError', (error) =>
                    Effect.gen(function* () {
                      if (error.cryptographicRejection) {
                        const repairs = yield* ensureRepair(keyScope, mailbox);
                        yield* repairs.enqueue(
                          `rejected:${error.epoch}:${error.frameDigest}`,
                          error.frameDigest
                        );
                        yield* repairs.flush();
                      }
                      return yield* Effect.fail(error);
                    })
                  )
                );
              if (!page.next) break;
              cursor = page.next;
            }
            yield* receiver.flushReports();
            return undefined;
          })
        : Effect.fail(failure('invalid-input')),
    credential: () => options.custody.deviceCredential(genesis, options.device.deviceId),
  };
});
export type CliE2eeRuntime = Effect.Success<ReturnType<typeof makeCliE2eeRuntime>>;
