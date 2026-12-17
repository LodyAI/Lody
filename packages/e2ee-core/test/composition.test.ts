import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { deriveDeviceKeySet } from '../src/internal/crypto/device-keys';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Context, Effect, Layer, Result } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  E2eeWorkflows,
  E2eeWorkspace,
  InstalledEpochKeys,
  KeyDistributor,
  KeyReceiver,
  WorkspacePlatform,
  WorkspaceKeyRoundFailure,
  runWorkspaceKeyRound,
} from '@lody/e2ee-core';
import {
  BackendError,
  CandidateProtector,
  DeviceIdentity,
  EpochPublicationSource,
  EpochStagingStore,
  KeyProtector,
  KeyMailbox,
  LedgerLog,
  LedgerLogError,
  LedgerSync,
  LedgerViewSource,
  WorkspaceScope,
} from '@lody/e2ee-core/services';
import {
  makeSqliteKeyMailbox,
  referenceKeyMailbox,
  sqliteLocalStores,
} from '@lody/e2ee-core/adapters/node-sqlite';
import { envelopeFixture, recipientPair } from './keys/fixture';
import type { TestDevice } from './ledger-devices';
import { synthetic } from './keys/protection-fixture';

const okMailbox = (
  host: Effect.Success<ReturnType<typeof makeSqliteKeyMailbox>>,
  device: TestDevice['deviceId']
) => Result.getOrThrow(host.bind(device));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const unavailable = (service: string) => () =>
  Effect.fail(new BackendError({ service, reason: 'unavailable' }));

describe('E2eeWorkflows composition', () => {
  it('distributes the current key from one device to another through the real Layers', async () => {
    const f = envelopeFixture(),
      dir = mkdtempSync(path.join(tmpdir(), 'e2ee-composition-')),
      phonePair = await recipientPair(),
      native = synthetic();
    dirs.push(dir);
    const device = (name: string, dev: TestDevice, encryptionKeyPair: CryptoKeyPair) => {
      const { signer, ledgerSigner } = dev;
      const directory = path.join(dir, name);
      mkdirSync(directory);
      return (host: Effect.Success<ReturnType<typeof makeSqliteKeyMailbox>>) =>
        E2eeWorkflows.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              sqliteLocalStores({ directory, mode: 'create-or-open' }),
              referenceKeyMailbox(host, dev.deviceId),
              Layer.succeed(LedgerViewSource, LedgerViewSource.of({ current: f.ledger })),
              Layer.succeed(
                LedgerLog,
                LedgerLog.of({
                  read: () => Effect.fail(new LedgerLogError()),
                  appendCas: () => Effect.fail(new LedgerLogError()),
                })
              ),
              Layer.succeed(
                EpochStagingStore,
                EpochStagingStore.of({
                  stageGroup: unavailable('EpochStagingStore'),
                  readGroup: unavailable('EpochStagingStore'),
                  deleteGroup: unavailable('EpochStagingStore'),
                })
              ),
              Layer.succeed(
                EpochPublicationSource,
                EpochPublicationSource.of({ current: () => Effect.succeed(f.genesisRecord) })
              ),
              KeyProtector.layerFromPromises(native.protector),
              CandidateProtector.layerFromPromises(native.protector)
            )
          ),
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(WorkspaceScope, { genesis: f.context.genesis }),
              Layer.succeed(DeviceIdentity, { signer, ledgerSigner, encryptionKeyPair })
            )
          )
        );
    };
    const owner = device('owner', f.owner, {} as CryptoKeyPair),
      phone = device('phone', f.phone, phonePair);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* makeSqliteKeyMailbox({
            path: path.join(dir, 'mailbox.sqlite'),
            mode: 'create',
            genesis: f.context.genesis,
            ledger: f.ledger,
          });
          // Owner: hold the genesis key, schedule and deliver an envelope to the phone.
          yield* Effect.gen(function* () {
            yield* (yield* InstalledEpochKeys).saveAndReload(0, f.secret);
            const distributor = yield* KeyDistributor;
            expect(yield* distributor.reconcileCurrentEpoch()).toEqual({
              scheduled: 1,
              blocked: [],
              next: null,
            });
            expect(yield* distributor.resumePendingDeliveries()).toMatchObject({
              processed: 1,
              blocked: [],
            });
            const delivered = yield* distributor.results();
            expect(delivered.items.map((item) => item.outcome)).toEqual(['Observed']);
          }).pipe(Effect.provide(owner(host)));
          // Phone: fetch, install and report the key.
          yield* Effect.gen(function* () {
            const receiver = yield* KeyReceiver;
            expect(yield* receiver.fetchAndInstall()).toEqual({ processed: 1, next: null });
            expect(yield* receiver.flushReports()).toMatchObject({ blocked: [] });
            const key = yield* (yield* InstalledEpochKeys).read(0);
            expect(key).toBeDefined();
          }).pipe(Effect.provide(phone(host)));
          const status = yield* Effect.fromResult(host.bind(f.owner.deviceId)).pipe(
            Effect.flatMap((bound) =>
              bound.status({
                genesis: Buffer.from(f.context.genesis.toBytes()).toString('hex'),
                epoch: 0,
                recipient: Buffer.from(f.phone.deviceId.toBytes()).toString('hex'),
              })
            )
          );
          expect(status.status).toBe('InstallationReported');
        })
      )
    );
  });

  it.each(['healthy', 'fetch', 'staged'] as const)('independent key rounds (%s)', async (mode) => {
    const receiveFails = mode !== 'healthy';
    const f = envelopeFixture(),
      dir = mkdtempSync(path.join(tmpdir(), 'e2ee-workspace-')),
      phonePair = await recipientPair(),
      native = synthetic();
    dirs.push(dir);
    let faultActive = mode === 'fetch';
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* makeSqliteKeyMailbox({
            path: path.join(dir, 'mailbox.sqlite'),
            mode: 'create',
            genesis: f.context.genesis,
            ledger: f.ledger,
          });
          const platform = (name: string, dev: TestDevice, encryptionKeyPair: CryptoKeyPair) => {
            const { signer, ledgerSigner } = dev;
            const directory = path.join(dir, name);
            mkdirSync(directory);
            const state = () =>
              Effect.sync(() => ({ view: f.view(), offset: 'opaque', bootstrap: false }));
            return WorkspacePlatform.layer({
              acquire: () =>
                Effect.succeed({
                  ports: Layer.mergeAll(
                    sqliteLocalStores({ directory, mode: 'create-or-open' }),
                    name === 'owner' && mode === 'fetch'
                      ? Layer.effect(
                          KeyMailbox,
                          Effect.map(KeyMailbox, (mailbox) => ({
                            ...mailbox,
                            fetch: (epoch, cursor, limit) =>
                              faultActive
                                ? Effect.fail(
                                    new BackendError({
                                      service: 'KeyMailbox',
                                      reason: 'unavailable',
                                    })
                                  )
                                : mailbox.fetch(epoch, cursor, limit),
                          }))
                        ).pipe(Layer.provide(referenceKeyMailbox(host, dev.deviceId)))
                      : referenceKeyMailbox(host, dev.deviceId),
                    Layer.succeed(LedgerSync, LedgerSync.of({ current: state, refresh: state })),
                    Layer.succeed(
                      LedgerLog,
                      LedgerLog.of({
                        read: () => Effect.fail(new LedgerLogError()),
                        appendCas: () => Effect.fail(new LedgerLogError()),
                      })
                    ),
                    Layer.succeed(
                      EpochStagingStore,
                      EpochStagingStore.of({
                        stageGroup: unavailable('EpochStagingStore'),
                        readGroup: () => Effect.succeed(null),
                        deleteGroup: unavailable('EpochStagingStore'),
                      })
                    ),
                    Layer.succeed(
                      EpochPublicationSource,
                      EpochPublicationSource.of({
                        current: () => Effect.succeed(f.genesisRecord),
                      })
                    ),
                    KeyProtector.layerFromPromises(native.protector),
                    CandidateProtector.layerFromPromises(native.protector)
                  ).pipe(
                    Layer.provideMerge(
                      Layer.mergeAll(
                        Layer.succeed(WorkspaceScope, { genesis: f.context.genesis }),
                        Layer.succeed(DeviceIdentity, { signer, ledgerSigner, encryptionKeyPair })
                      )
                    )
                  ),
                  stop: () => Effect.void,
                  documentState: () => Effect.die('no documents in this test'),
                }),
              prepareRecovery: () => Effect.die('no recovery in this test'),
            });
          };
          // Owner: hold the genesis key; one key round delivers the phone's envelope.
          yield* Effect.gen(function* () {
            const owner = yield* E2eeWorkspace.open();
            expect(yield* owner.rotationStatus()).toMatchObject({ epoch: 0, mayRotate: true });
            yield* Context.get(owner.services, InstalledEpochKeys).saveAndReload(0, f.secret);
            const cursor = '00'.repeat(32) + ':' + '00'.repeat(32);
            const attempt = yield* Effect.result(
              mode === 'staged'
                ? runWorkspaceKeyRound(
                    100,
                    { received: cursor },
                    Effect.fail(new Error('synthetic staging refusal'))
                  ).pipe(Effect.provide(owner.services))
                : owner.keyRound(100, { received: cursor })
            );
            // Observable delivery must happen even when this owner's receive page fails.
            expect(
              (yield* okMailbox(host, f.phone.deviceId).fetch(0, null, 100)).items
            ).toHaveLength(1);
            if (receiveFails) {
              expect(attempt).toMatchObject({
                _tag: 'Failure',
                failure: {
                  _tag: 'WorkspaceKeyRoundFailure',
                  receive: { _tag: 'Failure' },
                  distribution: { _tag: 'Success' },
                  cursors: {
                    received: '00'.repeat(32) + ':' + '00'.repeat(32),
                    reconciliation: null,
                    delivered: null,
                  },
                },
              });
              if (
                !Result.isFailure(attempt) ||
                !(attempt.failure instanceof WorkspaceKeyRoundFailure)
              )
                throw new Error('expected partial round');
              const original = (yield* okMailbox(host, f.phone.deviceId).fetch(0, null, 100))
                .items[0]!.frame;
              faultActive = false;
              const retried = yield* owner.keyRound(100, attempt.failure.cursors);
              expect(retried.reconciliation.scheduled).toBe(0);
              expect(
                (yield* okMailbox(host, f.phone.deviceId).fetch(0, null, 100)).items[0]!.frame
              ).toEqual(original);
            } else {
              const round = Result.getOrThrow(attempt);
              expect(round.reconciliation).toMatchObject({ scheduled: 1, blocked: [] });
              expect(round.deliveryResults.items.map((item) => item.outcome)).toEqual(['Observed']);
            }
            yield* owner.close();
          }).pipe(Effect.provide(platform('owner', f.owner, {} as CryptoKeyPair)));
          // Phone: one key round fetches, installs and reports the key.
          yield* Effect.gen(function* () {
            const phone = yield* E2eeWorkspace.open();
            const round = yield* phone.keyRound();
            expect(round.received).toBe(1);
            expect(round.results.map((item) => item.outcome)).toEqual(['Reported']);
            yield* phone.close();
            expect(yield* Effect.flip(phone.rotationStatus())).toMatchObject({
              reason: 'closed',
            });
          }).pipe(Effect.provide(platform('phone', f.phone, phonePair)));
        })
      )
    );
  });

  it('node custody closes temporary X-Wing handles on verification failure and forgetDevice', async () => {
    const { makeNodeE2eeCustody } = await import('@lody/e2ee-core/adapters/node-custody');
    const { openEncryptionHandleCountForTests } =
      await import('../src/internal/foundation/encryption-handle');
    const f = envelopeFixture();
    const dir = mkdtempSync(path.join(tmpdir(), 'e2ee-node-custody-'));
    dirs.push(dir);
    const wrapper = {
      protection: 'os-keystore' as const,
      wrap: async (plain: string) => new Uint8Array(Buffer.from(plain, 'utf8')),
      unwrap: async (blob: Uint8Array) => ({
        result: Buffer.from(blob).toString('utf8'),
        shouldReEncrypt: false,
      }),
    };
    const subtle = globalThis.crypto.subtle;
    const originalImportKey = subtle.importKey.bind(subtle);
    let failVerify = false;
    subtle.importKey = (async (...args: Parameters<SubtleCrypto['importKey']>) => {
      if (failVerify) throw new Error('simulated subtle.importKey failure');
      return await originalImportKey(...args);
    }) as SubtleCrypto['importKey'];
    const beforeAll = openEncryptionHandleCountForTests();
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const custody = yield* makeNodeE2eeCustody({ directory: dir, wrapper });
            const created = yield* custody.createDevice(f.context.genesis, 'personal');
            yield* custody.prepareDeviceCredential(f.context.genesis, created.deviceId);
            const afterCreate = openEncryptionHandleCountForTests();
            expect(afterCreate).toBe(beforeAll + 1);

            expect(
              yield* custody.forgetDevice(f.context.genesis, f.phone.publicKey, 'personal')
            ).toBe(false);
            expect(openEncryptionHandleCountForTests()).toBe(afterCreate);

            failVerify = true;
            try {
              const failed = yield* Effect.result(
                custody.openDevice(f.context.genesis, 'personal')
              );
              expect(Result.isFailure(failed)).toBe(true);
              expect(openEncryptionHandleCountForTests()).toBe(afterCreate);
            } finally {
              failVerify = false;
            }

            expect(
              yield* custody.forgetDevice(f.context.genesis, created.publicKey, 'personal')
            ).toBe(true);
            // The credential, named by the forgotten device's deviceId, goes with it.
            expect(
              Result.isFailure(
                yield* Effect.result(custody.deviceCredential(f.context.genesis, created.deviceId))
              )
            ).toBe(true);
            expect(openEncryptionHandleCountForTests()).toBe(afterCreate);
          })
        )
      );
    } finally {
      subtle.importKey = originalImportKey;
    }
    expect(openEncryptionHandleCountForTests()).toBe(beforeAll);
  });
  it('node custody close revokes signing through a ledger signer borrowed before close', async () => {
    const { makeNodeE2eeCustody } = await import('@lody/e2ee-core/adapters/node-custody');
    const f = envelopeFixture();
    const dir = mkdtempSync(path.join(tmpdir(), 'e2ee-node-custody-close-'));
    dirs.push(dir);
    const wrapper = {
      protection: 'os-keystore' as const,
      wrap: async (plain: string) => new Uint8Array(Buffer.from(plain, 'utf8')),
      unwrap: async (blob: Uint8Array) => ({
        result: Buffer.from(blob).toString('utf8'),
        shouldReEncrypt: false,
      }),
    };
    const domain = new TextEncoder().encode('lody-e2ee/test/v1\0');
    const message = new TextEncoder().encode('device object');
    const { borrowed, pending } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const custody = yield* makeNodeE2eeCustody({ directory: dir, wrapper });
          const created = yield* custody.createDevice(f.context.genesis, 'personal');
          expect((yield* created.ledgerSigner.signDevice(domain, message)).length).toBe(96);
          // Built while open, run only after close (as a retry would).
          const pending = [
            created.ledgerSigner.signDevice(domain, message),
            created.ledgerSigner.signControl(domain, message),
          ];
          return { borrowed: created.ledgerSigner, pending };
        })
      )
    );
    const closed = (effect: Effect.Effect<unknown, { readonly code: string }>) =>
      Effect.runPromise(Effect.map(Effect.flip(effect), (error) => error.code));
    for (const effect of pending) expect(await closed(effect)).toBe('closed');
    expect(await closed(borrowed.signDevice(domain, message))).toBe('closed');
    expect(await closed(borrowed.signControl(domain, message))).toBe('closed');
  });
  it('node custody stores the 112-byte v2 device body bound to its recomputed deviceId', async () => {
    const { makeNodeE2eeCustody } = await import('@lody/e2ee-core/adapters/node-custody');
    const f = envelopeFixture();
    const dir = mkdtempSync(path.join(tmpdir(), 'e2ee-node-custody-v2-'));
    dirs.push(dir);
    const wrapper = {
      protection: 'os-keystore' as const,
      wrap: async (plain: string) => new Uint8Array(Buffer.from(plain, 'utf8')),
      unwrap: async (blob: Uint8Array) => ({
        result: Buffer.from(blob).toString('utf8'),
        shouldReEncrypt: false,
      }),
    };
    const genesis = f.context.genesis;
    const file = path.join(
      dir,
      `${Buffer.from(genesis.toBytes()).toString('hex')}.personal.device`
    );
    const domain = Buffer.from('lody-e2ee/desktop-custody/v1\0');
    const kek = () => Buffer.from(readFileSync(path.join(dir, 'kek.safe-storage'), 'utf8'), 'hex');
    const open = (blob: Buffer) => {
      const size = blob.readUInt16BE(domain.length);
      const at = domain.length + 2 + size;
      const header = blob.subarray(0, at + 24);
      return {
        aad: blob.subarray(domain.length + 2, at),
        body: xchacha20poly1305(kek(), blob.subarray(at, at + 24), header).decrypt(
          blob.subarray(at + 24)
        ),
      };
    };
    const reseal = (aad: Uint8Array, body: Uint8Array) => {
      const nonce = new Uint8Array(24).fill(7);
      const header = Buffer.concat([
        domain,
        Buffer.from([aad.length >> 8, aad.length & 255]),
        aad,
        nonce,
      ]);
      writeFileSync(
        file,
        Buffer.concat([header, xchacha20poly1305(kek(), nonce, header).encrypt(body)])
      );
    };
    const run = <A, E>(
      work: (custody: Effect.Success<ReturnType<typeof makeNodeE2eeCustody>>) => Effect.Effect<A, E>
    ) =>
      Effect.runPromise(
        Effect.scoped(Effect.flatMap(makeNodeE2eeCustody({ directory: dir, wrapper }), work))
      );

    const created = await run((custody) => custody.createDevice(genesis, 'personal'));
    const original = readFileSync(file);
    const { aad, body } = open(original);
    expect(body.length).toBe(112);
    const set = Result.getOrThrow(
      deriveDeviceKeySet({
        transportSeed: body.subarray(16, 48),
        encryptionSeed: body.subarray(48, 80),
        signatureSeed: body.subarray(80),
      })
    );
    expect(created.deviceId).toEqual(set.deviceId);
    expect(created.keyBundle.transportPublicKey).toEqual(created.publicKey.toBytes());
    expect(Buffer.from(aad)).toEqual(
      Buffer.concat([
        Buffer.from('lody-e2ee/local-device/v2\0'),
        genesis.toBytes(),
        set.deviceId,
        created.enc.toBytes(),
        Buffer.from([0]),
      ])
    );
    const reopened = await run((custody) => custody.openDevice(genesis, 'personal'));
    expect(reopened.deviceId).toEqual(set.deviceId);
    const seed = await run((custody) =>
      custody.withTransportSeed(genesis, created.publicKey, async (value) => Buffer.from(value))
    );
    expect(seed).toEqual(Buffer.from(body.subarray(16, 48)));

    // A signature seed that does not reproduce the bound deviceId is corrupt, never adopted.
    const swapped = new Uint8Array(body);
    swapped[111]! ^= 1;
    reseal(aad, swapped);
    expect(
      await run((custody) => Effect.flip(custody.openDevice(genesis, 'personal')))
    ).toMatchObject({ code: 'corrupt' });
    // The former 80-byte v1 layout is current-only history: no import or conversion.
    const v1Aad = Buffer.concat([
      Buffer.from('lody-e2ee/local-device/v1\0'),
      genesis.toBytes(),
      created.publicKey.toBytes(),
      created.enc.toBytes(),
      Buffer.from([0]),
    ]);
    reseal(v1Aad, body.subarray(0, 80));
    expect(
      await run((custody) => Effect.flip(custody.openDevice(genesis, 'personal')))
    ).toMatchObject({ code: 'corrupt' });
    writeFileSync(file, original);
    expect((await run((custody) => custody.openDevice(genesis, 'personal'))).deviceId).toEqual(
      set.deviceId
    );
    const reuse = await run((custody) =>
      Effect.gen(function* () {
        const first = yield* custody.openDevice(genesis, 'personal');
        const again = yield* custody.openDevice(genesis, 'personal');
        reseal(aad, swapped);
        const changed = yield* Effect.flip(custody.openDevice(genesis, 'personal'));
        writeFileSync(file, original);
        const restored = yield* custody.openDevice(genesis, 'personal');
        return { same: first === again, changed, restored: restored.deviceId };
      })
    );
    expect(reuse.same).toBe(true);
    expect(reuse.changed).toMatchObject({ code: 'corrupt' });
    expect(reuse.restored).toEqual(set.deviceId);
  });
});
