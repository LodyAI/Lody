import type {
  RecoveryVaultLocalStore as LocalStore,
  RecoveryVaultStore as VaultStore,
} from '@lody/e2ee-core/services';
import { describe, expect, it } from 'vitest';
import { Deferred, Effect, Exit, Fiber, Result } from 'effect';
import { TestClock } from 'effect/testing';
import { LocalCryptoWork } from '@lody/e2ee-core/services';
import { boundedBy } from '../src/deadline';
import { Bytes, deviceIdHex } from '@lody/e2ee-core/protocol';
import { envelopeFixture } from '../../e2ee-core/test/keys/fixture';
import { deriveXWingPublicKey } from '@lody/e2ee-core/internal';
import { assertPersonalAdmission, verifyPersonalHistory } from '../src/admission';
import { captureOpen, captureSeal } from '../src/runtime-input';
import { type PersonalPairingOffer } from '../src/pairing';

const hex = (a: Uint8Array) => Buffer.from(a).toString('hex');
describe('portable personal host admission boundary', () => {
  it('never substitutes login or a foreign device for exact personal admission', () => {
    const f = envelopeFixture();
    const offer: PersonalPairingOffer = {
      version: 1,
      workspaceId: 'workspace-A',
      genesisHash: hex(f.context.genesis.toBytes()),
      genesisRecordHex: hex(f.genesisRecord),
      endorser: hex(f.owner.raw),
      membershipId: '0a'.repeat(16),
      pairingSessionId: '11'.repeat(16),
    };
    const view = f.view();
    const binding = {
      accountId: 'A',
      workspaceId: offer.workspaceId,
      genesis: f.context.genesis,
      device: f.phone.publicKey,
      deviceId: f.phone.deviceId,
      installationId: 'aa'.repeat(32),
    };
    const request = {
      ...offer,
      deviceId: hex(f.phone.deviceId.toBytes()),
      signingPublicKey: hex(f.phone.raw),
    };
    expect(Result.isSuccess(assertPersonalAdmission(binding, request, view))).toBe(true);
    for (const wrong of [
      { ...request, membershipId: 'bb'.repeat(16) },
      { ...request, signingPublicKey: hex(f.owner.raw) },
      { ...request, deviceId: hex(f.owner.deviceId.toBytes()) },
    ])
      expect(Result.isFailure(assertPersonalAdmission(binding, wrong, view))).toBe(true);
    expect(
      Result.isFailure(
        assertPersonalAdmission({ ...binding, workspaceId: 'foreign' }, request, view)
      )
    ).toBe(true);
    expect(
      Result.isFailure(
        assertPersonalAdmission(
          { ...binding, deviceId: f.owner.deviceId },
          { ...request, deviceId: hex(f.owner.deviceId.toBytes()) },
          view
        )
      )
    ).toBe(true);
  });
  it('replays every full-history signature from its independent genesis and rejects incomplete/malformed pages', async () => {
    const f = envelopeFixture();
    const offer = {
      workspaceId: 'workspace-A',
      genesisHash: hex(f.context.genesis.toBytes()),
      genesisRecordHex: hex(f.genesisRecord),
    };
    const page = {
      workspaceId: offer.workspaceId,
      genesisHash: offer.genesisHash,
      checkpoint: { length: f.records().length, headHash: hex(f.view().head.toBytes()) },
      startIndex: 0,
      recordsHex: f.records().map(hex),
      position: 'opaque/final',
      nextCursor: null,
    };
    expect(
      (await Effect.runPromise(verifyPersonalHistory(offer, [page]))).head.equals(f.view().head)
    ).toBe(true);
    for (const invalid of [
      [],
      [{ ...page, startIndex: 1 }],
      [{ ...page, nextCursor: 'more' }],
      [{ ...page, recordsHex: [hex(f.genesisRecord), '00'] }],
      [{ ...page, checkpoint: null }],
    ]) {
      expect(
        Result.isFailure(
          await Effect.runPromise(Effect.result(verifyPersonalHistory(offer, invalid)))
        )
      ).toBe(true);
    }
  });
});

it.each(['partial', 'adopt-failure', 'blocked-peer'] as const)(
  'recovers current keys without duplicate admission across %s',
  async (failure) => {
    const { Layer } = await import('effect');
    const { Bytes, RecoveryVaults, makeWorkspaceRecovery, memoryRecoveryEpochKeys } =
      await import('@lody/e2ee-core');
    const { RecoveryVaultStore, RecoveryVaultLocalStore } =
      await import('@lody/e2ee-core/services');
    const {
      verifyLedger,
      hashRecordBytes,
      prepareEpochEnvelope,
      commitEpochKey,
      sealHistoryPacket,
      prepareLedgerRecord,
      signLedgerRecord,
      generateRecoveryPackage,
      wipeRecoveryPackage,
    } = await import('@lody/e2ee-core/protocol');
    const { disposeEpochKey } = await import('../../e2ee-core/src/internal/foundation/epoch-key');
    const { encodeCbor } = await import('../../e2ee-core/src/internal/foundation/cbor');
    const { restoreVaultWorkspaces, recoveryRestoreIncomplete } =
      await import('../src/recovery-restore');
    const ok = Result.getOrThrow;
    const f = envelopeFixture();
    const records: Uint8Array[] = f.records();
    const view = () =>
      ok(
        verifyLedger({
          anchor: f.context.genesis,
          records,
          checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length },
        })
      );
    const journal = new Map<string, Uint8Array>();
    const local: LocalStore['Service'] = {
      read: (key) => Effect.sync(() => journal.get(key)?.slice() ?? null),
      compareAndSwap: (key, expected, next) =>
        Effect.sync(() => {
          if (hex(journal.get(key) ?? new Uint8Array()) !== hex(expected ?? new Uint8Array()))
            return 'Conflict' as const;
          journal.set(key, next.slice());
          return 'Committed' as const;
        }),
      list: (prefix) =>
        Effect.sync(() =>
          [...journal]
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => ({ key, value }))
        ),
    };
    type Ciphertext = NonNullable<Effect.Success<ReturnType<VaultStore['Service']['readEntry']>>>;
    const entries = new Map<string, Ciphertext>();
    let index: Ciphertext | null = null;
    const store: VaultStore['Service'] = {
      putImmutable: (_vault, entry) =>
        Effect.sync(() => {
          entries.set(entry.entryId, entry);
        }),
      readEntry: (_vault, key) => Effect.sync(() => entries.get(key) ?? null),
      readIndex: () => Effect.sync(() => index),
      compareAndSwapIndex: (_vault, _expected, next) =>
        Effect.sync(() => {
          index = next;
          return 'Committed' as const;
        }),
      deleteUnreferenced: () => Effect.void,
    };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { vault, recoveryFile } = yield* (yield* RecoveryVaults).create({
            locator: 'retry-test',
          });
          recoveryFile.fill(0);
          const entered = Deferred.makeUnsafe<void>();
          const release = Deferred.makeUnsafe<void>();
          const adopted = Deferred.makeUnsafe<void>();
          let blockedStarts = 0;
          let startsAtAdoption = 0;
          if (failure === 'blocked-peer') {
            // Two old membership entries for one unavailable workspace must
            // share one sequential lane, while another workspace installs keys.
            for (const membershipId of ['44', '55']) {
              const bundle = yield* generateRecoveryPackage({
                genesis: '11'.repeat(32),
                membershipId: membershipId.repeat(16),
                generation: 0,
                trust: {
                  source: 'synthetic',
                  genesisRecord: records[0]!,
                  head: hex(view().head.toBytes()),
                  length: view().length,
                },
              });
              const reference = yield* vault.upload(bundle);
              wipeRecoveryPackage(bundle);
              yield* vault.reserve(reference);
            }
          }
          const installed = memoryRecoveryEpochKeys();
          const next = ok(Bytes.epochKey(new Uint8Array(32).fill(0x72)));
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              installed.dispose();
              disposeEpochKey(next);
              disposeEpochKey(f.secret);
            })
          );
          const envelopes = new Map<
            number,
            { sender: typeof f.owner.deviceId; frame: Uint8Array }
          >();
          const fetchEnvelope: import('@lody/e2ee-core').WorkspaceRecoveryInput['fetchCurrentEnvelope'] =
            (recipient, epoch, _identity, credential) =>
              Effect.gen(function* () {
                credential.fill(0);
                if (!envelopes.has(epoch) && epoch === 0)
                  envelopes.set(epoch, {
                    sender: f.owner.deviceId,
                    frame: yield* prepareEpochEnvelope({
                      context: { ...f.context, recipient },
                      key: f.secret,
                      signer: f.owner.ledgerSigner,
                      ledger: () => Effect.sync(view),
                    }),
                  });
                return envelopes.get(epoch) ?? { pending: true as const };
              });
          const submit = (record: Uint8Array) =>
            Effect.sync(() => {
              records.push(record);
              view();
              return { outcome: 'Committed' as const, record };
            });
          const setup = yield* makeWorkspaceRecovery({
            vault,
            local,
            genesis: f.context.genesis,
            membershipId: ok(Bytes.membershipId(new Uint8Array(16).fill(10))),
            personalSigner: f.owner.ledgerSigner,
            ledger: () => Effect.sync(view),
            installed,
            trust: {
              source: 'synthetic',
              genesisRecord: records[0]!,
              head: hex(view().head.toBytes()),
              length: view().length,
            },
            fetchCurrentEnvelope: fetchEnvelope,
            submitOriginal: submit,
          });
          yield* setup.setup();
          const recoveryKey = deviceIdHex(
            [...view().inspectState().devices.values()].find(
              (device) => device.kind === 'recovery'
            )!.deviceId
          );
          const body = ok(
            encodeCbor([
              view().head.toBytes(),
              f.owner.deviceId.toBytes(),
              [
                7,
                1,
                ok(commitEpochKey(f.context.genesis, 1, next)).toBytes(),
                ok(
                  sealHistoryPacket({
                    genesis: f.context.genesis,
                    epoch: 1,
                    currentKey: next,
                    previousKey: f.secret,
                  })
                ),
              ],
            ])
          );
          records.push(
            yield* signLedgerRecord(ok(prepareLedgerRecord(view(), body)), f.owner.ledgerSigner)
          );
          const latest = {
            sender: f.owner.deviceId,
            frame: yield* prepareEpochEnvelope({
              context: {
                ...f.context,
                epoch: ok(Bytes.epochNumber(1)),
                recipient: ok(Bytes.deviceId(Buffer.from(recoveryKey, 'hex'))),
              },
              key: next,
              signer: f.owner.ledgerSigner,
              ledger: () => Effect.sync(view),
            }),
          };
          if (failure !== 'partial') envelopes.set(1, latest);
          let hasIdentity = false,
            failAdoption = failure === 'adopt-failure';
          const personal = {
            ...f.ed(23).signer,
            encryptionPublicKey: ok(
              Bytes.encryptionPublicKey(deriveXWingPublicKey(new Uint8Array(32).fill(23))!)
            ),
            ledgerSigner: f.ed(23).ledgerSigner,
          };
          const target: import('../src/recovery-restore').RecoveryRestoreTarget = {
            id: 'workspace',
            name: 'Workspace',
            genesisHash: hex(f.context.genesis.toBytes()),
            hasIdentity: () => hasIdentity,
            connect: () =>
              Effect.gen(function* () {
                startsAtAdoption = blockedStarts;
                yield* Deferred.succeed(adopted, undefined);
                const keys = memoryRecoveryEpochKeys();
                yield* Effect.addFinalizer(() => Effect.sync(() => keys.dispose()));
                return {
                  personal,
                  personalSigner: personal.ledgerSigner,
                  ledger: () => Effect.sync(view),
                  installed: keys,
                  fetchCurrentEnvelope: fetchEnvelope,
                  submitOriginalAsRecovery: (record, _identity, credential) => {
                    credential.fill(0);
                    return submit(record);
                  },
                  acquirePersonal: () => Effect.die('not used'),
                  recovered: keys.entries,
                  adopt: (recovered) =>
                    Effect.gen(function* () {
                      hasIdentity = true;
                      if (failAdoption) {
                        failAdoption = false;
                        return yield* Effect.fail(new Error('install interrupted'));
                      }
                      for (const [epoch, key] of recovered)
                        yield* installed.saveAndReload(epoch, key);
                    }),
                };
              }),
          };
          if (failure === 'blocked-peer') {
            const blocked: typeof target = {
              id: 'unavailable',
              name: 'Unavailable',
              genesisHash: '11'.repeat(32),
              hasIdentity: () => false,
              connect: () =>
                Effect.gen(function* () {
                  blockedStarts++;
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(release);
                  return yield* Effect.fail(new Error('workspace unavailable'));
                }),
            };
            const completed = yield* Deferred.make<void>();
            let completedBeforeRelease = false;
            const restoring = yield* Effect.forkChild(
              restoreVaultWorkspaces({
                vault,
                local,
                targets: [blocked, target],
                onResult: (row) =>
                  Effect.gen(function* () {
                    if (row.workspaceId === target.id && row.outcome === 'Committed') {
                      completedBeforeRelease = blockedStarts === 1;
                      yield* Deferred.succeed(completed, undefined);
                      // A disappeared observer cannot undo this installed identity.
                      return yield* Effect.die('synthetic observer detached');
                    }
                  }),
              })
            );
            yield* Deferred.await(entered);
            const observing = yield* Effect.forkChild(
              Effect.exit(Deferred.await(adopted).pipe(Effect.timeout('10 seconds')))
            );
            yield* TestClock.adjust(10_000);
            const observed = yield* Fiber.join(observing);
            if (Exit.isSuccess(observed)) yield* Deferred.await(completed);
            yield* Deferred.succeed(release, undefined);
            const results = yield* Fiber.join(restoring);
            expect(
              Exit.isSuccess(observed),
              'another workspace must begin restoring while its peer is held'
            ).toBe(true);
            expect(
              startsAtAdoption,
              'two references to one workspace must not restore concurrently'
            ).toBe(1);
            expect(
              completedBeforeRelease,
              'a verified workspace result is reported before the held peer settles'
            ).toBe(true);
            expect(results.map(({ workspaceId, outcome }) => ({ workspaceId, outcome }))).toEqual([
              { workspaceId: 'unavailable', outcome: 'Failed' },
              { workspaceId: 'unavailable', outcome: 'Failed' },
              { workspaceId: 'workspace', outcome: 'Committed' },
            ]);
            expect(yield* recoveryRestoreIncomplete(local, 'workspace')).toBe(false);

            return;
          }
          const run = () => restoreVaultWorkspaces({ vault, local, targets: [target] });
          const progress = () =>
            new TextDecoder().decode(journal.get('restore-progress/workspace'));
          const first = yield* run();
          expect(first[0]).toMatchObject(
            failure === 'partial'
              ? { outcome: 'Committed', partialEpochKey: true }
              : { outcome: 'Failed' }
          );
          expect(progress()).toBe(failure === 'partial' ? 'partial' : 'open');
          expect(yield* recoveryRestoreIncomplete(local, 'workspace')).toBe(true);
          const admittedLength = records.length;
          envelopes.set(1, latest);
          const finished = (yield* run())[0];
          expect(finished).toMatchObject({ outcome: 'Committed' });
          expect(finished?.partialEpochKey).toBeUndefined();
          expect(records.length).toBe(admittedLength);
          expect(progress()).toBe('done');
          expect(yield* recoveryRestoreIncomplete(local, 'workspace')).toBe(false);
          yield* Effect.acquireUseRelease(
            installed.read(1),
            (key) =>
              Effect.sync(() =>
                expect(
                  ok(commitEpochKey(f.context.genesis, 1, key)).equals(
                    view().inspectState().epoch.keyCommitment
                  )
                ).toBe(true)
              ),
            (key) => Effect.sync(() => disposeEpochKey(key))
          );
          expect(yield* run()).toEqual([]);
        })
      ).pipe(
        Effect.provide(TestClock.layer({ warningDelay: '1 hour' })),
        Effect.provide(
          RecoveryVaults.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(RecoveryVaultStore, store),
                Layer.succeed(RecoveryVaultLocalStore, local)
              )
            )
          )
        )
      )
    );
  }
);

describe('vault replacement resilience under per-workspace access loss', () => {
  it('skips revoked/removed workspaces in replaceAccountVault and abandonVaultReplacement while keeping transient 503 pending', async () => {
    const { replaceAccountVault, abandonVaultReplacement } =
      await import('../src/vault-replacement');
    const { PersonalAccessLoss } = await import('../src/errors');

    // (a) replaceAccountVault skips revoked workspace A and completes replacement for B
    let bSetup = 0,
      bRevoke = 0,
      finished = 0;
    const replaced = await Effect.runPromise(
      replaceAccountVault({
        workspaces: [
          {
            name: 'A',
            setup: () => Effect.fail(new PersonalAccessLoss({ code: 'e2ee_device_revoked' })),
            revokeOtherRecoveryDevices: () =>
              Effect.die('revoked workspace A must not be retried in revoke phase'),
          },
          {
            name: 'B',
            setup: () =>
              Effect.sync(() => {
                bSetup++;
                return { outcome: 'Committed', status: { recoverable: true } };
              }),
            revokeOtherRecoveryDevices: () =>
              Effect.sync(() => {
                bRevoke++;
                return { outcome: 'Committed' };
              }),
          },
        ],
        finish: () =>
          Effect.sync(() => {
            finished++;
          }),
      })
    );
    expect(replaced).toEqual({ outcome: 'Committed' });
    expect({ bSetup, bRevoke, finished }).toEqual({ bSetup: 1, bRevoke: 1, finished: 1 });

    // (b) abandonVaultReplacement skips revoked/unauthorized workspace A and exits replacing
    let bAbandoned = 0,
      abandoned = 0;
    const abandonedResult = await Effect.runPromise(
      abandonVaultReplacement({
        workspaces: [
          {
            name: 'A',
            revokeOwnRecoveryDevice: () => Effect.fail(new Error('e2ee_device_revoked')),
          },
          {
            name: 'B',
            revokeOwnRecoveryDevice: () =>
              Effect.sync(() => {
                bAbandoned++;
                return { outcome: 'Committed' };
              }),
          },
        ],
        abandon: () =>
          Effect.sync(() => {
            abandoned++;
          }),
      })
    );
    expect(abandonedResult).toEqual({ outcome: 'Committed' });
    expect({ bAbandoned, abandoned }).toEqual({ bAbandoned: 1, abandoned: 1 });

    // (c) transient 503 fails without skipping or finishing/abandoning; Pending stays Pending
    let finishCalledOn503 = 0,
      abandonCalledOn503 = 0;
    const replaceFailed = await Effect.runPromise(
      Effect.result(
        replaceAccountVault({
          workspaces: [
            {
              name: 'A',
              setup: () => Effect.fail(new Error('503 Service Unavailable')),
              revokeOtherRecoveryDevices: () => Effect.succeed({ outcome: 'Committed' }),
            },
            {
              name: 'B',
              setup: () => Effect.succeed({ outcome: 'Committed', status: { recoverable: true } }),
              revokeOtherRecoveryDevices: () => Effect.succeed({ outcome: 'Committed' }),
            },
          ],
          finish: () =>
            Effect.sync(() => {
              finishCalledOn503++;
            }),
        })
      )
    );
    expect(Result.isFailure(replaceFailed)).toBe(true);
    expect(finishCalledOn503).toBe(0);

    const replacePending = await Effect.runPromise(
      replaceAccountVault({
        workspaces: [
          {
            name: 'A',
            setup: () => Effect.succeed({ outcome: 'Pending', status: { recoverable: false } }),
            revokeOtherRecoveryDevices: () => Effect.succeed({ outcome: 'Committed' }),
          },
        ],
        finish: () =>
          Effect.sync(() => {
            finishCalledOn503++;
          }),
      })
    );
    expect(replacePending).toEqual({ outcome: 'Pending', step: 'setup', workspace: 'A' });
    expect(finishCalledOn503).toBe(0);

    const abandonFailed = await Effect.runPromise(
      Effect.result(
        abandonVaultReplacement({
          workspaces: [
            {
              name: 'A',
              revokeOwnRecoveryDevice: () => Effect.fail(new Error('503 Service Unavailable')),
            },
          ],
          abandon: () =>
            Effect.sync(() => {
              abandonCalledOn503++;
            }),
        })
      )
    );
    expect(Result.isFailure(abandonFailed)).toBe(true);
    expect(abandonCalledOn503).toBe(0);
  });

  it('admits workspace directory snapshots above 16 MiB in runtime-input', () => {
    const context = {
      protocol: 'loro-streams-crdt-payload-protection' as const,
      version: 2 as const,
      kind: 'snapshot' as const,
      continuationOffset: '0_1',
    };
    const large = new Uint8Array(16 * 1024 * 1024 + 4097);
    const additionalData = Uint8Array.of(4);
    const room = { kind: 'meta' as const };
    expect(
      Result.isSuccess(captureSeal({ epoch: 0, room, context, plaintext: large, additionalData }))
    ).toBe(true);
    expect(
      Result.isSuccess(
        captureOpen({ room, context, header: Uint8Array.of(4), sealed: large, additionalData })
      )
    ).toBe(true);
  });

  it('admits roost update_batch rooms and rejects roost snapshot contexts in runtime-input', () => {
    const updateContext = {
      protocol: 'loro-streams-crdt-payload-protection' as const,
      version: 2 as const,
      kind: 'update_batch' as const,
    };
    const snapshotContext = {
      protocol: 'loro-streams-crdt-payload-protection' as const,
      version: 2 as const,
      kind: 'snapshot' as const,
    };
    const roostRoom = { kind: 'roost' as const, streamId: 'ws-1:sh:sess-1' };

    const validSeal = captureSeal({
      epoch: 0,
      room: roostRoom,
      context: updateContext,
      plaintext: Uint8Array.of(1, 2, 3),
      additionalData: Uint8Array.of(4),
    });
    expect(Result.isSuccess(validSeal)).toBe(true);

    const validOpen = captureOpen({
      room: roostRoom,
      context: updateContext,
      header: Uint8Array.of(3),
      sealed: Uint8Array.of(1, 2, 3),
      additionalData: Uint8Array.of(4),
    });
    expect(Result.isSuccess(validOpen)).toBe(true);

    expect(
      Result.isFailure(
        captureSeal({
          epoch: 0,
          room: roostRoom,
          context: snapshotContext,
          plaintext: Uint8Array.of(1, 2, 3),
          additionalData: Uint8Array.of(4),
        })
      )
    ).toBe(true);

    expect(
      Result.isFailure(
        captureOpen({
          room: roostRoom,
          context: snapshotContext,
          header: Uint8Array.of(4),
          sealed: Uint8Array.of(1, 2, 3),
          additionalData: Uint8Array.of(4),
        })
      )
    ).toBe(true);
  });
});

describe('status of a workspace this device only restored', () => {
  const restoredBy = 'aa';
  const row = (deviceId: string, kind: string) => ({
    key: `transport-${deviceId}`,
    deviceId,
    kind,
  });
  it.each([
    ['its recovery device is active', [row('aa', 'recovery')], { kind: 'notSet', restored: true }],
    // Another member's backup cannot open this account's workspace.
    ['only another recovery device is active', [row('bb', 'recovery')], { kind: 'notSet' }],
    ['the ledger cannot be read', null, { kind: 'notSet' }],
  ])('when %s', async (_, devices, expected) => {
    const { recoveryWorkspaceStatus } = await import('../src/vault-replacement');
    const progress = {
      stage: 'restored',
      testedEpoch: null,
      recoveryDevice: null,
      restoredBy,
    } as const;
    const ledger = devices ? Effect.succeed(devices) : Effect.fail(new Error('locked'));
    expect(await Effect.runPromise(recoveryWorkspaceStatus(progress, ledger))).toEqual(expected);
  });
});

describe('remote round deadline', () => {
  const round = (remote: number, local: number) =>
    Effect.gen(function* () {
      yield* Effect.sleep(remote / 2);
      const port = yield* Effect.serviceOption(LocalCryptoWork);
      yield* port._tag === 'Some' ? port.value.run(Effect.sleep(local)) : Effect.sleep(local);
      yield* Effect.sleep(remote / 2);
      return 'published' as const;
    });
  const run = (remote: number, local: number) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.result(boundedBy({ remoteMs: 30_000 })(round(remote, local)))
        );
        yield* TestClock.adjust(remote + local + 1_000);
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer()))
    );
  it('counts only remote waiting: 40 s of rotation crypto does not end a 20 s round', async () => {
    expect(await run(20_000, 40_000)).toEqual(Result.succeed('published'));
  });
  it('still ends a round whose remote waits alone exceed the deadline', async () => {
    const outcome = await run(31_000, 0);
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome))
      expect(outcome.failure).toMatchObject({ code: 'network', cause: 'deadline' });
  });
});
