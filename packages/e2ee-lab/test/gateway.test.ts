import { deviceByTransportKey } from '@lody/e2ee-core/protocol';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Effect, Result } from 'effect';
import { describe, expect, it } from 'vitest';
import { Bytes } from '@lody/e2ee-core';
import {
  frameLedgerAppend,
  frameLedgerRecord,
  parseLedgerAppend,
  hashRecordBytes,
  verifyLedger,
  prepareDeviceAdmission,
  prepareMemberJoin,
  prepareLedgerCommand,
} from '@lody/e2ee-core/protocol';
import {
  admitDeviceOperation,
  ordinaryBody,
  recordHashOf,
  signRecord,
  testDevice,
} from '../../e2ee-core/test/ledger-devices';
import type { LedgerSubmissionStream } from '@lody/e2ee-core/adapters/loro-streams';
import { authorizeLabStream } from '../src/platform/gateway';
import { makeLabControlGateway } from '../src/platform/control-gateway';
import { makeLedgerStreamReader } from '@lody/e2ee-core/adapters/loro-streams';
import { signLedgerRecord } from '@lody/e2ee-core/protocol';
import { makeLabLedgerActor } from '../src/platform/ledger-actor';
import { fixture, options } from './ledger-fixture';
const ok = Result.getOrThrow;
function assertDenied(
  result: ReturnType<typeof authorizeLabStream>,
  code: 'unauthorized' | 'unknown-stream' | 'method-not-allowed',
  status = 403
) {
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure).toMatchObject({ status, code });
}
const syntheticSigner = (seed: number) => testDevice(seed);
const appendBody = (record: Uint8Array, evidence: Uint8Array | null = null) =>
  ok(frameLedgerAppend(record, evidence));
describe('genuine ledger Lab gateway policy (HTTP authentication not implemented here)', () => {
  it('uses real public admission, SDK CAS and durable feed for current Recovery/machine roles and revocation', async () => {
    const f = await fixture();
    try {
      const originals: Uint8Array[] = [...f.records];
      const stream = {
        read: f.sdk.read.bind(f.sdk),
        appendCas: async (input: Parameters<LedgerSubmissionStream['appendCas']>[0]) => {
          const { record } = ok(parseLedgerAppend(input.part.body));
          const output = await f.sdk.appendCas({
            ...input,
            part: { ...input.part, body: ok(frameLedgerRecord(record)) },
          });
          if (output.ok && output.result.kind === 'ok') originals.push(record);
          return output;
        },
      };
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const actor = yield* makeLabLedgerActor({
              ...options(f, 'create'),
              stream,
              journalPath: join(f.dir, 'gateway-pending.sqlite'),
              checkpoint: () =>
                Effect.sync(() => ({
                  head: hashRecordBytes(originals[originals.length - 1]!),
                  length: originals.length,
                })),
              signer: f.owner,
              ledgerSigner: f.owner.ledgerSigner,
            });
            const recovery = syntheticSigner(88),
              machine = syntheticSigner(89);
            for (const [signer, kind] of [
              [recovery, 'recovery'],
              [machine, 'machine'],
            ] as const) {
              const consent = yield* prepareDeviceAdmission({
                genesis: f.anchor,
                membershipId: f.membership,
                kind,
                ...(kind === 'machine' ? { machineId: 'synthetic-machine' } : {}),
                signer: signer.ledgerSigner,
              });
              const result = yield* actor.execute(consent.command, consent.evidence);
              expect(result.outcome).toBe('Committed');
              yield* actor.acknowledge(result);
            }
            const input = {
              view: (yield* actor.current()).view,
              authenticatedCredential: { device: recovery.publicKey, genesis: f.anchor },
              requestGenesis: f.anchor,
              stream: 'control',
              method: 'GET',
            };
            expect(ok(authorizeLabStream(input))).toBeUndefined();
            for (const streamName of ['control', 'keys', 'loro', 'flock']) {
              expect(
                Result.isFailure(
                  authorizeLabStream({
                    ...input,
                    stream: streamName,
                    method: 'POST',
                    sub: 'append-cas',
                  })
                )
              ).toBe(true);
            }
            expect(
              Result.isFailure(
                authorizeLabStream({ ...input, stream: 'loro', method: 'PUT', sub: 'snapshot' })
              )
            ).toBe(true);
            assertDenied(
              authorizeLabStream({
                ...input,
                authenticatedCredential: { device: machine.publicKey, genesis: f.anchor },
                stream: 'loro',
                method: 'POST',
              }),
              'method-not-allowed'
            );
            const personal = syntheticSigner(97);
            const consent = yield* prepareDeviceAdmission({
              genesis: f.anchor,
              membershipId: f.membership,
              kind: 'personal',
              signer: personal.ledgerSigner,
            });
            const record = yield* signLedgerRecord(
              ok(prepareLedgerCommand(input.view, recovery.deviceId, consent.command)),
              recovery.ledgerSigner
            );
            const control = { ...input, stream: 'control', method: 'POST', sub: 'append-cas' };
            expect(ok(authorizeLabStream({ ...control, controlRecord: record }))).toBeUndefined();
            // Screening checks the candidate's signer and personal-device kind.
            // Only the public submission consumer verifies signatures and bound PoP.
            for (const kind of ['machine', 'recovery'] as const)
              assertDenied(
                authorizeLabStream({
                  ...control,
                  controlRecord: signRecord(
                    recovery,
                    ordinaryBody(
                      input.view.head.toBytes(),
                      recovery,
                      admitDeviceOperation(personal, {
                        genesis: f.anchor.toBytes(),
                        membershipId: f.membership.toBytes(),
                        kind,
                        ...(kind === 'machine' ? { machineId: new TextEncoder().encode('m') } : {}),
                      })
                    )
                  ),
                }),
                'unauthorized'
              );
            const otherSignerRecord = yield* signLedgerRecord(
              ok(prepareLedgerCommand(input.view, f.device.deviceId, consent.command)),
              f.owner.ledgerSigner
            );
            assertDenied(
              authorizeLabStream({ ...control, controlRecord: otherSignerRecord }),
              'unauthorized'
            );
            const gateway = yield* makeLabControlGateway({
              quotaPath: join(f.dir, 'ledger-quota.sqlite'),
              snapshotPath: join(f.dir, 'checkpoint-snapshots.sqlite'),
              genesis: f.anchor,
              stream,
              checkpoint: () =>
                Effect.sync(() => ({
                  head: hashRecordBytes(originals.at(-1)!),
                  length: originals.length,
                })),
              now: () => 0,
              budget: { maxRecords: 100, maxBytes: 1024 * 1024 },
            });
            const bad = new Uint8Array(record);
            bad[bad.length - 1] = bad[bad.length - 1]! ^ 1;
            const personalRequest = {
              authenticatedCredential: control.authenticatedCredential,
              requestGenesis: f.anchor,
              body: appendBody(record, consent.evidence),
            };
            const before = originals.map((bytes) => new Uint8Array(bytes));
            expect(
              Result.isFailure(
                yield* Effect.result(
                  gateway.append({ ...personalRequest, body: appendBody(bad, consent.evidence) })
                )
              )
            ).toBe(true);
            expect(originals).toEqual(before);
            yield* gateway.append(personalRequest);
            const current = yield* actor.refresh();
            expect(
              deviceByTransportKey(
                current.view.inspectState(),
                personal.publicKey
              )?.membershipId.equals(f.membership)
            ).toBe(true);
            const guest = syntheticSigner(92);
            const { request, evidence: joinEvidence } = yield* prepareMemberJoin({
              genesis: f.anchor,
              requestId: ok(Bytes.requestId(new Uint8Array(16).fill(93))),
              userId: ok(Bytes.userId(new Uint8Array(32).fill(94))),
              expiresAt: null,
              signer: guest.ledgerSigner,
            });
            const guestMembership = ok(Bytes.membershipId(new Uint8Array(16).fill(96)));
            const joined = yield* actor.execute(
              { _tag: 'AdmitMember', membershipId: guestMembership, request },
              joinEvidence
            );
            expect(joined.outcome).toBe('Committed');
            yield* actor.acknowledge(joined);
            const setRole = yield* actor.execute({
              _tag: 'SetRole',
              membershipId: guestMembership,
              role: 'guest',
            });
            expect(setRole.outcome).toBe('Committed');
            yield* actor.acknowledge(setRole);
            const guestInput = {
              ...input,
              view: (yield* actor.current()).view,
              authenticatedCredential: { device: guest.publicKey, genesis: f.anchor },
            };
            expect(ok(authorizeLabStream(guestInput))).toBeUndefined();
            assertDenied(
              authorizeLabStream({
                ...guestInput,
                stream: 'keys',
                method: 'POST',
                sub: 'append-cas',
              }),
              'unknown-stream',
              404
            );
            expect(
              Result.isFailure(
                authorizeLabStream({ ...guestInput, stream: 'loro', method: 'POST' })
              )
            ).toBe(true);
            const replacement = syntheticSigner(150);
            const machineConsent = yield* prepareDeviceAdmission({
              genesis: f.anchor,
              membershipId: f.membership,
              kind: 'machine',
              machineId: 'synthetic-machine',
              signer: replacement.ledgerSigner,
            });
            expect((yield* actor.current()).view.inspectState().epoch.rotationRequired).toBe(false);
            const replaced = yield* actor.execute(
              { ...machineConsent.command, replaces: machine.deviceId },
              machineConsent.evidence
            );
            expect(replaced.outcome).toBe('Committed');
            yield* actor.acknowledge(replaced);
            const replacementView = (yield* actor.current()).view;
            expect(
              deviceByTransportKey(replacementView.inspectState(), machine.publicKey) !== undefined
            ).toBe(false);
            expect(
              deviceByTransportKey(replacementView.inspectState(), replacement.publicKey)?.machineId
            ).toBe('synthetic-machine');
            expect(replacementView.inspectState().epoch.rotationRequired).toBe(true);
            const revoked = yield* actor.execute({
              _tag: 'RevokeDevice',
              target: recovery.deviceId,
            });
            expect(revoked.outcome).toBe('Committed');
            yield* actor.acknowledge(revoked);
            const removed = (yield* actor.current()).view;
            expect(ok(authorizeLabStream({ ...input, view: removed }))).toBeUndefined();
            for (const deniedStream of ['loro', 'flock'])
              assertDenied(
                authorizeLabStream({ ...input, view: removed, stream: deniedStream }),
                'unauthorized'
              );
            assertDenied(
              authorizeLabStream({ ...input, view: removed, method: 'POST', sub: 'append-cas' }),
              'unauthorized'
            );
            assertDenied(
              authorizeLabStream({
                ...input,
                view: removed,
                authenticatedCredential: { ...input.authenticatedCredential, genesis: null },
              }),
              'unauthorized'
            );
          })
        )
      );
    } finally {
      await f.close();
    }
  });
});

describe('public submission consumer behind the Lab control gateway', () => {
  it('verifies the whole selected prefix, binds signer/Org and uses real SDK pinned CAS; failed candidates preserve the actual remote tail', async () => {
    const f = await fixture();
    try {
      const originals = [...f.records];
      const stream: LedgerSubmissionStream = {
        read: f.sdk.read.bind(f.sdk),
        appendCas: async (input) => {
          const result = await f.sdk.appendCas(input);
          if (result.ok && result.result.kind === 'ok')
            originals.push(new Uint8Array(input.part.body.subarray(4)));
          return result;
        },
      };
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const gateway = yield* makeLabControlGateway({
              quotaPath: join(f.dir, 'ledger-quota.sqlite'),
              snapshotPath: join(f.dir, 'checkpoint-snapshots.sqlite'),
              genesis: f.anchor,
              stream,
              checkpoint: () =>
                Effect.sync(() => ({
                  head: hashRecordBytes(originals.at(-1)!),
                  length: originals.length,
                })),
              now: () => 0,
              budget: { maxRecords: 100, maxBytes: 1024 * 1024 },
            });
            const extra = syntheticSigner(107);
            const consent = yield* prepareDeviceAdmission({
              genesis: f.anchor,
              membershipId: f.membership,
              kind: 'personal',
              signer: extra.ledgerSigner,
            });
            const original = yield* signLedgerRecord(
              ok(prepareLedgerCommand(f.view, f.device.deviceId, consent.command)),
              f.owner.ledgerSigner
            );
            const request = {
              authenticatedCredential: { device: f.owner.publicKey, genesis: f.anchor },
              requestGenesis: f.anchor,
              body: appendBody(original, consent.evidence),
            };
            const bad = new Uint8Array(original);
            bad[bad.length - 1] = bad[bad.length - 1]! ^ 1;
            const forged = new Uint8Array(consent.evidence);
            forged[forged.length - 1] = forged[forged.length - 1]! ^ 1;
            const other = yield* prepareDeviceAdmission({
              genesis: f.anchor,
              membershipId: f.membership,
              kind: 'personal',
              signer: syntheticSigner(110).ledgerSigner,
            });
            for (const body of [
              appendBody(bad, consent.evidence),
              appendBody(original),
              appendBody(original, forged),
              appendBody(original, other.evidence),
            ])
              expect(
                Result.isFailure(yield* Effect.result(gateway.append({ ...request, body })))
              ).toBe(true);
            expect(
              Result.isFailure(
                yield* Effect.result(
                  gateway.append({
                    ...request,
                    authenticatedCredential: { device: extra.publicKey, genesis: f.anchor },
                  })
                )
              )
            ).toBe(true);
            expect(
              Result.isFailure(
                yield* Effect.result(
                  gateway.append({
                    ...request,
                    requestGenesis: ok(Bytes.genesisHash(new Uint8Array(32).fill(109))),
                  })
                )
              )
            ).toBe(true);
            const reader = yield* makeLedgerStreamReader(f.sdk);
            expect((yield* reader.readAfter('-1')).records).toEqual(f.records);
            const result = yield* gateway.append(request);
            const after = yield* reader.readAfter('-1');
            expect(after.records).toEqual([...f.records, original]);
            const db = new Database(join(f.dir, 'ledger-quota.sqlite'), { readonly: true });
            try {
              const stored = db.prepare('SELECT evidence FROM admission_evidence').all() as {
                evidence: Buffer;
              }[];
              expect(stored.map((row) => new Uint8Array(row.evidence))).toEqual([consent.evidence]);
            } finally {
              db.close();
            }
            expect(after.nextOffset).toBe(result.nextOffset);
            expect(Result.isFailure(yield* Effect.result(gateway.append(request)))).toBe(true);
            expect((yield* reader.readAfter('-1')).records).toEqual(after.records);
          })
        )
      );
    } finally {
      await f.close();
    }
  });
});

it('persists per-membership byte quotas, exempts management and charges an exact retry once', async () => {
  const f = await fixture();
  const records = [...f.records];
  let now = 1000,
    failBeforeAppend = true;
  const checkpoint = () => ({ head: hashRecordBytes(records.at(-1)!), length: records.length });
  const view = () => ok(verifyLedger({ anchor: f.anchor, records, checkpoint: checkpoint() }));
  const stream = {
    read: f.sdk.read.bind(f.sdk),
    appendCas: async (input: Parameters<LedgerSubmissionStream['appendCas']>[0]) => {
      if (failBeforeAppend) {
        failBeforeAppend = false;
        throw new Error('unknown dispatch');
      }
      const output = await f.sdk.appendCas(input);
      if (output.ok && output.result.kind === 'ok')
        records.push(new Uint8Array(input.part.body.subarray(4)));
      return output;
    },
  };
  const config = {
    quotaPath: join(f.dir, 'quota.sqlite'),
    snapshotPath: join(f.dir, 'checkpoint-snapshots.sqlite'),
    genesis: f.anchor,
    stream,
    checkpoint: () => Effect.sync(checkpoint),
    now: () => now,
    budget: { maxRecords: 200, maxBytes: 4 * 1024 * 1024 },
  };
  const request = (candidate: { record: Uint8Array; evidence: Uint8Array | null }) => ({
    authenticatedCredential: { device: f.owner.publicKey, genesis: f.anchor },
    requestGenesis: f.anchor,
    body: appendBody(candidate.record, candidate.evidence),
  });
  let seed = 1,
    revocations = 0,
    refused: { record: Uint8Array; evidence: Uint8Array | null };
  const membershipHex = Buffer.from(f.membership.toBytes()).toString('hex');
  /** Keeps the member under its active-device bound; the revocations go straight to the host, outside the gateway quota under test. */
  const retireOldest = Effect.fnUntraced(function* () {
    const own = [...view().inspectState().devices.values()].filter(
      (device) =>
        Buffer.from(device.membershipId.toBytes()).toString('hex') === membershipHex &&
        !device.deviceId.equals(f.device.deviceId)
    );
    if (own.length < 30) return;
    const revoke = yield* signLedgerRecord(
      ok(
        prepareLedgerCommand(view(), f.device.deviceId, {
          _tag: 'RevokeDevice',
          target: own[0]!.deviceId,
        })
      ),
      f.owner.ledgerSigner
    );
    const appended = yield* Effect.promise(() =>
      f.sdk.append({
        part: { contentType: 'application/octet-stream', body: ok(frameLedgerRecord(revoke)) },
      })
    );
    expect(appended.ok).toBe(true);
    records.push(new Uint8Array(revoke));
    revocations++;
  });
  const candidate = Effect.fnUntraced(function* () {
    yield* retireOldest();
    const consent = yield* prepareDeviceAdmission({
      genesis: f.anchor,
      membershipId: f.membership,
      signer: syntheticSigner(++seed + 100).ledgerSigner,
      kind: 'personal',
    });
    const record = yield* signLedgerRecord(
      ok(prepareLedgerCommand(view(), f.device.deviceId, consent.command)),
      f.owner.ledgerSigner
    );
    return { record, evidence: consent.evidence };
  });
  const limited = (result: Result.Result<unknown, unknown>, retryAt: number) => {
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      code: 'self-service-rate-limited',
      retryAt,
    });
  };
  let hourly = 0,
    daily = 0;
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const gateway = yield* makeLabControlGateway(config);
          const first = yield* candidate();
          hourly = Math.floor((96 * 1024) / first.record.length);
          daily = Math.floor((256 * 1024) / first.record.length);
          expect(hourly).toBeGreaterThan(1);
          expect(Result.isFailure(yield* Effect.result(gateway.append(request(first))))).toBe(true);
          yield* gateway.append(request(first));
          now = 999; // NTP rollback: the next admission clamps to the persisted 1000.
          for (let i = 1; i < hourly; i++) yield* gateway.append(request(yield* candidate()));
          refused = yield* candidate();
          limited(yield* Effect.result(gateway.append(request(refused))), 3601000);
          const db = new Database(config.quotaPath, { readonly: true });
          try {
            const stored = (
              db.prepare('SELECT evidence FROM admission_evidence').all() as { evidence: Buffer }[]
            ).map((row) => Buffer.from(row.evidence).toString('hex'));
            expect(stored).toHaveLength(hourly);
            expect(stored).not.toContain(Buffer.from(refused.evidence!).toString('hex'));
          } finally {
            db.close();
          }
          const management = yield* signLedgerRecord(
            ok(
              prepareLedgerCommand(view(), f.device.deviceId, {
                _tag: 'DeclareCapabilities',
                capabilities: [1],
              })
            ),
            f.owner.ledgerSigner
          );
          yield* gateway.append(request({ record: management, evidence: null }));
          refused = yield* candidate();
        })
      )
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const gateway = yield* makeLabControlGateway(config);
          limited(yield* Effect.result(gateway.append(request(refused!))), 3601000);
          let charged = hourly;
          for (let hour = 1; charged < daily; hour++) {
            now = 1000 + hour * 3600000;
            for (let i = 0; i < hourly && charged < daily; i++, charged++)
              yield* gateway.append(request(yield* candidate()));
          }
          refused = yield* candidate();
          limited(yield* Effect.result(gateway.append(request(refused))), 86401000);
          now = 86401000;
          yield* gateway.append(request(refused));
          expect(revocations).toBeGreaterThan(0);
          expect(records.length).toBe(f.records.length + daily + 2 + revocations);
        })
      )
    );
  } finally {
    await f.close();
  }
});

it('lets R alone append the due checkpoint at 129 and then admit its personal device', async () => {
  const f = await fixture();
  const records: Uint8Array[] = [...f.records];
  const recovery = syntheticSigner(88),
    personal = syntheticSigner(97);
  const append = async (record: Uint8Array) => {
    records.push(record);
    const output = await f.sdk.append({
      part: { contentType: 'application/octet-stream', body: ok(frameLedgerRecord(record)) },
    });
    expect(output.ok).toBe(true);
  };
  const byOwner = (operation: Parameters<typeof ordinaryBody>[2]) =>
    signRecord(
      f.device,
      ordinaryBody(recordHashOf(records.at(-1)!).toBytes(), f.device, operation)
    );
  try {
    await append(
      byOwner(
        admitDeviceOperation(recovery, {
          genesis: f.anchor.toBytes(),
          membershipId: f.membership.toBytes(),
          kind: 'recovery',
        })
      )
    );
    for (let epoch = 2; records.length < 128; epoch++) {
      const commitment = new Uint8Array(32).fill(200);
      commitment[0] = epoch;
      await append(byOwner([7, epoch, commitment, new Uint8Array(72).fill(57)]));
    }
    await append(byOwner([5, f.device.deviceId.toBytes()]));
    const view = () =>
      ok(
        verifyLedger({
          anchor: f.anchor,
          records,
          checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length },
        })
      );
    expect(view().length).toBe(129);
    expect([...view().inspectState().devices.values()].map((device) => device.kind)).toEqual([
      'recovery',
    ]);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const gateway = yield* makeLabControlGateway({
            quotaPath: join(f.dir, 'recovery-quota.sqlite'),
            snapshotPath: join(f.dir, 'checkpoint-snapshots.sqlite'),
            genesis: f.anchor,
            stream: {
              read: f.sdk.read.bind(f.sdk),
              appendCas: async (input) => {
                const output = await f.sdk.appendCas(input);
                if (output.ok && output.result.kind === 'ok')
                  records.push(ok(parseLedgerAppend(input.part.body)).record);
                return output;
              },
            },
            checkpoint: () =>
              Effect.sync(() => ({
                head: hashRecordBytes(records.at(-1)!),
                length: records.length,
              })),
            now: () => 0,
            budget: { maxRecords: 200, maxBytes: 4 * 1024 * 1024 },
          });
          const request = (record: Uint8Array, evidence: Uint8Array | null) => ({
            authenticatedCredential: { device: recovery.publicKey, genesis: f.anchor },
            requestGenesis: f.anchor,
            body: appendBody(record, evidence),
          });
          const checkpoint = yield* signLedgerRecord(
            ok(prepareLedgerCommand(view(), recovery.deviceId, { _tag: 'Checkpoint' })),
            recovery.ledgerSigner
          );
          yield* gateway.append(request(checkpoint, null));
          expect(records.length).toBe(130);
          const consent = yield* prepareDeviceAdmission({
            genesis: f.anchor,
            membershipId: f.membership,
            kind: 'personal',
            signer: personal.ledgerSigner,
          });
          const admission = yield* signLedgerRecord(
            ok(prepareLedgerCommand(view(), recovery.deviceId, consent.command)),
            recovery.ledgerSigner
          );
          yield* gateway.append(request(admission, consent.evidence));
          expect(deviceByTransportKey(view().inspectState(), personal.publicKey)?.kind).toBe(
            'personal'
          );
        })
      )
    );
  } finally {
    await f.close();
  }
});
