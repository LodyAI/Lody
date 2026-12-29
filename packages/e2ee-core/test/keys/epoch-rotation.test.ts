import { deviceByTransportKey, verifyCheckpointJoin } from '@lody/e2ee-core/protocol';
import { buildSnapshotArchive } from '@lody/e2ee-core/host';
import Database from 'better-sqlite3';
import { p384 } from '@noble/curves/nist.js';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { runNativeChild } from '../native-child';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context, Deferred, Effect, Exit, Fiber, Layer, Result, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import * as Bytes from '../../src/internal/foundation/bytes';
import { bytesEqual, encodeCbor, type CborValue } from '../../src/internal/foundation/cbor';
import { disposeEpochKey } from '../../src/internal/foundation/epoch-key';
import {
  decodeRecord,
  extendLedger,
  hashRecordBytes,
  verifyLedger,
  restoreVerifiedState,
  exportVerifiedState,
  type LedgerView,
} from '../../src/internal/ledger';
import {
  prepareDeviceAdmission,
  prepareMemberJoin,
  prepareLedgerCommand,
} from '../../src/internal/ledger/admission';
import { prepareLedgerRecord, signLedgerRecord } from '../../src/internal/ledger/signing';
import {
  SubmissionJournal,
  LedgerLog,
  LedgerLogError,
  WorkspaceScope,
  LedgerViewSource,
  LedgerViewSourceError,
  LocalCryptoWork,
} from '../../src/services';
import { TestClock } from 'effect/testing';
import { CANDIDATE_PROTECTION_WAIT_MS } from '../../src/internal/keys/publisher';
import { ledgerStateDigest } from '../../src/protocol';
import { LedgerFeed, VerifiedLedger } from '../../src/index';
import { sqliteLedgerFeedStore, sqliteLedgerPinStore } from '../../src/adapters/node-sqlite';
import { sqliteSubmissionJournal } from '../../src/adapters/node-sqlite/submission-journal';
import {
  getCommittedEpochStagingKey,
  ownEpochStagedGroup,
  type EpochStagedGroup,
} from '../../src/internal/keys/staging';
import { checkEpochStageRequest } from '../../src/host/staging';
import { makeSqliteEpochRotation, type EpochStagingPort } from './harness';
import {
  commitEpochKey,
  recoverLedgerHistory,
  sealHistoryPacket,
} from '../../src/internal/keys/history';
import {
  forgetVerifiedEnvelopeSignatures,
  prepareEpochEnvelope,
} from '../../src/internal/keys/envelope';
import { makeSqliteEpochReceiver, makeInstalledEpochHistory } from './harness';
import { makeSqliteProtectedEpochKeys } from './harness';
import { makeSqliteKeyDistribution } from './harness';
import { makeSqliteKeyMailbox } from '@lody/e2ee-core/adapters/node-sqlite';
import { makeSqliteRecipientMailbox } from './harness';
import { envelopeFixture, recipientPair } from './fixture';
import { deriveXWingPublicKey } from '../../src/internal/crypto/xwing';
import { createEncryptionHandle } from '../../src/internal/foundation/encryption-handle';
import { synthetic } from './protection-fixture';
import { makeWorkspaceControlHandle } from '../../src/internal/testing/workspace';
import type { DeviceKeySigner } from '../../src/internal/crypto/device-signer';
import { RECORD_SIGNATURE_CONTEXT } from '../../src/internal/ledger/records';
import {
  decodeRetainedStateV7,
  encodeRetainedStateV7,
  type DeviceEntry,
} from '../../src/internal/ledger/state-v7';
import { deviceIdOf, type DeviceKeyBundle } from '../../src/internal/crypto/device-keys';
import {
  admitDeviceOperation,
  admitMemberOperation,
  ordinaryBody,
  signRecord,
  testDevice,
  type TestDevice,
} from '../ledger-devices';
import { MAX_MEMBER_ACTIVE_DEVICES } from '../../src/internal/ledger/policy';
const ok = Result.getOrThrow;
const memberDevice = (seed: number) => testDevice(seed);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture(kind: 0 | 1 | 2 = 0, activeDevices = 2) {
  const f = envelopeFixture(kind),
    native = synthetic();
  const dir = mkdtempSync(path.join(tmpdir(), 'e2ee-epoch-rotation-'));
  dirs.push(dir);
  const files = {
    candidate: path.join(dir, 'candidate.sqlite'),
    keys: path.join(dir, 'keys.sqlite'),
    journal: path.join(dir, 'journal.sqlite'),
    history: path.join(dir, 'history.json'),
  };
  let view = f.view(),
    records = f.records(),
    mode: 'ok' | 'unavailable' | 'lost-ack' | 'lost-readback' = 'ok',
    readbackLost = false,
    signed = 0;
  const persist = () =>
    writeFileSync(
      files.history,
      JSON.stringify(records.map((r) => Buffer.from(r).toString('hex')))
    );
  persist();
  const append = (record: Uint8Array) => {
    view = ok(
      extendLedger(view, [record], { head: hashRecordBytes(record), length: view.length + 1 })
    );
    records.push(new Uint8Array(record));
    persist();
  };
  let revokedSeed = 30;
  const signOrdinary = (operation: CborValue, signer: TestDevice = f.owner) =>
    signRecord(signer, ordinaryBody(view.head.toBytes(), signer, operation));
  const admitDevice = (seed: number) => {
    const device = memberDevice(seed);
    append(
      signOrdinary(
        admitDeviceOperation(device, {
          genesis: f.context.genesis.toBytes(),
          membershipId: view.inspectState().owner.toBytes(),
          kind: 'personal',
        })
      )
    );
    return device;
  };
  const requestRotation = () => {
    const device = admitDevice(++revokedSeed);
    append(signOrdinary([5, device.deviceId.toBytes()]));
  };
  requestRotation();
  const admitMember = (seed: number) =>
    append(
      signOrdinary(
        admitMemberOperation(memberDevice(seed), {
          genesis: f.context.genesis.toBytes(),
          membershipId: new Uint8Array(16).fill(seed),
          requestId: new Uint8Array(16).fill(seed),
          userId: new Uint8Array(32).fill(seed),
          expiresAt: null,
        })
      )
    );
  for (let index = 2; index < activeDevices; index++)
    if (index <= MAX_MEMBER_ACTIVE_DEVICES - 2) admitDevice(50 + index);
    else admitMember(50 + index);
  const groups = new Map<string, EpochStagedGroup>();
  let stageFailure = false,
    stageRewrite = false;
  const staging: EpochStagingPort = {
    stageGroup: (group) =>
      Effect.suspend(() => {
        if (stageFailure) return Effect.fail(new Error('stage-unavailable'));
        const owned = ok(ownEpochStagedGroup(group));
        groups.set(
          group.recordHash,
          stageRewrite ? { ...owned, envelopes: owned.envelopes.slice(1) } : owned
        );
        return Effect.void;
      }),
    readGroup: (key) => Effect.sync(() => groups.get(key.recordHash) ?? null),
    deleteGroup: (key) =>
      Effect.sync(() => {
        groups.delete(key.recordHash);
      }),
  };
  const lookup = () => Effect.sync(() => view);
  const remote = LedgerLog.of({
    read: () =>
      Effect.suspend(() =>
        readbackLost
          ? Effect.fail(new LedgerLogError())
          : Effect.sync(() => ({
              records: records.map((r) => new Uint8Array(r)),
              checkpoint: { head: view.head, length: view.length },
            }))
      ),
    appendCas: (_anchor, expected, record) =>
      Effect.suspend(() => {
        const decoded = ok(decodeRecord(record)).body;
        const checkpointRecord =
          decoded.type === 'ordinary' && decoded.operation.type === 'checkpoint';
        if (!checkpointRecord) expect(row()?.record).toEqual(Buffer.from(record));
        const journalDb = new Database(files.journal);
        try {
          const pending = journalDb.prepare('SELECT pending FROM submission_journal').get() as {
            pending: Buffer;
          };
          expect(pending.pending).toEqual(Buffer.from(record));
        } finally {
          journalDb.close();
        }
        const candidatePurpose = new TextEncoder().encode('lody-e2ee/local-epoch-candidate/v1\0');
        expect(
          checkpointRecord ||
            native.plains.some(
              (plain) =>
                plain.length > candidatePurpose.length &&
                plain
                  .subarray(0, candidatePurpose.length)
                  .every((value, index) => value === candidatePurpose[index])
            )
        ).toBe(true);
        if (mode === 'unavailable') return Effect.fail(new LedgerLogError());
        if (!view.head.equals(expected.head) || view.length !== expected.length)
          return Effect.fail(new LedgerLogError());
        append(record);
        if (mode === 'lost-readback') readbackLost = true;
        return mode === 'lost-ack' ? Effect.fail(new LedgerLogError()) : Effect.void;
      }),
  });
  const signer = f.owner.signer;
  const ledgerSigner: DeviceKeySigner = {
    ...f.owner.ledgerSigner,
    signControl: (ctx, message) =>
      Effect.sync(() => {
        if (bytesEqual(ctx, RECORD_SIGNATURE_CONTEXT)) signed++;
      }).pipe(Effect.andThen(f.owner.ledgerSigner.signControl(ctx, message))),
  };
  const open = Effect.fnUntraced(function* (
    openMode: 'create' | 'open' = 'create',
    options: {
      signer?: typeof signer;
      ledgerSigner?: DeviceKeySigner;
      native?: typeof native.protector;
      lookup?: () => Effect.Effect<LedgerView, unknown>;
      remote?: typeof remote;
      staging?: EpochStagingPort;
    } = {}
  ) {
    const ledger = options.lookup ?? lookup;
    const installed = yield* makeSqliteProtectedEpochKeys({
      path: files.keys,
      mode: openMode,
      genesis: f.context.genesis,
      recipient: f.owner.deviceId,
      ledger,
      protector: native.protector,
    });
    if (openMode === 'create') yield* installed.saveAndReload(0, f.secret);
    const context = yield* Layer.build(sqliteSubmissionJournal({ path: files.journal })),
      journal = Context.get(context, SubmissionJournal);
    const rotation = yield* makeSqliteEpochRotation({
      path: files.candidate,
      mode: openMode,
      genesis: f.context.genesis,
      signer: options.signer ?? signer,
      ledgerSigner: options.ledgerSigner ?? ledgerSigner,
      ledger,
      installed,
      protector: options.native ?? native.protector,
      staging: options.staging ?? staging,
    }).pipe(
      Effect.provideService(SubmissionJournal, journal),
      Effect.provideService(LedgerLog, options.remote ?? remote)
    );
    return { rotation, installed, journal };
  });
  const row = () => {
    const db = new Database(files.candidate);
    try {
      return db
        .prepare('SELECT * FROM epoch_rotation_candidates ORDER BY rowid DESC LIMIT 1')
        .get() as
        | {
            record: Buffer;
            envelopes: Buffer;
            blob: Buffer;
            outcome: string | null;
            consumed: number;
            epoch: number;
          }
        | undefined;
    } finally {
      db.close();
    }
  };
  return {
    ...f,
    files,
    native,
    lookup,
    remote,
    open,
    row,
    append,
    signOrdinary,
    view: () => view,
    records: () => records.map((r) => new Uint8Array(r)),
    mode: (next: typeof mode) => {
      mode = next;
      readbackLost = false;
    },
    signed: () => signed,
    requestRotation,
    staging,
    groups,
    stageFailure: (value: boolean) => {
      stageFailure = value;
    },
    stageRewrite: (value: boolean) => {
      stageRewrite = value;
    },
  };
}
const failureCode = (exit: Exit.Exit<unknown, unknown>, code: string) => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) expect(JSON.stringify(exit.cause)).toContain(code);
};
describe('durable local epoch rotation', () => {
  it.each(['upgrade-required', 'stale-view'] as const)(
    'stages no epoch key for a device admitted after an unsupported capability declaration (%s)',
    async (lookupMode) => {
      const f = fixture();
      const before = f.view();
      const late = memberDevice(77);
      // A genuine Owner-signed declaration of capability 3, which this code does not implement, then a later admission.
      const declaration = f.signOrdinary([9, [3]]);
      const admission = signRecord(
        f.owner,
        ordinaryBody(
          hashRecordBytes(declaration).toBytes(),
          f.owner,
          admitDeviceOperation(late, {
            genesis: f.context.genesis.toBytes(),
            membershipId: before.inspectState().owner.toBytes(),
            kind: 'personal',
          })
        )
      );
      const remoteRecords = [...f.records(), declaration, admission];
      const remoteHead = { head: hashRecordBytes(admission), length: remoteRecords.length };
      const latest = extendLedger(before, [declaration, admission], remoteHead);
      expect(Result.isFailure(latest) && latest.failure.code).toBe('upgrade-required');
      const lookup = () =>
        lookupMode === 'upgrade-required' ? Effect.fromResult(latest) : Effect.succeed(before);
      const remote = LedgerLog.of({
        read: () => Effect.sync(() => ({ records: remoteRecords, checkpoint: remoteHead })),
        appendCas: () => Effect.fail(new LedgerLogError()),
      });
      // Install the current key while the ledger is still readable, then reopen.
      await Effect.runPromise(Effect.scoped(f.open('create')));
      const published = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { rotation } = yield* f.open('open', { lookup, remote });
            return Exit.isSuccess(yield* Effect.exit(rotation.publish()));
          })
        )
      );
      expect(published).toBe(false);
      const recipients = [...f.groups.values()].flatMap((group) =>
        group.envelopes.map((row) => row.recipient)
      );
      expect(recipients).not.toContain(Buffer.from(late.deviceId.toBytes()).toString('hex'));
      if (lookupMode === 'upgrade-required') {
        expect(f.groups.size).toBe(0);
        expect(f.row()).toBeUndefined();
        // The stale host stages only for devices of its last genuine view.
      } else expect(recipients.length).toBeGreaterThan(0);
    }
  );

  it('rebases with a staged candidate, pending submission and pending receiver, preserving every original', async () => {
    const f = fixture(),
      pair = await recipientPair();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let compacted = f.view();
          const lookup = () =>
            Effect.sync(() => (compacted.head.equals(f.view().head) ? compacted : f.view()));
          const stores = Layer.mergeAll(
            sqliteLedgerFeedStore({
              path: path.join(path.dirname(f.files.keys), 'feed.sqlite'),
              mode: 'create-or-open',
            }),
            sqliteLedgerPinStore({
              path: path.join(path.dirname(f.files.keys), 'feed-pin.sqlite'),
              mode: 'create-or-open',
            })
          ).pipe(Layer.provideMerge(Layer.succeed(WorkspaceScope, { genesis: f.context.genesis })));
          const ctx = yield* Layer.build(
            LedgerFeed.layer({
              origin: { kind: 'genesis', record: f.genesisRecord },
              expected: { head: hashRecordBytes(f.genesisRecord), length: 1 },
              budget: { maxRecords: 100, maxBytes: 1_000_000 },
            }).pipe(Layer.provide(stores))
          );
          const feed = Context.get(ctx, LedgerFeed);
          const verified = VerifiedLedger.layer.pipe(
            Layer.provide(stores),
            Layer.provide(
              Layer.succeed(LedgerViewSource, {
                current: () =>
                  Effect.map(feed.current(), (state) => state.view).pipe(
                    Effect.mapError((cause) => new LedgerViewSourceError({ cause }))
                  ),
              })
            )
          );
          const rebase = Effect.fnUntraced(function* () {
            const state = yield* feed.current(),
              records = f.records();
            yield* feed.accept(
              {
                requestOffset: state.offset,
                nextOffset: 'after:' + records.length,
                records: state.bootstrap ? records : records.slice(state.view.length),
                upToDate: true,
              },
              { head: f.view().head, length: records.length }
            );
            const saved = yield* feed.rebase().pipe(Effect.provide(verified));
            compacted = ok(restoreVerifiedState(saved.state));
          });
          const { rotation, journal } = yield* f.open('create', { lookup });
          f.stageFailure(true);
          expect(Result.isFailure(yield* Effect.result(rotation.publish()))).toBe(true);
          const original = f.row()!;
          yield* rebase(); // candidate has been protected, but no submission yet
          f.stageFailure(false);
          f.mode('unavailable');
          expect(Result.isFailure(yield* Effect.result(rotation.resume()))).toBe(true);
          expect((yield* journal.load(f.context.genesis)).record).toEqual(
            new Uint8Array(original.record)
          );
          yield* rebase(); // exact pending parent and all checkpoint hashes survive
          f.mode('ok');
          expect(yield* rotation.resume()).toMatchObject({ outcome: 'Committed', epoch: 1 });
          yield* rebase();
          expect(ok(getCommittedEpochStagingKey(compacted, 1)).recordHash).toBe(
            Buffer.from(hashRecordBytes(original.record).toBytes()).toString('hex')
          );
          const group = [...f.groups.values()][0]!;
          let refuseProtection = true;
          const receiver = yield* makeSqliteEpochReceiver({
            path: path.join(path.dirname(f.files.keys), 'receive.sqlite'),
            mode: 'create',
            genesis: f.context.genesis,
            signer: f.phone.signer,
            ledgerSigner: f.phone.ledgerSigner,
            pair,
            ledger: lookup,
            keyStore: {
              path: path.join(path.dirname(f.files.keys), 'recipient.sqlite'),
              mode: 'create',
              protector: {
                ...f.native.protector,
                protect: (body) =>
                  refuseProtection
                    ? Promise.reject(new Error('injected protection failure'))
                    : f.native.protector.protect(body),
              },
            },
            remote: {
              status: (slot) =>
                Effect.succeed({ ...slot, revision: 0, status: 'EnvelopeStored' as const }),
              report: () => Effect.void,
            },
          });
          expect(
            Result.isFailure(
              yield* Effect.result(
                receiver.receive(
                  f.owner.deviceId,
                  group.envelopes.find(
                    (row) =>
                      row.recipient === Buffer.from(f.phone.deviceId.toBytes()).toString('hex')
                  )!.frame
                )
              )
            )
          ).toBe(true);
          yield* rebase(); // receive journal now owns the original ciphertext
          refuseProtection = false;
          expect(yield* receiver.resume()).toMatchObject({ processed: 1, blocked: [] });
          const key = yield* receiver.installedEpochKeys.read(1);
          expect(ok(commitEpochKey(f.context.genesis, 1, key))).toEqual(
            compacted.inspectState().epoch.keyCommitment
          );
          disposeEpochKey(key);
          expect(f.row()!.record).toEqual(original.record);
          expect(f.row()!.blob).toEqual(original.blob);
        })
      )
    );
  });

  it('installs the current epoch from a mailbox after snapshot cold start, then accepts a later publication', async () => {
    const f = fixture(),
      pair = await recipientPair();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open();
          const first = yield* rotation.publish();
          while (f.records().length < 129) {
            f.append(
              yield* signLedgerRecord(
                ok(
                  prepareLedgerCommand(f.view(), f.owner.deviceId, {
                    _tag: 'DeclareCapabilities',
                    capabilities: [1, 2],
                  })
                ),
                f.owner.ledgerSigner
              )
            );
          }
          const archive = ok(buildSnapshotArchive(f.view()));
          const checkpointRecord = yield* signLedgerRecord(
            ok(prepareLedgerCommand(f.view(), f.owner.deviceId, { _tag: 'Checkpoint' })),
            f.owner.ledgerSigner
          );
          f.append(checkpointRecord);
          let view = ok(
            verifyCheckpointJoin({
              genesis: f.context.genesis,
              position: 129,
              checkpointRecord,
              checkpointHash: hashRecordBytes(checkpointRecord),
              snapshot: archive.snapshotBytes,
              budget: 130 * 4096,
            })
          );
          expect(Result.isFailure(getCommittedEpochStagingKey(view, 1))).toBe(true);
          expect(ok(ledgerStateDigest(view)).toBytes()).toEqual(
            ok(ledgerStateDigest(f.view())).toBytes()
          );
          const phone = Buffer.from(f.phone.deviceId.toBytes()).toString('hex');
          const currentGroup = () =>
            [...f.groups.values()].find(
              (group) => group.epoch === view.inspectState().epoch.number
            )!;
          const coldDir = path.join(path.dirname(f.files.keys), 'cold');
          mkdirSync(coldDir, { recursive: true });
          const root = path.join(coldDir, 'phone');
          const receiver = yield* makeSqliteRecipientMailbox({
            path: root + '-receive.sqlite',
            mode: 'create',
            genesis: f.context.genesis,
            signer: f.phone.signer,
            ledgerSigner: f.phone.ledgerSigner,
            pair,
            ledger: () => Effect.succeed(view),
            keyStore: {
              path: root + '-keys.sqlite',
              mode: 'create',
              protector: f.native.protector,
            },
            repairStore: { path: root + '-repair.sqlite', mode: 'create' },
            remote: {
              status: (slot) =>
                Effect.succeed({ ...slot, revision: 0, status: 'EnvelopeStored' as const }),
              report: () => Effect.void,
              repair: () => Effect.void,
              fetch: () =>
                Effect.succeed({
                  items: [
                    {
                      sender: Buffer.from(f.owner.deviceId.toBytes()).toString('hex'),
                      frame: currentGroup().envelopes.find((row) => row.recipient === phone)!.frame,
                    },
                  ],
                  next: null,
                }),
            },
          });
          expect(yield* receiver.fetchAndInstall()).toMatchObject({ processed: 1, next: null });
          const key = yield* receiver.installedEpochKeys.read(1);
          expect(ok(commitEpochKey(f.context.genesis, 1, key))).toEqual(
            view.inspectState().epoch.keyCommitment
          );
          disposeEpochKey(key);
          yield* rotation.acknowledge(first!);
          f.requestRotation();
          yield* rotation.publish();
          view = ok(
            extendLedger(view, f.records().slice(view.length), {
              head: f.view().head,
              length: f.view().length,
            })
          );
          expect(Result.isSuccess(getCommittedEpochStagingKey(view, 2))).toBe(true);
          expect(yield* receiver.fetchAndInstall()).toMatchObject({ processed: 1, next: null });
          const next = yield* receiver.installedEpochKeys.read(2);
          expect(ok(commitEpochKey(f.context.genesis, 2, next))).toEqual(
            view.inspectState().epoch.keyCommitment
          );
          disposeEpochKey(next);
        })
      )
    );
  });

  it.each(['abandonEpoch', 'rotate', 'setRole'] as const)(
    'releases a fresh quota refusal so the same Owner immediately performs %s',
    async (governance) => {
      const f = fixture();
      const bob = memberDevice(60),
        membership = ok(Bytes.membershipId(new Uint8Array(16).fill(66)));
      const add = (operation: CborValue) => f.append(f.signOrdinary(operation));
      let spent = 0;
      const remote = LedgerLog.of({
        ...f.remote,
        appendCas: (anchor, point, record) =>
          Effect.suspend(() => {
            const parsed = ok(decodeRecord(record));
            if (
              parsed.body.type === 'ordinary' &&
              ['admitDevice', 'revokeDevice'].includes(parsed.body.operation.type)
            ) {
              if (spent >= 10)
                return Effect.fail(
                  new LedgerLogError({ reason: 'self-service-rate-limited', retryAt: 3600000 })
                );
              spent++;
            }
            if (
              parsed.body.type === 'ordinary' &&
              !['publishEpoch', 'abandonEpoch', 'removeMemberAndPublishEpoch'].includes(
                parsed.body.operation.type
              )
            )
              return Effect.sync(() => f.append(record));
            return f.remote.appendCas(anchor, point, record, null);
          }),
      });
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            add(
              admitMemberOperation(bob, {
                genesis: f.context.genesis.toBytes(),
                membershipId: membership.toBytes(),
                requestId: ok(Bytes.requestId(new Uint8Array(16).fill(67))).toBytes(),
                userId: ok(Bytes.userId(new Uint8Array(32).fill(66))).toBytes(),
                expiresAt: null,
              })
            );
            add([9, [2]]);
            if (governance === 'abandonEpoch')
              add([7, 1, new Uint8Array(32).fill(55), new Uint8Array(72).fill(9)]);
            const { rotation, journal } = yield* f.open('create', { remote });
            const point = () =>
              Effect.sync(() => ({ head: f.view().head, length: f.view().length }));
            const current = () =>
              Effect.sync(() => ({ view: f.view(), offset: 'synthetic', bootstrap: false }));
            const control = yield* makeWorkspaceControlHandle({
              genesis: f.context.genesis,
              signer: f.owner.signer,
              ledgerSigner: f.owner.ledgerSigner,
              checkpoint: point,
              client: { current, read: current },
              journal,
              remote,
            });
            for (let i = 0; i < 5; i++) {
              const device = memberDevice(70 + i);
              const consent = yield* prepareDeviceAdmission({
                genesis: f.context.genesis,
                membershipId: f.view().inspectState().owner,
                kind: 'personal',
                signer: device.ledgerSigner,
              });
              yield* control.acknowledge(yield* control.execute(consent.command, consent.evidence));
              yield* control.acknowledge(
                yield* control.execute({ _tag: 'RevokeDevice', target: device.deviceId })
              );
            }
            const before = f.view().head;
            const refusal = yield* Effect.result(
              control.execute({ _tag: 'RevokeDevice', target: f.phone.deviceId })
            );
            expect(Result.isFailure(refusal) && refusal.failure).toMatchObject({
              reason: 'self-service-rate-limited',
              retryAt: 3600000,
            });
            expect((yield* journal.load(f.context.genesis)).record).toBeNull();
            expect(f.view().head.equals(before)).toBe(true);
            if (governance === 'setRole') {
              const result = yield* control.execute({
                _tag: 'SetRole',
                membershipId: membership,
                role: 'admin',
              });
              expect(result.outcome).toBe('Committed');
              yield* control.acknowledge(result);
            } else {
              const result =
                governance === 'rotate'
                  ? yield* rotation.publish()
                  : yield* rotation.publishAbandoning(0);
              expect(result.outcome).toBe('Committed');
              yield* rotation.acknowledge(result);
            }
            expect(f.view().head.equals(before)).toBe(false);
          })
        )
      );
    }
  );

  it('recovers a withheld epoch from a held base key through staged exact originals and retained retries', async () => {
    const f = fixture();
    const add = (operation: CborValue) => f.append(f.signOrdinary(operation));
    add([9, [2]]);
    add([7, 1, new Uint8Array(32).fill(55), new Uint8Array(72).fill(9)]);
    let original: Uint8Array;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation, installed } = yield* f.open();
          expect(Exit.isFailure(yield* Effect.exit(installed.read(1)))).toBe(true);
          f.stageRewrite(true);
          failureCode(yield* Effect.exit(rotation.publishAbandoning(0)), 'stage-readback');
          expect(f.view().inspectState().epoch.number).toBe(1);
          original = new Uint8Array(f.row()!.record);
        })
      )
    );
    f.stageRewrite(false);
    f.mode('lost-ack');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation, installed } = yield* f.open('open');
          const result = yield* rotation.publishAbandoning(0);
          expect(result.outcome).toBe('Committed');
          expect(result.record).toEqual(original!);
          expect(f.view().inspectState().epoch.number).toBe(2);
          const parsed = ok(decodeRecord(result.record));
          expect(parsed.body.type === 'ordinary' && parsed.body.operation.type).toBe(
            'abandonEpoch'
          );
          const history = yield* makeInstalledEpochHistory({
            genesis: f.context.genesis,
            ledger: f.lookup,
            installed,
          });
          expect(yield* history.recover()).toEqual([2, 0]);
          failureCode(yield* Effect.exit(history.read(1)), 'missing-key');
          const latest = yield* installed.read(2);
          const keys = ok(recoverLedgerHistory(f.view(), latest));
          expect([...keys.keys()]).toEqual([2, 0]);
          for (const key of keys.values()) disposeEpochKey(key);
          disposeEpochKey(latest);
          yield* rotation.acknowledge(result);
        })
      )
    );
  });

  it('checks real staging signatures and contexts without granting current-epoch permission', async () => {
    const f = fixture();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open();
          const result = yield* rotation.publish();
          const group = (yield* f.staging.readGroup(ok(getCommittedEpochStagingKey(f.view(), 1))))!;
          const check = (
            input: EpochStagedGroup,
            principal = f.owner.bundle,
            genesis = f.context.genesis
          ) => checkEpochStageRequest({ genesis, principal, group: input });
          expect(Result.isSuccess(check(group))).toBe(true);
          expect(Result.isFailure(check(group, f.phone.bundle))).toBe(true);
          expect(
            Result.isFailure(
              check(group, f.owner.bundle, ok(Bytes.genesisHash(new Uint8Array(32).fill(99))))
            )
          ).toBe(true);
          const record = new Uint8Array(group.record);
          record[record.length - 1] = record[record.length - 1]! ^ 1;
          expect(
            Result.isFailure(
              check({
                ...group,
                record,
                recordHash: Buffer.from(hashRecordBytes(record).toBytes()).toString('hex'),
              })
            )
          ).toBe(true);
          expect(Result.isFailure(check({ ...group, recordHash: '00'.repeat(32) }))).toBe(true);
          const frame = new Uint8Array(group.envelopes[0]!.frame);
          frame[frame.length - 1] = frame[frame.length - 1]! ^ 1;
          expect(
            Result.isFailure(
              check({
                ...group,
                envelopes: [{ ...group.envelopes[0]!, frame }, ...group.envelopes.slice(1)],
              })
            )
          ).toBe(true);
          expect(
            Result.isFailure(
              check({
                ...group,
                envelopes: [
                  { ...group.envelopes[0]!, recipient: '00'.repeat(32) },
                  ...group.envelopes.slice(1),
                ],
              })
            )
          ).toBe(true);
          expect(
            Result.isFailure(
              check({ ...group, envelopes: [...group.envelopes, group.envelopes[0]!] })
            )
          ).toBe(true);
          // A genuine historical outer signature remains valid after the current
          // slot advances. The helper cannot replace device/epoch authorization.
          yield* rotation.acknowledge(result!);
          f.requestRotation();
          expect((yield* rotation.publish())?.epoch).toBe(2);
          expect(f.view().inspectState().epoch.number).toBe(2);
          expect(Result.isSuccess(check(group))).toBe(true);
        })
      )
    );
  });
  it('refuses remote CAS until a complete staged group has exact readback and retries only persisted originals', async () => {
    const f = fixture();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation, journal } = yield* f.open();
          f.stageFailure(true);
          expect(Exit.isFailure(yield* Effect.exit(rotation.publish()))).toBe(true);
          const original = f.row()!;
          expect(f.records()).toHaveLength(5);
          expect((yield* journal.load(f.context.genesis)).record).toBeNull();
          f.stageFailure(false);
          f.stageRewrite(true);
          failureCode(yield* Effect.exit(rotation.resume()), 'stage-readback');
          expect(f.row()!.record).toEqual(original.record);
          expect(f.row()!.blob).toEqual(original.blob);
          expect(f.records()).toHaveLength(5);
          expect((yield* journal.load(f.context.genesis)).record).toBeNull();
          f.stageRewrite(false);
          const result = yield* rotation.resume();
          expect(result).toMatchObject({ outcome: 'Committed', epoch: 1 });
          expect(f.signed()).toBe(1);
          const key = ok(getCommittedEpochStagingKey(f.view(), 1));
          const stored = yield* f.staging.readGroup(key);
          expect(stored?.envelopes.map((row) => row.recipient).sort()).toEqual(
            [...f.view().inspectState().devices.keys()].sort()
          );
          expect(stored?.record).toEqual(new Uint8Array(original.record));
        })
      )
    );
  });
  it('keeps uncommitted ciphertext inert and installs real HPKE after permanent publisher destruction, including Recovery', async () => {
    for (const kind of [0, 2] as const) {
      const f = fixture(kind),
        pair = await recipientPair();
      let group: EpochStagedGroup;
      f.mode('unavailable');
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { rotation, installed } = yield* f.open();
            failureCode(yield* Effect.exit(rotation.publish()), 'unconfirmed');
            group = [...f.groups.values()][0]!;
            const receiver = yield* makeSqliteEpochReceiver({
              path: path.join(path.dirname(f.files.keys), 'receive.sqlite'),
              mode: 'create',
              genesis: f.context.genesis,
              signer: f.phone.signer,
              ledgerSigner: f.phone.ledgerSigner,
              pair,
              keyStore: {
                path: path.join(path.dirname(f.files.keys), 'recipient.sqlite'),
                mode: 'create',
                protector: f.native.protector,
              },
              ledger: f.lookup,
              remote: {
                status: () => Effect.die('staged installation has no mailbox dependency'),
                report: () => Effect.die('staged installation has no report dependency'),
              },
            });
            failureCode(yield* Effect.exit(receiver.receiveStagedGroup(group)), 'uncommitted');
            failureCode(yield* Effect.exit(receiver.installedEpochKeys.read(1)), 'missing-key');
            f.mode('ok');
            expect(yield* rotation.resume()).toMatchObject({ outcome: 'Committed', epoch: 1 });
            if (kind === 0) {
              const key = yield* installed.read(1);
              const frame = yield* prepareEpochEnvelope({
                context: {
                  ...f.context,
                  epoch: ok(Bytes.epochNumber(1)),
                  sender: f.phone.deviceId,
                },
                key,
                signer: f.phone.ledgerSigner,
                ledger: f.lookup,
              });
              disposeEpochKey(key);
              const substituted = {
                ...group,
                envelopes: group.envelopes.map((row) =>
                  row.recipient === Buffer.from(f.phone.deviceId.toBytes()).toString('hex')
                    ? { ...row, frame }
                    : row
                ),
              };
              failureCode(
                yield* Effect.exit(receiver.receiveStagedGroup(substituted)),
                'invalid-envelope'
              );
              failureCode(yield* Effect.exit(receiver.installedEpochKeys.read(1)), 'missing-key');
              // The original publisher then loses current sender eligibility.
              // Its genuinely committed publication still authorizes these originals.
              f.append(
                yield* signLedgerRecord(
                  ok(
                    prepareLedgerRecord(
                      f.view(),
                      ok(
                        encodeCbor([
                          f.view().head.toBytes(),
                          f.phone.deviceId.toBytes(),
                          [5, f.owner.deviceId.toBytes()],
                        ])
                      )
                    )
                  ),
                  f.phone.ledgerSigner
                )
              );
              expect(!!deviceByTransportKey(f.view().inspectState(), f.owner.raw)).toBe(false);
            }
          })
        )
      );
      // No surviving publisher candidate, installed key, journal, or signer is used.
      for (const file of [f.files.candidate, f.files.keys, f.files.journal]) rmSync(file);
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const receiver = yield* makeSqliteEpochReceiver({
              path: path.join(path.dirname(f.files.keys), 'receive.sqlite'),
              mode: 'open',
              genesis: f.context.genesis,
              signer: f.phone.signer,
              ledgerSigner: f.phone.ledgerSigner,
              pair,
              keyStore: {
                path: path.join(path.dirname(f.files.keys), 'recipient.sqlite'),
                mode: 'open',
                protector: f.native.protector,
              },
              ledger: f.lookup,
              remote: {
                status: () => Effect.die('unexpected mailbox'),
                report: () => Effect.die('unexpected report'),
              },
            });
            expect(yield* receiver.receiveStagedGroup(group!)).toMatchObject({
              outcome: 'Installed',
              epoch: 1,
            });
            const installed = yield* receiver.installedEpochKeys.read(1);
            expect(ok(commitEpochKey(f.context.genesis, 1, installed))).toEqual(
              f.view().inspectState().epoch.keyCommitment
            );
            disposeEpochKey(installed);
          })
        )
      );
    }
  });
  it('includes a genuine Guest personal device in the complete poststate group and opens its real HPKE frame', async () => {
    const f = fixture();
    const guestEncryption = ok(createEncryptionHandle(new Uint8Array(32).fill(47)));
    const pair = guestEncryption.encryption;
    const guest = testDevice(47, { encryptionPublicKey: guestEncryption.enc.toBytes() });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const membershipId = ok(Bytes.membershipId(new Uint8Array(16).fill(47)));
          const { request } = yield* prepareMemberJoin({
            genesis: f.context.genesis,
            requestId: ok(Bytes.requestId(new Uint8Array(16).fill(48))),
            userId: ok(Bytes.userId(new Uint8Array(32).fill(47))),
            expiresAt: null,
            signer: guest.ledgerSigner,
          });
          f.append(
            yield* signLedgerRecord(
              ok(
                prepareLedgerCommand(f.view(), f.owner.deviceId, {
                  _tag: 'AdmitMember',
                  membershipId,
                  request,
                })
              ),
              f.owner.ledgerSigner
            )
          );
          f.append(
            yield* signLedgerRecord(
              ok(
                prepareLedgerCommand(f.view(), f.owner.deviceId, {
                  _tag: 'SetRole',
                  membershipId,
                  role: 'guest',
                })
              ),
              f.owner.ledgerSigner
            )
          );
          const { rotation } = yield* f.open();
          const result = yield* rotation.publish();
          expect(result.outcome).toBe('Committed');
          const group = yield* f.staging.readGroup(ok(getCommittedEpochStagingKey(f.view(), 1)));
          expect(group!.envelopes.map((row) => row.recipient)).toContain(
            Buffer.from(guest.deviceId.toBytes()).toString('hex')
          );
          expect(group!.envelopes).toHaveLength(3);
          const receiver = yield* makeSqliteEpochReceiver({
            path: path.join(path.dirname(f.files.keys), 'guest-receive.sqlite'),
            mode: 'create',
            genesis: f.context.genesis,
            signer: guest.signer,
            ledgerSigner: guest.ledgerSigner,
            pair,
            keyStore: {
              path: path.join(path.dirname(f.files.keys), 'guest-keys.sqlite'),
              mode: 'create',
              protector: f.native.protector,
            },
            ledger: f.lookup,
            remote: {
              status: () => Effect.die('unexpected mailbox'),
              report: () => Effect.die('unexpected report'),
            },
          });
          expect(yield* receiver.receiveStagedGroup(group!)).toMatchObject({
            outcome: 'Installed',
          });
          const key = yield* receiver.installedEpochKeys.read(1);
          expect(ok(commitEpochKey(f.context.genesis, 1, key))).toEqual(
            f.view().inspectState().epoch.keyCommitment
          );
          disposeEpochKey(key);
        })
      )
    );
  });
  it('retains two real staged candidates, commits one, invalidates the loser, and cleans only its occupied epoch group', async () => {
    const winner = fixture(),
      loser = fixture();
    winner.mode('unavailable');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const first = yield* winner.open();
          let loserCasAttempts = 0;
          const loserRemote = LedgerLog.of({
            read: winner.remote.read,
            appendCas: () =>
              Effect.sync(() => {
                loserCasAttempts++;
              }).pipe(Effect.andThen(Effect.fail(new LedgerLogError()))),
          });
          const other = yield* loser.open('create', {
            lookup: winner.lookup,
            remote: loserRemote,
            staging: winner.staging,
          });
          failureCode(yield* Effect.exit(first.rotation.publish()), 'unconfirmed');
          failureCode(yield* Effect.exit(other.rotation.publish()), 'unconfirmed');
          expect(winner.groups.size).toBe(2);
          expect(Exit.isFailure(yield* Effect.exit(other.rotation.cleanupStaged()))).toBe(true);
          expect(winner.groups.size).toBe(2);
          winner.mode('ok');
          const committed = yield* first.rotation.resume();
          expect(committed?.outcome).toBe('Committed');
          const lost = yield* other.rotation.resume();
          expect(lost).toMatchObject({ outcome: 'Conflict', binding: null });
          expect(loser.row()!.blob).toHaveLength(0);
          failureCode(yield* Effect.exit(other.installed.read(1)), 'missing-key');
          expect(Exit.isFailure(yield* Effect.exit(first.rotation.cleanupStaged()))).toBe(true);
          expect(yield* other.rotation.cleanupStaged()).toBe(true);
          expect(winner.groups.size).toBe(1);
          expect([...winner.groups.values()][0]!.record).toEqual(committed!.record);
          expect(loser.signed()).toBe(1);
          expect(loserCasAttempts).toBe(1);
        })
      )
    );
  });
  it('removes one member and all its device kinds through the same durable candidate and real P09 after process reopen', async () => {
    const f = fixture(),
      target = ok(Bytes.membershipId(new Uint8Array(16).fill(90))),
      devices = [memberDevice(41), memberDevice(42), memberDevice(43)],
      originalHistory = f.records();
    let initial: string[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { request } = yield* prepareMemberJoin({
            genesis: f.context.genesis,
            requestId: ok(Bytes.requestId(new Uint8Array(16).fill(91))),
            userId: ok(Bytes.userId(new Uint8Array(32).fill(90))),
            expiresAt: null,
            signer: devices[0]!.ledgerSigner,
          });
          f.append(
            yield* signLedgerRecord(
              ok(
                prepareLedgerCommand(f.view(), f.owner.deviceId, {
                  _tag: 'AdmitMember',
                  membershipId: target,
                  request,
                })
              ),
              f.owner.ledgerSigner
            )
          );
          for (const [index, kind] of ['machine', 'recovery'].entries()) {
            const device = devices[index + 1]!,
              { command } = yield* prepareDeviceAdmission({
                genesis: f.context.genesis,
                membershipId: target,
                kind: kind as 'machine' | 'recovery',
                ...(kind === 'machine' ? { machineId: 'removed-member-machine' } : {}),
                signer: device.ledgerSigner,
              });
            f.append(
              yield* signLedgerRecord(
                ok(prepareLedgerCommand(f.view(), devices[0]!.deviceId, command)),
                devices[0]!.ledgerSigner
              )
            );
          }
          let independentlyObserved: LedgerView | undefined;
          const { rotation } = yield* f.open('create', {
            lookup: () => Effect.succeed(independentlyObserved ?? f.view()),
          });
          failureCode(
            yield* Effect.exit(rotation.publishRemoving(f.view().inspectState().owner)),
            'unauthorized'
          );
          failureCode(
            yield* Effect.exit(
              rotation.publishRemoving(ok(Bytes.membershipId(new Uint8Array(16).fill(99))))
            ),
            'unauthorized'
          );
          expect(f.signed()).toBe(0);
          f.mode('unavailable');
          failureCode(yield* Effect.exit(rotation.publishRemoving(target)), 'unconfirmed');
          const original = f.row()!,
            parsed = ok(decodeRecord(original.record));
          expect(parsed.body.type === 'ordinary' && parsed.body.operation).toMatchObject({
            type: 'removeMemberAndPublishEpoch',
            epoch: 1,
          });
          expect(
            f.view().inspectState().members.has(Buffer.from(target.toBytes()).toString('hex'))
          ).toBe(true);
          expect(f.view().inspectState().epoch.number).toBe(0);
          expect(f.signed()).toBe(1);
          failureCode(yield* Effect.exit(rotation.publish()), 'busy');
          failureCode(
            yield* Effect.exit(
              rotation.publishRemoving(ok(Bytes.membershipId(new Uint8Array(16).fill(99))))
            ),
            'busy'
          );
          expect(f.signed()).toBe(1);
          initial = f.records().map((record) => Buffer.from(record).toString('hex'));
          // Neither readback nor a subscription has observed this commit: only
          // the reopened process can confirm the retained original.
          independentlyObserved = f.view();
          f.mode('lost-readback');
          failureCode(yield* Effect.exit(rotation.publishRemoving(target)), 'LedgerLogError');
          expect(f.row()!.record).toEqual(original.record);
          expect(f.row()!.outcome).toBeNull();
          expect(f.view().inspectState().epoch.number).toBe(1);
          expect(
            f.view().inspectState().members.has(Buffer.from(target.toBytes()).toString('hex'))
          ).toBe(false);
          expect(f.signed()).toBe(1);
        })
      )
    );
    const original = f.row()!,
      config = path.join(path.dirname(f.files.candidate), 'remove-child.json');
    expect(initial).toHaveLength(originalHistory.length + 3);
    writeFileSync(
      config,
      JSON.stringify({
        genesis: Buffer.from(f.context.genesis.toBytes()).toString('hex'),
        publisher: Buffer.from(f.owner.publicKey.toBytes()).toString('hex'),
        publisherSeed: f.owner.seed,
        publisherEncryptionSeed: 100,
        files: f.files,
        initial,
        candidate: original.record.toString('hex'),
      }),
      { mode: 0o600 }
    );
    const child = await runNativeChild(
      process.execPath,
      ['--import', 'tsx', fileURLToPath(new URL('./rotation-reopen.mts', import.meta.url)), config],
      { cwd: fileURLToPath(new URL('../..', import.meta.url)) }
    );
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toMatchObject({
      outcome: 'Committed',
      epoch: 1,
      signed: 0,
      consumed: 1,
      removedMembershipId: Buffer.from(target.toBytes()).toString('hex'),
    });
    const retained = f.row()!;
    expect(retained.record).toEqual(original.record);
    expect(retained.blob).toEqual(original.blob);
    expect(retained.consumed).toBe(1);
    const records = (JSON.parse(readFileSync(f.files.history, 'utf8')) as string[]).map(
        (hex) => new Uint8Array(Buffer.from(hex, 'hex'))
      ),
      view = ok(
        verifyLedger({
          anchor: f.context.genesis,
          records,
          checkpoint: {
            head: hashRecordBytes(records[records.length - 1]!),
            length: records.length,
          },
        })
      );
    expect(records).toHaveLength(initial.length + 1);
    expect(view.inspectState().members.has(Buffer.from(target.toBytes()).toString('hex'))).toBe(
      false
    );
    for (const device of devices)
      expect(!!deviceByTransportKey(view.inspectState(), device.publicKey.toBytes())).toBe(false);
    expect(!!deviceByTransportKey(view.inspectState(), f.owner.publicKey.toBytes())).toBe(true);
    expect(!!deviceByTransportKey(view.inspectState(), f.phone.publicKey.toBytes())).toBe(true);
    expect(view.inspectState().epoch).toMatchObject({ number: 1, rotationRequired: false });
    const pair = await recipientPair();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ledger = () => Effect.succeed(view),
            file = (name: string) => path.join(path.dirname(f.files.candidate), `${name}.sqlite`),
            hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
          const host = yield* makeSqliteKeyMailbox({
              path: file('mailbox'),
              mode: 'create',
              genesis: f.context.genesis,
              ledger,
            }),
            ownerRemote = ok(host.bind(f.owner.deviceId)),
            phoneRemote = ok(host.bind(f.phone.deviceId));
          const distributor = yield* makeSqliteKeyDistribution({
            path: file('publisher-receive'),
            mode: 'create',
            genesis: f.context.genesis,
            signer: f.owner.signer,
            ledgerSigner: f.owner.ledgerSigner,
            pair,
            ledger,
            remote: ownerRemote,
            keyStore: { path: f.files.keys, mode: 'open', protector: f.native.protector },
            repairStore: { path: file('publisher-repair'), mode: 'create' },
            sendStore: { path: file('distribution'), mode: 'create' },
            outboxStore: { path: file('outbox'), mode: 'create' },
            currentPublication: () => Effect.succeed(new Uint8Array(original.record)),
          });
          expect(yield* distributor.reconcileCurrentEpoch()).toEqual({
            scheduled: 1,
            blocked: [],
            next: null,
          });
          expect(yield* distributor.resumePendingDeliveries()).toMatchObject({
            processed: 1,
            blocked: [],
          });
          yield* distributor.flushReports();
          expect(
            (yield* ownerRemote.status({
              genesis: hex(f.context.genesis.toBytes()),
              epoch: 1,
              recipient: hex(f.owner.deviceId.toBytes()),
            })).status
          ).toBe('InstallationReported');
          const receiver = yield* makeSqliteRecipientMailbox({
            path: file('phone-receive'),
            mode: 'create',
            genesis: f.context.genesis,
            signer: f.phone.signer,
            ledgerSigner: f.phone.ledgerSigner,
            pair,
            ledger,
            remote: phoneRemote,
            keyStore: { path: file('phone-keys'), mode: 'create', protector: f.native.protector },
            repairStore: { path: file('phone-repair'), mode: 'create' },
          });
          expect(yield* receiver.fetchAndInstall()).toEqual({ processed: 1, next: null });
          yield* receiver.flushReports();
          expect(
            (yield* phoneRemote.status({
              genesis: hex(f.context.genesis.toBytes()),
              epoch: 1,
              recipient: hex(f.phone.deviceId.toBytes()),
            })).status
          ).toBe('InstallationReported');
          const key = yield* receiver.installedEpochKeys.read(1);
          try {
            expect(ok(commitEpochKey(f.context.genesis, 1, key))).toEqual(
              view.inspectState().epoch.keyCommitment
            );
            const history = ok(recoverLedgerHistory(view, key));
            try {
              expect(ok(commitEpochKey(f.context.genesis, 0, history.get(0)!))).toEqual(
                ok(commitEpochKey(f.context.genesis, 0, f.secret))
              );
            } finally {
              for (const old of history.values()) disposeEpochKey(old);
            }
          } finally {
            disposeEpochKey(key);
          }
          const db = new Database(file('mailbox'));
          try {
            expect(
              db.prepare('SELECT DISTINCT recipient FROM mailbox_envelopes WHERE epoch=1').all()
            ).toEqual([{ recipient: hex(f.phone.deviceId.toBytes()) }]);
          } finally {
            db.close();
          }
        })
      )
    );
  });
  it('revokes a cloud machine and publishes the next epoch in one tag 16 record that a reopened process commits', async () => {
    const f = fixture(),
      cloud = memberDevice(61);
    const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
    let initial: string[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          f.append(
            yield* signLedgerRecord(
              ok(
                prepareLedgerCommand(f.view(), f.owner.deviceId, {
                  _tag: 'AdmitCloudMachine',
                  keyBundle: cloud.bundle,
                  possessionDigest: ok(Bytes.possessionDigest(new Uint8Array(32).fill(61))),
                  machineId: 'cloud-runner-1',
                  replaces: null,
                })
              ),
              f.owner.ledgerSigner
            )
          );
          expect(f.view().inspectState().cloudMachines.size).toBe(1);
          let independentlyObserved: LedgerView | undefined;
          const { rotation } = yield* f.open('create', {
            lookup: () => Effect.succeed(independentlyObserved ?? f.view()),
          });
          failureCode(
            yield* Effect.exit(rotation.publishRevokingCloudMachine(f.phone.deviceId)),
            'unauthorized'
          );
          expect(f.signed()).toBe(0);
          f.mode('unavailable');
          failureCode(
            yield* Effect.exit(rotation.publishRevokingCloudMachine(cloud.deviceId)),
            'unconfirmed'
          );
          const original = f.row()!,
            parsed = ok(decodeRecord(original.record));
          expect(parsed.body.type === 'ordinary' && parsed.body.operation).toMatchObject({
            type: 'revokeCloudMachineAndPublishEpoch',
            epoch: 1,
          });
          expect(f.view().inspectState().devices.size).toBe(2);
          expect(f.signed()).toBe(1);
          failureCode(yield* Effect.exit(rotation.publish()), 'busy');
          initial = f.records().map(hex);
          independentlyObserved = f.view();
          f.mode('lost-readback');
          failureCode(
            yield* Effect.exit(rotation.publishRevokingCloudMachine(cloud.deviceId)),
            'LedgerLogError'
          );
          expect(f.row()!.record).toEqual(original.record);
          expect(f.row()!.outcome).toBeNull();
          expect(f.view().inspectState().cloudMachines.size).toBe(0);
          expect(f.signed()).toBe(1);
        })
      )
    );
    const original = f.row()!,
      config = path.join(path.dirname(f.files.candidate), 'cloud-child.json');
    writeFileSync(
      config,
      JSON.stringify({
        genesis: hex(f.context.genesis.toBytes()),
        publisher: hex(f.owner.publicKey.toBytes()),
        publisherSeed: f.owner.seed,
        publisherEncryptionSeed: 100,
        files: f.files,
        initial,
        candidate: original.record.toString('hex'),
      }),
      { mode: 0o600 }
    );
    const child = await runNativeChild(
      process.execPath,
      ['--import', 'tsx', fileURLToPath(new URL('./rotation-reopen.mts', import.meta.url)), config],
      { cwd: fileURLToPath(new URL('../..', import.meta.url)) }
    );
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toMatchObject({
      outcome: 'Committed',
      epoch: 1,
      signed: 0,
      consumed: 1,
      revokedCloudDeviceId: hex(cloud.deviceId.toBytes()),
    });
    expect(f.row()!.record).toEqual(original.record);
    expect(f.row()!.consumed).toBe(1);
  });
  it('appends and acknowledges the due checkpoint at 129 before signing the publication', async () => {
    const f = fixture();
    while (f.view().length < 127) f.requestRotation();
    if (f.view().length === 128) f.append(f.signOrdinary([9, [1]]));
    else f.requestRotation();
    expect(f.view().length).toBe(129);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation, journal } = yield* f.open();
          const result = yield* rotation.publish();
          expect(result).toMatchObject({ outcome: 'Committed', epoch: 1, binding: 'current' });
          const records = f.records();
          expect(records).toHaveLength(131);
          const checkpoint = ok(decodeRecord(records[129]!)).body;
          expect(checkpoint.type === 'ordinary' && checkpoint.operation.type).toBe('checkpoint');
          expect(records[130]).toEqual(result.record);
          expect((yield* journal.load(f.context.genesis)).record).toEqual(result.record);
          expect(f.signed()).toBe(2);
        })
      )
    );
  });
  it('revokes another own device and rotates in one tag 12 record, keeping the publisher a recipient', async () => {
    const f = fixture(0, 3);
    const hexOf = (device: { deviceId: Bytes.DeviceId }) =>
      Buffer.from(device.deviceId.toBytes()).toString('hex');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation, installed } = yield* f.open();
          failureCode(
            yield* Effect.exit(rotation.publishRevokingDevice(f.owner.deviceId)),
            'unauthorized'
          );
          failureCode(
            yield* Effect.exit(
              rotation.publishRevokingDevice(ok(Bytes.deviceId(new Uint8Array(32).fill(7))))
            ),
            'unauthorized'
          );
          const before = [...f.view().inspectState().devices.keys()];
          expect(before).toContain(hexOf(f.phone));
          const result = yield* rotation.publishRevokingDevice(f.phone.deviceId);
          expect(result).toMatchObject({ outcome: 'Committed', epoch: 1, binding: 'current' });
          const body = ok(decodeRecord(result.record)).body;
          expect(body.type === 'ordinary' && body.operation.type).toBe(
            'revokeDeviceAndPublishEpoch'
          );
          const state = f.view().inspectState();
          expect(state.epoch.number).toBe(1);
          expect(state.devices.has(hexOf(f.phone) as never)).toBe(false);
          const group = (yield* f.staging.readGroup(ok(getCommittedEpochStagingKey(f.view(), 1))))!;
          const recipients = group.envelopes.map((row) => row.recipient);
          expect(recipients).toEqual([...state.devices.keys()].sort());
          expect(recipients).toContain(hexOf(f.owner));
          expect(recipients).not.toContain(hexOf(f.phone));
          expect(recipients).toHaveLength(before.length - 1);
          yield* installed.check(1);
          yield* rotation.acknowledge(result);
        })
      )
    );
  });
  it('pauses a remote deadline only while sealing and checking the group, never for candidate custody', async () => {
    const f = fixture();
    let paused = 0,
      runs = 0;
    const custodyWhilePaused: boolean[] = [];
    const port = LocalCryptoWork.of({
      run: (work) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            paused++;
            runs++;
          }),
          () => work,
          () => Effect.sync(() => void paused--)
        ),
    });
    const native = {
      ...f.native.protector,
      protect: async (body: Uint8Array) => {
        custodyWhilePaused.push(paused > 0);
        return f.native.protector.protect(body);
      },
    };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open('create', { native });
          const result = yield* rotation
            .publish()
            .pipe(Effect.provideService(LocalCryptoWork, port));
          expect(result.outcome).toBe('Committed');
        })
      )
    );
    expect(runs).toBeGreaterThan(0);
    expect(custodyWhilePaused.length).toBeGreaterThan(0);
    expect(custodyWhilePaused).not.toContain(true);
  });
  it('ends a candidate custody wait at its own bound and keeps the plaintext for the native call', async () => {
    const f = fixture();
    let enter: (body: Uint8Array) => void = () => {},
      releaseNative: () => void = () => {};
    const entered = new Promise<Uint8Array>((resolve) => (enter = resolve));
    const released = new Promise<void>((resolve) => (releaseNative = resolve));
    const native = {
      ...f.native.protector,
      protect: async (body: Uint8Array) => {
        enter(body);
        await released;
        return f.native.protector.protect(body);
      },
    };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open('create', { native });
          const publishing = yield* Effect.forkChild(Effect.exit(rotation.publish()));
          const body = yield* Effect.promise(() => entered);
          yield* TestClock.adjust(CANDIDATE_PROTECTION_WAIT_MS);
          const exit = yield* Fiber.join(publishing);
          expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain('native-failed');
          expect(body.some((byte) => byte !== 0)).toBe(true);
          releaseNative();
        })
      ).pipe(Effect.provide(TestClock.layer()))
    );
  });
  const blockedCustody = (f: ReturnType<typeof fixture>) => {
    let enter: (body: Uint8Array) => void = () => {},
      releaseNative: () => void = () => {};
    const entered = new Promise<Uint8Array>((resolve) => (enter = resolve));
    const released = new Promise<void>((resolve) => (releaseNative = resolve));
    const native = {
      ...f.native.protector,
      protect: async (body: Uint8Array) => {
        enter(body);
        await released;
        return f.native.protector.protect(body);
      },
    };
    return { native, entered, release: () => releaseNative() };
  };
  const within = <A, E>(work: Effect.Effect<A, E>, ms: number) =>
    Effect.gen(function* () {
      const raced = yield* Effect.forkChild(
        Effect.raceFirst(
          Effect.map(work, () => 'settled' as const),
          Effect.as(Effect.sleep(ms), 'still waiting' as const)
        )
      );
      yield* TestClock.adjust(ms);
      return yield* Fiber.join(raced);
    });
  it('releases the rotation round at a caller deadline while candidate custody is still pending', async () => {
    const f = fixture();
    const custody = blockedCustody(f);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open('create', { native: custody.native });
          const round = yield* Effect.forkChild(Effect.timeoutOption(rotation.publish(), 10_000));
          yield* Effect.promise(() => custody.entered);
          yield* TestClock.adjust(10_000);
          expect(yield* within(Fiber.join(round), 1_000)).toBe('settled');
          expect(yield* within(rotation.result(), 1_000)).toBe('settled');
          custody.release();
        })
      ).pipe(Effect.provide(TestClock.layer()))
    );
  });
  it('closing the publisher waits for a timed-out custody call to settle and wipe its plaintext', async () => {
    const f = fixture();
    const custody = blockedCustody(f);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const child = yield* Scope.make();
          yield* Effect.addFinalizer(() => Effect.sync(custody.release));
          const { rotation } = yield* f
            .open('create', { native: custody.native })
            .pipe(Effect.provideService(Scope.Scope, child));
          const round = yield* Effect.forkChild(Effect.exit(rotation.publish()));
          const body = yield* Effect.promise(() => custody.entered);
          yield* TestClock.adjust(CANDIDATE_PROTECTION_WAIT_MS);
          const exit = yield* Fiber.join(round);
          expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain('native-failed');
          const closing = yield* Effect.forkChild(Scope.close(child, Exit.void));
          expect(yield* within(Fiber.await(closing), 1_000)).toBe('still waiting');
          expect(body.some((byte) => byte !== 0)).toBe(true);
          custody.release();
          yield* Fiber.await(closing);
          expect(body.every((byte) => byte === 0)).toBe(true);
        })
      ).pipe(Effect.provide(TestClock.layer()))
    );
  });
  it.each([2, 35])('publishes and ACKs for %i devices', async (activeDevices) => {
    const f = fixture(0, activeDevices);
    expect(f.view().inspectState().devices.size).toBe(activeDevices);
    f.mode('lost-ack');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation, installed, journal } = yield* f.open();
          const result = yield* rotation.publish();
          expect(result).toMatchObject({ outcome: 'Committed', epoch: 1, binding: 'current' });
          const group = (yield* f.staging.readGroup(ok(getCommittedEpochStagingKey(f.view(), 1))))!;
          expect(group.envelopes.map((item) => item.recipient).sort()).toEqual(
            [...f.view().inspectState().devices.keys()].sort()
          );
          const first = f.row()!;
          expect(first.record).toEqual(Buffer.from(result.record));
          expect(first.outcome).toBe('Committed');
          expect(first.consumed).toBe(0);
          expect(f.signed()).toBe(1);
          const key = yield* installed.read(1);
          expect(ok(commitEpochKey(f.context.genesis, 1, key))).toEqual(
            f.view().inspectState().epoch.keyCommitment
          );
          disposeEpochKey(key);
          expect((yield* journal.load(f.context.genesis)).record).toEqual(result.record);
          const again = yield* rotation.publish();
          expect(again?.record).toEqual(result.record);
          expect(f.signed()).toBe(1);
          yield* rotation.acknowledge(result!);
          expect(f.row()!.consumed).toBe(1);
          expect((yield* journal.load(f.context.genesis)).record).toBeNull();
          f.mode('ok');
          failureCode(yield* Effect.exit(rotation.publish()), 'rotation-not-required');
          f.requestRotation();
          const next = yield* rotation.publish();
          expect(next).toMatchObject({ outcome: 'Committed', epoch: 2 });
          expect(f.signed()).toBe(2);
          expect(f.native.plains.every((buffer) => buffer.every((byte) => byte === 0))).toBe(true);
          const db = new Database(f.files.candidate);
          try {
            expect(db.prepare('SELECT count(*) AS n FROM epoch_rotation_candidates').get()).toEqual(
              { n: 2 }
            );
          } finally {
            db.close();
          }
        })
      )
    );
  });
  it.each(['transport', 'staging'] as const)(
    'replays a 35-device candidate after failed %s and process reopen without a usable signer',
    async (failure) => {
      const f = fixture(0, 35);
      const initialLength = f.records().length;
      expect(f.view().inspectState().devices.size).toBe(35);
      if (failure === 'transport') f.mode('unavailable');
      else f.stageFailure(true);
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { rotation } = yield* f.open();
            failureCode(
              yield* Effect.exit(rotation.publish()),
              failure === 'transport' ? 'unconfirmed' : 'unavailable'
            );
          })
        )
      );
      const before = f.row()!;
      expect(before.outcome).toBeNull();
      expect(f.signed()).toBe(1);
      expect(f.records()).toHaveLength(initialLength);
      const config = path.join(path.dirname(f.files.candidate), 'child.json');
      writeFileSync(
        config,
        JSON.stringify({
          genesis: Buffer.from(f.context.genesis.toBytes()).toString('hex'),
          publisher: Buffer.from(f.owner.publicKey.toBytes()).toString('hex'),
          publisherSeed: f.owner.seed,
          publisherEncryptionSeed: 100,
          files: f.files,
          initial: f.records().map((r) => Buffer.from(r).toString('hex')),
          candidate: before.record.toString('hex'),
        }),
        { mode: 0o600 }
      );
      const child = await runNativeChild(
        process.execPath,
        [
          '--import',
          'tsx',
          fileURLToPath(new URL('./rotation-reopen.mts', import.meta.url)),
          config,
        ],
        { cwd: fileURLToPath(new URL('../..', import.meta.url)) }
      );
      expect(child.status, child.stderr).toBe(0);
      const output = JSON.parse(child.stdout.trim());
      expect(output).toMatchObject({ outcome: 'Committed', epoch: 1, signed: 0, consumed: 1 });
      expect(output.record).toBe(before.record.toString('hex'));
      const after = f.row()!;
      expect(after.record).toEqual(before.record);
      expect(after.blob).toEqual(before.blob);
      expect(after.consumed).toBe(1);
      expect(JSON.parse(readFileSync(f.files.history, 'utf8'))).toHaveLength(initialLength + 1);
    }
  );
  it('candidate SQL IGNORE and rewrite roll back before submitting; original installation failure resumes safely', async () => {
    const f = fixture();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open();
          const db = new Database(f.files.candidate);
          try {
            db.exec(
              'CREATE TRIGGER ignore_candidate BEFORE INSERT ON epoch_rotation_candidates BEGIN SELECT RAISE(IGNORE);END'
            );
            failureCode(yield* Effect.exit(rotation.publish()), 'corrupt');
            expect(f.row()).toBeUndefined();
            expect(f.records()).toHaveLength(5);
            db.exec(
              'DROP TRIGGER ignore_candidate;CREATE TRIGGER rewrite_candidate AFTER INSERT ON epoch_rotation_candidates BEGIN UPDATE epoch_rotation_candidates SET epoch=99 WHERE id=NEW.id;END'
            );
            failureCode(yield* Effect.exit(rotation.publish()), 'corrupt');
            expect(f.row()).toBeUndefined();
            expect(f.records()).toHaveLength(5);
            db.exec('DROP TRIGGER rewrite_candidate');
            const keydb = new Database(f.files.keys);
            try {
              keydb.exec(
                'CREATE TRIGGER ignore_install BEFORE INSERT ON installed_epoch_keys WHEN NEW.epoch=1 BEGIN SELECT RAISE(IGNORE);END'
              );
              failureCode(yield* Effect.exit(rotation.publish()), 'missing-key');
              const original = f.row()!;
              expect(original.outcome).toBeNull();
              expect(f.records()).toHaveLength(6);
              const signed = f.signed();
              keydb.exec('DROP TRIGGER ignore_install');
              const done = yield* rotation.resume();
              expect(done?.record).toEqual(new Uint8Array(original.record));
              expect(f.signed()).toBe(signed);
            } finally {
              keydb.close();
            }
          } finally {
            db.close();
          }
        })
      )
    );
  });
  it('Conflict never installs the losing secret and permits a new candidate only after explicit ACK', async () => {
    const f = fixture();
    f.mode('unavailable');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation, installed } = yield* f.open();
          yield* Effect.exit(rotation.publish());
          const original = f.row()!;
          const view = f.view(),
            body = ok(
              encodeCbor([
                view.head.toBytes(),
                f.owner.deviceId.toBytes(),
                [5, f.phone.deviceId.toBytes()],
              ])
            );
          const competitor = yield* signLedgerRecord(
            ok(prepareLedgerRecord(view, body)),
            f.owner.ledgerSigner
          );
          f.append(competitor);
          const conflict = yield* rotation.resume();
          expect(conflict).toMatchObject({ outcome: 'Conflict', epoch: 1, binding: null });
          expect(conflict?.record).toEqual(new Uint8Array(original.record));
          failureCode(yield* Effect.exit(installed.read(1)), 'missing-key');
          expect(f.signed()).toBe(1);
          yield* rotation.acknowledge(conflict!);
          f.mode('ok');
          expect(yield* rotation.publish()).toMatchObject({ outcome: 'Committed', epoch: 1 });
          expect(f.signed()).toBe(2);
        })
      )
    );
  });
  it('a confirmed candidate may install historically and later epoch advancement does not invalidate its original ACK', async () => {
    const f = fixture();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation, installed } = yield* f.open();
          const first = yield* rotation.publish();
          const key1 = yield* installed.read(1),
            raw = new Uint8Array(32).fill(72),
            key2 = ok(Bytes.epochKey(raw));
          raw.fill(0);
          try {
            const commitment = ok(commitEpochKey(f.context.genesis, 2, key2)),
              packet = ok(
                sealHistoryPacket({
                  genesis: f.context.genesis,
                  epoch: 2,
                  currentKey: key2,
                  previousKey: key1,
                })
              ),
              view = f.view();
            const body = ok(
              encodeCbor([
                view.head.toBytes(),
                f.owner.deviceId.toBytes(),
                [7, 2, commitment.toBytes(), packet],
              ])
            );
            f.append(
              yield* signLedgerRecord(ok(prepareLedgerRecord(view, body)), f.owner.ledgerSigner)
            );
            const resumed = yield* rotation.resume();
            expect(resumed?.record).toEqual(first!.record);
            expect(f.view().inspectState().epoch.number).toBe(2);
            yield* rotation.acknowledge(first!);
            expect(f.row()!.consumed).toBe(1);
          } finally {
            disposeEpochKey(key1);
            disposeEpochKey(key2);
          }
        })
      )
    );
  });
  it.each(['missing', 'damaged'] as const)(
    'releases a verified installed publication after candidate %s without re-signing',
    async (damage) => {
      const f = fixture();
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { rotation, journal } = yield* f.open();
            const done = yield* rotation.publish();
            const db = new Database(f.files.candidate);
            try {
              if (damage === 'missing') db.exec('DELETE FROM epoch_rotation_candidates');
              else db.exec("UPDATE epoch_rotation_candidates SET blob=x'00'");
            } finally {
              db.close();
            }
            const recovered = yield* rotation.resume();
            expect(recovered).toEqual(done);
            yield* rotation.acknowledge(recovered!);
            expect((yield* journal.load(f.context.genesis)).record).toBeNull();
            expect(f.signed()).toBe(1);
            f.requestRotation();
            expect((yield* rotation.publish()).epoch).toBe(2);
            expect(f.signed()).toBe(2);
          })
        )
      );
    }
  );
  it('does not complete an unrelated removal intent from a missing candidate submission', async () => {
    const f = fixture();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open();
          const done = yield* rotation.publish();
          const db = new Database(f.files.candidate);
          try {
            db.exec('DELETE FROM epoch_rotation_candidates');
          } finally {
            db.close();
          }
          failureCode(
            yield* Effect.exit(rotation.publishRemoving(f.view().inspectState().owner)),
            'busy'
          );
          expect(yield* rotation.resume()).toEqual(done);
          expect(f.signed()).toBe(1);
        })
      )
    );
  });
  it('never appends an unconfirmed publication after its candidate disappears, and releases it after a genuine conflict', async () => {
    const f = fixture();
    f.mode('unavailable');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open();
          failureCode(yield* Effect.exit(rotation.publish()), 'unconfirmed');
          const db = new Database(f.files.candidate);
          try {
            db.exec('DELETE FROM epoch_rotation_candidates');
          } finally {
            db.close();
          }
          const length = f.records().length;
          f.mode('ok');
          failureCode(yield* Effect.exit(rotation.resume()), 'candidate-missing');
          expect(f.records()).toHaveLength(length);
          f.requestRotation();
          const conflict = yield* rotation.resume();
          expect(conflict?.outcome).toBe('Conflict');
          yield* rotation.acknowledge(conflict!);
          expect((yield* rotation.publish()).outcome).toBe('Committed');
          expect(f.signed()).toBe(2);
        })
      )
    );
  });
  it('ACK failure preserves original candidate after P09 consumption and is safely repeatable', async () => {
    const f = fixture();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation, journal } = yield* f.open();
          const done = yield* rotation.publish(),
            original = f.row()!;
          const db = new Database(f.files.candidate);
          try {
            db.exec(
              'CREATE TRIGGER ignore_ack BEFORE UPDATE OF consumed ON epoch_rotation_candidates BEGIN SELECT RAISE(IGNORE);END'
            );
            failureCode(yield* Effect.exit(rotation.acknowledge(done!)), 'corrupt');
            expect((yield* journal.load(f.context.genesis)).record).toBeNull();
            expect(f.row()!.consumed).toBe(0);
            expect(f.row()!.blob).toEqual(original.blob);
            db.exec('DROP TRIGGER ignore_ack');
            yield* rotation.acknowledge(done!);
            yield* rotation.acknowledge(done!);
            expect(f.row()!.consumed).toBe(1);
            expect(f.signed()).toBe(1);
          } finally {
            db.close();
          }
        })
      )
    );
  });
  it('two handles elect one immutable candidate; the losing first attempt never submits and retries only the winner', async () => {
    const f = fixture();
    f.mode('unavailable');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>(),
            release = yield* Deferred.make<void>();
          yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
          const delayed = {
            ...f.native.protector,
            protect: async (body: Uint8Array) => {
              Deferred.doneUnsafe(entered, Effect.void);
              await Effect.runPromise(Deferred.await(release));
              return f.native.protector.protect(body);
            },
          };
          const first = yield* f.open('create', { native: delayed }),
            other = yield* f.open('open');
          const publishing = yield* Effect.exit(first.rotation.publish()).pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          failureCode(yield* Effect.exit(other.rotation.publish()), 'unconfirmed');
          const winner = f.row()!;
          expect(f.signed()).toBe(2);
          yield* Deferred.succeed(release, undefined);
          failureCode(yield* Fiber.join(publishing), 'busy');
          expect(f.row()!.record).toEqual(winner.record);
          expect(f.row()!.blob).toEqual(winner.blob);
          expect(f.records()).toHaveLength(5);
          f.mode('ok');
          expect(yield* first.rotation.publish()).toMatchObject({ outcome: 'Committed', epoch: 1 });
          expect(f.row()!.record).toEqual(winner.record);
          expect(f.signed()).toBe(2);
          expect(f.records()).toHaveLength(6);
        })
      )
    );
  });
  it('first local confirmation may be historical without rolling back the genuine current epoch', async () => {
    const f = fixture();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open(),
            db = new Database(f.files.keys);
          try {
            db.exec(
              'CREATE TRIGGER hold_install BEFORE INSERT ON installed_epoch_keys WHEN NEW.epoch=1 BEGIN SELECT RAISE(IGNORE);END'
            );
            failureCode(yield* Effect.exit(rotation.publish()), 'missing-key');
            const original = f.row()!;
            const plain = yield* Effect.promise(() =>
                f.native.protector.unprotect(new Uint8Array(original.blob))
              ),
              key1 = ok(Bytes.epochKey(plain.subarray(-32)));
            plain.fill(0);
            const raw = new Uint8Array(32).fill(61),
              key2 = ok(Bytes.epochKey(raw));
            raw.fill(0);
            try {
              const commitment = ok(commitEpochKey(f.context.genesis, 2, key2)),
                packet = ok(
                  sealHistoryPacket({
                    genesis: f.context.genesis,
                    epoch: 2,
                    currentKey: key2,
                    previousKey: key1,
                  })
                ),
                view = f.view(),
                body = ok(
                  encodeCbor([
                    view.head.toBytes(),
                    f.owner.deviceId.toBytes(),
                    [7, 2, commitment.toBytes(), packet],
                  ])
                );
              f.append(
                yield* signLedgerRecord(ok(prepareLedgerRecord(view, body)), f.owner.ledgerSigner)
              );
              db.exec('DROP TRIGGER hold_install');
              const result = yield* rotation.resume();
              expect(result).toMatchObject({
                outcome: 'Committed',
                epoch: 1,
                binding: 'historical',
              });
              expect(f.view().inspectState().epoch.number).toBe(2);
              expect(result?.record).toEqual(new Uint8Array(original.record));
              yield* rotation.acknowledge(result!);
            } finally {
              disposeEpochKey(key1);
              disposeEpochKey(key2);
            }
          } finally {
            db.close();
          }
        })
      )
    );
  });
  it('terminal and ACK field rewrites roll back, preserving the exact candidate and safe retries', async () => {
    const f = fixture();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open(),
            db = new Database(f.files.candidate);
          try {
            db.exec(
              'CREATE TRIGGER change_terminal AFTER UPDATE OF outcome ON epoch_rotation_candidates BEGIN UPDATE epoch_rotation_candidates SET consumed=1 WHERE id=NEW.id;END'
            );
            failureCode(yield* Effect.exit(rotation.publish()), 'corrupt');
            const original = f.row()!;
            expect(original.outcome).toBeNull();
            expect(original.consumed).toBe(0);
            expect(f.records()).toHaveLength(6);
            db.exec('DROP TRIGGER change_terminal');
            const result = yield* rotation.resume();
            expect(result?.record).toEqual(new Uint8Array(original.record));
            db.exec(
              'CREATE TRIGGER change_ack AFTER UPDATE OF consumed ON epoch_rotation_candidates BEGIN UPDATE epoch_rotation_candidates SET parent_count=99 WHERE id=NEW.id;END'
            );
            failureCode(yield* Effect.exit(rotation.acknowledge(result!)), 'corrupt');
            expect(f.row()!.consumed).toBe(0);
            expect(f.row()!.record).toEqual(original.record);
            expect(f.row()!.blob).toEqual(original.blob);
            db.exec('DROP TRIGGER change_ack');
            yield* rotation.acknowledge(result!);
            expect(f.row()!.consumed).toBe(1);
            expect(f.signed()).toBe(1);
          } finally {
            db.close();
          }
        })
      )
    );
  });
  it('candidate native readback failure never reaches CAS and retains the first protected original for explicit retry', async () => {
    const f = fixture();
    let refuse = true;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const native = {
            ...f.native.protector,
            unprotect: async (blob: Uint8Array) => {
              if (refuse) throw Error('host temporarily unavailable');
              return f.native.protector.unprotect(blob);
            },
          };
          const { rotation, journal } = yield* f.open('create', { native });
          failureCode(yield* Effect.exit(rotation.publish()), 'native-failed');
          const original = f.row()!;
          expect(original.outcome).toBeNull();
          expect((yield* journal.load(f.context.genesis)).record).toBeNull();
          expect(f.records()).toHaveLength(5);
          refuse = false;
          expect(yield* rotation.publish()).toMatchObject({ outcome: 'Committed', epoch: 1 });
          expect(f.row()!.blob).toEqual(original.blob);
          expect(f.row()!.record).toEqual(original.record);
          expect(f.signed()).toBe(1);
          expect(f.native.plains.every((buffer) => buffer.every((byte) => byte === 0))).toBe(true);
        })
      )
    );
  });
  it('final outcome and ACK transactions reject ignored writes and metadata rewrites after the candidate update', async () => {
    for (const fault of ['ignore', 'metadata'] as const) {
      const f = fixture();
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { rotation, journal } = yield* f.open(),
              db = new Database(f.files.candidate);
            try {
              db.exec(
                fault === 'ignore'
                  ? 'CREATE TRIGGER terminal_fault BEFORE UPDATE OF outcome ON epoch_rotation_candidates BEGIN SELECT RAISE(IGNORE);END'
                  : `CREATE TRIGGER terminal_fault AFTER UPDATE OF outcome ON epoch_rotation_candidates BEGIN UPDATE epoch_rotation_meta SET genesis='${'00'.repeat(32)}' WHERE id=1;END`
              );
              failureCode(yield* Effect.exit(rotation.publish()), 'corrupt');
              const original = f.row()!;
              expect(original.outcome).toBeNull();
              expect(original.consumed).toBe(0);
              expect(db.prepare('SELECT genesis FROM epoch_rotation_meta').get()).toEqual({
                genesis: Buffer.from(f.context.genesis.toBytes()).toString('hex'),
              });
              expect(f.records()).toHaveLength(6);
              db.exec('DROP TRIGGER terminal_fault');
              const done = yield* rotation.resume();
              expect(done?.record).toEqual(new Uint8Array(original.record));
              db.exec(
                fault === 'ignore'
                  ? 'CREATE TRIGGER ack_fault BEFORE UPDATE OF consumed ON epoch_rotation_candidates BEGIN SELECT RAISE(IGNORE);END'
                  : `CREATE TRIGGER ack_fault AFTER UPDATE OF consumed ON epoch_rotation_candidates BEGIN UPDATE epoch_rotation_meta SET publisher='${'00'.repeat(32)}' WHERE id=1;END`
              );
              failureCode(yield* Effect.exit(rotation.acknowledge(done!)), 'corrupt');
              expect((yield* journal.load(f.context.genesis)).record).toBeNull();
              expect(f.row()!.consumed).toBe(0);
              expect(f.row()!.blob).toEqual(original.blob);
              expect(db.prepare('SELECT publisher FROM epoch_rotation_meta').get()).toEqual({
                publisher: Buffer.from(f.owner.deviceId.toBytes()).toString('hex'),
              });
              db.exec('DROP TRIGGER ack_fault');
              yield* rotation.acknowledge(done!);
              expect(f.row()!.consumed).toBe(1);
              expect(f.signed()).toBe(1);
            } finally {
              db.close();
            }
          })
        )
      );
    }
  });
  it('binds RotationCandidateBody and epoch_rotation_meta to deviceId(32) and rejects transportPubkey(32)', async () => {
    const f = fixture();
    const prefixLen = new TextEncoder().encode('lody-e2ee/local-epoch-candidate/v1\0').length;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open('create');
          f.stageFailure(true);
          expect(Result.isFailure(yield* Effect.result(rotation.publish()))).toBe(true);
          const original = f.row()!;
          const plain = yield* Effect.promise(() => f.native.protector.unprotect(original.blob));
          let misboundBlob: Uint8Array;
          try {
            expect(plain.subarray(prefixLen + 32, prefixLen + 64)).toEqual(
              f.owner.deviceId.toBytes()
            );
            expect(plain.subarray(prefixLen + 32, prefixLen + 64)).not.toEqual(
              f.owner.publicKey.toBytes()
            );
            plain.set(f.owner.publicKey.toBytes(), prefixLen + 32);
            misboundBlob = yield* Effect.promise(() => f.native.protector.protect(plain));
          } finally {
            plain.fill(0);
          }
          const db = new Database(f.files.candidate);
          try {
            expect(
              db.prepare('SELECT publisher FROM epoch_rotation_meta WHERE id=1').get()
            ).toEqual({ publisher: Buffer.from(f.owner.deviceId.toBytes()).toString('hex') });
            db.prepare('UPDATE epoch_rotation_candidates SET blob=?').run(misboundBlob);
          } finally {
            db.close();
          }
          f.stageFailure(false);
          failureCode(yield* Effect.exit(rotation.resume()), 'corrupt');
        })
      )
    );
    const db = new Database(f.files.candidate);
    try {
      db.prepare('UPDATE epoch_rotation_meta SET publisher=? WHERE id=1').run(
        Buffer.from(f.owner.publicKey.toBytes()).toString('hex')
      );
    } finally {
      db.close();
    }
    const reopened = await Effect.runPromise(Effect.scoped(Effect.exit(f.open('open'))));
    failureCode(reopened, 'incompatible');
  });
  it('rejects Recovery/machine and known rollback before random/signing or submission', async () => {
    for (const kind of [1, 2] as const) {
      const f = fixture(kind);
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { journal } = yield* f.open();
            const installed = yield* makeSqliteProtectedEpochKeys({
              path: path.join(path.dirname(f.files.keys), 'other.sqlite'),
              mode: 'create',
              genesis: f.context.genesis,
              recipient: f.phone.deviceId,
              ledger: f.lookup,
              protector: f.native.protector,
            });
            yield* installed.saveAndReload(0, f.secret);
            const rotation = yield* makeSqliteEpochRotation({
              path: path.join(path.dirname(f.files.candidate), 'other-candidate.sqlite'),
              mode: 'create',
              genesis: f.context.genesis,
              signer: f.phone.signer,
              ledgerSigner: f.phone.ledgerSigner,
              ledger: f.lookup,
              installed,
              protector: f.native.protector,
              staging: f.staging,
            }).pipe(
              Effect.provideService(SubmissionJournal, journal),
              Effect.provideService(LedgerLog, f.remote)
            );
            failureCode(yield* Effect.exit(rotation.publish()), 'unauthorized');
            expect(f.records()).toHaveLength(5);
          })
        )
      );
    }
    const f = fixture();
    let selected = f.view();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open('create', {
            lookup: () => Effect.sync(() => selected),
          });
          f.mode('unavailable');
          yield* Effect.exit(rotation.publish());
          const before = selected,
            body = ok(
              encodeCbor([
                before.head.toBytes(),
                f.owner.deviceId.toBytes(),
                [5, f.phone.deviceId.toBytes()],
              ])
            );
          f.append(
            yield* signLedgerRecord(ok(prepareLedgerRecord(before, body)), f.owner.ledgerSigner)
          );
          selected = f.view();
          const db = new Database(path.join(path.dirname(f.files.candidate), 'ledger-pin.sqlite'));
          try {
            db.exec(
              'CREATE TRIGGER ignore_pin BEFORE UPDATE ON ledger_pin BEGIN SELECT RAISE(IGNORE);END'
            );
            failureCode(yield* Effect.exit(rotation.resume()), 'corrupt');
            expect(db.prepare('SELECT count FROM ledger_pin').get()).toEqual({ count: 5 });
            selected = before;
            failureCode(yield* Effect.exit(rotation.resume()), 'rollback');
            db.exec('DROP TRIGGER ignore_pin');
            selected = f.view();
            expect(yield* rotation.resume()).toMatchObject({ outcome: 'Conflict' });
            expect(f.signed()).toBe(1);
          } finally {
            db.close();
          }
        })
      )
    );
  });
  it('Scope close waits for real native protection settlement, wipes plaintext and rejects late persistence', async () => {
    const f = fixture();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>(),
            release = yield* Deferred.make<void>(),
            closed = yield* Deferred.make<void>();
          let nativeBody: Uint8Array | undefined;
          const child = yield* Scope.make();
          yield* Effect.addFinalizer(() =>
            Deferred.succeed(release, undefined).pipe(Effect.andThen(Scope.close(child, Exit.void)))
          );
          const native = {
            ...f.native.protector,
            protect: async (body: Uint8Array) => {
              nativeBody = body;
              Deferred.doneUnsafe(entered, Effect.void);
              await Effect.runPromise(Deferred.await(release));
              return f.native.protector.protect(body);
            },
          };
          const { rotation } = yield* f
            .open('create', { native })
            .pipe(Effect.provideService(Scope.Scope, child));
          const publishing = yield* rotation.publish().pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          const closing = yield* Scope.close(child, Exit.void).pipe(
            Effect.andThen(Deferred.succeed(closed, undefined)),
            Effect.forkChild({ startImmediately: true })
          );
          // Register after both child fibers: even a failed pre-release assertion
          // releases the native gate before their owning finalizers await them.
          yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
          // Effect's immediate start runs admission close through its first awaited
          // native lease. No sleep or guessed number of microtask drains is used.
          expect(yield* Deferred.isDone(closed)).toBe(false);
          failureCode(yield* Effect.exit(rotation.publish()), 'closed');
          const interrupted = yield* Fiber.interrupt(publishing).pipe(
            Effect.forkChild({ startImmediately: true })
          );
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.await(interrupted);
          yield* Fiber.await(closing);
          yield* Deferred.await(closed);
          expect(nativeBody?.every((x) => x === 0)).toBe(true);
          expect(f.row()).toBeUndefined();
          expect(f.records()).toHaveLength(5);
          failureCode(yield* Effect.exit(rotation.publish()), 'closed');
        })
      )
    );
  });
  it('keeps native unprotect count O(1) across epochs and rejects forged or unverified candidates', async () => {
    const f = fixture(0, 5);
    let unprotectCalls = 0;
    const baseUnprotect = f.native.protector.unprotect.bind(f.native.protector);
    f.native.protector.unprotect = async (blob: Uint8Array) => {
      unprotectCalls++;
      return baseUnprotect(blob);
    };
    const counts: number[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation, installed } = yield* f.open('create');
          for (const expectedEpoch of [1, 2, 3]) {
            const before = unprotectCalls;
            const res = yield* rotation.publish();
            counts.push(unprotectCalls - before);
            expect(res).toMatchObject({ outcome: 'Committed', epoch: expectedEpoch });
            yield* rotation.acknowledge(res);
            if (expectedEpoch < 3) f.requestRotation();
          }
          const latestKey = yield* installed.read(3);
          const packet = ok(commitEpochKey(f.context.genesis, ok(Bytes.epochNumber(3)), latestKey));
          disposeEpochKey(latestKey);
          const group = [...f.groups.values()].find((g) => g.epoch === 3)!;
          expect(group.envelopes).toHaveLength(f.view().inspectState().devices.size);
          expect(group.commitment).toBe(Buffer.from(packet.toBytes()).toString('hex'));
        })
      )
    );
    expect(counts[1]).toBe(counts[2]);
    expect(counts[1]).toBeLessThanOrEqual(4);

    // Reject forged/unverified candidate records even when paired with restoreVerifiedState().
    f.requestRotation();
    const currentView = f.view();
    const exported = ok(exportVerifiedState(currentView));
    const restored = ok(
      restoreVerifiedState({
        bytes: exported.bytes,
        genesis: exported.genesis,
        head: exported.head,
        length: exported.length,
        stateDigest: exported.stateDigest,
      })
    );
    const nextEpoch = ok(Bytes.epochNumber(currentView.inspectState().epoch.number + 1));
    const nextKey = ok(Bytes.epochKey(new Uint8Array(32).fill(4)));
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { installed } = yield* f.open('open');
          const installedPrev = yield* installed.read(currentView.inspectState().epoch.number);
          const packet = ok(
            sealHistoryPacket({
              genesis: f.context.genesis,
              epoch: nextEpoch,
              currentKey: nextKey,
              previousKey: installedPrev,
            })
          );
          disposeEpochKey(installedPrev);
          const body = ok(
            encodeCbor([
              currentView.head.toBytes(),
              f.owner.deviceId.toBytes(),
              [
                7,
                nextEpoch,
                ok(commitEpochKey(f.context.genesis, nextEpoch, nextKey)).toBytes(),
                packet,
              ],
            ])
          );
          const valid = yield* signLedgerRecord(
            ok(prepareLedgerRecord(currentView, body)),
            f.owner.ledgerSigner
          );
          const forged = new Uint8Array(valid);
          forged[forged.length - 1]! ^= 0xff;
          failureCode(
            yield* Effect.exit(
              prepareEpochEnvelope({
                context: {
                  genesis: f.context.genesis,
                  epoch: nextEpoch,
                  sender: f.owner.deviceId,
                  recipient: f.phone.deviceId,
                },
                key: nextKey,
                signer: f.owner.ledgerSigner,
                ledger: () => Effect.succeed(restored),
                candidate: { before: restored, record: forged },
              })
            ),
            'bad-signature'
          );
        })
      )
    );
    disposeEpochKey(nextKey);
  });

  it('discards unsubmitted draft candidates on target switch, stale parent, or native unprotect failure while preserving submitted CAS reconciliation', async () => {
    const f = fixture();
    const alice = memberDevice(81),
      bob = memberDevice(82);
    const membershipA = ok(Bytes.membershipId(new Uint8Array(16).fill(81))),
      membershipB = ok(Bytes.membershipId(new Uint8Array(16).fill(82)));
    const add = (operation: CborValue) => f.append(f.signOrdinary(operation));
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          for (const [dev, mem, seed] of [
            [alice, membershipA, 81],
            [bob, membershipB, 82],
          ] as const) {
            add(
              admitMemberOperation(dev, {
                genesis: f.context.genesis.toBytes(),
                membershipId: mem.toBytes(),
                requestId: ok(Bytes.requestId(new Uint8Array(16).fill(seed))).toBytes(),
                userId: ok(Bytes.userId(new Uint8Array(32).fill(seed))).toBytes(),
                expiresAt: null,
              })
            );
          }
          let failNextUnprotect = false;
          const native = {
            ...f.native.protector,
            unprotect: async (blob: Uint8Array) => {
              if (failNextUnprotect) {
                failNextUnprotect = false;
                throw new Error('synthetic native unprotect failure');
              }
              return f.native.protector.unprotect(blob);
            },
          };
          const { rotation, journal } = yield* f.open('create', { native });

          f.stageFailure(true);
          expect(
            Result.isFailure(yield* Effect.result(rotation.publishRemoving(membershipA)))
          ).toBe(true);
          expect((yield* journal.load(f.context.genesis)).record).toBeNull();
          f.stageFailure(false);
          const removedB = yield* rotation.publishRemoving(membershipB);
          expect(removedB.outcome).toBe('Committed');
          yield* rotation.acknowledge(removedB);
          const afterB = f.view().inspectState();
          expect(afterB.members.has(Buffer.from(membershipA.toBytes()).toString('hex'))).toBe(true);
          expect(afterB.members.has(Buffer.from(membershipB.toBytes()).toString('hex'))).toBe(
            false
          );

          f.requestRotation();
          f.stageFailure(true);
          expect(
            Result.isFailure(yield* Effect.result(rotation.publishRemoving(membershipA)))
          ).toBe(true);
          expect((yield* journal.load(f.context.genesis)).record).toBeNull();
          f.stageFailure(false);
          const rotated = yield* rotation.publish();
          expect(rotated.outcome).toBe('Committed');
          yield* rotation.acknowledge(rotated);
          expect(
            f.view().inspectState().members.has(Buffer.from(membershipA.toBytes()).toString('hex'))
          ).toBe(true);

          f.requestRotation();
          f.stageFailure(true);
          expect(Result.isFailure(yield* Effect.result(rotation.publish()))).toBe(true);
          expect((yield* journal.load(f.context.genesis)).record).toBeNull();
          f.stageFailure(false);
          f.requestRotation();
          const healedStale = yield* rotation.publish();
          expect(healedStale.outcome).toBe('Committed');
          yield* rotation.acknowledge(healedStale);

          f.requestRotation();
          f.stageFailure(true);
          expect(Result.isFailure(yield* Effect.result(rotation.publish()))).toBe(true);
          f.stageFailure(false);
          failNextUnprotect = true;
          const healedCorrupt = yield* rotation.publish();
          expect(healedCorrupt.outcome).toBe('Committed');
          expect(failNextUnprotect).toBe(false);
          yield* rotation.acknowledge(healedCorrupt);

          f.requestRotation();
          f.mode('unavailable');
          expect(
            Result.isFailure(yield* Effect.result(rotation.publishRemoving(membershipA)))
          ).toBe(true);
          const submittedRecord = (yield* journal.load(f.context.genesis)).record;
          expect(submittedRecord).not.toBeNull();
          f.mode('ok');
          failureCode(yield* Effect.exit(rotation.publish()), 'busy');
          const resumed = yield* rotation.resume();
          expect(resumed?.outcome).toBe('Committed');
          expect(resumed?.record).toEqual(submittedRecord!);
          yield* rotation.acknowledge(resumed!);
          expect(
            f.view().inspectState().members.has(Buffer.from(membershipA.toBytes()).toString('hex'))
          ).toBe(false);
        })
      )
    );
  });

  const rotationAboveLimit = async (
    extraDevices: number,
    received?: (input: {
      readonly f: ReturnType<typeof fixture>;
      readonly group: EpochStagedGroup;
      readonly view: () => LedgerView;
    }) => Promise<void>
  ) => {
    const f = fixture(0, 1);
    const saved = ok(exportVerifiedState(f.view()));
    const retained = ok(
      decodeRetainedStateV7(saved.bytes, {
        genesis: saved.genesis.toBytes(),
        position: saved.length - 1,
        head: saved.head.toBytes(),
      })
    );
    const owner = retained.tables.memberships.find((m) => m.role === 'owner')!.membershipId;
    const sha = (bytes: Uint8Array) => new Uint8Array(createHash('sha256').update(bytes).digest());
    const tagged = (length: number, tag: number, i: number) => {
      const bytes = new Uint8Array(length).fill(tag);
      new DataView(bytes.buffer).setUint32(1, i);
      return bytes;
    };
    const baseEnc = deriveXWingPublicKey(new Uint8Array(32).fill(91))!;
    const extra: DeviceEntry[] = [];
    for (let i = 0; i < extraDevices; i++) {
      const transport = new Uint8Array(
        createPublicKey(
          createPrivateKey({
            key: Buffer.concat([
              Buffer.from('302e020100300506032b657004220420', 'hex'),
              tagged(32, 0xee, i),
            ]),
            format: 'der',
            type: 'pkcs8',
          })
        )
          .export({ format: 'der', type: 'spki' })
          .subarray(-32)
      );
      const encryption = new Uint8Array(baseEnc);
      encryption[0] = i & 0xff;
      encryption[1] = (i >> 8) & 0x07;
      encryption[2] = (i >> 11) & 0xff;
      const control = new Uint8Array([
        ...tagged(1952, 0xa1, i),
        ...p384.getPublicKey(tagged(48, 0x12, i), false),
      ]);
      const signing = p384.getPublicKey(tagged(48, 0x13, i), false);
      extra.push({
        deviceId: deviceIdOf({
          controlPublicKey: control,
          signingPublicKey: signing,
          encryptionPublicKey: encryption,
          transportPublicKey: transport,
        } as DeviceKeyBundle),
        membershipId: owner,
        kind: 'personal',
        active: true,
        mlDsaKeyDigest: sha(control.subarray(0, 1952)),
        controlP384KeyDigest: sha(control.subarray(1952)),
        signingP384KeyDigest: sha(signing),
        encryptionKeyDigest: sha(encryption),
        transportKeyDigest: sha(transport),
        signingPublicKey: signing,
        controlPublicKey: control,
        encryptionPublicKey: encryption,
        transportPublicKey: transport,
      });
    }
    const targetLength = retained.tables.devices.length + extraDevices + 10;
    const largeBytes = ok(
      encodeRetainedStateV7({
        ...retained,
        tables: {
          ...retained.tables,
          position: targetLength - 1,
          devices: [...retained.tables.devices, ...extra],
        },
        hashesOffset: targetLength - 1,
        hashes: [saved.head.toBytes()],
        epochPublications: [],
      })
    );

    let currentView = ok(
      restoreVerifiedState({
        genesis: saved.genesis,
        head: saved.head,
        length: targetLength,
        bytes: largeBytes,
      })
    );
    const expectedRecipients = currentView.inspectState().devices.size;
    expect(expectedRecipients).toBeGreaterThan(extraDevices);

    const staged: EpochStagedGroup[] = [];
    let failStage = true;
    const staging: EpochStagingPort = {
      stageGroup: (group) =>
        Effect.suspend(() => {
          if (failStage) return Effect.fail(new Error('stage-unavailable'));
          staged.push(ok(ownEpochStagedGroup(group)));
          return Effect.void;
        }),
      readGroup: (key) =>
        Effect.sync(() => staged.find((group) => group.recordHash === key.recordHash) ?? null),
      deleteGroup: () => Effect.void,
    };
    const appended: Uint8Array[] = [];
    const remote = LedgerLog.of({
      read: () =>
        Effect.sync(() => ({
          records: [...f.records(), ...appended],
          checkpoint: { head: currentView.head, length: currentView.length },
        })),
      readFrom: (_anchor, base) =>
        Effect.sync(() => ({
          records: base.length === targetLength ? [...appended] : [],
          checkpoint: { head: currentView.head, length: currentView.length },
        })),
      appendCas: (_anchor, expected, record) =>
        Effect.suspend(() => {
          if (!currentView.head.equals(expected.head) || currentView.length !== expected.length)
            return Effect.fail(new LedgerLogError());
          currentView = ok(
            extendLedger(currentView, [record], {
              head: hashRecordBytes(record),
              length: currentView.length + 1,
            })
          );
          appended.push(new Uint8Array(record));
          return Effect.void;
        }),
    });

    const started = performance.now();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open('create', {
            lookup: () => Effect.sync(() => currentView),
            remote,
            staging,
          });
          expect(Result.isFailure(yield* Effect.result(rotation.publish()))).toBe(true);
        })
      )
    );

    const persisted = f.row();
    expect(persisted).not.toBeNull();
    if (extraDevices >= 1600)
      expect(persisted!.envelopes.byteLength).toBeGreaterThan(2 * 1024 * 1024);

    const prepared = performance.now();
    failStage = false;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rotation } = yield* f.open('open', {
            lookup: () => Effect.sync(() => currentView),
            remote,
            staging,
          });
          const resumed = yield* rotation.resume();
          expect(resumed?.outcome).toBe('Committed');
          expect(resumed?.epoch).toBe(1);
          expect(staged).toHaveLength(1);
          expect(staged[0]!.envelopes).toHaveLength(expectedRecipients);
          yield* rotation.acknowledge(resumed!);
        })
      )
    );
    if (received) await received({ f, group: staged[0]!, view: () => currentView });
    return {
      recipients: expectedRecipients,
      prepareMs: prepared - started,
      resumeMs: performance.now() - prepared,
    };
  };
  it('persists, reopens, and resumes an X-Wing rotation candidate above the old 2 MiB limit', async () => {
    await rotationAboveLimit(1600);
  }, 30_000);
  it('verifies a large staged group off the event loop when a device receives it', async () => {
    await rotationAboveLimit(800, async ({ f, group, view }) => {
      forgetVerifiedEnvelopeSignatures();
      const pair = await recipientPair();
      let longest = 0,
        last = performance.now(),
        watching = true;
      const watch = () => {
        const now = performance.now();
        longest = Math.max(longest, now - last);
        last = now;
        if (watching) setImmediate(watch);
      };
      setImmediate(watch);
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const receiver = yield* makeSqliteEpochReceiver({
                path: path.join(path.dirname(f.files.keys), 'large-receive.sqlite'),
                mode: 'create',
                genesis: f.context.genesis,
                signer: f.phone.signer,
                ledgerSigner: f.phone.ledgerSigner,
                pair,
                ledger: () => Effect.sync(view),
                keyStore: {
                  path: path.join(path.dirname(f.files.keys), 'large-recipient.sqlite'),
                  mode: 'create',
                  protector: f.native.protector,
                },
                remote: {
                  status: (slot) =>
                    Effect.succeed({ ...slot, revision: 0, status: 'EnvelopeStored' as const }),
                  report: () => Effect.void,
                },
              });
              expect(yield* receiver.receiveStagedGroup(group)).toMatchObject({
                outcome: 'Installed',
                epoch: 1,
              });
            })
          )
        );
      } finally {
        watching = false;
      }
      longest = Math.max(longest, performance.now() - last);
      expect(longest).toBeLessThan(1_000);
    });
  }, 30_000);
  it.runIf(process.env.LODY_E2EE_ROTATION_PERF === '1')(
    'benchmark (LODY_E2EE_ROTATION_PERF=1): a 4,096-recipient rotation stays within one 30 s round',
    async () => {
      const result = await rotationAboveLimit(4094);
      console.info('[rotation-perf]', result);
      expect(result.recipients).toBe(4096);
      expect(result.prepareMs + result.resumeMs).toBeLessThan(30_000);
    },
    120_000
  );
});
