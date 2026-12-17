import { MAX_FEED_ORIGIN_BYTES } from '../../internal/foundation/cbor';
/** Browser persistence only. Stored bytes and receipts never establish approval or ledger authority. @module */
import { Context, Effect, Layer, Result, Schema } from 'effect';
import * as Bytes from '../../internal/foundation/bytes';
import { bytesEqual } from '../../internal/foundation/cbor';
import { keyId } from '../../internal/foundation/identifiers';
import {
  LedgerPinStore,
  SubmissionJournal,
  type SubmissionOutcome,
  type UpgradeHalt,
} from '../../services/ledger';
import { LedgerFeedStore, type LedgerFeedTail } from '../../services/stores';
import { WorkspaceScope } from '../../services/workspace';
import { LocalStoreError } from '../../services/errors';
import {
  ClientPairingOriginalStore,
  type ClientPairingKey,
  type ClientPairingOriginal,
} from '../../services/client-pairing';
import type { ClientCustodyBinding } from '../../services/client-custody';
import type { LedgerTip } from '../../internal/ledger';
import { DatabaseOwner, failure, type Transaction, type TABLES } from './database';

/** Stable database routing. Never change the name on device replacement or ordinary cache cleanup. */
export interface IndexedDbStoreOptions {
  /** Stable browser-profile database name; belongs to one account/workspace/genesis, not one device. */
  readonly databaseName: string;
  /** Captured account routing id; it grants no membership. */
  readonly accountId: string;
  /** Captured workspace routing id; WorkspaceScope independently supplies the pinned genesis. */
  readonly workspaceId: string;
  /** Only explicit provisioning may create storage. Existing-mode absence blocks instead of resetting state. */
  readonly mode: 'create-or-open' | 'open-existing';
}
const MAX_BLOB = 16 * 1024 * 1024;
const Meta = Schema.Struct({
  version: Schema.Literal(1),
  accountId: Schema.String,
  workspaceId: Schema.String,
  genesis: Schema.String,
});
const Checkpoint = Schema.Struct({ head: Schema.Uint8Array, length: Schema.Int });
const Tail = Schema.Struct({
  head: Schema.Uint8Array,
  count: Schema.Int,
  offset: Schema.String,
  bootstrap: Schema.Boolean,
  bytes: Schema.Int,
});
const Pin = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Int,
  checkpoint: Schema.NullOr(Checkpoint),
});
const Feed = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Int,
  origin: Schema.NullOr(Schema.Uint8Array),
  originBytes: Schema.optionalKey(Schema.Int),
  originCount: Schema.Int,
  tail: Schema.NullOr(Tail),
});
const Submission = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Int,
  record: Schema.NullOr(Schema.Uint8Array),
  /** Possession evidence journaled with an admission original. */
  evidence: Schema.optionalKey(Schema.NullOr(Schema.Uint8Array)),
  outcome: Schema.NullOr(Schema.Literals(['Committed', 'Conflict'])),
  checkpoint: Schema.NullOr(Checkpoint),
});
const Binding = Schema.Struct({
  accountId: Schema.String,
  workspaceId: Schema.String,
  genesis: Schema.String,
  device: Schema.String,
  deviceId: Schema.String,
  installationId: Schema.String,
});
const Pairing = Schema.Struct({
  version: Schema.Literal(1),
  id: Schema.String,
  binding: Binding,
  purpose: Schema.Literals(['request', 'approval', 'claim']),
  pairingSessionId: Schema.String,
  revision: Schema.Int,
  original: Schema.Uint8Array,
  receipt: Schema.NullOr(Schema.Uint8Array),
});
const decodeMeta = Schema.decodeUnknownSync(Meta, { onExcessProperty: 'error' }),
  decodePin = Schema.decodeUnknownSync(Pin, { onExcessProperty: 'error' }),
  decodeFeed = Schema.decodeUnknownSync(Feed, { onExcessProperty: 'error' }),
  decodeSubmission = Schema.decodeUnknownSync(Submission, { onExcessProperty: 'error' }),
  decodePairing = Schema.decodeUnknownSync(Pairing, { onExcessProperty: 'error' });
const parse = <A>(store: string, work: () => A): A => {
  try {
    return work();
  } catch (cause) {
    throw cause instanceof LocalStoreError ? cause : failure(store, 'corrupt');
  }
};
const integer = (n: number, min = 0) => Number.isSafeInteger(n) && n >= min;
const blob = (value: Uint8Array, max = MAX_BLOB) => value.length > 0 && value.length <= max;
const sameBytes = (a: Uint8Array | null, b: Uint8Array | null) =>
  a === null ? b === null : b !== null && bytesEqual(a, b);
const validTip = (v: typeof Checkpoint.Type) => v.head.length === 32 && integer(v.length, 1);
const sameTip = (a: typeof Checkpoint.Type | null, b: typeof Checkpoint.Type | null) =>
  a === null ? b === null : b !== null && a.length === b.length && bytesEqual(a.head, b.head);
const sameTail = (a: LedgerFeedTail | null, b: LedgerFeedTail | null) =>
  a === null
    ? b === null
    : b !== null &&
      a.count === b.count &&
      a.offset === b.offset &&
      a.bootstrap === b.bootstrap &&
      a.bytes === b.bytes &&
      bytesEqual(a.head, b.head);
const nextRevision = (store: string, revision: number) => {
  if (!integer(revision) || revision === Number.MAX_SAFE_INTEGER) throw failure(store, 'capacity');
  return revision + 1;
};
const rawTip = (store: string, value: LedgerTip) =>
  parse(store, () => {
    const next = { head: value.head.toBytes(), length: value.length };
    if (!validTip(next)) throw failure(store, 'corrupt');
    return next;
  });
const publicTip = (value: typeof Checkpoint.Type | null) =>
  value === null
    ? null
    : { head: Result.getOrThrow(Bytes.recordHash(value.head)), length: value.length };
const copyTail = (store: string, input: LedgerFeedTail) =>
  parse(store, () => {
    if (
      !(input.head instanceof Uint8Array) ||
      input.head.length !== 32 ||
      !integer(input.count, 1) ||
      !integer(input.bytes, 1) ||
      typeof input.offset !== 'string' ||
      input.offset.length < 1 ||
      input.offset.length > 1024 ||
      typeof input.bootstrap !== 'boolean'
    )
      throw failure(store, 'corrupt');
    return { ...input, head: new Uint8Array(input.head) };
  });
const pinRow = (value: unknown) =>
  parse('LedgerPinStore', () => {
    const r = decodePin(value);
    if (
      !integer(r.revision) ||
      (r.checkpoint === null) !== (r.revision === 0) ||
      (r.checkpoint && !validTip(r.checkpoint))
    )
      throw failure('LedgerPinStore', 'corrupt');
    return r;
  });
const feedOriginLength = (r: typeof Feed.Type): number | null =>
  r.originBytes !== undefined ? r.originBytes : null;
const feedRow = (value: unknown) =>
  parse('LedgerFeedStore', () => {
    const r = decodeFeed(value);
    const originLength = feedOriginLength(r);
    if (
      !integer(r.revision) ||
      !integer(r.originCount) ||
      r.origin !== null ||
      (originLength === null) !== (r.tail === null) ||
      (originLength === null) !== (r.revision === 0)
    )
      throw failure('LedgerFeedStore', 'corrupt');
    if (originLength === null) {
      if (r.originCount !== 0) throw failure('LedgerFeedStore', 'corrupt');
    } else {
      if (
        !integer(originLength, 1) ||
        originLength > MAX_FEED_ORIGIN_BYTES ||
        !integer(r.originCount, 1) ||
        !r.tail ||
        r.tail.count < r.originCount ||
        r.tail.bytes < originLength
      )
        throw failure('LedgerFeedStore', 'corrupt');
      copyTail('LedgerFeedStore', r.tail);
    }
    return r;
  });
const submissionRow = (value: unknown) =>
  parse('SubmissionJournal', () => {
    const r = decodeSubmission(value);
    if (
      !integer(r.revision) ||
      (r.record !== null && !blob(r.record, 8192)) ||
      (r.evidence != null && (r.record === null || !blob(r.evidence, 16384))) ||
      (r.outcome !== null && (r.record === null || r.checkpoint === null)) ||
      (r.revision === 0 && (r.record !== null || r.outcome !== null || r.checkpoint !== null)) ||
      (r.revision > 0 && r.record === null && r.checkpoint === null) ||
      (r.checkpoint !== null && !validTip(r.checkpoint))
    )
      throw failure('SubmissionJournal', 'corrupt');
    return r;
  });
const sameBinding = (a: typeof Binding.Type, b: typeof Binding.Type) =>
  a.accountId === b.accountId &&
  a.workspaceId === b.workspaceId &&
  a.genesis === b.genesis &&
  a.device === b.device &&
  a.deviceId === b.deviceId &&
  a.installationId === b.installationId;
const pairingId = (b: typeof Binding.Type, purpose: string, session: string) =>
  JSON.stringify([
    b.accountId,
    b.workspaceId,
    b.genesis,
    b.device,
    b.installationId,
    purpose,
    session,
  ]);
const pairingPrefix = (b: typeof Binding.Type) =>
  JSON.stringify([b.accountId, b.workspaceId, b.genesis, b.device, b.installationId]).slice(0, -1) +
  ',';
const pairingRow = (value: unknown, b: typeof Binding.Type, id: string) =>
  parse('ClientPairingOriginalStore', () => {
    const r = decodePairing(value);
    if (
      r.id !== id ||
      !sameBinding(r.binding, b) ||
      !/^([0-9a-f]{32})$/.test(r.pairingSessionId) ||
      r.id !== pairingId(b, r.purpose, r.pairingSessionId) ||
      !blob(r.original) ||
      (r.receipt !== null && !blob(r.receipt)) ||
      !((r.revision === 1 && r.receipt === null) || (r.revision === 2 && r.receipt !== null))
    )
      throw failure('ClientPairingOriginalStore', 'corrupt');
    return r;
  });
const pairingValue = (r: typeof Pairing.Type): ClientPairingOriginal => ({
  revision: r.revision,
  original: new Uint8Array(r.original),
  receipt: r.receipt === null ? null : new Uint8Array(r.receipt),
});
const samePairing = (a: ClientPairingOriginal, b: ClientPairingOriginal) =>
  a.revision === b.revision && sameBytes(a.original, b.original) && sameBytes(a.receipt, b.receipt);
function verifiedWrite<A>(
  tx: Transaction,
  table: (typeof TABLES)[number],
  key: IDBValidKey,
  next: A,
  read: (v: unknown) => A,
  equal: (a: A, b: A) => boolean,
  done: (v: A) => void,
  store: string
) {
  tx.request(tx.store(table).put(next, key), () =>
    tx.request(tx.store(table).get(key), (v) => {
      const actual = read(v);
      if (!equal(actual, next)) throw failure(store, 'corrupt');
      done(actual);
    })
  );
}

/** Load and destructive rebase must accept exactly the same stored suffix structure. */
function readSuffix(
  tx: Transaction,
  originLength: number,
  originCount: number,
  tail: LedgerFeedTail,
  accept: ((record: Uint8Array) => void) | undefined,
  done: () => void
) {
  let position = originCount,
    total = originLength;
  tx.request(tx.store('records').openCursor(), (cursor) => {
    if (!cursor) {
      if (position !== tail.count || total !== tail.bytes)
        throw failure('LedgerFeedStore', 'corrupt');
      done();
      return;
    }
    if (
      position >= tail.count ||
      cursor.key !== position + 1 ||
      !(cursor.value instanceof Uint8Array) ||
      !blob(cursor.value, 8192)
    )
      throw failure('LedgerFeedStore', 'corrupt');
    position += 1;
    total += cursor.value.length;
    if (!integer(total) || total > tail.bytes) throw failure('LedgerFeedStore', 'corrupt');
    accept?.(cursor.value);
    cursor.continue();
  });
}

/**
 * Account/workspace/genesis-bound IDB ledger/feed/submission and pairing-original
 * ports. Short strict-durability transactions read back writes and resolve only
 * on complete; aborts never publish progress. No crypto/network await spans one.
 * Scope release stops admission and drains admitted transactions. Open failures,
 * missing existing state and corrupt bindings never reset storage or authorize use.
 * Pin read captures this owner's revision; write CAS requires that read, and a
 * conflict requires a fresh read and independent continuation check. Provide one
 * sequential VerifiedLedger owner per Layer; independent tabs have separate CAS tokens.
 */
export const indexedDbClientStores = (options: IndexedDbStoreOptions) => {
  const captured = {
    databaseName: options.databaseName,
    accountId: options.accountId,
    workspaceId: options.workspaceId,
    mode: options.mode,
  };
  return Layer.effectContext(
    Effect.gen(function* () {
      const genesis = (yield* WorkspaceScope).genesis;
      const bound = yield* Effect.try({
        try: () => {
          for (const v of [captured.databaseName, captured.accountId, captured.workspaceId])
            if (typeof v !== 'string' || v.length < 1 || v.length > 1024)
              throw failure('IndexedDbClientStores', 'corrupt');
          if (captured.mode !== 'create-or-open' && captured.mode !== 'open-existing')
            throw failure('IndexedDbClientStores', 'corrupt');
          return {
            accountId: captured.accountId,
            workspaceId: captured.workspaceId,
            genesis: keyId(Result.getOrThrow(Bytes.genesisHash(genesis.toBytes())).toBytes()),
          };
        },
        catch: (cause) =>
          cause instanceof LocalStoreError ? cause : failure('IndexedDbClientStores', 'corrupt'),
      });
      const db = new DatabaseOwner(bound, captured.databaseName, captured.mode);
      yield* Effect.addFinalizer(() => db.close);
      yield* db.open;
      const checkBinding = (value: unknown) =>
        parse('IndexedDbClientStores', () => {
          const r = decodeMeta(value);
          if (
            r.accountId !== bound.accountId ||
            r.workspaceId !== bound.workspaceId ||
            r.genesis !== bound.genesis
          )
            throw failure('IndexedDbClientStores', 'corrupt');
        });
      const feedLayoutKey = 'feed-origin-external-v1';
      const hasExternalFeedLayout = yield* db.run<boolean>(
        'IndexedDbClientStores',
        ['meta'],
        'readonly',
        checkBinding,
        (tx, done) => tx.request(tx.store('meta').get(feedLayoutKey), (v) => done(v === 1))
      );
      if (!hasExternalFeedLayout) {
        yield* db.run<void>(
          'IndexedDbClientStores',
          ['meta', 'feed', 'records'],
          'readwrite',
          checkBinding,
          (tx, done) =>
            tx.request(tx.store('meta').get(feedLayoutKey), (current) => {
              if (current === 1) {
                done(undefined);
                return;
              }
              tx.request(tx.store('feed').clear(), () =>
                tx.request(tx.store('records').clear(), () =>
                  tx.request(
                    tx.store('feed').put(
                      {
                        version: 1 as const,
                        revision: 0,
                        origin: null,
                        originCount: 0,
                        tail: null,
                      },
                      0
                    ),
                    () => tx.request(tx.store('meta').put(1, feedLayoutKey), () => done(undefined))
                  )
                )
              );
            })
        );
      }
      const run = <A>(
        store: string,
        tables: readonly (typeof TABLES)[number][],
        mode: IDBTransactionMode,
        work: (tx: Transaction, finish: (v: A) => void) => void
      ) => db.run(store, tables, mode, checkBinding, work);
      const attempt = <A>(name: string, body: () => Effect.Effect<A, LocalStoreError>) =>
        Effect.suspend(() => {
          try {
            return body();
          } catch (cause) {
            return Effect.fail(cause instanceof LocalStoreError ? cause : failure(name, 'corrupt'));
          }
        });
      let pinRevision: number | undefined;
      const observationKey = 'epoch-write-grace';
      const observation = (value: unknown): Uint8Array | null => {
        if (value === undefined) return null;
        if (!(value instanceof Uint8Array) || value.length > 1024 * 1024)
          throw failure('EpochWriteObservations', 'corrupt');
        return new Uint8Array(value);
      };
      const legacyUpgradeKey = 'upgrade-halt';
      const upgradeKey = 'upgrade-halts';
      const upgradeHalt = (value: unknown) => {
        const row = value as { position?: unknown; head?: unknown } | null;
        const head = Bytes.recordHash(row?.head);
        if (
          typeof row?.position !== 'number' ||
          !Number.isSafeInteger(row.position) ||
          row.position < 0 ||
          Result.isFailure(head)
        )
          throw failure('LedgerPinStore', 'corrupt');
        return { position: row.position, head: head.success };
      };
      /** Every recorded halt, earliest first. A single-slot row from an earlier build counts too. */
      const upgradeHalts = (value: unknown, legacy: unknown) => {
        if (value !== undefined && !Array.isArray(value))
          throw failure('LedgerPinStore', 'corrupt');
        const halts = [
          ...(value ?? []).map(upgradeHalt),
          ...(legacy === undefined ? [] : [upgradeHalt(legacy)]),
        ];
        return halts
          .filter((halt, index) => halts.findIndex((other) => sameHalt(other, halt)) === index)
          .sort(
            (x, y) => x.position - y.position || compareBytes(x.head.toBytes(), y.head.toBytes())
          );
      };
      const sameHalt = (x: UpgradeHalt, y: UpgradeHalt) =>
        x.position === y.position && x.head.equals(y.head);
      const compareBytes = (x: Uint8Array, y: Uint8Array) => {
        for (let i = 0; i < Math.min(x.length, y.length); i++)
          if (x[i] !== y[i]) return x[i]! - y[i]!;
        return x.length - y.length;
      };
      /** The pin read's same-transaction halt, valid only until the next `record`/`clear`
       * starts or ends (and at most one tick); never a cache of "not halted". */
      let haltGeneration = 0;
      let prefetchedHalt: { generation: number; value: UpgradeHalt | null } | undefined;
      const invalidateHalt = () => {
        haltGeneration++;
        prefetchedHalt = undefined;
      };
      const readHalts = (tx: Transaction, next: (halts: UpgradeHalt[]) => void) =>
        tx.request(tx.store('meta').get(upgradeKey), (value) =>
          tx.request(tx.store('meta').get(legacyUpgradeKey), (legacy) =>
            next(upgradeHalts(value, legacy))
          )
        );
      const writeHalts = (tx: Transaction, halts: readonly UpgradeHalt[], done: () => void) =>
        tx.request(
          tx.store('meta').put(
            halts.map((halt) => ({ position: halt.position, head: halt.head.toBytes() })),
            upgradeKey
          ),
          () => tx.request(tx.store('meta').delete(legacyUpgradeKey), done)
        );
      const changeHalts = (
        change: (halts: UpgradeHalt[]) => UpgradeHalt[] | null,
        check: (halts: UpgradeHalt[]) => boolean
      ) =>
        Effect.suspend(() => {
          invalidateHalt();
          return run<void>('LedgerPinStore', ['meta'], 'readwrite', (tx, done) =>
            readHalts(tx, (halts) => {
              const next = change(halts);
              if (next === null) {
                done(undefined);
                return;
              }
              writeHalts(tx, next, () =>
                readHalts(tx, (saved) => {
                  if (!check(saved)) throw failure('LedgerPinStore', 'corrupt');
                  done(undefined);
                })
              );
            })
          ).pipe(Effect.ensuring(Effect.sync(invalidateHalt)));
        });
      const checkedHalt = (halt: UpgradeHalt) =>
        Number.isSafeInteger(halt.position) && halt.position >= 0
          ? Effect.void
          : Effect.fail(failure('LedgerPinStore', 'corrupt'));
      const pins = LedgerPinStore.of({
        upgradeRequired: {
          read: () => {
            const prefetched = prefetchedHalt;
            prefetchedHalt = undefined;
            return prefetched !== undefined && prefetched.generation === haltGeneration
              ? Effect.succeed(prefetched.value)
              : run<UpgradeHalt | null>('LedgerPinStore', ['meta'], 'readonly', (tx, done) =>
                  readHalts(tx, (halts) => done(halts[0] ?? null))
                );
          },
          record: (halt) =>
            attempt('LedgerPinStore', () =>
              checkedHalt(halt).pipe(
                Effect.andThen(
                  changeHalts(
                    (halts) => (halts.some((h) => sameHalt(h, halt)) ? null : [...halts, halt]),
                    (saved) => saved.some((h) => sameHalt(h, halt))
                  )
                )
              )
            ),
          clear: (halt) =>
            attempt('LedgerPinStore', () =>
              checkedHalt(halt).pipe(
                Effect.andThen(
                  changeHalts(
                    (halts) => halts.filter((h) => !sameHalt(h, halt)),
                    (saved) => !saved.some((h) => sameHalt(h, halt))
                  )
                )
              )
            ),
        },
        writeGrace: {
          read: () =>
            run<Uint8Array | null>('EpochWriteObservations', ['meta'], 'readonly', (tx, done) =>
              tx.request(tx.store('meta').get(observationKey), (value) => done(observation(value)))
            ),
          compareAndSet: (expected, next) =>
            attempt('EpochWriteObservations', () => {
              if (!(next instanceof Uint8Array) || next.length > 1024 * 1024)
                return Effect.fail(failure('EpochWriteObservations', 'corrupt'));
              const nextObservation = new Uint8Array(next);
              const before = expected === null ? null : new Uint8Array(expected);
              return run<boolean>('EpochWriteObservations', ['meta'], 'readwrite', (tx, done) =>
                tx.request(tx.store('meta').get(observationKey), (value) => {
                  const current = observation(value);
                  if (
                    before === null
                      ? current !== null
                      : current === null || !bytesEqual(current, before)
                  ) {
                    done(false);
                    return;
                  }
                  tx.request(tx.store('meta').put(nextObservation, observationKey), () =>
                    tx.request(tx.store('meta').get(observationKey), (saved) => {
                      const checked = observation(saved);
                      if (!checked || !bytesEqual(checked, nextObservation))
                        throw failure('EpochWriteObservations', 'corrupt');
                      done(true);
                    })
                  );
                })
              );
            }),
        },
        read: () =>
          run<typeof Pin.Type>('LedgerPinStore', ['pin', 'meta'], 'readonly', (tx, done) => {
            const generation = haltGeneration;
            readHalts(tx, (halts) =>
              tx.request(tx.store('pin').get(0), (v) => {
                const pin = pinRow(v);
                if (generation === haltGeneration) {
                  const prefetch = { generation, value: halts[0] ?? null };
                  prefetchedHalt = prefetch;
                  setTimeout(() => {
                    if (prefetchedHalt === prefetch) prefetchedHalt = undefined;
                  }, 0);
                }
                done(pin);
              })
            );
          }).pipe(
            Effect.map((r) => {
              pinRevision = r.revision;
              return publicTip(r.checkpoint);
            }),
            Effect.tapError(() =>
              Effect.sync(() => {
                pinRevision = undefined;
              })
            )
          ),
        write: (checkpoint) =>
          attempt('LedgerPinStore', () => {
            const next = rawTip('LedgerPinStore', checkpoint),
              expected = pinRevision;
            if (expected === undefined) return Effect.fail(failure('LedgerPinStore', 'conflict'));
            return run<typeof Pin.Type>('LedgerPinStore', ['pin'], 'readwrite', (tx, done) =>
              tx.request(tx.store('pin').get(0), (v) => {
                const r = pinRow(v);
                if (sameTip(r.checkpoint, next)) {
                  done(r);
                  return;
                }
                if (r.revision !== expected || (r.checkpoint && next.length <= r.checkpoint.length))
                  throw failure('LedgerPinStore', 'conflict');
                const updated = {
                  version: 1 as const,
                  revision: nextRevision('LedgerPinStore', r.revision),
                  checkpoint: next,
                };
                verifiedWrite(
                  tx,
                  'pin',
                  0,
                  updated,
                  pinRow,
                  (a, b) => a.revision === b.revision && sameTip(a.checkpoint, b.checkpoint),
                  done,
                  'LedgerPinStore'
                );
              })
            ).pipe(
              Effect.map((r) => {
                pinRevision = r.revision;
              }),
              Effect.tapError(() =>
                Effect.sync(() => {
                  pinRevision = undefined;
                })
              )
            );
          }),
      });
      const feed = LedgerFeedStore.of({
        tail: () =>
          run<LedgerFeedTail | null>('LedgerFeedStore', ['feed'], 'readonly', (tx, done) =>
            tx.request(tx.store('feed').get(0), (v) => {
              const r = feedRow(v);
              done(r.tail ? copyTail('LedgerFeedStore', r.tail) : null);
            })
          ),
        recordAt: (count) =>
          attempt('LedgerFeedStore', () =>
            run<Uint8Array | null>('LedgerFeedStore', ['feed', 'records'], 'readonly', (tx, done) =>
              tx.request(tx.store('feed').get(0), (v) => {
                const r = feedRow(v);
                if (
                  feedOriginLength(r) === null ||
                  !r.tail ||
                  !integer(count) ||
                  count <= r.originCount ||
                  count > r.tail.count
                ) {
                  done(null);
                  return;
                }
                tx.request(tx.store('records').get(count), (record) => {
                  if (!(record instanceof Uint8Array) || !blob(record, 8192))
                    throw failure('LedgerFeedStore', 'corrupt');
                  done(new Uint8Array(record));
                });
              })
            )
          ),
        load: (maxRecords, maxBytes) =>
          attempt('LedgerFeedStore', () => {
            if (!integer(maxRecords)) throw failure('LedgerFeedStore', 'capacity');
            if (maxBytes !== undefined && (!integer(maxBytes) || maxBytes < 1))
              throw failure('LedgerFeedStore', 'capacity');
            return run('LedgerFeedStore', ['feed', 'records'], 'readonly', (tx, done) =>
              tx.request(tx.store('feed').get(0), (v) => {
                const r = feedRow(v);
                const originLength = feedOriginLength(r);
                if (originLength === null || !r.tail) {
                  done(null);
                  return;
                }
                if (maxBytes !== undefined && (originLength > maxBytes || r.tail.bytes > maxBytes))
                  throw failure('LedgerFeedStore', 'capacity');
                if (r.tail.count - r.originCount > maxRecords)
                  throw failure('LedgerFeedStore', 'capacity');
                const tail = copyTail('LedgerFeedStore', r.tail),
                  originCount = r.originCount;
                const finishWithOrigin = (origin: Uint8Array) => {
                  let totalBytes = origin.byteLength;
                  const records: Uint8Array[] = [];
                  readSuffix(
                    tx,
                    origin.length,
                    originCount,
                    tail,
                    (value) => {
                      totalBytes += value.byteLength;
                      if (maxBytes !== undefined && totalBytes > maxBytes)
                        throw failure('LedgerFeedStore', 'capacity');
                      records.push(new Uint8Array(value));
                    },
                    () => done({ origin, originCount, tail, records })
                  );
                };
                tx.request(tx.store('feed').get(1), (rawOrigin) => {
                  if (!(rawOrigin instanceof Uint8Array) || rawOrigin.length !== originLength)
                    throw failure('LedgerFeedStore', 'corrupt');
                  finishWithOrigin(new Uint8Array(rawOrigin));
                });
              })
            );
          }),
        initialize: (input, originCount, tailInput) =>
          attempt('LedgerFeedStore', () => {
            if (
              !(input instanceof Uint8Array) ||
              !blob(input, MAX_FEED_ORIGIN_BYTES) ||
              !integer(originCount, 1)
            )
              throw failure('LedgerFeedStore', 'corrupt');
            const origin = new Uint8Array(input),
              tail = copyTail('LedgerFeedStore', tailInput);
            if (tail.count !== originCount || tail.bytes !== origin.length)
              throw failure('LedgerFeedStore', 'corrupt');
            return run<void>('LedgerFeedStore', ['feed', 'records'], 'readwrite', (tx, done) =>
              tx.request(tx.store('feed').get(0), (v) => {
                const r = feedRow(v);
                if (feedOriginLength(r) !== null) throw failure('LedgerFeedStore', 'conflict');
                tx.request(tx.store('records').count(), (count) => {
                  if (count !== 0) throw failure('LedgerFeedStore', 'corrupt');
                  const updated = {
                    version: 1 as const,
                    revision: 1,
                    origin: null,
                    originBytes: origin.length,
                    originCount,
                    tail,
                  };
                  tx.request(tx.store('feed').put(origin, 1), () =>
                    tx.request(tx.store('feed').get(1), (actualOrigin) => {
                      if (
                        !(actualOrigin instanceof Uint8Array) ||
                        !bytesEqual(actualOrigin, origin)
                      )
                        throw failure('LedgerFeedStore', 'corrupt');
                      verifiedWrite(
                        tx,
                        'feed',
                        0,
                        updated,
                        feedRow,
                        (a, b) =>
                          a.revision === b.revision &&
                          a.originCount === b.originCount &&
                          a.originBytes === b.originBytes &&
                          sameBytes(a.origin, b.origin) &&
                          sameTail(a.tail, b.tail),
                        () => done(undefined),
                        'LedgerFeedStore'
                      );
                    })
                  );
                });
              })
            );
          }),
        append: (expectedInput, inputs, nextInput) =>
          attempt('LedgerFeedStore', () => {
            const expected = copyTail('LedgerFeedStore', expectedInput),
              next = copyTail('LedgerFeedStore', nextInput);
            const records = inputs.map((input) => {
              if (!(input instanceof Uint8Array) || !blob(input, 8192))
                throw failure('LedgerFeedStore', 'corrupt');
              return new Uint8Array(input);
            });
            if (
              next.count !== expected.count + records.length ||
              next.bytes !== expected.bytes + records.reduce((n, r) => n + r.length, 0) ||
              (!records.length && !bytesEqual(next.head, expected.head))
            )
              throw failure('LedgerFeedStore', 'corrupt');
            return run<void>('LedgerFeedStore', ['feed', 'records'], 'readwrite', (tx, done) =>
              tx.request(tx.store('feed').get(0), (v) => {
                const r = feedRow(v);
                if (feedOriginLength(r) === null || !sameTail(r.tail, expected))
                  throw failure('LedgerFeedStore', 'conflict');
                const write = (i: number): void => {
                  if (i === records.length) {
                    const updated = {
                      ...r,
                      revision: nextRevision('LedgerFeedStore', r.revision),
                      tail: next,
                    };
                    verifiedWrite(
                      tx,
                      'feed',
                      0,
                      updated,
                      feedRow,
                      (a, b) =>
                        a.revision === b.revision &&
                        a.originCount === b.originCount &&
                        a.originBytes === b.originBytes &&
                        sameBytes(a.origin, b.origin) &&
                        sameTail(a.tail, b.tail),
                      () => done(undefined),
                      'LedgerFeedStore'
                    );
                    return;
                  }
                  const position = expected.count + i + 1;
                  tx.request(tx.store('records').add(records[i]!, position), () =>
                    tx.request(tx.store('records').get(position), (actual) => {
                      if (!(actual instanceof Uint8Array) || !bytesEqual(actual, records[i]!))
                        throw failure('LedgerFeedStore', 'corrupt');
                      write(i + 1);
                    })
                  );
                };
                write(0);
              })
            );
          }),
        rebuild: (expectedInput, input, originCount, tailInput) =>
          attempt('LedgerFeedStore', () => {
            const expected = copyTail('LedgerFeedStore', expectedInput),
              tail = copyTail('LedgerFeedStore', tailInput),
              origin = new Uint8Array(input);
            if (
              !blob(origin, MAX_FEED_ORIGIN_BYTES) ||
              originCount !== tail.count ||
              tail.count < expected.count ||
              tail.bootstrap ||
              tail.bytes !== origin.length ||
              (tail.count === expected.count && !bytesEqual(tail.head, expected.head))
            )
              throw failure('LedgerFeedStore', 'corrupt');
            return run<void>('LedgerFeedStore', ['feed', 'records'], 'readwrite', (tx, done) =>
              tx.request(tx.store('feed').get(0), (v) => {
                const r = feedRow(v);
                if (feedOriginLength(r) === null || !sameTail(r.tail, expected))
                  throw failure('LedgerFeedStore', 'conflict');
                tx.request(tx.store('records').clear(), () => {
                  const updated = {
                    version: 1 as const,
                    revision: nextRevision('LedgerFeedStore', r.revision),
                    origin: null,
                    originBytes: origin.length,
                    originCount,
                    tail,
                  };
                  tx.request(tx.store('feed').put(origin, 1), () =>
                    tx.request(tx.store('feed').get(1), (actualOrigin) => {
                      if (
                        !(actualOrigin instanceof Uint8Array) ||
                        !bytesEqual(actualOrigin, origin)
                      )
                        throw failure('LedgerFeedStore', 'corrupt');
                      verifiedWrite(
                        tx,
                        'feed',
                        0,
                        updated,
                        feedRow,
                        (a, b) =>
                          a.revision === b.revision &&
                          a.originCount === b.originCount &&
                          a.originBytes === b.originBytes &&
                          sameBytes(a.origin, b.origin) &&
                          sameTail(a.tail, b.tail),
                        () => done(undefined),
                        'LedgerFeedStore'
                      );
                    })
                  );
                });
              })
            );
          }),
        rebase: (expectedInput, input, originCount, tailInput) =>
          attempt('LedgerFeedStore', () => {
            const expected = copyTail('LedgerFeedStore', expectedInput),
              tail = copyTail('LedgerFeedStore', tailInput);
            if (
              !(input instanceof Uint8Array) ||
              !blob(input, MAX_FEED_ORIGIN_BYTES) ||
              originCount !== expected.count ||
              tail.count !== originCount ||
              tail.bootstrap ||
              tail.offset !== expected.offset ||
              !bytesEqual(tail.head, expected.head) ||
              tail.bytes !== input.length
            )
              throw failure('LedgerFeedStore', 'corrupt');
            const origin = new Uint8Array(input);
            return run<void>('LedgerFeedStore', ['feed', 'records'], 'readwrite', (tx, done) =>
              tx.request(tx.store('feed').get(0), (v) => {
                const r = feedRow(v);
                const priorOriginLength = feedOriginLength(r);
                if (priorOriginLength === null || !sameTail(r.tail, expected))
                  throw failure('LedgerFeedStore', 'conflict');
                const finish = () =>
                  tx.request(tx.store('records').count(), (count) => {
                    if (count !== 0) throw failure('LedgerFeedStore', 'corrupt');
                    const updated = {
                      version: 1 as const,
                      revision: nextRevision('LedgerFeedStore', r.revision),
                      origin: null,
                      originBytes: origin.length,
                      originCount,
                      tail,
                    };
                    tx.request(tx.store('feed').put(origin, 1), () =>
                      tx.request(tx.store('feed').get(1), (actualOrigin) => {
                        if (
                          !(actualOrigin instanceof Uint8Array) ||
                          !bytesEqual(actualOrigin, origin)
                        )
                          throw failure('LedgerFeedStore', 'corrupt');
                        verifiedWrite(
                          tx,
                          'feed',
                          0,
                          updated,
                          feedRow,
                          (a, b) =>
                            a.revision === b.revision &&
                            a.originCount === b.originCount &&
                            a.originBytes === b.originBytes &&
                            sameBytes(a.origin, b.origin) &&
                            sameTail(a.tail, b.tail),
                          () => done(undefined),
                          'LedgerFeedStore'
                        );
                      })
                    );
                  });
                // Validate every row before any deletion, under the same readwrite lock.
                // A count or a numeric range alone misses fractional/extra keys and malformed rows.
                readSuffix(tx, priorOriginLength, r.originCount, expected, undefined, () => {
                  if (originCount === r.originCount) finish();
                  else
                    tx.request(
                      tx.store('records').delete(IDBKeyRange.bound(r.originCount + 1, originCount)),
                      finish
                    );
                });
              })
            );
          }),
      });
      const submission = <A>(work: (tx: Transaction, done: (v: A) => void) => void) =>
        run<A>('SubmissionJournal', ['submission'], 'readwrite', work);
      const writeSubmission = (
        tx: Transaction,
        r: typeof Submission.Type,
        done: (v: void) => void
      ) =>
        verifiedWrite(
          tx,
          'submission',
          0,
          r,
          submissionRow,
          (a, b) =>
            a.revision === b.revision &&
            a.outcome === b.outcome &&
            sameBytes(a.record, b.record) &&
            sameBytes(a.evidence ?? null, b.evidence ?? null) &&
            sameTip(a.checkpoint, b.checkpoint),
          () => done(undefined),
          'SubmissionJournal'
        );
      const checkAnchor = (anchor: Bytes.GenesisHash) => {
        if (keyId(anchor.toBytes()) !== bound.genesis)
          throw failure('SubmissionJournal', 'corrupt');
      };
      const ownedRecord = (record: Uint8Array) => {
        if (!(record instanceof Uint8Array) || !blob(record, 8192))
          throw failure('SubmissionJournal', 'corrupt');
        return new Uint8Array(record);
      };
      const transition = (
        anchor: Bytes.GenesisHash,
        input: Uint8Array,
        beforeInput: LedgerTip | null,
        afterInput: LedgerTip,
        outcome: SubmissionOutcome | null
      ) =>
        attempt('SubmissionJournal', () => {
          checkAnchor(anchor);
          const record = ownedRecord(input),
            before = beforeInput ? rawTip('SubmissionJournal', beforeInput) : null,
            after = rawTip('SubmissionJournal', afterInput);
          return submission<number>((tx, done) =>
            tx.request(tx.store('submission').get(0), (v) => {
              const r = submissionRow(v);
              if (
                !sameBytes(r.record, record) ||
                !sameTip(r.checkpoint, before) ||
                (r.outcome !== null && r.outcome !== outcome) ||
                after.length < (before?.length ?? 0) ||
                (before && after.length === before.length && !bytesEqual(after.head, before.head))
              )
                throw failure('SubmissionJournal', 'conflict');
              writeSubmission(
                tx,
                {
                  ...r,
                  revision: nextRevision('SubmissionJournal', r.revision),
                  record,
                  checkpoint: after,
                  outcome,
                },
                () => done(r.revision + 1)
              );
            })
          );
        });
      const submissions = SubmissionJournal.of({
        load: (anchor) =>
          attempt('SubmissionJournal', () => {
            checkAnchor(anchor);
            return run('SubmissionJournal', ['submission'], 'readonly', (tx, done) =>
              tx.request(tx.store('submission').get(0), (v) => {
                const r = submissionRow(v);
                done({
                  record: r.record === null ? null : new Uint8Array(r.record),
                  evidence: r.evidence == null ? null : new Uint8Array(r.evidence),
                  outcome: r.outcome,
                  checkpoint: publicTip(r.checkpoint),
                });
              })
            );
          }),
        prepare: (anchor, input, evidenceInput) =>
          attempt('SubmissionJournal', () => {
            checkAnchor(anchor);
            const record = ownedRecord(input);
            if (evidenceInput !== null && !blob(evidenceInput, 16384))
              throw failure('SubmissionJournal', 'corrupt');
            const evidence = evidenceInput && new Uint8Array(evidenceInput);
            return submission<number | null>((tx, done) =>
              tx.request(tx.store('submission').get(0), (v) => {
                const r = submissionRow(v);
                if (r.record !== null) {
                  if (!bytesEqual(r.record, record) || !sameBytes(r.evidence ?? null, evidence))
                    throw failure('SubmissionJournal', 'conflict');
                  done(null);
                  return;
                }
                writeSubmission(
                  tx,
                  {
                    ...r,
                    revision: nextRevision('SubmissionJournal', r.revision),
                    record,
                    evidence,
                    outcome: null,
                  },
                  () => done(r.revision + 1)
                );
              })
            );
          }),
        observe: (anchor, record, before, after) => transition(anchor, record, before, after, null),
        finish: (anchor, record, outcome, before, after) =>
          attempt('SubmissionJournal', () => {
            if (outcome !== 'Committed' && outcome !== 'Conflict')
              throw failure('SubmissionJournal', 'corrupt');
            return transition(anchor, record, before, after, outcome).pipe(Effect.asVoid);
          }),
        rejectUnsent: (anchor, input, checkpoint, revision) =>
          attempt('SubmissionJournal', () => {
            checkAnchor(anchor);
            const record = ownedRecord(input),
              expected = rawTip('SubmissionJournal', checkpoint);
            return submission<boolean>((tx, done) =>
              tx.request(tx.store('submission').get(0), (value) => {
                const r = submissionRow(value);
                if (
                  r.revision !== revision ||
                  r.outcome !== null ||
                  !sameBytes(r.record, record) ||
                  !sameTip(r.checkpoint, expected)
                ) {
                  done(false);
                  return;
                }
                writeSubmission(
                  tx,
                  {
                    ...r,
                    revision: nextRevision('SubmissionJournal', r.revision),
                    record: null,
                    evidence: null,
                    outcome: null,
                  },
                  () => done(true)
                );
              })
            );
          }),
        acknowledge: (anchor, result) =>
          attempt('SubmissionJournal', () => {
            checkAnchor(anchor);
            const record = ownedRecord(result.record),
              outcome = result.outcome;
            return submission((tx, done) =>
              tx.request(tx.store('submission').get(0), (v) => {
                const r = submissionRow(v);
                if (r.outcome === null || r.outcome !== outcome || !sameBytes(r.record, record))
                  throw failure('SubmissionJournal', 'conflict');
                writeSubmission(
                  tx,
                  {
                    ...r,
                    revision: nextRevision('SubmissionJournal', r.revision),
                    record: null,
                    evidence: null,
                    outcome: null,
                  },
                  done
                );
              })
            );
          }),
      });
      const ownBinding = (binding: ClientCustodyBinding) =>
        parse('ClientPairingOriginalStore', () => {
          const g = Result.getOrThrow(Bytes.genesisHash(binding.genesis.toBytes())),
            device = Result.getOrThrow(Bytes.signingPublicKey(binding.device.toBytes())),
            deviceId = Result.getOrThrow(Bytes.deviceId(binding.deviceId.toBytes()));
          if (
            binding.accountId !== bound.accountId ||
            binding.workspaceId !== bound.workspaceId ||
            keyId(g.toBytes()) !== bound.genesis ||
            !/^[0-9a-f]{64}$/.test(binding.installationId)
          )
            throw failure('ClientPairingOriginalStore', 'corrupt');
          const raw = {
            ...bound,
            device: keyId(device.toBytes()),
            deviceId: keyId(deviceId.toBytes()),
            installationId: binding.installationId,
          };
          return {
            raw,
            binding: {
              accountId: bound.accountId,
              workspaceId: bound.workspaceId,
              genesis: g,
              device,
              deviceId,
              installationId: binding.installationId,
            },
          };
        });
      const ownKey = (key: ClientPairingKey) => {
        const b = ownBinding(key);
        if (
          !['request', 'approval', 'claim'].includes(key.purpose) ||
          !/^[0-9a-f]{32}$/.test(key.pairingSessionId)
        )
          throw failure('ClientPairingOriginalStore', 'corrupt');
        return {
          ...b,
          purpose: key.purpose,
          session: key.pairingSessionId,
          id: pairingId(b.raw, key.purpose, key.pairingSessionId),
        };
      };
      const pairings = ClientPairingOriginalStore.of({
        load: (key) =>
          attempt('ClientPairingOriginalStore', () => {
            const k = ownKey(key);
            return run('ClientPairingOriginalStore', ['pairing'], 'readonly', (tx, done) =>
              tx.request(tx.store('pairing').get(k.id), (v) =>
                done(v === undefined ? null : pairingValue(pairingRow(v, k.raw, k.id)))
              )
            );
          }),
        compareAndSet: (key, expectedRevision, next) =>
          attempt('ClientPairingOriginalStore', () => {
            const k = ownKey(key);
            if (expectedRevision !== null && !integer(expectedRevision, 1))
              throw failure('ClientPairingOriginalStore', 'conflict');
            if (
              !integer(next.revision, 1) ||
              !(next.original instanceof Uint8Array) ||
              !blob(next.original) ||
              (next.receipt !== null &&
                (!(next.receipt instanceof Uint8Array) || !blob(next.receipt)))
            )
              throw failure('ClientPairingOriginalStore', 'corrupt');
            const owned = {
              revision: next.revision,
              original: new Uint8Array(next.original),
              receipt: next.receipt === null ? null : new Uint8Array(next.receipt),
            };
            return run<void>('ClientPairingOriginalStore', ['pairing'], 'readwrite', (tx, done) =>
              tx.request(tx.store('pairing').get(k.id), (v) => {
                const r = v === undefined ? null : pairingRow(v, k.raw, k.id);
                if (
                  r &&
                  samePairing(r, owned) &&
                  (expectedRevision === r.revision ||
                    expectedRevision === (r.revision === 1 ? null : r.revision - 1))
                ) {
                  done(undefined);
                  return;
                }
                if (r === null) {
                  if (expectedRevision !== null || owned.revision !== 1 || owned.receipt !== null)
                    throw failure('ClientPairingOriginalStore', 'conflict');
                } else if (
                  r.revision !== expectedRevision ||
                  r.revision !== 1 ||
                  owned.revision !== 2 ||
                  owned.receipt === null ||
                  !bytesEqual(r.original, owned.original)
                )
                  throw failure('ClientPairingOriginalStore', 'conflict');
                const updated = {
                  version: 1 as const,
                  id: k.id,
                  binding: k.raw,
                  purpose: k.purpose,
                  pairingSessionId: k.session,
                  ...owned,
                };
                verifiedWrite(
                  tx,
                  'pairing',
                  k.id,
                  updated,
                  (written) => pairingRow(written, k.raw, k.id),
                  (a, b) => samePairing(a, b),
                  () => done(undefined),
                  'ClientPairingOriginalStore'
                );
              })
            );
          }),
        list: (binding, cursor, limit) =>
          attempt('ClientPairingOriginalStore', () => {
            const b = ownBinding(binding),
              prefix = pairingPrefix(b.raw);
            if (!integer(limit, 1) || limit > 64)
              throw failure('ClientPairingOriginalStore', 'capacity');
            if (
              cursor !== null &&
              (typeof cursor !== 'string' ||
                !cursor.startsWith(prefix) ||
                cursor > prefix + '\uffff')
            )
              throw failure('ClientPairingOriginalStore', 'corrupt');
            return run('ClientPairingOriginalStore', ['pairing'], 'readonly', (tx, done) => {
              const entries: { key: ClientPairingKey; value: ClientPairingOriginal }[] = [];
              let last: string | null = null,
                total = 0;
              tx.request(
                tx
                  .store('pairing')
                  .openCursor(
                    IDBKeyRange.bound(cursor ?? prefix, prefix + '\uffff', cursor !== null, false)
                  ),
                (item) => {
                  if (!item) {
                    done({ entries, next: null });
                    return;
                  }
                  if (entries.length === limit) {
                    done({ entries, next: last });
                    return;
                  }
                  if (typeof item.key !== 'string')
                    throw failure('ClientPairingOriginalStore', 'corrupt');
                  const r = pairingRow(item.value, b.raw, item.key),
                    size = r.original.length + (r.receipt?.length ?? 0);
                  if (total + size > 2 * MAX_BLOB) {
                    done({ entries, next: last });
                    return;
                  }
                  total += size;
                  last = item.key;
                  entries.push({
                    key: { ...b.binding, purpose: r.purpose, pairingSessionId: r.pairingSessionId },
                    value: pairingValue(r),
                  });
                  item.continue();
                }
              );
            });
          }),
      });
      return Context.make(LedgerPinStore, pins).pipe(
        Context.add(LedgerFeedStore, feed),
        Context.add(SubmissionJournal, submissions),
        Context.add(ClientPairingOriginalStore, pairings)
      );
    })
  );
};

export { indexedDbClientInstallationStore } from './client-installation';
export { indexedDbClientKeyStores, type IndexedDbClientKeyStoreOptions } from './client-key-stores';
export {
  indexedDbSnapshotPublication,
  type IndexedDbSnapshotPublicationOptions,
} from './client-snapshots';

export { indexedDbClientRpcOriginals, type IndexedDbClientRpcStoreOptions } from './client-rpc';

export { indexedDbClientApprovalEvidence } from './client-approval-evidence';
