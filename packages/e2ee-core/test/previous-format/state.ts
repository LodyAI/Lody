import { Effect, Layer, Result, Scope, Context } from 'effect';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  sqliteDistributionJournal,
  sqliteEpochCandidateStore,
  sqliteLedgerFeedStore,
  sqliteLedgerPinStore,
  sqliteReceiveJournal,
  sqliteRepairJournal,
} from '@lody/e2ee-core/adapters/node-sqlite';
import {
  DeviceIdentity,
  DistributionJournal,
  EpochCandidateStore,
  LedgerFeedStore,
  LedgerPinStore,
  ReceiveJournal,
  RepairJournal,
  WorkspaceScope,
  type EpochCandidateRow,
} from '@lody/e2ee-core/services';
import { hashRecordBytes } from '@lody/e2ee-core/protocol';
import { makeSqliteProtectedEpochKeys } from '../../src/internal/testing/components';
import { envelopeFixture } from '../keys/fixture';

/** Files of one device-local state directory written by the current format. */
export const FIXTURE_FILES = [
  'installed-keys.sqlite',
  'ledger-pin.sqlite',
  'ledger-feed.sqlite',
  'receive.sqlite',
  'repair.sqlite',
  'distribution.sqlite',
  'epoch-candidates.sqlite',
] as const;

const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);
const protectorKey = bytes(32, 91);

/** Deterministic stand-in for host protection: counter nonces make the sealed bytes reproducible. */
export const fixtureProtector = () => {
  let counter = 0;
  return {
    protect: async (body: Uint8Array) => {
      const nonce = new Uint8Array(24);
      new DataView(nonce.buffer).setUint32(0, ++counter);
      return new Uint8Array([...nonce, ...xchacha20poly1305(protectorKey, nonce).encrypt(body)]);
    },
    unprotect: async (blob: Uint8Array) =>
      xchacha20poly1305(protectorKey, blob.subarray(0, 24)).decrypt(blob.subarray(24)),
  };
};

/** The fixed workspace: deterministic seeds, so the identity, genesis and epoch key never change. */
export const fixtureWorkspace = () => envelopeFixture();

const row: EpochCandidateRow = {
  id: '11'.repeat(32),
  parent: bytes(32, 2),
  parentCount: 2,
  epoch: 1,
  commitment: bytes(32, 3),
  record: bytes(40, 4),
  envelopes: bytes(16, 5),
  blob: bytes(48, 6),
  outcome: null,
  binding: 'current',
  consumed: false,
};
export const FIXTURE_CANDIDATE = row;
export const FIXTURE_RECEIVE = {
  id: '22'.repeat(32),
  body: bytes(64, 7),
  frame: bytes(32, 8),
  publication: null,
};
export const FIXTURE_REPAIR = { id: 'repair-1', epoch: 1, rejected: '33'.repeat(32) };
export const FIXTURE_DISTRIBUTION = {
  id: '44'.repeat(32),
  epoch: 1,
  recipient: '55'.repeat(32),
  revision: 1,
};

/** Identity layers shared by the journal stores: this device's `deviceId` binds every file. */
export const identityLayer = (f: ReturnType<typeof fixtureWorkspace>) =>
  Layer.mergeAll(
    Layer.succeed(WorkspaceScope, { genesis: f.context.genesis }),
    Layer.succeed(DeviceIdentity, {
      signer: { publicKey: f.phone.publicKey },
      ledgerSigner: f.phone.ledgerSigner,
      encryptionKeyPair: {} as CryptoKeyPair,
    })
  );

type Mode = 'create' | 'open';
const dir = (directory: string, name: (typeof FIXTURE_FILES)[number]) => `${directory}/${name}`;

/** Build one store Layer in `scope` and return its service. */
const build = <I, S>(
  tag: Context.Key<I, S>,
  layer: Layer.Layer<I, unknown, DeviceIdentity | WorkspaceScope>,
  f: ReturnType<typeof fixtureWorkspace>
) =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const context = yield* Layer.buildWithScope(layer.pipe(Layer.provide(identityLayer(f))), scope);
    return Context.get(context, tag);
  });

export const openStores = (directory: string, mode: Mode, f = fixtureWorkspace()) =>
  Effect.gen(function* () {
    const file = (name: (typeof FIXTURE_FILES)[number]) => ({ path: dir(directory, name), mode });
    const pin = yield* build(
      LedgerPinStore,
      sqliteLedgerPinStore(file('ledger-pin.sqlite')) as never,
      f
    );
    const keys = yield* makeSqliteProtectedEpochKeys({
      ...file('installed-keys.sqlite'),
      genesis: f.context.genesis,
      recipient: f.phone.deviceId,
      ledger: f.ledger,
      protector: fixtureProtector(),
    });
    return {
      f,
      pin,
      keys,
      receive: yield* build(
        ReceiveJournal,
        sqliteReceiveJournal(file('receive.sqlite')) as never,
        f
      ),
      repair: yield* build(RepairJournal, sqliteRepairJournal(file('repair.sqlite')) as never, f),
      distribution: yield* build(
        DistributionJournal,
        sqliteDistributionJournal(file('distribution.sqlite')) as never,
        f
      ),
      candidates: yield* build(
        EpochCandidateStore,
        sqliteEpochCandidateStore(file('epoch-candidates.sqlite')) as never,
        f
      ),
      feed: yield* build(
        LedgerFeedStore,
        sqliteLedgerFeedStore(file('ledger-feed.sqlite')) as never,
        f
      ),
    };
  });

/** Write the fixture with the current code; `directory` must be empty. */
export const writeState = (directory: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const s = yield* openStores(directory, 'create');
      yield* s.keys.saveAndReload(0, s.f.secret);
      yield* s.receive.insertIfAbsent(FIXTURE_RECEIVE);
      yield* s.repair.insertIfAbsent(FIXTURE_REPAIR);
      yield* s.distribution.insertIfAbsent(FIXTURE_DISTRIBUTION);
      yield* s.candidates.insert(FIXTURE_CANDIDATE);
      const records = s.f.records();
      yield* s.feed.initialize(records[0]!, 1, {
        head: hashRecordBytes(records[0]!).toBytes(),
        count: 1,
        offset: '0',
        bootstrap: true,
        bytes: records[0]!.length,
      });
    })
  );

export const unwrapOk = Result.getOrThrow;
