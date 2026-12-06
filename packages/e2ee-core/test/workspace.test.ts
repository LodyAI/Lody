import { deviceByTransportKey } from '@lody/e2ee-core/protocol';
import { Effect, Result } from 'effect';
import { describe, it, expect } from 'vitest';
import { Bytes } from '@lody/e2ee-core';
import { extendLedger } from '@lody/e2ee-core/protocol';
import { issueWorkspaceInvitation, verifyWorkspaceInvitationSnapshot } from '@lody/e2ee-core';
import type { TestDevice } from './ledger-devices';
import { envelopeFixture } from './keys/fixture';
const ok = Result.getOrThrow;
describe('independently imported workspace invitations', () => {
  it('delivers a signed manager snapshot, owns bytes and verifies every later record including self revocation', async () => {
    const f = envelopeFixture(),
      before = f.view();
    let stored: Effect.Success<ReturnType<typeof issueWorkspaceInvitation>>['receipt'] | null =
      null;
    const issued = await Effect.runPromise(
      issueWorkspaceInvitation({
        workspaceId: 'workspace-A',
        signer: f.owner.signer,
        ledger: () => Effect.succeed(before),
        offset: () => Effect.succeed('opaque/native-origin'),
        requestId: ok(Bytes.requestId(new Uint8Array(16).fill(7))),
        mailbox: {
          put: (_id, receipt) =>
            Effect.sync(() => {
              stored = { ...receipt, snapshot: new Uint8Array(receipt.snapshot) };
            }),
          read: () => Effect.succeed(stored),
        },
      })
    );
    const qualified = ok(verifyWorkspaceInvitationSnapshot(issued.pin, issued.receipt));
    expect(qualified.view.verification).toBe('endorsed-snapshot');
    f.append([5, f.phone.deviceId.toBytes()]);
    const after = f.view(),
      suffix = f.records().slice(before.length);
    const extended = ok(
      extendLedger(qualified.view, suffix, { head: after.head, length: after.length })
    );
    expect(!!deviceByTransportKey(extended.inspectState(), f.phone.raw)).toBe(false);
    const corrupted = new Uint8Array(suffix[0]!);
    corrupted[0] ^= 1;
    expect(
      Result.isFailure(
        extendLedger(qualified.view, [corrupted], { head: after.head, length: after.length })
      )
    ).toBe(true);
    issued.receipt.snapshot.fill(0);
    expect(qualified.view.head.equals(before.head)).toBe(true);
  });
  it('refuses a forged pinned endorser, wrong workspace, bad signature and unavailable readback', async () => {
    const f = envelopeFixture();
    const issued = await Effect.runPromise(
      issueWorkspaceInvitation({
        workspaceId: 'workspace-A',
        signer: f.owner.signer,
        ledger: () => Effect.sync(f.view),
        offset: () => Effect.succeed('opaque-origin'),
        requestId: ok(Bytes.requestId(new Uint8Array(16).fill(8))),
        mailbox: { put: () => Effect.void, read: () => Effect.succeed(null) },
      }).pipe(Effect.result)
    );
    expect(Result.isFailure(issued)).toBe(true);
    const { signLedgerSnapshot } = await import('@lody/e2ee-core/protocol');
    const signed = await Effect.runPromise(
      signLedgerSnapshot({ signer: f.owner.signer, ledger: () => Effect.sync(f.view) })
    );
    const pin = { workspaceId: 'A', genesis: f.context.genesis, endorser: f.owner.publicKey },
      receipt = {
        workspaceId: 'A',
        snapshot: signed.snapshot,
        head: signed.head,
        length: signed.length,
        headSignature: signed.headSignature,
        offset: 'opaque-origin',
      };
    expect(
      Result.isFailure(
        verifyWorkspaceInvitationSnapshot({ ...pin, endorser: f.phone.publicKey }, receipt)
      )
    ).toBe(true);
    expect(
      Result.isFailure(verifyWorkspaceInvitationSnapshot({ ...pin, workspaceId: 'B' }, receipt))
    ).toBe(true);
    const corrupt = new Uint8Array(signed.snapshot);
    corrupt[corrupt.length - 1] ^= 1;
    expect(
      Result.isFailure(verifyWorkspaceInvitationSnapshot(pin, { ...receipt, snapshot: corrupt }))
    ).toBe(true);
  });
});

describe('workspace governance safeguards', () => {
  it('requires explicit confirmation for the last personal device while keeping v1 replay compatible', async () => {
    const { WorkspaceControl, LedgerSubmission } = await import('@lody/e2ee-core');
    const { DeviceIdentity, LedgerSync } = await import('@lody/e2ee-core/services');
    const { Layer } = await import('effect');
    const f = envelopeFixture(2); // Owner personal device plus an active recovery device.
    const records: Uint8Array[] = f.records();
    const { verifyLedger, hashRecordBytes } = await import('@lody/e2ee-core/protocol');
    const view = () =>
      ok(
        verifyLedger({
          anchor: f.context.genesis,
          records,
          checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length },
        })
      );
    const state = () =>
      Effect.sync(() => ({ view: view(), bootstrap: false, offset: String(records.length) }));
    const layer = WorkspaceControl.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(DeviceIdentity, {
            signer: f.owner.signer,
            ledgerSigner: f.owner.ledgerSigner,
            encryptionKeyPair: {} as CryptoKeyPair,
          }),
          Layer.succeed(LedgerSync, { current: state, refresh: state }),
          Layer.succeed(LedgerSubmission, {
            pending: () =>
              Effect.succeed({ record: null, evidence: null, outcome: null, checkpoint: null }),
            resume: () => Effect.succeed(null),
            acknowledge: () => Effect.void,
            submit: (record) =>
              Effect.sync(() => {
                records.push(record);
                view();
                return { outcome: 'Committed' as const, record };
              }),
          })
        )
      )
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const control = yield* WorkspaceControl;
          const rejected = yield* Effect.result(
            control.execute({ _tag: 'RevokeDevice', target: f.owner.deviceId })
          );
          expect(
            Result.isFailure(rejected) && (rejected.failure as { reason: string }).reason
          ).toBe('recovery-only-confirmation-required');
          expect(view().inspectState().devices.size).toBe(2);
          yield* control.execute({
            _tag: 'RevokeDevice',
            target: f.owner.deviceId,
            confirmedRecoveryOnly: true,
          });
          expect(view().inspectState().devices.size).toBe(1);
        })
      ).pipe(Effect.provide(layer))
    );
  });
});

it('an approver refuses to sign an admission whose evidence matches the digest but not the fields', async () => {
  const { WorkspaceControl, LedgerSubmission } = await import('@lody/e2ee-core');
  const { DeviceIdentity, LedgerSync } = await import('@lody/e2ee-core/services');
  const { Layer } = await import('effect');
  const P = await import('@lody/e2ee-core/protocol');
  const f = envelopeFixture();
  const records: Uint8Array[] = f.records();
  const view = () =>
    ok(
      P.verifyLedger({
        anchor: f.context.genesis,
        records,
        checkpoint: { head: P.hashRecordBytes(records.at(-1)!), length: records.length },
      })
    );
  const state = () =>
    Effect.sync(() => ({ view: view(), bootstrap: false, offset: String(records.length) }));
  const submitted: Uint8Array[] = [];
  const layer = WorkspaceControl.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(DeviceIdentity, {
          signer: f.owner.signer,
          ledgerSigner: f.owner.ledgerSigner,
          encryptionKeyPair: {} as CryptoKeyPair,
        }),
        Layer.succeed(LedgerSync, { current: state, refresh: state }),
        Layer.succeed(LedgerSubmission, {
          pending: () =>
            Effect.succeed({ record: null, evidence: null, outcome: null, checkpoint: null }),
          resume: () => Effect.succeed(null),
          acknowledge: () => Effect.void,
          submit: (record) =>
            Effect.sync(() => {
              submitted.push(record);
              return { outcome: 'Committed' as const, record };
            }),
        })
      )
    )
  );
  const garbage = new Uint8Array(64).fill(7);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const control = yield* WorkspaceControl;
        const consent = yield* P.prepareDeviceAdmission({
          genesis: f.context.genesis,
          membershipId: view().inspectState().owner,
          kind: 'personal',
          signer: f.ed(31).ledgerSigner,
        });
        const forged = { ...consent.command, possessionDigest: P.possessionDigestOf(garbage) };
        const refused = yield* Effect.flip(control.execute(forged, garbage));
        expect(refused).toMatchObject({ code: 'bad-proof' });
        const otherMember = yield* Effect.flip(
          control.execute(
            consent.command,
            (yield* P.prepareDeviceAdmission({
              genesis: f.context.genesis,
              membershipId: ok(Bytes.membershipId(new Uint8Array(16).fill(99))),
              kind: 'personal',
              signer: f.ed(31).ledgerSigner,
            })).evidence
          )
        );
        expect(otherMember).toMatchObject({ code: 'bad-proof' });
        expect(submitted).toEqual([]);
        yield* control.execute(consent.command, consent.evidence);
        expect(submitted).toHaveLength(1);
      })
    ).pipe(Effect.provide(layer))
  );
});

describe('cloud machines through WorkspaceControl and the host evidence check', () => {
  it('admits with exact possess-cloud/v1 evidence, then revokes, and the host refuses any other proof', async () => {
    const { WorkspaceControl, LedgerSubmission } = await import('@lody/e2ee-core');
    const { DeviceIdentity, LedgerSync } = await import('@lody/e2ee-core/services');
    const { verifyAppendEvidence } = await import('@lody/e2ee-core/host');
    const { Layer } = await import('effect');
    const P = await import('@lody/e2ee-core/protocol');
    const { testDevice } = await import('./ledger-devices');
    const f = envelopeFixture();
    const records: Uint8Array[] = f.records();
    const view = () =>
      ok(
        P.verifyLedger({
          anchor: f.context.genesis,
          records,
          checkpoint: { head: P.hashRecordBytes(records.at(-1)!), length: records.length },
        })
      );
    const state = () =>
      Effect.sync(() => ({ view: view(), bootstrap: false, offset: String(records.length) }));
    const submitted: { record: Uint8Array; evidence: Uint8Array | null }[] = [];
    let entry: {
      record: Uint8Array | null;
      outcome: 'Committed' | null;
      checkpoint: { head: Bytes.RecordHash; length: number } | null;
    } = { record: null, outcome: null, checkpoint: null };
    const layer = WorkspaceControl.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(DeviceIdentity, {
            signer: f.owner.signer,
            ledgerSigner: f.owner.ledgerSigner,
            encryptionKeyPair: {} as CryptoKeyPair,
          }),
          Layer.succeed(LedgerSync, { current: state, refresh: state }),
          Layer.succeed(LedgerSubmission, {
            pending: () => Effect.succeed({ ...entry, evidence: null }),
            resume: () => Effect.succeed(null),
            acknowledge: () =>
              Effect.sync(() => {
                entry = { record: null, outcome: null, checkpoint: null };
              }),
            submit: (record, evidence) =>
              Effect.sync(() => {
                ok(verifyAppendEvidence(view(), record, evidence ?? null));
                if (evidence)
                  expect(Result.isFailure(verifyAppendEvidence(view(), record, null))).toBe(true);
                submitted.push({ record, evidence: evidence ?? null });
                records.push(record);
                entry = {
                  record,
                  outcome: 'Committed',
                  checkpoint: { head: P.hashRecordBytes(record), length: records.length },
                };
                return { outcome: 'Committed' as const, record };
              }),
          })
        )
      )
    );
    const cloud = testDevice(3101);
    const proof = await Effect.runPromise(
      P.signCloudMachineEvidence(cloud.ledgerSigner, {
        genesis: f.context.genesis,
        machineId: 'cloud-runner',
      })
    );
    const admit = {
      _tag: 'AdmitCloudMachine',
      keyBundle: cloud.bundle,
      possessionDigest: proof.possessionDigest,
      machineId: 'cloud-runner',
      replaces: null,
    } as const;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const control = yield* WorkspaceControl;
          const other = yield* P.signCloudMachineEvidence(cloud.ledgerSigner, {
            genesis: f.context.genesis,
            machineId: 'cloud-other',
          });
          expect(
            yield* Effect.flip(
              control.execute(
                { ...admit, possessionDigest: other.possessionDigest },
                other.evidence
              )
            )
          ).toMatchObject({ code: 'bad-proof' });
          expect(yield* Effect.flip(control.execute(admit, null))).toMatchObject({
            code: 'bad-proof',
          });
          yield* control
            .execute(admit, proof.evidence)
            .pipe(Effect.tap((result) => control.acknowledge(result)));
          expect([...view().inspectState().cloudMachines.keys()]).toEqual([
            P.deviceIdHex(cloud.deviceId),
          ]);
          yield* control
            .execute({ _tag: 'RevokeCloudMachine', target: cloud.deviceId })
            .pipe(Effect.tap((result) => control.acknowledge(result)));
        })
      ).pipe(Effect.provide(layer))
    );
    expect(submitted.map((row) => row.evidence)).toEqual([proof.evidence, null]);
    expect(view().inspectState().cloudMachines.size).toBe(0);
    expect(view().inspectState().epoch.rotationRequired).toBe(true);
  });
});

describe('initial capability declaration', () => {
  it('declares [9, [1, 2]] at position 1 before the first admission, so per-member device limits apply', async () => {
    const { WorkspaceControl, LedgerSubmission } = await import('@lody/e2ee-core');
    const { DeviceIdentity, LedgerSync } = await import('@lody/e2ee-core/services');
    const { Layer } = await import('effect');
    const P = await import('@lody/e2ee-core/protocol');
    const f = envelopeFixture();
    const records: Uint8Array[] = [f.genesisRecord];
    const view = () =>
      ok(
        P.verifyLedger({
          anchor: f.context.genesis,
          records,
          checkpoint: { head: P.hashRecordBytes(records.at(-1)!), length: records.length },
        })
      );
    const state = () =>
      Effect.sync(() => ({ view: view(), bootstrap: false, offset: String(records.length) }));
    let entry: {
      record: Uint8Array | null;
      outcome: 'Committed' | null;
      checkpoint: { head: Bytes.RecordHash; length: number } | null;
    } = { record: null, outcome: null, checkpoint: null };
    const layer = WorkspaceControl.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(DeviceIdentity, {
            signer: f.owner.signer,
            ledgerSigner: f.owner.ledgerSigner,
            encryptionKeyPair: {} as CryptoKeyPair,
          }),
          Layer.succeed(LedgerSync, { current: state, refresh: state }),
          Layer.succeed(LedgerSubmission, {
            pending: () => Effect.succeed({ ...entry, evidence: null }),
            resume: () => Effect.succeed(null),
            acknowledge: () =>
              Effect.sync(() => {
                entry = { record: null, outcome: null, checkpoint: null };
              }),
            submit: (record) =>
              Effect.sync(() => {
                records.push(record);
                view();
                entry = {
                  record,
                  outcome: 'Committed',
                  checkpoint: { head: P.hashRecordBytes(record), length: records.length },
                };
                return { outcome: 'Committed' as const, record };
              }),
          })
        )
      )
    );
    const admit = (seed: number) =>
      Effect.gen(function* () {
        const control = yield* WorkspaceControl;
        const consent = yield* P.prepareDeviceAdmission({
          genesis: f.context.genesis,
          membershipId: view().inspectState().owner,
          kind: 'personal',
          signer: f.ed(seed).ledgerSigner,
        });
        return yield* Effect.result(
          control
            .execute(consent.command, consent.evidence)
            .pipe(Effect.tap((result) => control.acknowledge(result)))
        );
      });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          expect(Result.isSuccess(yield* admit(140))).toBe(true);
          const declaration = ok(P.decodeRecord(records[1]!)).body;
          expect(
            declaration.type === 'ordinary' &&
              declaration.operation.type === 'declareCapabilities' &&
              declaration.signer.equals(f.owner.deviceId) && [...declaration.operation.capabilities]
          ).toEqual([1, 2]);
          expect(view().inspectState().capabilities).toEqual([1, 2]);
          const second = ok(P.decodeRecord(records[2]!)).body;
          expect(second.type === 'ordinary' && second.operation.type).toBe('admitDevice');
          for (let seed = 141; seed < 171; seed++)
            expect(Result.isSuccess(yield* admit(seed))).toBe(true);
          expect(view().inspectState().devices.size).toBe(32);
          const over = yield* admit(171);
          expect(Result.isFailure(over) && over.failure).toMatchObject({
            code: 'device-quota-exceeded',
          });
        })
      ).pipe(Effect.provide(layer))
    );
  }, 60_000);
});

describe('checkpoint positions', () => {
  for (const mode of ['execute', 'race', 'direct'] as const)
    it(
      mode === 'race'
        ? 'adopts the checkpoint another writer appended at 129 before signing its own record'
        : mode === 'direct'
          ? 'a host that signs directly appends the due 129 checkpoint through appendDuePrefix first'
          : 'appends the due checkpoint at 129, acknowledges it, then signs its own record',
      async () => {
        const race = mode === 'race';
        const { WorkspaceControl, LedgerSubmission } = await import('@lody/e2ee-core');
        const { DeviceIdentity, LedgerSync } = await import('@lody/e2ee-core/services');
        const { Layer } = await import('effect');
        const P = await import('@lody/e2ee-core/protocol');
        const f = envelopeFixture(2);
        for (let epoch = 1; f.records().length < 129; epoch++)
          f.append([7, epoch, new Uint8Array(32).fill(epoch), new Uint8Array(72).fill(1)]);
        const records: Uint8Array[] = f.records();
        const view = () =>
          ok(
            P.verifyLedger({
              anchor: f.context.genesis,
              records,
              checkpoint: { head: P.hashRecordBytes(records.at(-1)!), length: records.length },
            })
          );
        const other = await Effect.runPromise(
          P.signLedgerRecord(
            ok(P.prepareLedgerCommand(view(), f.phone.deviceId, { _tag: 'Checkpoint' })),
            f.phone.ledgerSigner
          )
        );
        const state = () =>
          Effect.sync(() => ({ view: view(), bootstrap: false, offset: String(records.length) }));
        let entry: {
          record: Uint8Array | null;
          outcome: 'Committed' | 'Conflict' | null;
          checkpoint: { head: Bytes.RecordHash; length: number } | null;
        } = { record: null, outcome: null, checkpoint: null };
        const layer = WorkspaceControl.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(DeviceIdentity, {
                signer: f.owner.signer,
                ledgerSigner: f.owner.ledgerSigner,
                encryptionKeyPair: {} as CryptoKeyPair,
              }),
              Layer.succeed(LedgerSync, { current: state, refresh: state }),
              Layer.succeed(LedgerSubmission, {
                pending: () => Effect.succeed({ ...entry, evidence: null }),
                resume: () => Effect.succeed(null),
                acknowledge: () =>
                  Effect.sync(() => {
                    entry = { record: null, outcome: null, checkpoint: null };
                  }),
                submit: (record) =>
                  Effect.sync(() => {
                    const outcome = race && records.length === 129 ? 'Conflict' : 'Committed';
                    records.push(outcome === 'Conflict' ? other : record);
                    view();
                    entry = {
                      record,
                      outcome,
                      checkpoint: {
                        head: P.hashRecordBytes(records.at(-1)!),
                        length: records.length,
                      },
                    };
                    return { outcome, record };
                  }),
              })
            )
          )
        );
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const control = yield* WorkspaceControl;
              const revoke = { _tag: 'RevokeDevice', target: f.phone.deviceId } as const;
              if (mode === 'direct') {
                expect(
                  Result.isSuccess(P.checkLedgerCommand(view(), f.owner.deviceId, revoke))
                ).toBe(true);
                const early = P.prepareLedgerCommand(view(), f.owner.deviceId, revoke);
                expect(Result.isFailure(early) && early.failure.code).toBe('invalid-operation');
                const ready = yield* control.appendDuePrefix();
                expect(ready.length).toBe(130);
                records.push(
                  yield* P.signLedgerRecord(
                    ok(P.prepareLedgerCommand(ready, f.owner.deviceId, revoke)),
                    f.owner.ledgerSigner
                  )
                );
                return;
              }
              const result = yield* control.execute(revoke);
              expect(result.outcome).toBe('Committed');
            })
          ).pipe(Effect.provide(layer))
        );
        expect(records).toHaveLength(131);
        const checkpoint = ok(P.decodeRecord(records[129]!)).body;
        expect(checkpoint.type === 'ordinary' && checkpoint.operation.type).toBe('checkpoint');
        expect(
          checkpoint.type === 'ordinary' &&
            checkpoint.signer.equals(race ? f.phone.deviceId : f.owner.deviceId)
        ).toBe(true);
        const revoke = ok(P.decodeRecord(records[130]!)).body;
        expect(revoke.type === 'ordinary' && revoke.operation.type).toBe('revokeDevice');
        expect(view().inspectState().devices.size).toBe(1);
      }
    );
});

it('refuses a recovery-only successor without changing v1 history rules, then transfers after personal admission', async () => {
  const { WorkspaceControl, LedgerSubmission } = await import('@lody/e2ee-core');
  const { DeviceIdentity, LedgerSync } = await import('@lody/e2ee-core/services');
  const { Layer } = await import('effect');
  const {
    prepareMemberJoin,
    prepareLedgerCommand,
    prepareDeviceAdmission,
    signLedgerRecord,
    verifyLedger,
    hashRecordBytes,
  } = await import('@lody/e2ee-core/protocol');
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
  const bob = f.ed(23),
    recovery = f.ed(24),
    personal = f.ed(25);
  const member = ok(Bytes.membershipId(new Uint8Array(16).fill(23)));
  const append = (signer: TestDevice, command: Parameters<typeof prepareLedgerCommand>[2]) =>
    Effect.gen(function* () {
      records.push(
        yield* signLedgerRecord(
          ok(prepareLedgerCommand(view(), signer.deviceId, command)),
          signer.ledgerSigner
        )
      );
      view();
    });
  const state = () =>
    Effect.sync(() => ({ view: view(), bootstrap: false, offset: String(records.length) }));
  const layer = WorkspaceControl.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(DeviceIdentity, {
          signer: f.owner.signer,
          ledgerSigner: f.owner.ledgerSigner,
          encryptionKeyPair: {} as CryptoKeyPair,
        }),
        Layer.succeed(LedgerSync, { current: state, refresh: state }),
        Layer.succeed(LedgerSubmission, {
          pending: () =>
            Effect.succeed({ record: null, evidence: null, outcome: null, checkpoint: null }),
          resume: () => Effect.succeed(null),
          acknowledge: () => Effect.void,
          submit: (record) =>
            Effect.sync(() => {
              records.push(record);
              view();
              return { outcome: 'Committed' as const, record };
            }),
        })
      )
    )
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { request } = yield* prepareMemberJoin({
          genesis: f.context.genesis,
          requestId: ok(Bytes.requestId(new Uint8Array(16).fill(23))),
          userId: ok(Bytes.userId(new Uint8Array(32).fill(23))),
          expiresAt: null,
          signer: bob.ledgerSigner,
        });
        yield* append(f.owner, { _tag: 'AdmitMember', membershipId: member, request });
        yield* append(
          bob,
          (yield* prepareDeviceAdmission({
            genesis: f.context.genesis,
            membershipId: member,
            kind: 'recovery',
            signer: recovery.ledgerSigner,
          })).command
        );
        yield* append(bob, { _tag: 'RevokeDevice', target: bob.deviceId });
        const command = { _tag: 'TransferOwner' as const, successorMembershipId: member };
        // Legacy v1 still authorizes and replays this record; only new workflow intent is refused.
        expect(Result.isSuccess(prepareLedgerCommand(view(), f.owner.deviceId, command))).toBe(
          true
        );
        const control = yield* WorkspaceControl;
        const rejected = yield* Effect.result(control.execute(command));
        expect(Result.isFailure(rejected) && (rejected.failure as { reason: string }).reason).toBe(
          'owner-personal-device-required'
        );
        expect(view().inspectState().owner.equals(member)).toBe(false);
        yield* append(
          recovery,
          (yield* prepareDeviceAdmission({
            genesis: f.context.genesis,
            membershipId: member,
            kind: 'personal',
            signer: personal.ledgerSigner,
          })).command
        );
        yield* control.execute(command);
        expect(view().inspectState().owner.equals(member)).toBe(true);
        yield* append(personal, {
          _tag: 'TransferOwner',
          successorMembershipId: ok(Bytes.membershipId(new Uint8Array(16).fill(10))),
        });
        yield* append(personal, { _tag: 'RevokeDevice', target: recovery.deviceId });
        yield* append(personal, { _tag: 'RevokeDevice', target: personal.deviceId });
        const noDevices = yield* Effect.result(control.execute(command));
        expect(
          Result.isFailure(noDevices) && (noDevices.failure as { reason: string }).reason
        ).toBe('owner-personal-device-required');
      })
    ).pipe(Effect.provide(layer))
  );
});
