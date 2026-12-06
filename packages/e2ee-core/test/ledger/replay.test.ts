import * as EpochKeys from '@lody/e2ee-core/protocol';
import { deviceIdHex } from '@lody/e2ee-core/protocol';
import { envelopeFixture } from '../keys/fixture';
import * as Snapshots from '@lody/e2ee-core/protocol';
import {
  decodeRetainedCbor,
  decodeSnapshotCbor,
  encodeRetainedCbor,
  encodeSnapshotCbor,
} from '../../src/internal/foundation/cbor';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LedgerLog, SubmissionJournal, LedgerLogError } from '@lody/e2ee-core/services';
import { submitRecord, resumeSubmission } from '../submission/fixture';
import { sqliteSubmissionJournal } from '@lody/e2ee-core/adapters/node-sqlite';
import * as SubmissionFixture from '../submission/fixture';
import { createHash } from 'node:crypto';
import { p384 } from '@noble/curves/nist.js';
import { Point as EdPoint } from '@noble/ed25519';
import {
  admitDeviceOperation,
  admitMemberOperation,
  deviceEvidence,
  genesisBody,
  initialDeclaration,
  memberEvidence,
  ordinaryBody,
  signRecord,
  testDevice,
  type TestDevice,
} from '../ledger-devices';
import { describe, expect, it } from 'vitest';
import { verifyWorkspaceInvitationSnapshot } from '@lody/e2ee-core';
import { Effect, Result, Deferred, Fiber } from 'effect';
import * as Admission from '@lody/e2ee-core/protocol';
import * as Commands from '@lody/e2ee-core/protocol';
import type { DeviceSigner } from '@lody/e2ee-core/protocol';
import * as Bytes from '../../src/internal/foundation/bytes';
import { deriveXWingPublicKey } from '../../src/internal/crypto/xwing';
import { deviceIdOf, type DeviceKeyBundle } from '../../src/internal/crypto/device-keys';
import { encodeCbor, type CborValue } from '../../src/internal/foundation/cbor';
import { keyId } from '../../src/internal/foundation/identifiers';
import * as Ledger from '@lody/e2ee-core/protocol';
import { keyBundleCbor, kindTag } from '../../src/internal/ledger/records';
import { internalViewState } from '../../src/internal/ledger/replay';
import { tablesOf } from '../../src/internal/ledger/snapshot-codec';
import type { InternalState } from '../../src/internal/ledger/policy';
import {
  decodeSnapshotV7,
  encodeSnapshotV7,
  type AuthorizationTables,
  type CloudMachineEntry,
} from '../../src/internal/ledger/state-v7';
import { HPKE_CT_BYTES, HPKE_ENC_BYTES, epochHpkeAad } from '../../src/internal/crypto/hpke';

const ok = <A, E>(r: Result.Result<A, E>): A => Result.getOrThrow(r);
const filled = (n: number, size = 32) => new Uint8Array(size).fill(n);
const id = (n: number) => filled(n, 16);
const hex = (v: { toBytes(): Uint8Array }) => keyId(v.toBytes());
const domain = (name: string) => new TextEncoder().encode(`lody-e2ee/${name}\0`);
/**
 * Device `n`; `pk` is its deviceId (the record signer field), `raw` its Ed25519
 * transport key (the key views, snapshots and content permissions name).
 */
function keys(n: number, encryption?: Uint8Array) {
  const encSeed = filled(n & 0xff);
  encSeed[0] = n & 0xff;
  encSeed[1] = (n >> 8) & 0xff;
  const device = testDevice(n, {
    encryptionPublicKey: encryption ?? deriveXWingPublicKey(encSeed)!,
  });
  return Object.freeze({
    ...device,
    pk: device.deviceId.toBytes(),
    enc: device.encryptionPublicKey.toBytes(),
    sign: device.signBytes,
  });
}
type Keys = ReturnType<typeof keys>;
const owner = keys(1),
  bob = keys(2),
  carol = keys(3),
  phone = keys(4),
  machine = keys(5),
  recovery = keys(6),
  attacker = keys(7);
function signed(body: readonly CborValue[], signer: Keys, signature?: Uint8Array) {
  return signature
    ? ok(encodeCbor([body as CborValue, signature]))
    : signRecord(signer, body as CborValue);
}
function checkpoint(records: Uint8Array[]): Ledger.LedgerTip {
  return { head: Ledger.hashRecordBytes(records[records.length - 1]!), length: records.length };
}
function org() {
  const genesis = signRecord(owner, genesisBody(owner, filled(10), id(10), filled(20)));
  const anchor = ok(Bytes.genesisHash(Ledger.hashRecordBytes(genesis).toBytes()));
  const records = [genesis, initialDeclaration(genesis, owner)];
  const verify = () => Ledger.verifyLedger({ anchor, records, checkpoint: checkpoint(records) });
  const append = (
    signer: Keys,
    op: readonly CborValue[],
    sig?: Uint8Array,
    parent = checkpoint(records).head.toBytes()
  ) => {
    const record = signed([parent, signer.pk, op as CborValue], signer, sig);
    records.push(record);
    return record;
  };
  const join = (target: Keys, n: number, proofAnchor = anchor) =>
    admitMemberOperation(target, {
      genesis: proofAnchor.toBytes(),
      membershipId: id(n),
      requestId: id(n),
      userId: filled(n),
      expiresAt: null,
    }) as readonly CborValue[];
  const device = (target: Keys, kind: number, membership = id(10), proofAnchor = anchor) => {
    const machineId = new TextEncoder().encode(
      `machine:${Buffer.from(target.raw).toString('hex')}`
    );
    return admitDeviceOperation(target, {
      genesis: proofAnchor.toBytes(),
      membershipId: membership,
      kind: kind === 0 ? 'personal' : kind === 1 ? 'machine' : 'recovery',
      ...(kind === 1 ? { machineId, replaces: null } : {}),
    }) as readonly CborValue[];
  };
  return { anchor, records, verify, append, join, device };
}
function code<A>(r: Result.Result<A, { readonly code: string }>) {
  return Result.isFailure(r) ? r.failure.code : 'accepted';
}
function comparable(view: Ledger.LedgerView) {
  const s = view.inspectState();
  return {
    head: hex(view.head),
    length: view.length,
    owner: hex(s.owner),
    epoch: { ...s.epoch, keyCommitment: hex(s.epoch.keyCommitment) },
    members: [...s.members]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, hex(v.userId), v.role]),
    devices: [...s.devices]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, hex(v.membershipId), v.kind, hex(v.encryptionPublicKey)]),
  };
}

describe('strict records and caller-pinned chain', () => {
  it('position 1 holds exactly a [9, ...] declaration of capabilities 1 and 2', () => {
    const genesis = signRecord(owner, genesisBody(owner, filled(10), id(10), filled(20)));
    const anchor = ok(Bytes.genesisHash(Ledger.hashRecordBytes(genesis).toBytes()));
    const parent = Ledger.hashRecordBytes(genesis).toBytes();
    const second = (op: CborValue) => {
      const records = [genesis, signed([parent, owner.pk, op], owner)];
      return code(Ledger.verifyLedger({ anchor, records, checkpoint: checkpoint(records) }));
    };
    const join = admitMemberOperation(bob, {
      genesis: anchor.toBytes(),
      membershipId: id(2),
      requestId: id(2),
      userId: filled(2),
      expiresAt: null,
    }) as CborValue;
    expect(second(join)).toBe('invalid-operation');
    expect(second([9, [1]])).toBe('invalid-operation');
    expect(second([9, [2]])).toBe('invalid-operation');
    expect(second([9, [1, 2]])).toBe('accepted');
    const genesisOnly = ok(
      Ledger.verifyLedger({ anchor, records: [genesis], checkpoint: checkpoint([genesis]) })
    );
    const command = { _tag: 'RevokeDevice' as const, target: owner.deviceId };
    expect(code(Commands.prepareLedgerCommand(genesisOnly, owner.deviceId, command))).toBe(
      'invalid-operation'
    );
  });
  it('keeps persistent verified branches and failed authorization independent', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    const base = ok(o.verify()),
      before = comparable(base);
    const branch = (role: number) =>
      signed([base.head.toBytes(), owner.pk, [3, id(11), role]], owner);
    const aBytes = branch(1),
      bBytes = branch(3);
    const a = ok(
      Ledger.extendLedger(base, [aBytes], { head: Ledger.hashRecordBytes(aBytes), length: 4 })
    );
    const b = ok(
      Ledger.extendLedger(base, [bBytes], { head: Ledger.hashRecordBytes(bBytes), length: 4 })
    );
    expect(a.inspectState().members.get(hex(ok(Bytes.membershipId(id(11)))))?.role).toBe('admin');
    expect(b.inspectState().members.get(hex(ok(Bytes.membershipId(id(11)))))?.role).toBe('guest');
    const wrong = signed([base.head.toBytes(), owner.pk, [3, id(11), 2]], owner);
    expect(
      code(
        Ledger.extendLedger(base, [aBytes, wrong], {
          head: Ledger.hashRecordBytes(wrong),
          length: 5,
        })
      )
    ).toBe('wrong-parent');
    expect(comparable(base)).toEqual(before);
    expect(code(Ledger.requireLedgerContinuation(a, b))).toBe('checkpoint-mismatch');
    const detached = a.inspectState().members as Map<string, Ledger.Member>;
    detached.clear();
    expect(a.inspectState().members.size).toBe(2);
    expect(comparable(base)).toEqual(before);
  });

  it('cooperatively audits actual signed history with the same result and failure position', async () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    for (let index = 0; index < 96; index++) o.append(owner, [3, id(11), index % 2 ? 2 : 1]);
    const input = { anchor: o.anchor, records: o.records, checkpoint: checkpoint(o.records) };
    let turns = 0;
    const view = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const pulse = yield* Effect.forever(
            Effect.sync(() => {
              turns++;
            }).pipe(Effect.andThen(Effect.yieldNow))
          ).pipe(Effect.forkChild);
          const verified = yield* Ledger.verifyLedgerEffect(input);
          yield* Fiber.interrupt(pulse);
          return verified;
        })
      )
    );
    expect(turns).toBeGreaterThan(1);
    expect(comparable(view)).toEqual(comparable(ok(o.verify())));
    const bad = o.records.map((row) => new Uint8Array(row));
    bad[50]![bad[50]!.length - 1] ^= 1;
    const expected = Ledger.verifyLedger({ ...input, records: bad });
    const actual = await Effect.runPromise(
      Effect.result(Ledger.verifyLedgerEffect({ ...input, records: bad }))
    );
    expect(Result.isFailure(expected)).toBe(true);
    expect(Result.isFailure(actual)).toBe(true);
    if (Result.isFailure(expected) && Result.isFailure(actual)) {
      expect(actual.failure.code).toBe(expected.failure.code);
      expect(actual.failure.position).toBe(expected.failure.position);
    }
    expect(comparable(view)).toEqual(comparable(ok(o.verify())));
  });

  it('reports malformed CBOR at a cooperative batch boundary with the same positioned error as synchronous replay', async () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    for (let index = 0; index < 40; index++) o.append(owner, [3, id(11), index % 2 ? 2 : 1]);
    const input = { anchor: o.anchor, records: o.records, checkpoint: checkpoint(o.records) };
    const bad = o.records.map((row) => new Uint8Array(row));
    bad[31] = bad[31]!.subarray(0, bad[31]!.length - 1);
    const expected = Ledger.verifyLedger({ ...input, records: bad });
    const actual = await Effect.runPromise(
      Effect.result(
        Ledger.verifyLedgerEffect({ ...input, records: bad }).pipe(
          Effect.mapError((error) => ({ mapped: true as const, error }))
        )
      )
    );
    expect(Result.isFailure(expected) && expected.failure.position).toBe(31);
    expect(Result.isFailure(actual) && actual.failure).toEqual({
      mapped: true,
      error: Result.isFailure(expected) ? expected.failure : undefined,
    });
  });

  it('hashes the body under rec/v2 and accepts the composite signature only under sig/v2', () => {
    const o = org();
    const op = o.join(bob, 11);
    const body = ordinaryBody(checkpoint(o.records).head.toBytes(), owner, op as CborValue);
    const bodyBytes = ok(encodeCbor(body));
    const record = o.append(owner, op);
    const hash = Ledger.hashRecordBytes(record);
    expect(hash.toBytes()).toEqual(
      new Uint8Array(createHash('sha256').update(domain('rec/v2')).update(bodyBytes).digest())
    );
    expect(Ledger.RECORD_SIGNATURE_CONTEXT).toEqual(domain('sig/v2'));
    expect(ok(o.verify()).head.equals(hash)).toBe(true);
    for (const context of ['sig/v1', 'rec/v2', 'join-evidence/v1', 'possess/v3']) {
      const forged = ok(encodeCbor([body, owner.control(domain(context), bodyBytes)]));
      expect(Ledger.hashRecordBytes(forged).equals(hash)).toBe(true);
      const records = [o.records[0]!, o.records[1]!, forged];
      const result = Ledger.verifyLedger({
        anchor: o.anchor,
        records,
        checkpoint: checkpoint(records),
      });
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        code: 'bad-signature',
        position: 2,
      });
    }
  });
  it('rejects every byte truncation, trailing bytes, noncanonical integers and unknown versions/tags', () => {
    const o = org(),
      record = o.records[0]!;
    for (let n = 0; n < record.length; n++)
      expect(Result.isFailure(Ledger.decodeRecord(record.slice(0, n))), `cut ${n}`).toBe(true);
    expect(Result.isFailure(Ledger.decodeRecord(new Uint8Array([...record, 0])))).toBe(true);
    expect(
      Result.isFailure(
        Ledger.decodeRecord(new Uint8Array([...record.slice(0, 2), 0x18, 1, ...record.slice(3)]))
      )
    ).toBe(true);
    const bundle = keyBundleCbor(owner.bundle);
    for (const version of [1, 3])
      expect(
        code(
          Ledger.decodeRecord(signed([version, 1, bundle, filled(10), id(10), filled(20)], owner))
        )
      ).toBe('unknown-version');
    for (const badSuite of [0, 2, 99])
      expect(
        code(
          Ledger.decodeRecord(signed([2, badSuite, bundle, filled(10), id(10), filled(20)], owner))
        )
      ).toBe('unknown-version');
    for (const op of [[99], [2, id(11)]]) {
      expect(code(Ledger.decodeRecord(signed([o.anchor.toBytes(), owner.pk, op], owner)))).toBe(
        'unknown-operation'
      );
    }
    for (const op of [
      [3, id(11), 0],
      [4, 3, keyBundleCbor(phone.bundle), filled(0)],
      [4, 0, keyBundleCbor(phone.bundle), filled(0, 31)],
      [5, filled(4, 31)],
      [12, phone.pk, 1, filled(21)],
      [13, 0, filled(1, 31)],
      [7, 0, filled(1), filled(2, 72)],
      [7, 1, filled(1), filled(2, 71)],
    ])
      expect(
        Result.isFailure(Ledger.decodeRecord(signed([o.anchor.toBytes(), owner.pk, op], owner)))
      ).toBe(true);
  });
  it('rejects empty/missing/duplicated/reordered records and mismatched checkpoints', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(owner, [3, id(11), 1]);
    const endpoint = checkpoint(o.records);
    for (const records of [
      [],
      o.records.slice(0, 2),
      [o.records[0]!, o.records[2]!],
      [...o.records, o.records[2]!],
      [o.records[0]!, o.records[2]!, o.records[1]!],
    ])
      expect(
        Result.isFailure(Ledger.verifyLedger({ anchor: o.anchor, records, checkpoint: endpoint }))
      ).toBe(true);
    const dup = [o.records[0]!, o.records[1]!, o.records[1]!];
    expect(
      code(Ledger.verifyLedger({ anchor: o.anchor, records: dup, checkpoint: checkpoint(dup) }))
    ).toBe('wrong-parent');
    expect(
      code(
        Ledger.verifyLedger({
          anchor: o.anchor,
          records: o.records,
          checkpoint: { ...endpoint, head: ok(Bytes.recordHash(filled(99))) },
        })
      )
    ).toBe('checkpoint-mismatch');
  });
  it('rejects wrong genesis, signatures, predecessor and outer signer', () => {
    const o = org();
    expect(
      code(
        Ledger.verifyLedger({
          anchor: ok(Bytes.genesisHash(filled(99))),
          records: o.records,
          checkpoint: checkpoint(o.records),
        })
      )
    ).toBe('wrong-anchor');
    o.append(owner, [7, 1, filled(21), filled(30, 72)], filled(0, 3405));
    const r = o.verify();
    expect(code(r)).toBe('bad-signature');
    expect(Result.isFailure(r) && r.failure.position).toBe(2);
    const p = org();
    p.append(owner, [7, 1, filled(21), filled(30, 72)], undefined, filled(90));
    expect(code(p.verify())).toBe('wrong-parent');
    const q = org();
    q.records.push(
      signed(
        [checkpoint(q.records).head.toBytes(), owner.pk, [7, 1, filled(21), filled(30, 72)]],
        attacker
      )
    );
    expect(code(q.verify())).toBe('bad-signature');
  });
  it('binds off-ledger possession evidence to its Org, membership, kind and key bundle', () => {
    const o = org(),
      genesis = o.anchor.toBytes(),
      elsewhere = filled(99);
    const join = memberEvidence(bob, {
      genesis,
      requestId: id(11),
      userId: filled(11),
      expiresAt: null,
    });
    const memberFields = {
      genesis: o.anchor,
      requestId: ok(Bytes.requestId(id(11))),
      userId: ok(Bytes.userId(filled(11))),
      keyBundle: bob.bundle,
      expiresAt: null,
      possessionDigest: join.possessionDigest,
    };
    ok(Ledger.verifyMemberEvidence(join.evidence, memberFields));
    const crossOrg = memberEvidence(bob, {
      genesis: elsewhere,
      requestId: id(11),
      userId: filled(11),
      expiresAt: null,
    });
    for (const [evidence, fields] of [
      [crossOrg.evidence, { ...memberFields, possessionDigest: crossOrg.possessionDigest }],
      [join.evidence, { ...memberFields, keyBundle: carol.bundle }],
      [join.evidence, { ...memberFields, userId: ok(Bytes.userId(filled(12))) }],
      [join.evidence, { ...memberFields, expiresAt: 1 }],
    ] as const)
      expect(code(Ledger.verifyMemberEvidence(evidence, fields))).toBe('bad-proof');

    const possess = deviceEvidence(phone, { genesis, membershipId: id(10), kind: 'personal' });
    const deviceFields = {
      genesis: o.anchor,
      targetMembershipId: ok(Bytes.membershipId(id(10))),
      kind: 'personal' as Ledger.DeviceKind,
      keyBundle: phone.bundle,
      possessionDigest: possess.possessionDigest,
    };
    ok(Ledger.verifyDeviceEvidence(possess.evidence, deviceFields));
    for (const other of [
      deviceEvidence(phone, { genesis: elsewhere, membershipId: id(10), kind: 'personal' }),
      deviceEvidence(phone, { genesis, membershipId: id(11), kind: 'personal' }),
      deviceEvidence(phone, { genesis, membershipId: id(10), kind: 'recovery' }),
      deviceEvidence(carol, { genesis, membershipId: id(10), kind: 'personal' }),
    ])
      expect(
        code(
          Ledger.verifyDeviceEvidence(other.evidence, {
            ...deviceFields,
            possessionDigest: other.possessionDigest,
          })
        )
      ).toBe('bad-proof');
    const tampered = new Uint8Array(possess.evidence);
    tampered[tampered.length - 1] ^= 1;
    for (const possessionDigest of [possess.possessionDigest, Ledger.possessionDigestOf(tampered)])
      expect(
        code(Ledger.verifyDeviceEvidence(tampered, { ...deviceFields, possessionDigest }))
      ).toBe('bad-proof');
  });
});

describe('cloud machines (tags 14–16)', () => {
  const t0 = (tables: AuthorizationTables, device: Keys) =>
    tables.devices.find((row) => Buffer.from(row.deviceId).equals(Buffer.from(device.pk)))!;
  const machineId = (name: string) => new TextEncoder().encode(name);
  /** A ledger extended one record at a time, inserting due checkpoints; returns each record's verdict. */
  function cloudOrg() {
    const o = org();
    let view = ok(o.verify());
    const apply = (signer: Keys, op: readonly CborValue[]) => {
      if (Ledger.isCheckpointPosition(view.length)) {
        const proposal = ok(
          Admission.prepareLedgerCommand(view, owner.deviceId, { _tag: 'Checkpoint' })
        );
        const mark = new Uint8Array(
          Effect.runSync(Commands.signLedgerRecord(proposal, owner.ledgerSigner))
        );
        o.records.push(mark);
        view = ok(Ledger.extendLedger(view, [mark], checkpoint(o.records)));
      }
      const record = o.append(signer, op);
      const result = Ledger.extendLedger(view, [record], checkpoint(o.records));
      if (Result.isSuccess(result)) view = result.success;
      else o.records.pop();
      return code(result);
    };
    return { o, apply, view: () => view };
  }
  const admit = (cloud: Keys, name: string, replaces: Keys | null = null): CborValue[] => [
    14,
    keyBundleCbor(cloud.bundle),
    filled(cloud.seed & 0xff, 32),
    machineId(name),
    replaces ? replaces.pk : null,
  ];

  it('admits, rekeys and revokes cloud machines outside the device set and key recipients', () => {
    const c = cloudOrg();
    const first = keys(301),
      rekeyed = keys(302),
      second = keys(303);
    expect(c.apply(owner, admit(first, 'cm-1'))).toBe('accepted');
    let state = c.view().inspectState();
    expect([...state.cloudMachines.keys()]).toEqual([hex(first.deviceId)]);
    expect(state.devices.has(hex(first.deviceId) as never)).toBe(false);
    expect(state.devices.size).toBe(1);
    expect(c.apply(first, [15, first.pk])).toBe('unauthorized');
    expect(c.apply(owner, admit(rekeyed, 'cm-1', first))).toBe('accepted');
    state = c.view().inspectState();
    expect([...state.cloudMachines.keys()]).toEqual([hex(rekeyed.deviceId)]);
    expect(state.cloudMachines.get(hex(rekeyed.deviceId) as never)?.generationId.toBytes()).toEqual(
      first.pk
    );
    expect(state.epoch.rotationRequired).toBe(false);
    expect(c.apply(owner, admit(first, 'cm-1', rekeyed))).toBe('replay');
    expect(c.apply(owner, admit(rekeyed, 'cm-2'))).toBe('replay');
    expect(c.apply(owner, c.o.device(first, 0))).toBe('replay');
    expect(c.apply(owner, admit(second, 'cm-2'))).toBe('accepted');
    expect(c.apply(owner, [15, second.pk])).toBe('accepted');
    expect(c.view().inspectState().epoch.rotationRequired).toBe(true);
    expect(c.apply(owner, [15, second.pk])).toBe('invalid-operation');
    expect(c.apply(owner, [15, keys(304).pk])).toBe('invalid-operation');
    expect(c.apply(owner, [16, first.pk, 1, filled(81), filled(82, 72)])).toBe('invalid-operation');
    expect(c.apply(owner, [16, rekeyed.pk, 1, filled(81), filled(82, 72)])).toBe('accepted');
    state = c.view().inspectState();
    expect(state.cloudMachines.size).toBe(0);
    expect(state.epoch).toMatchObject({ number: 1, rotationRequired: false });
    expect(c.view().inspectState().devices.size).toBe(1);
  });

  it('only owners and admins on personal devices govern cloud machines', () => {
    const c = cloudOrg();
    expect(c.apply(owner, c.o.join(bob, 2))).toBe('accepted');
    const cloud = keys(311);
    expect(c.apply(bob, admit(cloud, 'cm-1'))).toBe('unauthorized');
    expect(c.apply(owner, [3, id(2), 1])).toBe('accepted');
    expect(c.apply(bob, admit(cloud, 'cm-1'))).toBe('accepted');
    expect(c.apply(owner, c.o.device(recovery, 2))).toBe('accepted');
    expect(c.apply(recovery, [15, cloud.pk])).toBe('unauthorized');
    expect(c.apply(bob, [15, cloud.pk])).toBe('accepted');
  });

  it('keeps an active machineId unique across device machines and cloud machines', () => {
    const c = cloudOrg();
    const deviceMachine = keys(321),
      cloud = keys(322);
    expect(c.apply(owner, c.o.device(deviceMachine, 1))).toBe('accepted');
    const deviceMachineId = c
      .view()
      .inspectState()
      .devices.get(hex(deviceMachine.deviceId) as never)!.machineId!;
    expect(c.apply(owner, admit(cloud, deviceMachineId))).toBe('invalid-operation');
    expect(c.apply(owner, admit(cloud, 'cm-shared'))).toBe('accepted');
    const other = keys(323);
    expect(
      c.apply(owner, [4, 1, keyBundleCbor(other.bundle), filled(9), machineId('cm-shared'), null])
    ).toBe('invalid-operation');
    expect(c.apply(owner, admit(keys(324), 'cm-other', cloud))).toBe('invalid-operation');
  });

  it('caps 64 active and 512 lifetime cloud machines per workspace; a rekey uses no active slot', () => {
    const c = cloudOrg();
    const active: Keys[] = [];
    for (let i = 0; i < 64; i++) {
      active.push(keys(1000 + i));
      expect(c.apply(owner, admit(active[i]!, `cm-${i}`))).toBe('accepted');
    }
    expect(c.apply(owner, admit(keys(1064), 'cm-64'))).toBe('device-quota-exceeded');
    let current = active[0]!;
    for (let n = 64; n < 512; n++) {
      const next = keys(1100 + n);
      expect(c.apply(owner, admit(next, 'cm-0', current))).toBe('accepted');
      current = next;
    }
    expect(c.view().inspectState().cloudMachines.size).toBe(64);
    expect(c.apply(owner, admit(keys(1700), 'cm-0', current))).toBe('device-quota-exceeded');
    expect(c.apply(owner, [15, current.pk])).toBe('accepted');
    expect(c.apply(owner, admit(keys(1701), 'cm-0'))).toBe('device-quota-exceeded');
  }, 120_000);

  it('binds possess-cloud/v1 evidence byte for byte to the workspace, key bundle and machineId', () => {
    const o = org();
    const cloud = keys(351);
    const signedEvidence = Effect.runSync(
      Ledger.signCloudMachineEvidence(cloud.ledgerSigner, { genesis: o.anchor, machineId: 'cm-a' })
    );
    const fields = {
      genesis: o.anchor,
      keyBundle: cloud.bundle,
      machineId: 'cm-a',
      possessionDigest: signedEvidence.possessionDigest,
    };
    ok(Ledger.verifyCloudMachineEvidence(signedEvidence.evidence, fields));
    const record = signed(
      [
        o.records.at(-1) ? checkpoint(o.records).head.toBytes() : filled(0),
        owner.pk,
        [
          14,
          keyBundleCbor(cloud.bundle),
          signedEvidence.possessionDigest.toBytes(),
          machineId('cm-a'),
          null,
        ],
      ],
      owner
    );
    ok(Ledger.checkAdmissionEvidence(record, signedEvidence.evidence));
    expect(code(Ledger.checkAdmissionEvidence(record, null))).toBe('bad-proof');
    const otherWorkspace = ok(Bytes.genesisHash(filled(99)));
    for (const expected of [
      { ...fields, genesis: otherWorkspace },
      { ...fields, keyBundle: carol.bundle },
      { ...fields, machineId: 'cm-b' },
      { ...fields, possessionDigest: ok(Bytes.possessionDigest(filled(5))) },
    ])
      expect(code(Ledger.verifyCloudMachineEvidence(signedEvidence.evidence, expected))).toBe(
        'bad-proof'
      );
    const device = deviceEvidence(cloud, {
      genesis: o.anchor.toBytes(),
      membershipId: id(10),
      kind: 'personal',
    });
    expect(
      code(
        Ledger.verifyCloudMachineEvidence(device.evidence, {
          ...fields,
          possessionDigest: device.possessionDigest,
        })
      )
    ).toBe('bad-proof');
  });

  it('decodes snapshot cloud-machine fields only with every binding, cap and uniqueness rule', () => {
    const c = cloudOrg();
    const deviceMachine = keys(341),
      cloud = keys(342),
      retired = keys(343);
    expect(c.apply(owner, c.o.device(deviceMachine, 1))).toBe('accepted');
    expect(c.apply(owner, admit(retired, 'cm-r'))).toBe('accepted');
    expect(c.apply(owner, [15, retired.pk])).toBe('accepted');
    expect(c.apply(owner, admit(cloud, 'cm-a'))).toBe('accepted');
    const tables = ok(tablesOf(internalViewState(c.view()) as InternalState));
    const decodeEdited = (edit: (t: AuthorizationTables) => AuthorizationTables) =>
      code(decodeSnapshotV7(ok(encodeSnapshotV7(edit(tables)))));
    const decoded = ok(decodeSnapshotV7(ok(encodeSnapshotV7(tables))));
    expect(decoded.stateDigest).toEqual(ok(Ledger.checkpointDigestOfView(c.view())).toBytes());
    expect(decoded.tables.cloudMachines).toHaveLength(2);
    const editCloud = (
      t: AuthorizationTables,
      active: boolean,
      change: (row: CloudMachineEntry) => CloudMachineEntry
    ) => ({
      ...t,
      cloudMachines: t.cloudMachines!.map((row) => (row.active === active ? change(row) : row)),
    });
    expect(
      decodeEdited((t) =>
        editCloud(t, true, (row) => ({ ...row, transportKeyDigest: new Uint8Array(32) }))
      )
    ).toBe('invalid-key');
    expect(
      decodeEdited((t) =>
        editCloud(t, true, (row) => ({ ...row, cloudDeviceId: new Uint8Array(32).fill(7) }))
      )
    ).toBe('invalid-key');
    const deviceRow = t0(tables, deviceMachine);
    expect(
      decodeEdited((t) =>
        editCloud(t, true, (row) => ({ ...row, machineId: deviceRow.machine!.machineId }))
      )
    ).toBe('canonical');
    expect(
      decodeEdited((t) =>
        editCloud(t, false, (row) => ({
          ...row,
          signingPublicKey: deviceRow.signingPublicKey,
          signingP384KeyDigest: deviceRow.signingP384KeyDigest,
        }))
      )
    ).toBe('replay');
    const retiredRow = tables.cloudMachines!.find((row) => !row.active)!;
    const many = (count: number, active: boolean) =>
      Array.from({ length: count }, (_, i) => {
        const cloudDeviceId = new Uint8Array(32);
        new DataView(cloudDeviceId.buffer).setUint32(0, i);
        return {
          ...(active ? decoded.tables.cloudMachines!.find((r) => r.active)! : retiredRow),
          cloudDeviceId,
        };
      });
    expect(decodeEdited((t) => ({ ...t, cloudMachines: many(65, true) }))).toBe('canonical');
    expect(decodeEdited((t) => ({ ...t, cloudMachines: many(513, false) }))).toBe('canonical');
  });

  it('commits cloud machines to the state digest, snapshots and retained state like replay', () => {
    const c = cloudOrg();
    const cloud = keys(331),
      retired = keys(332);
    expect(c.apply(owner, admit(retired, 'cm-r'))).toBe('accepted');
    expect(c.apply(owner, [15, retired.pk])).toBe('accepted');
    expect(c.apply(owner, admit(cloud, 'cm-a'))).toBe('accepted');
    const view = c.view();
    const digest = ok(Ledger.checkpointDigestOfView(view));
    const restored = ok(Ledger.restoreVerifiedState(ok(Ledger.exportVerifiedState(view))));
    expect(ok(Ledger.checkpointDigestOfView(restored)).toBytes()).toEqual(digest.toBytes());
    expect([...restored.inspectState().cloudMachines.keys()]).toEqual([hex(cloud.deviceId)]);
    const reuse = signed([restored.head.toBytes(), owner.pk, admit(retired, 'cm-r2')], owner);
    expect(
      code(
        Ledger.extendLedger(restored, [reuse], {
          head: Ledger.hashRecordBytes(reuse),
          length: restored.length + 1,
        })
      )
    ).toBe('replay');
    expect(c.apply(owner, [15, cloud.pk])).toBe('accepted');
    expect(ok(Ledger.checkpointDigestOfView(c.view())).toBytes()).not.toEqual(digest.toBytes());
  });
});

describe('atomic member removal and epoch publication', () => {
  const publicKey = (key: Keys) => key.publicKey;
  const permissions = (view: Ledger.LedgerView, key: Keys) =>
    ok(Ledger.contentPermissions(view, publicKey(key)));
  const fullAuthor = (view: Ledger.LedgerView, key: Bytes.SigningPublicKey) => {
    const author = ok(Snapshots.historicalContentIdentity(view, key));
    if (author.kind !== 'member') throw new Error('expected original author facts');
    return author;
  };
  function populated() {
    const o = org();
    o.append(owner, o.join(bob, 11));
    for (const [device, kind] of [
      [phone, 0],
      [machine, 1],
      [recovery, 2],
    ] as const)
      o.append(bob, o.device(device, kind, id(11)));
    o.append(owner, o.join(carol, 12));
    return o;
  }
  const operation = (
    member = id(11),
    epoch = 1,
    commitment = filled(21),
    packet = filled(30, 72)
  ) => [8, member, epoch, commitment, packet] as const;
  it('removes every target device and enables the next epoch in one signed record while preserving history', () => {
    const o = populated();
    o.append(bob, [5, phone.pk]);
    const before = ok(o.verify()),
      original = comparable(before);
    expect(before.inspectState().epoch.rotationRequired).toBe(true);
    const record = signed([before.head.toBytes(), owner.pk, operation()], owner);
    const view = ok(
      Ledger.extendLedger(before, [record], {
        head: Ledger.hashRecordBytes(record),
        length: before.length + 1,
      })
    );
    const decoded = ok(Ledger.decodeRecord(record));
    expect(decoded.body.type === 'ordinary' && decoded.body.operation.type).toBe(
      'removeMemberAndPublishEpoch'
    );
    expect(view.length).toBe(before.length + 1);
    expect(view.inspectState().members.has(keyId(id(11)))).toBe(false);
    expect(view.inspectState().members.has(keyId(id(12)))).toBe(true);
    for (const device of [bob, phone, machine, recovery]) {
      expect(view.inspectState().devices.has(deviceIdHex(device.deviceId))).toBe(false);
      expect(permissions(view, device)).toEqual({
        mayWriteDocument: false,
        maySealNewContent: false,
      });
      expect(hex(fullAuthor(view, publicKey(device)).memberInstance)).toBe(keyId(id(11)));
    }
    expect(view.inspectState().devices.has(deviceIdHex(owner.deviceId))).toBe(true);
    expect(view.inspectState().devices.has(deviceIdHex(carol.deviceId))).toBe(true);
    expect(view.inspectState().epoch).toMatchObject({ number: 1, rotationRequired: false });
    expect(ok(Ledger.epochHistoryPacket(view, 1)).packet).toEqual(filled(30, 72));
    expect(hex(ok(Ledger.epochHistoryPacket(view, 0)).commitment)).toBe(keyId(filled(20)));
    expect(comparable(before)).toEqual(original);
    expect(permissions(view, owner).maySealNewContent).toBe(true);
  });
  it('checks pre-state Owner personal authority, target and epoch before publishing any successor', () => {
    const o = populated();
    o.append(owner, [3, id(11), 1]);
    const base = ok(o.verify()),
      original = comparable(base);
    const cases: readonly [Keys, readonly CborValue[], Ledger.LedgerError['code']][] = [
      [bob, operation(), 'unauthorized'],
      [machine, operation(), 'unauthorized'],
      [recovery, operation(), 'unauthorized'],
      [carol, operation(), 'unauthorized'],
      [owner, operation(id(10)), 'unauthorized'],
      [owner, operation(id(99)), 'unauthorized'],
      [owner, operation(id(11), 2), 'invalid-operation'],
      [owner, operation(id(11), 1, filled(20)), 'replay'],
    ];
    for (const [actor, op, expected] of cases) {
      const record = signed([base.head.toBytes(), actor.pk, op], actor);
      expect(
        code(
          Ledger.extendLedger(base, [record], {
            head: Ledger.hashRecordBytes(record),
            length: base.length + 1,
          })
        )
      ).toBe(expected);
      expect(comparable(base)).toEqual(original);
      expect(base.inspectState().members.has(keyId(id(11)))).toBe(true);
      expect(base.inspectState().epoch.number).toBe(0);
    }
    for (const op of [
      [2, id(11)],
      operation(id(11), 0),
      operation(id(11), 1, filled(21), filled(30, 71)),
      [8, id(11), 1, filled(21), filled(30, 72), 0],
    ]) {
      const record = signed([base.head.toBytes(), owner.pk, op], owner);
      expect(Result.isFailure(Ledger.decodeRecord(record))).toBe(true);
    }
  });
  it('retains retired member and device replay prevention in full replay and the single snapshot format', () => {
    const o = populated(),
      before = ok(o.verify()),
      priorSnapshot = ok(Snapshots.verifyLedgerSnapshot(endorsed(before)));
    const record = o.append(owner, operation()),
      full = ok(o.verify());
    const suffix = ok(Ledger.extendLedger(priorSnapshot, [record], checkpoint(o.records)));
    const fresh = ok(Snapshots.verifyLedgerSnapshot(endorsed(full)));
    for (const view of [suffix, fresh]) {
      expect(comparable(view)).toEqual(comparable(full));
      expect(hex(ok(Snapshots.comparisonNote(view, publicKey(owner))).stateDigest)).toBe(
        hex(ok(Snapshots.comparisonNote(full, publicKey(owner))).stateDigest)
      );
      // A reader holding no device gets the same digest as the members' notes.
      expect(hex(ok(Snapshots.ledgerStateDigest(view)))).toBe(
        hex(ok(Snapshots.comparisonNote(full, publicKey(owner))).stateDigest)
      );
      expect(ok(Ledger.epochHistoryPacket(view, 1)).packet).toEqual(filled(30, 72));
      for (const op of [o.join(attacker, 11), o.join(bob, 13), o.device(phone, 0, id(10))]) {
        const reuse = signed([view.head.toBytes(), owner.pk, op], owner);
        expect(
          code(
            Ledger.extendLedger(view, [reuse], {
              head: Ledger.hashRecordBytes(reuse),
              length: view.length + 1,
            })
          )
        ).toBe('replay');
      }
    }
    for (const view of [fresh, suffix])
      expect(hex(fullAuthor(view, publicKey(bob)).memberInstance)).toBe(keyId(id(11)));
    // The removal record is authenticated at its one exact position; old-point
    // trust never accepts a new post-removal state merely because the signer agrees.
    expect(
      code(
        Snapshots.verifyLedgerSnapshot({
          snapshot: endorsed(full).snapshot,
          trust: endorsed(before).trust,
        })
      )
    ).toBe('checkpoint-mismatch');
  });
  it('tag 12 revokes another own device and publishes the next epoch exactly as tag 5 then tag 7', () => {
    const dave = keys(8);
    const o = org();
    o.append(owner, o.device(phone, 0));
    o.append(owner, o.join(bob, 11));
    o.append(bob, o.device(machine, 1, id(11)));
    o.append(owner, o.join(carol, 12));
    o.append(owner, [3, id(12), 1]);
    o.append(carol, o.device(dave, 0, id(12)));
    o.append(owner, o.device(recovery, 2));
    const base = ok(o.verify()),
      original = comparable(base);
    const extend = (signer: Keys, op: readonly CborValue[]) => {
      const record = signed([base.head.toBytes(), signer.pk, op], signer);
      return Ledger.extendLedger(base, [record], {
        head: Ledger.hashRecordBytes(record),
        length: base.length + 1,
      });
    };
    const tag12 = (target: Keys, epoch = 1, commitment = filled(21)) =>
      [12, target.pk, epoch, commitment, filled(30, 72)] as const;
    for (const [signer, target] of [
      [owner, phone],
      [owner, recovery],
      [phone, owner],
      [carol, dave],
    ] as const) {
      const view = ok(extend(signer, tag12(target)));
      expect(view.inspectState().devices.has(deviceIdHex(target.deviceId))).toBe(false);
      expect(view.inspectState().devices.has(deviceIdHex(signer.deviceId))).toBe(true);
      expect(view.inspectState().epoch).toMatchObject({ number: 1, rotationRequired: false });
      expect(ok(Ledger.epochHistoryPacket(view, 1)).packet).toEqual(filled(30, 72));
      expect(code(Ledger.epochPublicationRecord(view, 1))).toBe('accepted');
      expect(ok(Ledger.contentPermissions(view, target.publicKey)).mayWriteDocument).toBe(false);
      expect(hex(fullAuthor(view, target.publicKey).actor)).toBe(
        hex(fullAuthor(base, target.publicKey).actor)
      );
    }
    for (const [signer, op, expected] of [
      [owner, tag12(owner), 'unauthorized'], // self-target
      [owner, tag12(bob), 'unauthorized'], // another member's device
      [carol, tag12(machine), 'unauthorized'],
      [bob, tag12(machine), 'unauthorized'], // Member, own machine
      [machine, tag12(bob), 'unauthorized'], // machine signer
      [recovery, tag12(phone), 'unauthorized'], // recovery signer
      [owner, tag12(phone, 2), 'invalid-operation'], // not the next epoch
      [owner, tag12(phone, 1, filled(20)), 'replay'], // used commitment
    ] as const) {
      expect(code(extend(signer, op)), `${hex(signer.deviceId)} ${String(op[2])}`).toBe(expected);
      expect(comparable(base)).toEqual(original);
    }
    o.append(owner, [5, phone.pk]);
    o.append(owner, tag12(phone));
    expect(code(o.verify())).toBe('unauthorized');
  });
  it('accepts a currently authorized second Owner personal device, but never a target that became Owner', () => {
    const o = org();
    o.append(owner, o.device(phone, 0));
    o.append(owner, o.join(bob, 11));
    const before = ok(o.verify()),
      candidate = signed([before.head.toBytes(), phone.pk, operation()], phone);
    expect(
      Result.isSuccess(
        Ledger.extendLedger(before, [candidate], {
          head: Ledger.hashRecordBytes(candidate),
          length: before.length + 1,
        })
      )
    ).toBe(true);
    o.append(owner, [6, id(11)]);
    const transferred = ok(o.verify());
    const invalid = signed([transferred.head.toBytes(), owner.pk, operation()], owner);
    expect(
      code(
        Ledger.extendLedger(transferred, [invalid], {
          head: Ledger.hashRecordBytes(invalid),
          length: transferred.length + 1,
        })
      )
    ).toBe('unauthorized');
  });
});

describe('deterministic permissions from preceding state', () => {
  it.each(['member', 'guest', 'admin'] as const)(
    '%s cannot change roles or transfer Owner',
    (role) => {
      for (const op of [
        [3, id(12), 1],
        [6, id(12)],
      ]) {
        const o = org();
        o.append(owner, o.join(bob, 11));
        o.append(owner, o.join(carol, 12));
        if (role !== 'member') o.append(owner, [3, id(11), role === 'guest' ? 3 : 1]);
        o.append(bob, op);
        expect(code(o.verify())).toBe('unauthorized');
      }
    }
  );
  it.each(['member', 'guest'] as const)('%s cannot invite or publish epochs', (role) => {
    for (const operation of ['join', 'epoch']) {
      const o = org();
      o.append(owner, o.join(bob, 11));
      if (role === 'guest') o.append(owner, [3, id(11), 3]);
      o.append(bob, operation === 'join' ? o.join(carol, 12) : [7, 1, filled(21), filled(30, 72)]);
      expect(code(o.verify())).toBe('unauthorized');
    }
  });
  it.each([1, 2])('Owner device kind %i cannot manage, revoke, or invite', (kind) => {
    for (const op of ['epoch', 'join', 'revoke', 'transfer']) {
      const o = org();
      o.append(owner, o.join(bob, 11));
      o.append(owner, o.device(machine, kind));
      o.append(
        machine,
        op === 'epoch'
          ? [7, 1, filled(21), filled(30, 72)]
          : op === 'join'
            ? o.join(carol, 12)
            : op === 'revoke'
              ? [5, owner.pk]
              : [6, id(11)]
      );
      expect(code(o.verify())).toBe('unauthorized');
    }
  });
  it('Admin can invite Member and rotate; demotion removes management from all personal devices', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(owner, [3, id(11), 1]);
    o.append(bob, o.device(phone, 0, id(11)));
    o.append(phone, o.join(carol, 12));
    o.append(phone, [7, 1, filled(21), filled(30, 72)]);
    expect(
      ok(o.verify())
        .inspectState()
        .members.get(keyId(id(12)))?.role
    ).toBe('member');
    o.append(owner, [3, id(11), 2]);
    const view = ok(o.verify());
    for (const signer of [bob, phone]) {
      const record = signed(
        [view.head.toBytes(), signer.pk, [7, 2, filled(22), filled(30, 72)]],
        signer
      );
      expect(
        code(
          Ledger.extendLedger(view, [record], {
            head: Ledger.hashRecordBytes(record),
            length: view.length + 1,
          })
        )
      ).toBe('unauthorized');
    }
  });
  it('Owner cannot demote itself or revoke its last governing device, and cannot revoke another member device', () => {
    for (const op of [
      [3, id(10), 1],
      [5, owner.pk],
      [5, bob.pk],
    ]) {
      const o = org();
      o.append(owner, o.join(bob, 11));
      o.append(owner, op);
      expect(code(o.verify())).toBe('unauthorized');
    }
  });
  it('recovery admits only own personal devices; revoked approver does not revoke its approved child', () => {
    const o = org();
    o.append(owner, o.device(recovery, 2));
    o.append(recovery, o.device(phone, 0));
    o.append(owner, [5, recovery.pk]);
    const view = ok(o.verify());
    expect(view.inspectState().devices.has(deviceIdHex(phone.deviceId))).toBe(true);
    o.append(phone, [7, 1, filled(21), filled(30, 72)]);
    expect(code(o.verify())).toBe('accepted');
    for (const kind of [1, 2]) {
      const p = org();
      p.append(owner, p.device(recovery, 2));
      p.append(recovery, p.device(phone, kind));
      expect(code(p.verify())).toBe('unauthorized');
    }
  });
  it('Guest can recover own personal device, cannot register machine; Owner may transfer to a Guest with R', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(bob, o.device(recovery, 2, id(11)));
    o.append(owner, [3, id(11), 3]);
    o.append(recovery, o.device(phone, 0, id(11)));
    o.append(bob, [5, bob.pk]);
    o.append(owner, [6, id(11)]);
    const s = ok(o.verify()).inspectState();
    expect(hex(s.owner)).toBe(keyId(id(11)));
    expect(s.members.get(keyId(id(10)))?.role).toBe('admin');
    const p = org();
    p.append(owner, p.join(bob, 11));
    p.append(owner, [3, id(11), 3]);
    p.append(bob, p.device(machine, 1, id(11)));
    expect(code(p.verify())).toBe('unauthorized');
  });
  it('transfer rejects a member whose only remaining device is a machine', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(bob, o.device(machine, 1, id(11)));
    o.append(bob, [5, bob.pk]);
    o.append(owner, [6, id(11)]);
    expect(code(o.verify())).toBe('unauthorized');
  });
  it('rejects used membership, user, signing/encryption keys, revoked key reuse and repeated epoch commitments', () => {
    for (const replay of ['membership', 'user', 'signing', 'encryption', 'revoked', 'commitment']) {
      const o = org();
      o.append(owner, o.join(bob, 11));
      if (replay === 'membership') o.append(owner, o.join(carol, 11));
      if (replay === 'user') {
        const j = o.join(carol, 11);
        o.append(owner, [1, id(12), j[2]]);
      }
      if (replay === 'signing') o.append(bob, o.device(bob, 0, id(11)));
      if (replay === 'encryption') {
        o.append(bob, o.device(keys(40, bob.enc), 0, id(11)));
      }
      if (replay === 'revoked') {
        o.append(owner, o.device(phone, 0));
        o.append(owner, [5, phone.pk]);
        o.append(owner, o.device(phone, 0));
      }
      if (replay === 'commitment') o.append(owner, [7, 1, filled(20), filled(30, 72)]);
      expect(code(o.verify()), replay).toBe('replay');
    }
  });
  it('enforces epoch order and revoked signer authorization', () => {
    const o = org();
    o.append(owner, o.device(phone, 0));
    o.append(owner, [5, phone.pk]);
    o.append(phone, [7, 1, filled(21), filled(30, 72)]);
    expect(code(o.verify())).toBe('unauthorized');
    const p = org();
    p.append(owner, [7, 2, filled(21), filled(30, 72)]);
    expect(code(p.verify())).toBe('invalid-operation');
  });
});

describe('verified view is a runtime boundary', () => {
  it('full replay equals every incremental split and repeated replay', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(owner, [3, id(11), 1]);
    o.append(bob, o.device(recovery, 2, id(11)));
    o.append(recovery, o.device(phone, 0, id(11)));
    o.append(bob, [5, recovery.pk]);
    o.append(owner, [6, id(11)]);
    o.append(phone, [7, 1, filled(21), filled(30, 72)]);
    const full = ok(o.verify());
    for (let split = 1; split <= o.records.length; split++) {
      const prefix = o.records.slice(0, split);
      const view = ok(
        Ledger.verifyLedger({ anchor: o.anchor, records: prefix, checkpoint: checkpoint(prefix) })
      );
      expect(
        comparable(ok(Ledger.extendLedger(view, o.records.slice(split), checkpoint(o.records))))
      ).toEqual(comparable(full));
    }
    expect(comparable(ok(o.verify()))).toEqual(comparable(full));
  });
  it('failed suffix, checkpoint and inspection mutation cannot advance or alter a view', () => {
    const o = org();
    const view = ok(o.verify()),
      before = comparable(view);
    const inspection = view.inspectState();
    (inspection.devices as unknown as Map<string, unknown>).clear();
    (inspection.members as Map<string, unknown>).clear();
    inspection.owner.toBytes().fill(99);
    expect(comparable(view)).toEqual(before);
    const good = signed([view.head.toBytes(), owner.pk, [7, 1, filled(21), filled(30, 72)]], owner);
    const bad = signed(
      [Ledger.hashRecordBytes(good).toBytes(), owner.pk, [7, 2, filled(22), filled(30, 72)]],
      owner,
      filled(0, 3405)
    );
    expect(
      code(Ledger.extendLedger(view, [good, bad], { head: Ledger.hashRecordBytes(bad), length: 4 }))
    ).toBe('bad-signature');
    expect(comparable(view)).toEqual(before);
    expect(code(Ledger.extendLedger(view, [good], { head: view.head, length: 3 }))).toBe(
      'checkpoint-mismatch'
    );
    expect(comparable(view)).toEqual(before);
    expect(
      ok(
        Ledger.extendLedger(view, [good], { head: Ledger.hashRecordBytes(good), length: 3 })
      ).inspectState().epoch.number
    ).toBe(1);
  });
  it('inspection returns detached keys: rewriting an inspected control key cannot let another key sign as that device', () => {
    const o = org();
    const view = ok(o.verify());
    const inspected = view.inspectState().devices.get(deviceIdHex(owner.deviceId))!;
    inspected.keyBundle.controlPublicKey.set(attacker.bundle.controlPublicKey);
    inspected.keyBundle.transportPublicKey.fill(0);
    expect(view.inspectState().devices.get(deviceIdHex(owner.deviceId))!.keyBundle).toEqual(
      owner.bundle
    );
    const op = [7, 1, filled(21), filled(30, 72)];
    const forged = signed([view.head.toBytes(), owner.pk, op], attacker);
    expect(
      code(Ledger.extendLedger(view, [forged], { head: Ledger.hashRecordBytes(forged), length: 3 }))
    ).toBe('bad-signature');
    const genuine = signed([view.head.toBytes(), owner.pk, op], owner);
    expect(
      code(
        Ledger.extendLedger(view, [genuine], { head: Ledger.hashRecordBytes(genuine), length: 3 })
      )
    ).toBe('accepted');
  });
  it('refuses structural/prototype clones and cannot expose a constructor to mint trusted state', () => {
    const o = org();
    const view = ok(o.verify());
    expect(Object.getPrototypeOf(view)).toBe(null);
    expect(Reflect.get(view, 'constructor')).toBeUndefined();
    for (const fake of [{ ...view }, Object.create(view), Object.assign(Object.create(null), view)])
      expect(code(Ledger.extendLedger(fake, [], { head: view.head, length: view.length }))).toBe(
        'unauthorized'
      );
    // Permissive verifier injection is not a public capability; even forced extra arguments cannot bypass verification.
    o.append(owner, [7, 1, filled(21), filled(30, 72)], filled(0, 3405));
    expect(
      code(
        Ledger.verifyLedger({
          anchor: o.anchor,
          records: o.records,
          checkpoint: checkpoint(o.records),
          verifier: () => true,
        } as Parameters<typeof Ledger.verifyLedger>[0])
      )
    ).toBe('bad-signature');
  });
});

const fullAuthor = (view: Ledger.LedgerView, device: Bytes.SigningPublicKey) => {
  const identity = ok(Snapshots.historicalContentIdentity(view, device));
  expect(identity.kind).toBe('member');
  if (identity.kind !== 'member') throw new Error('missing full-history member attribution');
  return identity;
};

describe('verified historical facts and current content permissions', () => {
  const publicKey = (key: Keys) => key.publicKey;
  const permissions = (view: Ledger.LedgerView, key: Keys) =>
    ok(Ledger.contentPermissions(view, publicKey(key)));
  it('retains admission identity after revocation without granting current write rights', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(bob, o.device(phone, 0, id(11)));
    const prior = ok(o.verify());
    expect(permissions(prior, phone)).toEqual({ mayWriteDocument: true, maySealNewContent: true });
    o.append(bob, [5, phone.pk]);
    const current = ok(o.verify());
    const author = ok(Snapshots.historicalContentIdentity(current, publicKey(phone)));
    expect(author.kind).toBe('member');
    if (author.kind !== 'member') throw new Error('missing full-history member attribution');
    expect(hex(author.device)).toBe(keyId(phone.raw));
    expect(author.deviceId.equals(phone.deviceId)).toBe(true);
    expect(hex(author.actor)).toBe(keyId(filled(11)));
    expect(hex(author.memberInstance)).toBe(keyId(id(11)));
    author.actor.toBytes().fill(0);
    author.memberInstance.toBytes().fill(0);
    expect(hex(fullAuthor(current, publicKey(phone)).actor)).toBe(keyId(filled(11)));
    expect(permissions(current, phone)).toEqual({
      mayWriteDocument: false,
      maySealNewContent: false,
    });
    expect(permissions(prior, phone)).toEqual({ mayWriteDocument: true, maySealNewContent: true });
    expect(code(Snapshots.historicalContentIdentity(current, publicKey(attacker)))).toBe(
      'unauthorized'
    );
  });
  it('keeps active writers available while manual rotation is pending', () => {
    const o = org();
    o.append(owner, o.device(phone, 0));
    o.append(owner, [5, phone.pk]);
    const pending = ok(o.verify());
    expect(pending.inspectState().epoch.rotationRequired).toBe(true);
    expect(permissions(pending, owner)).toEqual({
      mayWriteDocument: true,
      maySealNewContent: true,
    });
    o.append(owner, [7, 1, filled(21), filled(30, 72)]);
    const rotated = ok(
      Ledger.extendLedger(pending, [o.records[o.records.length - 1]!], checkpoint(o.records))
    );
    expect(permissions(rotated, owner)).toEqual({
      mayWriteDocument: true,
      maySealNewContent: true,
    });
    expect(permissions(pending, owner).maySealNewContent).toBe(true);
    expect(permissions(rotated, phone).mayWriteDocument).toBe(false);
  });
  it('uses current role/kind for permission and admission history for attribution', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(bob, o.device(machine, 1, id(11)));
    o.append(bob, o.device(recovery, 2, id(11)));
    const member = ok(o.verify());
    expect(permissions(member, bob).mayWriteDocument).toBe(true);
    expect(permissions(member, machine).mayWriteDocument).toBe(true);
    expect(permissions(member, recovery)).toEqual({
      mayWriteDocument: false,
      maySealNewContent: false,
    });
    o.append(owner, [3, id(11), 3]);
    const guest = ok(o.verify());
    for (const key of [bob, machine, recovery]) {
      expect(permissions(guest, key)).toEqual({
        mayWriteDocument: false,
        maySealNewContent: false,
      });
      expect(hex(fullAuthor(guest, publicKey(key)).actor)).toBe(keyId(filled(11)));
    }
    expect(permissions(guest, attacker)).toEqual({
      mayWriteDocument: false,
      maySealNewContent: false,
    });
    o.append(owner, [3, id(11), 1]);
    const admin = ok(o.verify());
    expect(permissions(admin, machine).mayWriteDocument).toBe(true);
    expect(permissions(admin, recovery).mayWriteDocument).toBe(false);
  });
  it('returns owned signed epoch facts, not invented keys or packet validity', () => {
    const o = org();
    const genesis = ok(o.verify());
    expect(ok(Ledger.epochHistoryPacket(genesis, 0)).packet).toHaveLength(0);
    expect(hex(ok(Ledger.epochHistoryPacket(genesis, 0)).commitment)).toBe(keyId(filled(20)));
    expect(code(Ledger.epochHistoryPacket(genesis, 1))).toBe('unauthorized');
    o.append(owner, [7, 1, filled(21), filled(30, 72)]);
    o.append(owner, [7, 2, filled(22), filled(31, 72)]);
    const full = ok(o.verify());
    for (let split = 1; split <= o.records.length; split++) {
      const prefix = o.records.slice(0, split);
      const view = ok(
        Ledger.extendLedger(
          ok(
            Ledger.verifyLedger({
              anchor: o.anchor,
              records: prefix,
              checkpoint: checkpoint(prefix),
            })
          ),
          o.records.slice(split),
          checkpoint(o.records)
        )
      );
      for (const epoch of [1, 2]) {
        const row = ok(Ledger.epochHistoryPacket(view, epoch));
        expect(row.epoch).toBe(epoch);
        expect(row.packet).toEqual(filled(29 + epoch, 72));
        expect(hex(row.commitment)).toBe(keyId(filled(20 + epoch)));
        row.packet.fill(0);
        expect(ok(Ledger.epochHistoryPacket(view, epoch)).packet).toEqual(filled(29 + epoch, 72));
      }
    }
    for (const invalid of [-1, 1.5, NaN, Infinity, 2 ** 32])
      expect(Result.isFailure(Ledger.epochHistoryPacket(full, invalid))).toBe(true);
    expect(code(Ledger.epochHistoryPacket(full, 3))).toBe('unauthorized');
    expect(code(Ledger.epochHistoryPacket(genesis, 1))).toBe('unauthorized');
  });
  it('does not disclose facts or permissions through forged/cloned views or failed suffixes', () => {
    const o = org(),
      view = ok(o.verify());
    for (const fake of [
      { ...view },
      { ...view, inspectState: () => view.inspectState() },
      Object.create(view),
    ] as Ledger.LedgerView[]) {
      expect(code(Snapshots.historicalContentIdentity(fake, publicKey(owner)))).toBe(
        'unauthorized'
      );
      expect(code(Ledger.contentPermissions(fake, publicKey(owner)))).toBe('unauthorized');
      expect(code(Ledger.epochHistoryPacket(fake, 0))).toBe('unauthorized');
    }
    o.append(owner, o.join(bob, 11));
    o.append(owner, [7, 1, filled(21), filled(30, 72)], new Uint8Array(3405));
    expect(
      Result.isFailure(Ledger.extendLedger(view, o.records.slice(1), checkpoint(o.records)))
    ).toBe(true);
    expect(code(Snapshots.historicalContentIdentity(view, publicKey(bob)))).toBe('unauthorized');
    expect(code(Ledger.epochHistoryPacket(view, 1))).toBe('unauthorized');
    expect(permissions(view, owner).maySealNewContent).toBe(true);
  });
});

describe('authorized ordinary record preparation and signing', () => {
  const signer = (key: Keys) => key.ledgerSigner;
  it('owns canonical unsigned bytes, signs the exact parent and passes real replay', async () => {
    const o = org(),
      view = ok(o.verify());
    const body = ok(
      encodeCbor([view.head.toBytes(), owner.pk, [7, 1, filled(21), filled(30, 72)]])
    );
    const proposal = ok(Commands.prepareLedgerRecord(view, body));
    const expectedBody = new Uint8Array(body);
    body.fill(0);
    expect(proposal.signingBytes()).toEqual(expectedBody);
    expect(proposal.signer.equals(owner.deviceId)).toBe(true);
    proposal.signingBytes().fill(0);
    const record = await Effect.runPromise(Commands.signLedgerRecord(proposal, signer(owner)));
    expect(ok(Ledger.decodeRecord(record)).bodyBytes).toEqual(expectedBody);
    expect(Ledger.hashRecordBytes(record).equals(Ledger.hashRecordBody(expectedBody))).toBe(true);
    const next = ok(
      Ledger.extendLedger(view, [record], {
        head: Ledger.hashRecordBytes(record),
        length: view.length + 1,
      })
    );
    expect(next.inspectState().epoch.number).toBe(1);
    expect(view.inspectState().epoch.number).toBe(0);
  });
  it('checks genuine view, exact parent and governing permission before signing', () => {
    const o = org(),
      view = ok(o.verify());
    const body = (who: Keys, op: readonly CborValue[], parent = view.head.toBytes()) =>
      ok(encodeCbor([parent, who.pk, op]));
    expect(
      code(
        Commands.prepareLedgerRecord({ ...view }, body(owner, [7, 1, filled(21), filled(30, 72)]))
      )
    ).toBe('unauthorized');
    expect(
      code(Commands.prepareLedgerRecord(view, body(attacker, [7, 1, filled(21), filled(30, 72)])))
    ).toBe('unauthorized');
    expect(
      code(
        Commands.prepareLedgerRecord(
          view,
          body(owner, [7, 1, filled(21), filled(30, 72)], filled(99))
        )
      )
    ).toBe('wrong-parent');
    expect(code(Commands.prepareLedgerRecord(view, body(owner, [5, owner.pk])))).toBe(
      'unauthorized'
    );
    expect(code(Commands.prepareLedgerRecord(view, body(owner, [2, id(11)])))).toBe(
      'unknown-operation'
    );
    expect(Result.isFailure(Commands.prepareLedgerRecord(view, new Uint8Array(8193)))).toBe(true);
    expect(comparable(view)).toEqual(comparable(ok(o.verify())));
  });
  it('rejects fabricated proposals, wrong signer and bad signer output with prior view intact', async () => {
    const o = org(),
      view = ok(o.verify()),
      before = comparable(view);
    const proposal = ok(
      Commands.prepareLedgerRecord(
        view,
        ok(encodeCbor([view.head.toBytes(), owner.pk, [7, 1, filled(21), filled(30, 72)]]))
      )
    );
    const result = (work: ReturnType<typeof Commands.signLedgerRecord>) =>
      Effect.runPromise(Effect.result(work));
    expect(
      Result.isFailure(await result(Commands.signLedgerRecord({ ...proposal }, signer(owner))))
    ).toBe(true);
    expect(
      Result.isFailure(await result(Commands.signLedgerRecord(proposal, signer(attacker))))
    ).toBe(true);
    const bad = {
      ...signer(owner),
      signControl: () => Effect.succeed(new Uint8Array(3405)),
    };
    expect(Result.isFailure(await result(Commands.signLedgerRecord(proposal, bad)))).toBe(true);
    expect(comparable(view)).toEqual(before);
  });
  it('signs a device admission that remains only parent-relative after a competing suffix', async () => {
    const o = org(),
      view = ok(o.verify());
    const proposal = ok(
      Commands.prepareLedgerRecord(
        view,
        ok(encodeCbor([view.head.toBytes(), owner.pk, o.device(phone, 0)]))
      )
    );
    const original = await Effect.runPromise(Commands.signLedgerRecord(proposal, signer(owner)));
    const accepted = ok(
      Ledger.extendLedger(view, [original], { head: Ledger.hashRecordBytes(original), length: 3 })
    );
    expect(accepted.inspectState().devices.has(deviceIdHex(phone.deviceId))).toBe(true);
    o.append(owner, [7, 1, filled(21), filled(30, 72)]);
    const moved = ok(o.verify());
    expect(
      code(
        Ledger.extendLedger(moved, [original], {
          head: Ledger.hashRecordBytes(original),
          length: moved.length + 1,
        })
      )
    ).toBe('wrong-parent');
    expect(accepted.length).toBe(3);
    expect(view.length).toBe(2);
  });
});

it('submits prepared signed bytes through real SQLite and recovers without a live signer', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'e2ee-signed-command-'));
  const remote = SubmissionFixture.host(path.join(directory, 'host.sqlite'));
  const journal = path.join(directory, 'pending.sqlite');
  try {
    const records = remote.read();
    const view = ok(
      Ledger.verifyLedger({
        anchor: SubmissionFixture.anchor,
        records,
        checkpoint: SubmissionFixture.checkpoint(records),
      })
    );
    const previousIndependent = SubmissionFixture.rotate();
    const proposal = ok(
      Commands.prepareLedgerRecord(view, ok(Ledger.decodeRecord(previousIndependent)).bodyBytes)
    );
    const produced = await Effect.runPromise(
      Commands.signLedgerRecord(proposal, SubmissionFixture.owner.ledgerSigner)
    );
    expect(produced).toEqual(previousIndependent);
    const lostResponse = {
      ...remote.service,
      appendCas: (
        anchor: typeof SubmissionFixture.anchor,
        expected: Ledger.LedgerTip,
        record: Uint8Array
      ) =>
        Effect.gen(function* () {
          yield* remote.service.appendCas(anchor, expected, record, null);
          return yield* new LedgerLogError();
        }),
    };
    const run = <A, E>(
      work: Effect.Effect<A, E, LedgerLog | SubmissionJournal>,
      service = remote.service
    ) =>
      Effect.runPromise(
        work.pipe(
          Effect.provideService(LedgerLog, service),
          Effect.provide(sqliteSubmissionJournal({ path: journal }))
        )
      );
    const committed = await run(submitRecord(SubmissionFixture.anchor, produced), lostResponse);
    expect(committed).toEqual({ outcome: 'Committed', record: produced });
    expect(await run(resumeSubmission(SubmissionFixture.anchor))).toEqual(committed);
    expect(remote.read()).toEqual([
      SubmissionFixture.genesis,
      SubmissionFixture.declaration,
      produced,
    ]);
  } finally {
    remote.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
function endorsed(view: Ledger.LedgerView, signer: TestDevice = owner) {
  const proposal = ok(Snapshots.prepareLedgerSnapshot(view, signer.publicKey));
  const device = view.inspectState().devices.get(deviceIdHex(signer.deviceId))!;
  const role = view.inspectState().members.get(keyId(device.membershipId.toBytes()))!.role;
  if (role !== 'owner' && role !== 'admin') throw new Error('fixture endorser');
  const trust: Snapshots.SnapshotTrust = {
    source: 'external-confirmation',
    membershipId: device.membershipId,
    role,
    kind: 'personal',
    genesis: view.genesis,
    endorser: signer.publicKey,
    head: view.head,
    length: view.length,
    headSignature: ok(Bytes.signature(signer.signBytes(proposal.headAttestationSigningBytes))),
  };
  return {
    snapshot: ok(
      Snapshots.encodeSignedSnapshot(
        proposal.bodyBytes,
        ok(Bytes.signature(signer.signBytes(proposal.signingBytes)))
      )
    ),
    trust,
    proposal,
  };
}
/**
 * Re-signs `view`'s endorsement after editing its snapshot v7 array
 * (formats-v1 §7.1) and, optionally, the endorsement envelope
 * `[version, genesis, length, head, endorser, snapshotV7]`.
 */
function editedSnapshot(
  view: Ledger.LedgerView,
  signer: Keys,
  edit: (snapshot: CborValue[], envelope: CborValue[]) => void
) {
  const original = endorsed(view, signer);
  const envelope = ok(decodeSnapshotCbor(original.proposal.bodyBytes)) as CborValue[];
  const snapshot = ok(decodeRetainedCbor(envelope[5] as Uint8Array)) as CborValue[];
  edit(snapshot, envelope);
  envelope[5] = ok(encodeRetainedCbor(snapshot));
  const bytes = ok(encodeSnapshotCbor(envelope));
  return {
    ...original,
    snapshot: ok(
      Snapshots.encodeSignedSnapshot(
        bytes,
        ok(Bytes.signature(signer.sign(Snapshots.snapshotSigningBytes(bytes))))
      )
    ),
  };
}
const STATE_ROWS = [
  [7, 49],
  [8, 210],
  [14, 48],
  [15, 32],
  [16, 72],
] as const;
const DEVICE_MEMBERSHIP = 32,
  DEVICE_KIND = 48,
  DEVICE_ACTIVE = 49,
  DEVICE_ENCRYPTION_DIGEST = 146;
function stateRows(snapshot: CborValue[]): Uint8Array[][] {
  return STATE_ROWS.map(([field, width]) => {
    const bytes = snapshot[field] as Uint8Array;
    return Array.from({ length: bytes.length / width }, (_, row) =>
      bytes.slice(row * width, (row + 1) * width)
    );
  });
}
function setStateRows(snapshot: CborValue[], rows: Uint8Array[][]) {
  rows.forEach((table, index) => {
    snapshot[STATE_ROWS[index]![0]] = Uint8Array.from(table.flatMap((row) => [...row]));
  });
}
const deviceRow = (rows: Uint8Array[][], key: Keys) =>
  rows[1]!.find((row) => keyId(row.subarray(0, 32)) === keyId(key.pk))!;
describe('authenticated snapshot migration reproduction', () => {
  it('joins from independently pinned endorsement and extends the same canonical suffix', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(owner, [3, id(11), 1]);
    const before = ok(o.verify());
    const imported = ok(Snapshots.verifyLedgerSnapshot(endorsed(before, bob)));
    expect(comparable(imported)).toEqual(comparable(before));
    const suffix = o.append(bob, o.join(carol, 12));
    const after = ok(Ledger.extendLedger(imported, [suffix], checkpoint(o.records)));
    expect(comparable(after)).toEqual(comparable(ok(o.verify())));
    expect(comparable(imported)).toEqual(comparable(before));
  });
  it('reports a newer endorsement envelope or snapshot version as upgrade-required', () => {
    const o = org(),
      view = ok(o.verify());
    for (const edit of [
      (_snapshot: CborValue[], envelope: CborValue[]) => (envelope[0] = 99),
      (snapshot: CborValue[]) => (snapshot[0] = 8),
    ]) {
      const data = editedSnapshot(view, owner, edit);
      expect(code(Snapshots.verifyLedgerSnapshot(data))).toBe('upgrade-required');
    }
  });
  it('rejects an Admin-signed impossible Owner state', () => {
    const o = org();
    o.append(owner, o.device(phone, 0));
    o.append(owner, o.join(bob, 11));
    o.append(owner, [3, id(11), 1]);
    const view = ok(o.verify());
    const retire = (targets: readonly Keys[]) =>
      editedSnapshot(view, bob, (snapshot) => {
        const rows = stateRows(snapshot);
        const indexes = targets
          .map((key) => rows[1]!.indexOf(deviceRow(rows, key)))
          .sort((x, y) => y - x);
        for (const key of targets) deviceRow(rows, key)[DEVICE_ACTIVE] = 0;
        for (const [field, width] of [
          [11, 2049],
          [12, 1216],
          [13, 32],
        ] as const) {
          let column = snapshot[field] as Uint8Array;
          for (const index of indexes)
            column = Uint8Array.from([
              ...column.subarray(0, index * width),
              ...column.subarray((index + 1) * width),
            ]);
          snapshot[field] = column;
        }
        setStateRows(snapshot, rows);
      });
    const governed = ok(Snapshots.verifyLedgerSnapshot(retire([owner])));
    expect(governed.inspectState().devices.has(deviceIdHex(owner.deviceId))).toBe(false);
    expect(governed.inspectState().devices.has(deviceIdHex(phone.deviceId))).toBe(true);
    expect(code(Snapshots.verifyLedgerSnapshot(retire([owner, phone])))).toBe('canonical');
    expect(comparable(view)).toEqual(comparable(ok(o.verify())));
  });
  it('requires external contact trust after a journal/snapshot substitutes an attacker', () => {
    const o = org();
    const view = ok(o.verify());
    const honest = endorsed(view);
    const forged = editedSnapshot(view, owner, (snapshot, envelope) => {
      envelope[4] = attacker.raw;
      snapshot[13] = attacker.raw;
    });
    const root = ok(decodeSnapshotCbor(forged.snapshot)) as CborValue[];
    const bodyBytes = ok(encodeSnapshotCbor(root[0]!));
    const attack = ok(
      Snapshots.encodeSignedSnapshot(
        bodyBytes,
        ok(Bytes.signature(attacker.sign(Snapshots.snapshotSigningBytes(bodyBytes))))
      )
    );
    const selfClaimedJournal = {
      endorser: attacker.publicKey,
      headSignature: ok(
        Bytes.signature(
          attacker.sign(Snapshots.headAttestationSigningBytes(view.genesis, view.head))
        )
      ),
    };
    expect(
      code(
        Snapshots.verifyLedgerSnapshot({
          snapshot: attack,
          trust: honest.trust,
          ...{ journal: selfClaimedJournal },
        })
      )
    ).toBe('unauthorized');
  });
  it('checks real signatures even if an extra always-success verifier is supplied', () => {
    const o = org();
    const view = ok(o.verify());
    const data = endorsed(view);
    const root = ok(decodeSnapshotCbor(data.snapshot)) as CborValue[];
    root[1] = filled(0, 64);
    const snapshot = ok(encodeSnapshotCbor(root));
    expect(
      code(
        Snapshots.verifyLedgerSnapshot({
          ...data,
          snapshot,
          ...{ verifier: { verify: () => true } },
        })
      )
    ).toBe('bad-signature');
    o.append(owner, [7, 1, filled(50), filled(3, 72)], filled(0, 3405));
    expect(
      code(
        Ledger.verifyLedger({
          records: o.records,
          anchor: o.anchor,
          checkpoint: checkpoint(o.records),
          ...{ verifier: { verify: () => true } },
        })
      )
    ).toBe('bad-signature');
  });
  it('does not mint authority from reflected, structural or independently decoded state', () => {
    const o = org();
    const view = ok(o.verify());
    expect((view as unknown as { constructor: unknown }).constructor).toBeUndefined();
    const counterfeit = {
      ...view,
      inspectState: () => ({ ...view.inspectState(), owner: ok(Bytes.membershipId(id(99))) }),
    };
    expect(code(Snapshots.prepareLedgerSnapshot(counterfeit, owner.publicKey))).toBe(
      'unauthorized'
    );
    expect(code(Snapshots.comparisonNote(counterfeit, owner.publicKey))).toBe('unauthorized');
    expect(code(Snapshots.ledgerStateDigest(counterfeit))).toBe('unauthorized');
    expect(code(Snapshots.historicalContentIdentity(counterfeit, owner.publicKey))).toBe(
      'unauthorized'
    );
  });
  it('rejects changed state, wrong head/count/genesis, signer and invalid suffix without changing the previous view', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    const view = ok(o.verify());
    const data = endorsed(view);
    const root = ok(decodeSnapshotCbor(data.snapshot)) as CborValue[][];
    const state = ok(decodeRetainedCbor(root[0]![5] as Uint8Array)) as CborValue[];
    state[5] = true;
    root[0]![5] = ok(encodeRetainedCbor(state));
    expect(
      code(Snapshots.verifyLedgerSnapshot({ ...data, snapshot: ok(encodeSnapshotCbor(root)) }))
    ).toBe('bad-signature');
    expect((ok(decodeSnapshotCbor(data.proposal.bodyBytes)) as CborValue[])[0]).toBe(7);
    for (const version of [1, 6, 8])
      expect(
        code(
          Snapshots.verifyLedgerSnapshot(
            editedSnapshot(view, owner, (snapshot) => {
              snapshot[0] = version;
            })
          )
        )
      ).toBe(version > 7 ? 'upgrade-required' : 'unknown-version');
    for (const version of [1, 2, 3, 4, 5, 6, 8])
      expect(
        code(
          Snapshots.verifyLedgerSnapshot(
            editedSnapshot(view, owner, (_, envelope) => {
              envelope[0] = version;
            })
          )
        )
      ).toBe(version > 7 ? 'upgrade-required' : 'unknown-version');
    expect(
      code(
        Snapshots.verifyLedgerSnapshot({
          ...data,
          trust: { ...data.trust, length: data.trust.length + 1 },
        })
      )
    ).toBe('checkpoint-mismatch');
    expect(
      code(
        Snapshots.verifyLedgerSnapshot({
          ...data,
          trust: { ...data.trust, head: ok(Bytes.recordHash(filled(99))) },
        })
      )
    ).toBe('checkpoint-mismatch');
    expect(
      code(
        Snapshots.verifyLedgerSnapshot({
          ...data,
          trust: { ...data.trust, genesis: ok(Bytes.genesisHash(filled(99))) },
        })
      )
    ).toBe('wrong-anchor');
    expect(
      code(
        Snapshots.verifyLedgerSnapshot({
          ...data,
          trust: { ...data.trust, endorser: attacker.publicKey },
        })
      )
    ).toBe('unauthorized');
    const imported = ok(Snapshots.verifyLedgerSnapshot(data));
    const invalid = o.append(attacker, [3, id(11), 1]);
    expect(code(Ledger.extendLedger(imported, [invalid], checkpoint(o.records)))).toBe(
      'unauthorized'
    );
    expect(comparable(imported)).toEqual(comparable(view));
  });
  it('preserves revoked authors and their original membership, also through an endorsed snapshot', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(bob, o.device(phone, 0, id(11)));
    o.append(bob, [5, phone.pk]);
    const view = ok(o.verify());
    const key = phone.publicKey;
    const identity = ok(Snapshots.historicalContentIdentity(view, key));
    expect(identity.kind).toBe('member');
    if (identity.kind === 'member') {
      expect(hex(identity.actor)).toBe(keyId(filled(11)));
      expect(hex(identity.memberInstance)).toBe(keyId(id(11)));
    }
    const imported = ok(Snapshots.verifyLedgerSnapshot(endorsed(view)));
    const fromSnapshot = ok(Snapshots.historicalContentIdentity(imported, key));
    expect(fromSnapshot.kind).toBe('member');
    expect(hex(fromSnapshot.actor)).toBe(keyId(filled(11)));
    expect(hex(fromSnapshot.memberInstance)).toBe(keyId(id(11)));
    expect(code(Snapshots.historicalContentIdentity(imported, attacker.publicKey))).toBe(
      'unauthorized'
    );
  });

  it('separates raw comparison from independently confirmed exact tuples and blocks signer relabel', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    const view = ok(o.verify()),
      ownerKey = owner.publicKey,
      bobKey = bob.publicKey;
    const local = ok(Snapshots.comparisonNote(view, ownerKey)),
      remote = ok(Snapshots.comparisonNote(view, bobKey));
    expect(ok(Snapshots.compareNotes(local, remote))).toMatchObject({
      kind: 'agree',
      independent: false,
    });
    expect(
      ok(
        Snapshots.confirmIndependentComparison(local, remote, ownerKey, {
          source: 'manual',
          expected: remote,
        })
      )
    ).toMatchObject({ kind: 'agree', independent: true, confirmationSource: 'manual' });
    const relabeled = { ...local, noteSigner: bobKey };
    expect(ok(Snapshots.compareNotes(local, relabeled))).toMatchObject({
      kind: 'agree',
      independent: false,
    });
    expect(
      code(
        Snapshots.confirmIndependentComparison(local, relabeled, ownerKey, {
          source: 'authenticated-channel',
          expected: local,
        })
      )
    ).toBe('unauthorized');
    for (const expected of [
      { ...remote, genesis: ok(Bytes.genesisHash(filled(9))) },
      { ...remote, head: ok(Bytes.recordHash(filled(9))) },
      { ...remote, length: remote.length + 1 },
      { ...remote, stateDigest: ok(Bytes.recordHash(filled(9))) },
      { ...remote, noteSigner: ownerKey },
    ])
      expect(
        code(
          Snapshots.confirmIndependentComparison(local, remote, ownerKey, {
            source: 'manual',
            expected,
          })
        )
      ).toBe('unauthorized');
    expect(
      ok(
        Snapshots.confirmIndependentComparison(remote, local, ownerKey, {
          source: 'manual',
          expected: local,
        })
      )
    ).toMatchObject({ independent: false });
    expect(
      ok(
        Snapshots.compareNotes(local, { ...remote, stateDigest: ok(Bytes.recordHash(filled(88))) })
      )
    ).toMatchObject({ kind: 'conflict' });
    const earlier = ok(Snapshots.comparisonNote(ok(org().verify()), ownerKey));
    expect(ok(Snapshots.compareNotes(local, earlier))).toMatchObject({ kind: 'pending-sync' });
    expect(view.verification).toBe('full-history');
  });
  it('requires explicit external role facts; signature-only evidence cannot become authority', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    const view = ok(o.verify()),
      data = endorsed(view);
    const { source, membershipId, role, kind, ...identityOnly } = data.trust;
    expect(source).toBe('external-confirmation');
    expect(kind).toBe('personal');
    expect(role).toBe('owner');
    expect(membershipId.equals(view.inspectState().owner)).toBe(true);
    expect(
      Result.isFailure(
        Snapshots.verifyLedgerSnapshot({ ...data, trust: identityOnly as Snapshots.SnapshotTrust })
      )
    ).toBe(true);
    const evidence = ok(Snapshots.authenticateLedgerSnapshotEvidence(data.snapshot, identityOnly));
    expect(evidence.stage).toBe('signature-evidence');
    expect(
      code(Ledger.contentPermissions(evidence as unknown as Ledger.LedgerView, owner.publicKey))
    ).toBe('unauthorized');
    for (const trust of [
      { ...data.trust, membershipId: ok(Bytes.membershipId(id(11))) },
      { ...data.trust, role: 'admin' as const },
      { ...data.trust, kind: 'machine' as unknown as 'personal' },
    ])
      expect(code(Snapshots.verifyLedgerSnapshot({ ...data, trust }))).toBe('unauthorized');
    expect(
      code(
        Snapshots.verifyLedgerSnapshot({
          ...data,
          trust: { ...data.trust, stateDigest: ok(Bytes.recordHash(filled(99))) },
        })
      )
    ).toBe('checkpoint-mismatch');
  });
  it('derives same-position trust only from genuine management views and rejects changed full state', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    const view = ok(o.verify()),
      data = endorsed(view);
    const key = owner.publicKey;
    const pin = ok(Snapshots.snapshotTrustFromView(view, key, data.trust.headSignature));
    expect(ok(Snapshots.verifyLedgerSnapshot({ ...data, trust: pin }))).toBe(view);
    expect(code(Snapshots.verifyLedgerSnapshot({ ...data, trust: { ...pin } }))).toBe(
      'unauthorized'
    );
    expect(code(Snapshots.snapshotTrustFromView({ ...view }, key, data.trust.headSignature))).toBe(
      'unauthorized'
    );
    expect(
      code(Snapshots.snapshotTrustFromView(view, bob.publicKey, data.trust.headSignature))
    ).toBe('unauthorized');
    const changed = editedSnapshot(view, owner, (snapshot) => {
      snapshot[5] = true;
    });
    expect(code(Snapshots.verifyLedgerSnapshot({ ...changed, trust: pin }))).toBe(
      'checkpoint-mismatch'
    );
    expect(comparable(view)).toEqual(comparable(ok(o.verify())));
  });
  it('compares endorsed snapshots at their actual count and reports same-position state conflict', () => {
    const o = org();
    const compareAtPoint = (fullView: Ledger.LedgerView, endorsedView: Ledger.LedgerView) => {
      const manager = owner.publicKey;
      const a = ok(Snapshots.comparisonNote(endorsedView, manager));
      const b = ok(Snapshots.comparisonNote(fullView, manager));
      expect(a.length).toBe(fullView.length);
      expect(b.length).toBe(fullView.length);
      expect(a.head.equals(b.head)).toBe(true);
      expect(a.stateDigest.equals(b.stateDigest)).toBe(true);
      for (const [left, right] of [
        [a, b],
        [b, a],
      ] as const) {
        expect(ok(Snapshots.compareNotes(left, right))).toMatchObject({
          kind: 'agree',
          length: fullView.length,
          independent: false,
        });
        // Independently selected tuple; bytes never prove peer authentication.
        expect(
          ok(
            Snapshots.confirmIndependentComparison(left, right, manager, {
              source: 'authenticated-channel',
              expected: right,
            })
          )
        ).toMatchObject({ kind: 'agree', length: fullView.length });
      }
    };
    const conflictAtPoint = (fullView: Ledger.LedgerView) => {
      const manager = owner.publicKey;
      const changed = editedSnapshot(fullView, owner, (state) => {
        // Qualified malicious endorsement changes a well-formed commitment,
        // retaining OwnerGov and genesis-count constraints, not proving a preimage.
        const rows = stateRows(state);
        rows[3]![rows[3]!.length - 1] = filled(66);
        setStateRows(state, rows);
      });
      const importedView = ok(Snapshots.verifyLedgerSnapshot(changed));
      const a = ok(Snapshots.comparisonNote(fullView, manager));
      const b = ok(Snapshots.comparisonNote(importedView, manager));
      expect(a.head.equals(b.head)).toBe(true);
      expect(a.length).toBe(b.length);
      expect(a.stateDigest.equals(b.stateDigest)).toBe(false);
      for (const [left, right] of [
        [a, b],
        [b, a],
      ] as const) {
        expect(ok(Snapshots.compareNotes(left, right))).toMatchObject({
          kind: 'conflict',
          length: fullView.length,
        });
        expect(
          ok(
            Snapshots.confirmIndependentComparison(left, right, manager, {
              source: 'manual',
              expected: right,
            })
          )
        ).toMatchObject({ kind: 'conflict', length: fullView.length });
      }
    };
    const genesisOnly = o.records.slice(0, 1);
    const zero = ok(
      Ledger.verifyLedger({
        anchor: o.anchor,
        records: genesisOnly,
        checkpoint: checkpoint(genesisOnly),
      })
    );
    const zeroImported = ok(Snapshots.verifyLedgerSnapshot(endorsed(zero)));
    expect(zeroImported.historyStart).toBe(0);
    compareAtPoint(zero, zeroImported);
    conflictAtPoint(zero);
    const zeroSuffix = [o.records[1]!, o.append(owner, o.join(bob, 11))];
    const zeroAdvanced = ok(Ledger.extendLedger(zeroImported, zeroSuffix, checkpoint(o.records)));
    expect(zeroAdvanced.historyStart).toBe(0);
    compareAtPoint(ok(o.verify()), zeroAdvanced);
    o.append(owner, [3, id(11), 1]);
    const full = ok(o.verify()),
      imported = ok(Snapshots.verifyLedgerSnapshot(endorsed(full)));
    expect(imported.historyStart).toBe(3);
    compareAtPoint(full, imported);
    const local = ok(Snapshots.comparisonNote(imported, owner.publicKey));
    const remote = ok(Snapshots.comparisonNote(full, bob.publicKey));
    expect(imported.length).toBe(4);
    expect(local.length).toBe(imported.length);
    expect(ok(Snapshots.compareNotes(local, remote))).toMatchObject({
      kind: 'agree',
      independent: false,
    });
    expect(
      ok(
        Snapshots.confirmIndependentComparison(local, remote, owner.publicKey, {
          source: 'authenticated-channel',
          expected: remote,
        })
      )
    ).toMatchObject({ kind: 'agree', independent: true });
    const changed = editedSnapshot(full, owner, (snapshot) => {
      snapshot[5] = true;
    });
    const contrary = ok(
      Snapshots.comparisonNote(ok(Snapshots.verifyLedgerSnapshot(changed)), owner.publicKey)
    );
    expect(contrary.head.equals(remote.head)).toBe(true);
    expect(contrary.length).toBe(remote.length);
    expect(contrary.stateDigest.equals(remote.stateDigest)).toBe(false);
    for (const [left, right] of [
      [remote, contrary],
      [contrary, remote],
    ] as const) {
      expect(ok(Snapshots.compareNotes(left, right))).toMatchObject({
        kind: 'conflict',
        length: full.length,
      });
      expect(
        ok(
          Snapshots.confirmIndependentComparison(left, right, owner.publicKey, {
            source: 'authenticated-channel',
            expected: right,
          })
        )
      ).toMatchObject({ kind: 'conflict', length: full.length });
    }
    const suffix = o.append(owner, [7, 1, filled(21), filled(22, 72)]);
    const extended = ok(Ledger.extendLedger(imported, [suffix], checkpoint(o.records)));
    expect(ok(Snapshots.comparisonNote(extended, owner.publicKey)).length).toBe(5);
    expect(extended.historyStart).toBe(3);
    compareAtPoint(ok(o.verify()), extended);
    conflictAtPoint(ok(o.verify()));
    expect(
      ok(Snapshots.compareNotes(local, ok(Snapshots.comparisonNote(extended, bob.publicKey))))
    ).toMatchObject({ kind: 'pending-sync' });
  });
  it('tracks actual verified suffix hashes, supports large pinned counts and never invents a prefix', () => {
    const o = org(),
      genesis = ok(o.verify());
    o.append(owner, o.device(phone, 0));
    const view = ok(o.verify()),
      data = endorsed(view),
      imported = ok(Snapshots.verifyLedgerSnapshot(data));
    expect(imported.verification).toBe('endorsed-snapshot');
    expect(imported.historyStart).toBe(2);
    expect(imported.length).toBe(3);
    expect(Result.isFailure(Ledger.requireLedgerContinuation(genesis, imported))).toBe(true);
    expect(Result.isSuccess(Ledger.requireLedgerContinuation(view, imported))).toBe(true);
    const suffix = o.append(owner, [7, 1, filled(21), filled(22, 72)]);
    const extended = ok(Ledger.extendLedger(imported, [suffix], checkpoint(o.records)));
    expect(extended.length).toBe(4);
    expect(extended.historyStart).toBe(2);
    expect(Result.isSuccess(Ledger.requireLedgerContinuation(imported, extended))).toBe(true);
    const longer = org();
    longer.append(owner, longer.join(bob, 11));
    longer.append(owner, [3, id(11), 1]);
    const large = editedSnapshot(ok(longer.verify()), owner, (snapshot, envelope) => {
      envelope[2] = 1_000_000;
      snapshot[3] = 999_999;
    });
    const high = ok(
      Snapshots.verifyLedgerSnapshot({ ...large, trust: { ...large.trust, length: 1_000_000 } })
    );
    expect(high.length).toBe(1_000_000);
    expect(high.historyStart).toBe(999_999);
    const proposed = ok(Snapshots.prepareLedgerSnapshot(high, owner.publicKey));
    const body = ok(decodeSnapshotCbor(proposed.bodyBytes)) as CborValue[];
    expect(body[2]).toBe(1_000_000);
  });
  it('bounds snapshot expansion and keeps canonical constraints independent of record budgets', () => {
    const shared = Array.from({ length: 16384 }, () => filled(1, 256));
    expect(Result.isFailure(encodeSnapshotCbor(shared))).toBe(true);
    const cycle: CborValue[] = [];
    cycle.push(cycle);
    expect(Result.isFailure(encodeSnapshotCbor(cycle))).toBe(true);
    expect(Result.isFailure(encodeSnapshotCbor(new Array(16385).fill(null)))).toBe(true);
    const o = org(),
      data = endorsed(ok(o.verify()));
    expect(
      code(
        Snapshots.verifyLedgerSnapshot({
          ...data,
          snapshot: new Uint8Array(2 * 1024 * 1024 + 1),
          budget: 2 * 1024 * 1024,
        })
      )
    ).toBe('oversize');
    expect(Result.isFailure(encodeCbor(Array.from({ length: 33 }, () => null)))).toBe(true);
  });
  it('signs an actual management snapshot via borrowed signer and rejects in-flight loss of management rights', async () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(owner, [3, id(11), 1]);
    const device: DeviceSigner = {
      publicKey: bob.publicKey,
      sign: (message) => Effect.sync(() => ok(Bytes.signature(bob.sign(message)))),
    };
    const produced = await Effect.runPromise(
      Snapshots.signLedgerSnapshot({
        signer: device,
        ledger: () => Effect.sync(() => ok(o.verify())),
      })
    );
    const data = endorsed(ok(o.verify()), bob);
    expect(produced.snapshot).toEqual(data.snapshot);
    expect(produced.headSignature.toBytes()).toEqual(data.trust.headSignature.toBytes());
    let moved = false;
    const revoked: DeviceSigner = {
      ...device,
      sign: (message) =>
        Effect.sync(() => {
          if (!moved) {
            moved = true;
            o.append(owner, [3, id(11), 2]);
          }
          return ok(Bytes.signature(bob.sign(message)));
        }),
    };
    const failed = await Effect.runPromise(
      Effect.result(
        Snapshots.signLedgerSnapshot({
          signer: revoked,
          ledger: () => Effect.sync(() => ok(o.verify())),
        })
      )
    );
    expect(Result.isFailure(failed)).toBe(true);
    expect(
      ok(o.verify())
        .inspectState()
        .members.get(keyId(id(11)))!.role
    ).toBe('member');
  });
  it('tracks current member users: a removed user may rejoin, a current one never twice, also after import', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    const rejoin = o.join(carol, 11); // same user as bob, fresh keys and request
    const withBob = ok(o.verify());
    const duplicate = o.append(owner, [1, id(12), rejoin[2]]);
    expect(code(o.verify())).toBe('replay');
    const imported = ok(Snapshots.verifyLedgerSnapshot(endorsed(withBob)));
    expect(code(Ledger.extendLedger(imported, [duplicate], checkpoint(o.records)))).toBe('replay');

    const removed = org();
    removed.append(owner, removed.join(bob, 11));
    removed.append(owner, [8, id(11), 1, filled(21), filled(30, 72)]);
    removed.append(owner, [1, id(12), removed.join(carol, 11)[2]]);
    expect(code(removed.verify())).toBe('accepted');
  });

  it('retains replay prevention after endorsement import and rejects malformed complete-state facts', () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(bob, o.device(phone, 0, id(11)));
    o.append(bob, [5, phone.pk]);
    const before = ok(o.verify()),
      imported = ok(Snapshots.verifyLedgerSnapshot(endorsed(before))),
      retry = o.append(bob, o.device(phone, 0, id(11)));
    expect(code(Ledger.extendLedger(imported, [retry], checkpoint(o.records)))).toBe('replay');
    const retiredIdentity = ok(Snapshots.historicalContentIdentity(imported, phone.publicKey));
    expect(hex(retiredIdentity.actor)).toBe(keyId(filled(11)));
    expect(hex(retiredIdentity.memberInstance)).toBe(keyId(id(11)));
    const clean = org(),
      view = ok(clean.verify());
    const tables = (change: (rows: Uint8Array[][]) => void) => (state: CborValue[]) => {
      const rows = stateRows(state);
      change(rows);
      setStateRows(state, rows);
    };
    for (const edit of [
      // Shape: field count, types and row widths.
      (state: CborValue[]) => void state.push(new Uint8Array()),
      (state: CborValue[]) => void (state[7] = []),
      (state: CborValue[]) => void (state[5] = 1),
      (state: CborValue[]) => void (state[8] = (state[8] as Uint8Array).subarray(1)),
      // Every table must hold what the ledger grammar requires.
      tables((rows) => void (rows[0] = [])),
      tables((rows) => void (rows[1] = [])),
      tables((rows) => void (rows[3] = [])),
      tables((rows) => void rows[4]!.push(filled(9, 72))),
      tables((rows) => void rows[2]!.push(filled(0, 48))),
      // Order and uniqueness.
      tables((rows) => void rows[0]!.push(rows[0]![0]!)),
      tables((rows) => void rows[1]!.push(rows[1]![0]!)),
      tables((rows) => void rows[3]!.push(rows[3]![0]!)),
      // Out-of-range codes and references.
      tables((rows) => void (rows[0]![0]![48] = 9)),
      tables((rows) => void (rows[0]![0]![48] = 3)), // no Owner left
      tables((rows) => void (rows[1]![0]![DEVICE_KIND] = 9)),
      tables((rows) => void rows[1]![0]!.set(id(99), DEVICE_MEMBERSHIP)), // unknown membership
      (state: CborValue[]) => void (state[12] = new Uint8Array(0)),
      (state: CborValue[]) => void (state[12] = bob.enc.slice()),
      (state: CborValue[]) => void (state[12] = new Uint8Array(1216)),
      (state: CborValue[]) => void (state[11] = bob.bundle.controlPublicKey.slice()),
      (state: CborValue[]) => void (state[13] = bob.raw.slice()),
    ]) {
      const data = editedSnapshot(view, owner, (state) => edit(state));
      // Every edit stays signed by a qualified endorser; only the state is malformed.
      expect(Result.isFailure(Snapshots.verifyLedgerSnapshot(data))).toBe(true);
    }
    expect(comparable(view)).toEqual(comparable(ok(clean.verify())));
  });
  it('authenticates endorsed history to real commitments and scoped installation without claiming a full audit', async () => {
    const f = envelopeFixture(),
      next = ok(Bytes.epochKey(filled(19))),
      commitment = ok(EpochKeys.commitEpochKey(f.context.genesis, 1, next));
    const packet = ok(
      EpochKeys.sealHistoryPacket({
        genesis: f.context.genesis,
        epoch: 1,
        currentKey: next,
        previousKey: f.secret,
      })
    );
    f.append([7, 1, commitment.toBytes(), packet]);
    const packaged = await Effect.runPromise(
      Snapshots.signLedgerSnapshot({ signer: f.owner.signer, ledger: f.ledger })
    );
    const view = ok(
      Snapshots.verifyLedgerSnapshot({
        snapshot: packaged.snapshot,
        trust: {
          source: 'external-confirmation',
          genesis: f.context.genesis,
          endorser: f.owner.publicKey,
          membershipId: ok(Bytes.membershipId(id(10))),
          role: 'owner',
          kind: 'personal',
          head: packaged.head,
          length: packaged.length,
          headSignature: packaged.headSignature,
        },
      })
    );
    const recovered = ok(EpochKeys.recoverLedgerHistory(view, next));
    expect(recovered.size).toBe(2);
    expect(view.verification).toBe('endorsed-snapshot');
    expect(ok(EpochKeys.commitEpochKey(view.genesis, 0, recovered.get(0)!)).toBytes()).toEqual(
      ok(Ledger.epochHistoryPacket(view, 0)).commitment.toBytes()
    );
    for (const [epoch, key] of recovered)
      expect(ok(EpochKeys.commitEpochKey(view.genesis, epoch, key))).toEqual(
        ok(Ledger.epochHistoryPacket(view, epoch)).commitment
      );
  });
});

describe('public admission consent and ordinary intent', () => {
  const genesisInput = () => ({
    userId: ok(Bytes.userId(filled(10))),
    membershipId: ok(Bytes.membershipId(id(10))),
    initialKey: ok(Bytes.epochKey(filled(7))),
    signer: owner.ledgerSigner,
  });
  const run = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(work);
  const attempt = <A, E>(work: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(work));
  const badControl = (key: Keys) => ({
    ...key.ledgerSigner,
    signControl: () => Effect.succeed(new Uint8Array(3405)),
  });
  it('produces the exact signed v2 genesis with the known epoch-zero commitment', async () => {
    const produced = await run(Admission.signGenesisRecord(genesisInput()));
    const commitment = new Uint8Array(
      Buffer.from('a3aef9534598636f0eae326672b9710bc84d0e3627062491026d681df37e6f14', 'hex')
    );
    expect(produced.record).toEqual(
      signRecord(owner, genesisBody(owner, filled(10), id(10), commitment))
    );
    expect(produced.genesis.toBytes()).toEqual(Ledger.hashRecordBytes(produced.record).toBytes());
    const view = ok(
      Ledger.verifyLedger({
        anchor: produced.genesis,
        records: [produced.record],
        checkpoint: { head: Ledger.hashRecordBytes(produced.record), length: 1 },
      })
    );
    expect(view.inspectState().owner.toBytes()).toEqual(id(10));
    expect(view.inspectState().epoch.keyCommitment.toBytes()).toEqual(commitment);
    expect(
      view.inspectState().devices.get(deviceIdHex(owner.deviceId))?.deviceId.equals(owner.deviceId)
    ).toBe(true);
    expect(ok(Ledger.contentPermissions(view, owner.publicKey)).maySealNewContent).toBe(true);
    const tampered = new Uint8Array(produced.record);
    tampered[tampered.length - 1] ^= 1;
    expect(
      Result.isFailure(
        Ledger.verifyLedger({
          anchor: produced.genesis,
          records: [tampered],
          checkpoint: { head: Ledger.hashRecordBytes(tampered), length: 1 },
        })
      )
    ).toBe(true);
  });
  it('rejects fake initial key and malformed signer output rather than producing a genesis', async () => {
    const first = await attempt(
      Admission.signGenesisRecord({ ...genesisInput(), initialKey: {} as Bytes.EpochKey })
    );
    expect(Result.isFailure(first) && first.failure).toMatchObject({ code: 'invalid-initial-key' });
    const failed = await attempt(
      Admission.signGenesisRecord({ ...genesisInput(), signer: badControl(owner) })
    );
    expect(Result.isFailure(failed) && failed.failure).toMatchObject({ code: 'bad-signature' });
  });
  it('signs joining evidence and admits the real requester through permission checks', async () => {
    const o = org(),
      view = ok(o.verify());
    const join = (genesis: Bytes.GenesisHash) =>
      run(
        Admission.prepareMemberJoin({
          genesis,
          requestId: ok(Bytes.requestId(id(11))),
          userId: ok(Bytes.userId(filled(11))),
          expiresAt: null,
          signer: bob.ledgerSigner,
        })
      );
    const { request, evidence } = await join(o.anchor);
    ok(Ledger.verifyMemberEvidence(evidence, { genesis: o.anchor, ...request }));
    const elsewhere = await join(ok(Bytes.genesisHash(filled(99))));
    expect(
      code(
        Ledger.verifyMemberEvidence(elsewhere.evidence, { genesis: o.anchor, ...elsewhere.request })
      )
    ).toBe('bad-proof');
    const prepared = ok(
      Admission.prepareLedgerCommand(view, owner.deviceId, {
        _tag: 'AdmitMember',
        membershipId: ok(Bytes.membershipId(id(11))),
        request,
      })
    );
    const record = await run(Commands.signLedgerRecord(prepared, owner.ledgerSigner));
    expect(record).toEqual(signed([view.head.toBytes(), owner.pk, o.join(bob, 11)], owner));
    const next = ok(
      Ledger.extendLedger(view, [record], { head: Ledger.hashRecordBytes(record), length: 3 })
    );
    expect(next.inspectState().members.has(keyId(id(11)))).toBe(true);
    expect(
      next.inspectState().devices.get(deviceIdHex(bob.deviceId))?.deviceId.equals(bob.deviceId)
    ).toBe(true);
    expect(
      Result.isFailure(
        Admission.prepareLedgerCommand(next, owner.deviceId, {
          _tag: 'AdmitMember',
          membershipId: ok(Bytes.membershipId(id(12))),
          request,
        })
      )
    ).toBe(true);
    expect(
      code(
        Admission.prepareLedgerCommand(view, bob.deviceId, {
          _tag: 'AdmitMember',
          membershipId: ok(Bytes.membershipId(id(11))),
          request,
        })
      )
    ).toBe('unauthorized');
  });
  it('binds device evidence to declared Org, membership and kind and ignores extra retargeting fields', async () => {
    const o = org(),
      view = ok(o.verify());
    const admit = (genesis: Bytes.GenesisHash, membership: Uint8Array) =>
      run(
        Admission.prepareDeviceAdmission({
          genesis,
          membershipId: ok(Bytes.membershipId(membership)),
          kind: 'personal',
          signer: phone.ledgerSigner,
          ...{ targetMembershipId: ok(Bytes.membershipId(id(11))), grant: { kind: 'recovery' } },
        })
      );
    const { command, evidence } = await admit(o.anchor, id(10));
    const fields = {
      genesis: o.anchor,
      targetMembershipId: ok(Bytes.membershipId(id(10))),
      kind: command.kind,
      keyBundle: command.keyBundle,
      possessionDigest: command.possessionDigest,
    };
    ok(Ledger.verifyDeviceEvidence(evidence, fields));
    const prepare = (input: Admission.LedgerCommand) =>
      Admission.prepareLedgerCommand(view, owner.deviceId, input);
    const record = await run(Commands.signLedgerRecord(ok(prepare(command)), owner.ledgerSigner));
    expect(record).toEqual(signed([view.head.toBytes(), owner.pk, o.device(phone, 0)], owner));
    expect(
      code(Ledger.verifyDeviceEvidence(evidence, { ...fields, kind: 'machine', machineId: 'm' }))
    ).toBe('bad-proof');
    expect(code(Ledger.verifyDeviceEvidence(evidence, { ...fields, kind: 'recovery' }))).toBe(
      'bad-proof'
    );
    for (const other of [
      await admit(o.anchor, id(11)),
      await admit(ok(Bytes.genesisHash(filled(99))), id(10)),
    ])
      expect(
        code(
          Ledger.verifyDeviceEvidence(other.evidence, {
            ...fields,
            possessionDigest: other.command.possessionDigest,
          })
        )
      ).toBe('bad-proof');
    expect(code(Admission.prepareLedgerCommand({ ...view }, owner.deviceId, command))).toBe(
      'unauthorized'
    );
  });
  it('keeps evidence fixed when request properties mutate during borrowed async signing', async () => {
    const o = org();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const reached = yield* Deferred.make<void>(),
            release = yield* Deferred.make<void>();
          const delayed = {
            ...phone.ledgerSigner,
            signDevice: (domainBytes: Uint8Array, encoding: Uint8Array) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(reached, undefined);
                yield* Deferred.await(release);
                return yield* phone.ledgerSigner.signDevice(domainBytes, encoding);
              }),
          };
          const request = {
            genesis: o.anchor,
            membershipId: ok(Bytes.membershipId(id(10))),
            kind: 'personal' as Ledger.DeviceKind,
            signer: delayed as typeof phone.ledgerSigner,
          };
          const worker = yield* Effect.forkChild(Admission.prepareDeviceAdmission(request));
          yield* Deferred.await(reached);
          request.kind = 'recovery';
          request.membershipId = ok(Bytes.membershipId(id(99)));
          request.signer = recovery.ledgerSigner;
          yield* Deferred.succeed(release, undefined);
          const { command, evidence } = yield* Fiber.join(worker);
          expect(command.kind).toBe('personal');
          expect(command.keyBundle).toEqual(phone.bundle);
          ok(
            Ledger.verifyDeviceEvidence(evidence, {
              genesis: o.anchor,
              targetMembershipId: ok(Bytes.membershipId(id(10))),
              kind: 'personal',
              keyBundle: phone.bundle,
              possessionDigest: command.possessionDigest,
            })
          );
          expect(
            Result.isSuccess(
              Admission.prepareLedgerCommand(ok(o.verify()), owner.deviceId, command)
            )
          ).toBe(true);
        })
      )
    );
  });
  it('keeps ordinary intent parent-relative and rejects unauthorized, unknown and obsolete commands', async () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    const view = ok(o.verify());
    const ownerId = owner.deviceId,
      member = ok(Bytes.membershipId(id(11)));
    const role = ok(
      Admission.prepareLedgerCommand(view, ownerId, {
        _tag: 'SetRole',
        membershipId: member,
        role: 'guest',
      })
    );
    const signedRole = await run(Commands.signLedgerRecord(role, owner.ledgerSigner));
    const next = ok(
      Ledger.extendLedger(view, [signedRole], {
        head: Ledger.hashRecordBytes(signedRole),
        length: 4,
      })
    );
    expect(next.inspectState().members.get(keyId(id(11)))?.role).toBe('guest');
    expect(
      code(
        Admission.prepareLedgerCommand(next, bob.deviceId, {
          _tag: 'SetRole',
          membershipId: member,
          role: 'admin',
        })
      )
    ).toBe('unauthorized');
    expect(
      code(
        Admission.prepareLedgerCommand(view, ownerId, {
          _tag: 'RemoveMember',
          membershipId: member,
        })
      )
    ).toBe('accepted');
    expect(
      code(
        Admission.prepareLedgerCommand(view, ownerId, {
          _tag: 'Unknown',
        } as unknown as Admission.LedgerCommand)
      )
    ).toBe('unknown-operation');
    const transfer = ok(
      Admission.prepareLedgerCommand(view, ownerId, {
        _tag: 'TransferOwner',
        successorMembershipId: member,
      })
    );
    const transferred = await run(Commands.signLedgerRecord(transfer, owner.ledgerSigner));
    expect(
      ok(
        Ledger.extendLedger(view, [transferred], {
          head: Ledger.hashRecordBytes(transferred),
          length: 4,
        })
      )
        .inspectState()
        .owner.toBytes()
    ).toEqual(id(11));
    expect(
      Result.isFailure(
        Ledger.extendLedger(next, [transferred], {
          head: Ledger.hashRecordBytes(transferred),
          length: 5,
        })
      )
    ).toBe(true);
  });
  it('converts own-device revoke and all settled device kinds through actual ledger policy', async () => {
    for (const [kind, target] of [
      ['personal', phone],
      ['machine', machine],
      ['recovery', recovery],
    ] as const) {
      const o = org(),
        view = ok(o.verify()),
        ownerId = owner.deviceId;
      const { command } = await run(
        Admission.prepareDeviceAdmission({
          genesis: o.anchor,
          membershipId: ok(Bytes.membershipId(id(10))),
          kind,
          ...(kind === 'machine'
            ? { machineId: `machine:${Buffer.from(target.raw).toString('hex')}` }
            : {}),
          signer: target.ledgerSigner,
        })
      );
      const record = await run(
        Commands.signLedgerRecord(
          ok(Admission.prepareLedgerCommand(view, ownerId, command)),
          owner.ledgerSigner
        )
      );
      expect(record).toEqual(
        signed([view.head.toBytes(), owner.pk, o.device(target, kindTag(kind))], owner)
      );
      const admitted = ok(
        Ledger.extendLedger(view, [record], { head: Ledger.hashRecordBytes(record), length: 3 })
      );
      expect(admitted.inspectState().devices.get(deviceIdHex(target.deviceId))?.kind).toBe(kind);
      const removal = await run(
        Commands.signLedgerRecord(
          ok(
            Admission.prepareLedgerCommand(admitted, ownerId, {
              _tag: 'RevokeDevice',
              target: target.deviceId,
            })
          ),
          owner.ledgerSigner
        )
      );
      const revoked = ok(
        Ledger.extendLedger(admitted, [removal], {
          head: Ledger.hashRecordBytes(removal),
          length: 4,
        })
      );
      expect(revoked.inspectState().devices.has(deviceIdHex(target.deviceId))).toBe(false);
      expect(
        Result.isFailure(
          Admission.prepareLedgerCommand(revoked, target.deviceId, {
            _tag: 'RevokeDevice',
            target: ownerId,
          })
        )
      ).toBe(true);
    }
  });
  it('rejects invalid kind and expiry with explicit errors', async () => {
    const o = org();
    const invalidKind = await attempt(
      Admission.prepareDeviceAdmission({
        genesis: o.anchor,
        membershipId: ok(Bytes.membershipId(id(10))),
        kind: 'unknown' as Ledger.DeviceKind,
        signer: phone.ledgerSigner,
      })
    );
    expect(Result.isFailure(invalidKind) && invalidKind.failure).toMatchObject({
      code: 'canonical',
    });
    const invalidExpiry = await attempt(
      Admission.prepareMemberJoin({
        genesis: o.anchor,
        requestId: ok(Bytes.requestId(id(11))),
        userId: ok(Bytes.userId(filled(11))),
        expiresAt: -1,
        signer: bob.ledgerSigner,
      })
    );
    expect(Result.isFailure(invalidExpiry) && invalidExpiry.failure).toMatchObject({
      code: 'canonical',
    });
  });
  it('writes the checkpoint at position 129 and refuses any other record there', async () => {
    const o = org();
    o.append(owner, o.device(recovery, 2));
    for (let epoch = 1; epoch <= 126; epoch++)
      o.append(owner, [7, epoch, filled(epoch + 100), filled(1, 72)]);
    const view = ok(o.verify());
    expect(view.length).toBe(129);
    const publish = [7, 127, filled(250), filled(1, 72)];
    const blocked = o.append(owner, publish);
    const refused = o.verify();
    expect(Result.isFailure(refused) && refused.failure).toMatchObject({
      code: 'invalid-operation',
      position: 129,
    });
    o.records.pop();
    const signBody = (
      base: Ledger.LedgerView,
      prepared: Result.Result<Commands.PreparedLedgerRecord, Ledger.LedgerError>
    ) =>
      attempt(
        Effect.flatMap(Effect.fromResult(prepared), (proposal) =>
          Commands.signLedgerRecord(proposal, owner.ledgerSigner)
        )
      );
    const unsignable = await signBody(
      view,
      Commands.prepareLedgerRecord(view, ok(Ledger.decodeRecord(blocked)).bodyBytes)
    );
    expect(Result.isFailure(unsignable) && unsignable.failure).toMatchObject({
      code: 'invalid-operation',
    });
    const checkpointed = await run(
      Commands.signLedgerRecord(
        ok(Admission.prepareLedgerCommand(view, recovery.deviceId, { _tag: 'Checkpoint' })),
        recovery.ledgerSigner
      )
    );
    const decoded = ok(Ledger.decodeRecord(checkpointed)).body;
    expect(decoded.type === 'ordinary' && decoded.operation).toMatchObject({
      type: 'checkpoint',
      parentPosition: 128,
    });
    const next = ok(
      Ledger.extendLedger(view, [checkpointed], {
        head: Ledger.hashRecordBytes(checkpointed),
        length: 130,
      })
    );
    expect(next.inspectState()).toEqual(view.inspectState());
    o.records.push(new Uint8Array(checkpointed));
    o.append(owner, publish);
    expect(ok(o.verify()).inspectState().epoch.number).toBe(127);
    const misplaced = await signBody(
      next,
      Admission.prepareLedgerCommand(next, owner.deviceId, { _tag: 'Checkpoint' })
    );
    expect(Result.isFailure(misplaced) && misplaced.failure).toMatchObject({
      code: 'invalid-operation',
    });
  });
});

describe('retained verified state', () => {
  const publicKey = (key: Keys) => key.publicKey;
  function history() {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(owner, [3, id(11), 1]);
    o.append(owner, o.device(phone, 0));
    o.append(bob, [7, 1, filled(21), filled(31, 72)]);
    o.append(owner, [5, phone.pk]);
    o.append(owner, [8, id(11), 2, filled(22), filled(32, 72)]);
    o.append(owner, o.join(carol, 12));
    return o;
  }
  const prefix = (o: ReturnType<typeof org>, length: number) =>
    ok(
      Ledger.verifyLedger({
        anchor: o.anchor,
        records: o.records.slice(0, length),
        checkpoint: checkpoint(o.records.slice(0, length)),
      })
    );

  it('restores at every position and extends to exactly the full replay', () => {
    const o = history(),
      full = ok(o.verify()),
      exported = ok(Ledger.exportVerifiedState(full));
    expect(hex(exported.stateDigest)).toBe(
      hex(ok(Snapshots.comparisonNote(full, publicKey(owner))).stateDigest)
    );
    for (let length = 1; length < o.records.length; length++) {
      const saved = ok(Ledger.exportVerifiedState(prefix(o, length)));
      const restored = ok(Ledger.restoreVerifiedState(saved));
      expect(restored).toMatchObject({ length, historyStart: 0 });
      expect(restored.verification).toBe('full-history');
      const extended = ok(
        Ledger.extendLedger(restored, o.records.slice(length), checkpoint(o.records))
      );
      expect(comparable(extended)).toEqual(comparable(full));
      const again = ok(Ledger.exportVerifiedState(extended));
      expect(again.bytes).toEqual(exported.bytes);
      expect(hex(again.stateDigest)).toBe(hex(exported.stateDigest));
    }
  });

  it('keeps every replay fact: used keys, closed joins, users and commitments', () => {
    const o = history(),
      restored = ok(Ledger.restoreVerifiedState(ok(Ledger.exportVerifiedState(ok(o.verify())))));
    const attempts: readonly (readonly CborValue[])[] = [
      o.device(phone, 0), // revoked signing key
      o.join(bob, 11), // removed membership ID and closed join
      [1, id(13), o.join(carol, 13)[2]], // carol's request again
      [1, id(14), o.join(keys(14), 12)[2]], // carol's user while she is a member
      [7, 3, filled(21), filled(33, 72)], // reused epoch commitment
    ];
    for (const op of attempts) {
      const record = signed([restored.head.toBytes(), owner.pk, op], owner);
      expect(
        code(Ledger.extendLedger(restored, [record], checkpoint([...o.records, record])))
      ).toBe('replay');
    }
  });

  it('fails closed on a forked continuation and on bytes that do not match the stored position', () => {
    const o = history(),
      saved = ok(Ledger.exportVerifiedState(prefix(o, 4))),
      restored = ok(Ledger.restoreVerifiedState(saved));
    const parent = Ledger.hashRecordBytes(o.records[2]!).toBytes(),
      fork = signed([parent, owner.pk, [3, id(11), 2]], owner);
    expect(
      code(Ledger.extendLedger(restored, [fork], { head: Ledger.hashRecordBytes(fork), length: 5 }))
    ).toBe('wrong-parent');

    const other = ok(Ledger.exportVerifiedState(prefix(o, 5)));
    expect(code(Ledger.restoreVerifiedState({ ...saved, head: other.head }))).toBe(
      'checkpoint-mismatch'
    );
    expect(code(Ledger.restoreVerifiedState({ ...saved, length: 5 }))).toBe('checkpoint-mismatch');
    expect(code(Ledger.restoreVerifiedState({ ...other, bytes: saved.bytes }))).toBe(
      'state-digest-mismatch'
    );
    expect(
      code(Ledger.restoreVerifiedState({ ...other, stateDigest: undefined, bytes: saved.bytes }))
    ).toBe('checkpoint-mismatch');
    const elsewhere = ok(Bytes.genesisHash(filled(9)));
    expect(code(Ledger.restoreVerifiedState({ ...saved, genesis: elsewhere }))).toBe(
      'wrong-anchor'
    );
    expect(
      code(Ledger.restoreVerifiedState({ ...saved, bytes: saved.bytes.subarray(0, 40) }))
    ).not.toBe('accepted');
    for (const version of [1, 2, 3, 4, 5, 6, 8]) {
      const stale = new Uint8Array(saved.bytes);
      expect(stale[1]).toBe(7);
      stale[1] = version;
      expect(code(Ledger.restoreVerifiedState({ ...saved, bytes: stale }))).toBe(
        version > 7 ? 'upgrade-required' : 'unknown-version'
      );
    }
  });

  it('checks the stored state digest when the caller supplies it', () => {
    const o = history(),
      full = ok(o.verify()),
      saved = ok(Ledger.exportVerifiedState(full));
    // The digest is the comparison-note digest, recomputed from the retained bytes alone.
    expect(hex(saved.stateDigest)).toBe(hex(ok(Snapshots.ledgerStateDigest(full))));
    expect(comparable(ok(Ledger.restoreVerifiedState(saved)))).toEqual(comparable(full));
    const { stateDigest: _, ...withoutDigest } = saved;
    expect(comparable(ok(Ledger.restoreVerifiedState(withoutDigest)))).toEqual(comparable(full));

    const wrong = ok(Bytes.recordHash(filled(7)));
    expect(code(Ledger.restoreVerifiedState({ ...saved, stateDigest: wrong }))).toBe(
      'state-digest-mismatch'
    );
    // Flipping the provenance byte keeps the bytes decodable but leaves the
    // digest unchanged (provenance is not part of it); a byte inside S does not.
    const root = ok(decodeRetainedCbor(saved.bytes)) as CborValue[];
    root[2] = 1;
    root[3] = [full.length - 1, full.head.toBytes(), saved.stateDigest.toBytes()];
    const provenance = ok(encodeRetainedCbor(root));
    expect(ok(Ledger.restoreVerifiedState({ ...saved, bytes: provenance })).verification).toBe(
      'endorsed-snapshot'
    );
    const earlier = ok(Ledger.exportVerifiedState(prefix(o, 4)));
    expect(code(Ledger.restoreVerifiedState({ ...earlier, stateDigest: saved.stateDigest }))).toBe(
      'state-digest-mismatch'
    );
  });

  it('round-trips retained state and an endorsed snapshot of 600 active devices (over 2 MiB): only a download budget bounds a snapshot', () => {
    const o = org();
    o.append(owner, o.device(phone, 0));
    const base = ok(Ledger.exportVerifiedState(ok(o.verify())));
    const root = ok(decodeRetainedCbor(base.bytes)) as CborValue[];
    const state = [...(root[1] as CborValue[])];
    const sha = (bytes: Uint8Array) => new Uint8Array(createHash('sha256').update(bytes).digest());
    const columns = [
      [8, 210],
      [10, 97],
      [11, 2049],
      [12, 1216],
      [13, 32],
    ] as const;
    const existing = (state[8] as Uint8Array).length / 210;
    const rows: Uint8Array[][] = Array.from({ length: existing }, (_, row) =>
      columns.map(([field, width]) =>
        (state[field] as Uint8Array).slice(row * width, (row + 1) * width)
      )
    );
    const baseEnc = deriveXWingPublicKey(filled(77))!;
    let point = p384.Point.BASE;
    const nextPoint = () => {
      point = point.add(p384.Point.BASE);
      return point.toBytes(false);
    };
    for (let i = 0; i < 600; i++) {
      const mark = (bytes: Uint8Array, tag: number) => {
        bytes.set([tag, (i >> 8) & 0xff, i & 0xff]);
        return bytes;
      };
      const control = new Uint8Array(2049);
      control.set(mark(filled(0x11, 1952), 1));
      control.set(nextPoint(), 1952);
      const signing = nextPoint();
      const transport = EdPoint.BASE.multiply(BigInt(i + 2)).toBytes();
      const enc = new Uint8Array(baseEnc);
      enc[0] = i & 0xff;
      enc[1] = (i >> 8) & 0x07;
      enc[2] = 0;
      const deviceId = deviceIdOf({
        controlPublicKey: control,
        signingPublicKey: signing,
        encryptionPublicKey: enc,
        transportPublicKey: transport,
      } as DeviceKeyBundle);
      const leaf = Uint8Array.from([
        ...deviceId,
        ...id(10),
        0,
        1,
        ...sha(control.subarray(0, 1952)),
        ...sha(control.subarray(1952)),
        ...sha(signing),
        ...sha(enc),
        ...sha(transport),
      ]);
      rows.push([leaf, signing, control, enc, transport]);
    }
    rows.sort((x, y) => Buffer.compare(x[0]!.subarray(0, 32), y[0]!.subarray(0, 32)));
    columns.forEach(([field], column) => {
      state[field] = Uint8Array.from(rows.flatMap((row) => [...row[column]!]));
    });
    const targetLength = rows.length + 10;
    state[3] = targetLength - 1;
    const largeRoot = [...root];
    largeRoot[1] = state;
    largeRoot[4] = targetLength - 1;
    largeRoot[5] = base.head.toBytes();
    largeRoot[6] = new Uint8Array(0);
    const largeBytes = ok(encodeRetainedCbor(largeRoot));
    expect(largeBytes.byteLength).toBeGreaterThan(2 * 1024 * 1024);

    const restored = ok(
      Ledger.restoreVerifiedState({
        genesis: base.genesis,
        head: base.head,
        length: targetLength,
        bytes: largeBytes,
      })
    );
    const exported = ok(Ledger.exportVerifiedState(restored));
    expect(exported.bytes.byteLength).toBeGreaterThan(2 * 1024 * 1024);
    expect(hex(exported.stateDigest)).toBe(hex(ok(Snapshots.ledgerStateDigest(restored))));
    expect(hex(ok(Snapshots.comparisonNote(restored, publicKey(owner))).stateDigest)).toBe(
      hex(exported.stateDigest)
    );
    const roundtripped = ok(Ledger.restoreVerifiedState(exported));
    expect(roundtripped.inspectState().devices.size).toBe(rows.length);
    const data = endorsed(restored);
    expect(data.snapshot.byteLength).toBeGreaterThan(2 * 1024 * 1024);
    const joined = ok(Snapshots.verifyLedgerSnapshot(data));
    expect(joined.inspectState().devices.size).toBe(rows.length);
    expect(hex(ok(Snapshots.ledgerStateDigest(joined)))).toBe(hex(exported.stateDigest));
    expect(
      code(Snapshots.verifyLedgerSnapshot({ ...data, budget: data.snapshot.byteLength }))
    ).toBe('accepted');
    expect(
      code(Snapshots.verifyLedgerSnapshot({ ...data, budget: data.snapshot.byteLength - 1 }))
    ).toBe('oversize');
    // A new device joins the same large workspace through its invitation snapshot.
    const pin = { workspaceId: 'large', genesis: restored.genesis, endorser: publicKey(owner) };
    const receipt = {
      workspaceId: 'large',
      snapshot: data.snapshot,
      head: restored.head,
      length: restored.length,
      headSignature: data.trust.headSignature,
      offset: '0',
    };
    const invited = ok(verifyWorkspaceInvitationSnapshot(pin, receipt));
    expect(invited.view.inspectState().devices.size).toBe(rows.length);
    expect(
      code(verifyWorkspaceInvitationSnapshot(pin, receipt, data.snapshot.byteLength - 1))
    ).not.toBe('accepted');
  });

  it('authenticates a staged group from a since-revoked publisher identically before and after restart', () => {
    const f = envelopeFixture(0);
    f.append([7, 1, filled(61), filled(62, 72)], f.phone);
    const record = f.records().at(-1)!;
    f.append([5, f.phone.deviceId.toBytes()]);
    const live = f.view();
    const restarted = ok(Ledger.restoreVerifiedState(ok(Ledger.exportVerifiedState(live))));
    const frame = (sender: TestDevice) => {
      const aad = ok(
        epochHpkeAad({
          genesis: live.genesis,
          epoch: ok(Bytes.epochNumber(1)),
          sender: sender.deviceId,
          recipient: f.owner.deviceId,
        })
      );
      const unsigned = new Uint8Array([...aad, ...new Uint8Array(HPKE_ENC_BYTES + HPKE_CT_BYTES)]);
      const signature = sender.device(domain('epoch-env/v3'), unsigned);
      return new Uint8Array([...unsigned, ...signature]);
    };
    const group = (sender: TestDevice): EpochKeys.EpochStagedGroup => ({
      genesis: hex(live.genesis),
      epoch: 1,
      commitment: keyId(filled(61)),
      recordHash: hex(Ledger.hashRecordBytes(record)),
      record,
      envelopes: [{ recipient: keyId(f.owner.deviceId.toBytes()), frame: frame(sender) }],
    });
    for (const view of [live, restarted]) {
      const authenticated = ok(EpochKeys.authenticateEpochStagedGroup(view, group(f.phone)));
      expect(keyId(authenticated.sender.toBytes())).toBe(keyId(f.phone.deviceId.toBytes()));
      expect(code(EpochKeys.authenticateEpochStagedGroup(view, group(f.owner)))).not.toBe(
        'accepted'
      );
    }
  });

  it('checks a local publication report from a since-revoked publisher identically before and after restart', () => {
    const f = envelopeFixture(0);
    f.append([7, 1, filled(61), filled(62, 72)], f.phone);
    const record = f.records().at(-1)!;
    f.append([5, f.phone.deviceId.toBytes()]);
    const live = f.view();
    const restarted = ok(Ledger.restoreVerifiedState(ok(Ledger.exportVerifiedState(live))));
    const context = (recipient: TestDevice): EpochKeys.InstallationContext => ({
      genesis: hex(live.genesis),
      epoch: 1,
      recipient: keyId(recipient.deviceId.toBytes()),
      commitment: keyId(filled(61)),
      revision: 0,
      source: { _tag: 'LocalPublication', recordHash: hex(Ledger.hashRecordBytes(record)) },
    });
    for (const view of [live, restarted]) {
      expect(code(EpochKeys.checkLocalPublication(view, context(f.phone), record))).toBe(
        'accepted'
      );
      // Only the publishing device installs its own publication.
      expect(code(EpochKeys.checkLocalPublication(view, context(f.owner), record))).not.toBe(
        'accepted'
      );
    }
  });

  it('keeps every author and original epoch publication for pending workflows', () => {
    const o = history(),
      full = ok(o.verify()),
      restored = ok(Ledger.restoreVerifiedState(ok(Ledger.exportVerifiedState(full))));
    for (const key of [owner, bob, phone, carol])
      expect(ok(Snapshots.historicalContentIdentity(restored, publicKey(key)))).toEqual(
        ok(Snapshots.historicalContentIdentity(full, publicKey(key)))
      );
    expect(code(Ledger.epochPublicationRecord(full, 2))).toBe('accepted');
    expect(ok(Ledger.epochPublicationRecord(restored, 2))).toEqual(
      ok(Ledger.epochPublicationRecord(full, 2))
    );
    expect(ok(Ledger.epochHistoryPacket(restored, 2)).packet).toEqual(filled(32, 72));
  });
});

describe('capability declarations', () => {
  it('lets Owner and Admin personal devices declare, and reports an upgrade rather than corruption', () => {
    for (const role of ['owner', 'admin'] as const) {
      const o = org();
      o.append(owner, o.join(bob, 11));
      if (role === 'admin') o.append(owner, [3, id(11), 1]);
      o.append(role === 'owner' ? owner : bob, [9, [1, 7]]);
      const result = o.verify();
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        code: 'upgrade-required',
        position: o.records.length - 1,
      });
    }
  });

  it('rejects declarations by Member, Guest, machine and recovery devices', () => {
    for (const role of ['member', 'guest'] as const) {
      const o = org();
      o.append(owner, o.join(bob, 11));
      if (role === 'guest') o.append(owner, [3, id(11), 3]);
      o.append(bob, [9, [1]]);
      expect(code(o.verify())).toBe('unauthorized');
    }
    for (const kind of [1, 2]) {
      const o = org();
      o.append(owner, o.device(machine, kind));
      o.append(machine, [9, [1]]);
      expect(code(o.verify())).toBe('unauthorized');
    }
  });

  it.each([
    ['empty', []],
    ['zero', [0]],
    ['unsorted', [2, 1]],
    ['duplicate', [1, 1]],
    ['beyond u32', [2 ** 32]],
    ['too many', Array.from({ length: 17 }, (_, index) => index + 1)],
  ])('rejects a %s capability list as invalid', (_, capabilities) => {
    const o = org();
    o.append(owner, [9, capabilities]);
    expect(code(o.verify())).toBe('invalid-operation');
  });
});

describe('compact authorization state', () => {
  const dave = keys(8),
    tablet = keys(9),
    newcomer = keys(12);
  const publicKey = (key: Keys) => key.publicKey;
  const everyDevice = [owner, bob, phone, machine, dave, tablet, carol, recovery];
  /** Retired devices, a removed member, a member removed with all its devices,
   * the same user back under a new membership, and several epochs — all before
   * the first export. */
  function lived() {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(bob, o.device(phone, 0, id(11)));
    o.append(bob, o.device(machine, 1, id(11)));
    o.append(bob, [5, phone.pk]);
    o.append(owner, [7, 1, filled(21), filled(31, 72)]);
    o.append(owner, o.join(dave, 13));
    o.append(dave, o.device(tablet, 0, id(13)));
    o.append(owner, [8, id(11), 2, filled(22), filled(32, 72)]);
    o.append(owner, [8, id(13), 3, filled(23), filled(33, 72)]);
    o.append(owner, [1, id(12), o.join(carol, 11)[2]]); // bob's user, new membership
    o.append(owner, o.device(recovery, 2));
    o.append(owner, [7, 4, filled(24), filled(34, 72)]);
    return o;
  }
  const exported = (view: Ledger.LedgerView) => ok(Ledger.exportVerifiedState(view));
  const restored = (view: Ledger.LedgerView) => ok(Ledger.restoreVerifiedState(exported(view)));
  const stateOf = (view: Ledger.LedgerView) =>
    (ok(decodeRetainedCbor(exported(view).bytes)) as CborValue[])[1] as CborValue[];
  const authors = (view: Ledger.LedgerView) =>
    everyDevice.map((key) => {
      const author = ok(Snapshots.historicalContentIdentity(view, publicKey(key)));
      return [hex(author.device), hex(author.actor), hex(author.memberInstance)];
    });
  /** Three sources at one position: full replay, qualified snapshot import, retained restore. */
  function sources(o: ReturnType<typeof org>) {
    const full = ok(o.verify());
    return {
      full,
      snapshot: ok(Snapshots.verifyLedgerSnapshot(endorsed(full))),
      retained: restored(full),
    };
  }

  it('stores each fact once in fixed-width tables and omits retired X-Wing keys', () => {
    const state = stateOf(ok(lived().verify()));
    expect(
      ([7, 8, 10, 11, 12, 13, 14, 15, 16] as const).map(
        (field) => (state[field] as Uint8Array).length
      )
    ).toEqual([4 * 49, 8 * 210, 8 * 97, 3 * 2049, 3 * 1216, 3 * 32, 3 * 48, 5 * 32, 4 * 72]);
    expect(state[5]).toBe(false);
  });

  it('gives every source the same state, digest and author of every device ever admitted', () => {
    const o = lived(),
      { full, snapshot, retained } = sources(o),
      digest = hex(ok(Snapshots.ledgerStateDigest(full)));
    for (const view of [snapshot, retained, restored(snapshot)]) {
      expect(comparable(view)).toEqual(comparable(full));
      expect(stateOf(view)).toEqual(stateOf(full));
      expect(hex(ok(Snapshots.ledgerStateDigest(view)))).toBe(digest);
      expect(authors(view)).toEqual(authors(full));
    }
    // The member removed with all its devices still names its user and membership.
    expect(authors(snapshot)[5]).toEqual([keyId(tablet.raw), keyId(filled(13)), keyId(id(13))]);
    // A returning user's old devices stay with the old membership.
    expect(authors(snapshot)[3]![2]).toBe(keyId(id(11)));
    expect(authors(snapshot)[6]![2]).toBe(keyId(id(12)));
  });

  it('accepts and rejects every next record exactly as the full replay does', () => {
    const o = lived(),
      views = sources(o),
      head = views.full.head.toBytes(),
      next = { length: views.full.length + 1 };
    const candidates: [string, readonly CborValue[]][] = [
      ['accepted', o.join(newcomer, 16)],
      ['accepted', [7, 5, filled(25), filled(35, 72)]],
      ['replay', o.device(phone, 0)], // retired signing key
      ['replay', o.device(keys(14, phone.enc), 0)], // retired encryption key
      ['replay', o.join(keys(15), 11)], // removed membership ID
      ['replay', o.join(keys(17), 13)], // membership removed with all its devices
      ['replay', [1, id(18), o.join(keys(18), 11)[2]]], // current user, second membership
      ['replay', [7, 5, filled(22), filled(35, 72)]], // used commitment
      ['unauthorized', [5, machine.pk]], // retired device is not current
    ];
    for (const [expected, op] of candidates) {
      const record = signed([head, owner.pk, op], owner);
      const check = { head: Ledger.hashRecordBytes(record), length: next.length };
      for (const view of Object.values(views))
        expect([op, code(Ledger.extendLedger(view, [record], check))]).toEqual([op, expected]);
    }
  });

  it('round-trips retained bytes within one source and extends to the same state', () => {
    const o = lived(),
      views = sources(o);
    o.append(owner, o.join(newcomer, 16));
    o.append(newcomer, o.device(keys(19), 0, id(16)));
    o.append(owner, [7, 5, filled(25), filled(35, 72)]);
    const suffix = o.records.slice(views.full.length),
      after = ok(o.verify());
    for (const view of Object.values(views)) {
      const saved = exported(view);
      // Same-source round trip, provenance included.
      expect(exported(ok(Ledger.restoreVerifiedState(saved))).bytes).toEqual(saved.bytes);
      const extended = ok(Ledger.extendLedger(view, suffix, checkpoint(o.records)));
      const resumed = ok(
        Ledger.extendLedger(ok(Ledger.restoreVerifiedState(saved)), suffix, checkpoint(o.records))
      );
      expect(exported(resumed).bytes).toEqual(exported(extended).bytes);
      // Source-independent: the state and digest match the full replay of the longer ledger.
      expect(stateOf(extended)).toEqual(stateOf(after));
      expect(hex(ok(Snapshots.ledgerStateDigest(extended)))).toBe(
        hex(ok(Snapshots.ledgerStateDigest(after)))
      );
      expect(authors(extended)).toEqual(authors(after));
    }
    // Authorization and remote digests agree; local evidence stays source-specific.
    const fromFull = ok(decodeRetainedCbor(exported(views.full).bytes)) as CborValue[],
      fromSnapshot = ok(decodeRetainedCbor(exported(views.snapshot).bytes)) as CborValue[];
    expect(fromSnapshot.slice(0, 2)).toEqual(fromFull.slice(0, 2));
    expect([fromFull[2], fromSnapshot[2]]).toEqual([0, 1]);
  });

  it('keeps provenance, verified hashes and publications source-specific', () => {
    const o = lived(),
      { full, snapshot, retained } = sources(o),
      older = Ledger.hashRecordBytes(o.records[o.records.length - 2]!);
    expect([full.verification, snapshot.verification, retained.verification]).toEqual([
      'full-history',
      'endorsed-snapshot',
      'full-history',
    ]);
    expect(restored(snapshot).verification).toBe('endorsed-snapshot');
    expect([full.historyStart, snapshot.historyStart, retained.historyStart]).toEqual([
      0,
      full.length - 1,
      0,
    ]);
    expect(ok(Ledger.hasVerifiedRecordHash(full, older))).toBe(true);
    expect(ok(Ledger.hasVerifiedRecordHash(retained, older))).toBe(true);
    expect(code(Ledger.epochPublicationRecord(full, 4))).toBe('accepted');
    expect(code(Ledger.epochPublicationRecord(retained, 4))).toBe('accepted');
    for (const view of [snapshot])
      expect(code(Ledger.epochPublicationRecord(view, 4))).toBe('unauthorized');
  });

  it('binds which encryption key each retired device had', () => {
    const full = ok(lived().verify()),
      saved = exported(full),
      root = ok(decodeRetainedCbor(saved.bytes)) as CborValue[],
      state = root[1] as CborValue[],
      rows = stateRows(state);
    const at = DEVICE_ENCRYPTION_DIGEST,
      a = deviceRow(rows, phone),
      b = deviceRow(rows, tablet),
      encA = a.slice(at, at + 32);
    expect([a[DEVICE_ACTIVE], b[DEVICE_ACTIVE]]).toEqual([0, 0]);
    a.set(b.subarray(at, at + 32), at);
    b.set(encA, at);
    setStateRows(state, rows);
    const { stateDigest, ...position } = saved,
      bytes = ok(encodeRetainedCbor(root));
    const swapped = ok(Ledger.restoreVerifiedState({ ...position, bytes }));
    expect(hex(ok(Snapshots.ledgerStateDigest(swapped)))).not.toBe(hex(stateDigest));
    // With the stored digest, restore itself detects the rewrite.
    expect(code(Ledger.restoreVerifiedState({ ...saved, bytes }))).toBe('state-digest-mismatch');
  });
});

describe('independent member removal', () => {
  function removable() {
    const o = org();
    o.append(owner, o.join(bob, 11));
    o.append(bob, o.device(phone, 0, id(11)));
    o.append(bob, o.device(machine, 1, id(11)));
    o.append(bob, o.device(recovery, 2, id(11)));
    o.append(owner, [9, [1]]);
    return o;
  }
  const publicKey = (key: Keys) => key.publicKey;
  const restored = (view: Ledger.LedgerView) =>
    ok(Ledger.restoreVerifiedState(ok(Ledger.exportVerifiedState(view))));

  it('removes every device without changing the epoch and keeps historical authors through restore', () => {
    const o = removable();
    const before = ok(o.verify());
    const original = o.append(owner, [10, id(11)]);
    const removed = ok(o.verify());
    const incremental = ok(Ledger.extendLedger(before, [original], checkpoint(o.records)));
    expect(comparable(incremental)).toEqual(comparable(removed));
    expect(removed.inspectState().epoch).toEqual({
      ...before.inspectState().epoch,
      rotationRequired: true,
    });
    expect([...removed.inspectState().members.keys()]).toEqual([keyId(id(10))]);
    expect([...removed.inspectState().devices.keys()]).toEqual([deviceIdHex(owner.deviceId)]);
    for (const view of [removed, restored(removed)]) {
      for (const key of [bob, phone, machine, recovery]) {
        expect(
          ok(Snapshots.historicalContentIdentity(view, publicKey(key))).memberInstance.toBytes()
        ).toEqual(id(11));
        expect(ok(Ledger.contentPermissions(view, publicKey(key))).mayWriteDocument).toBe(false);
      }
      expect(ok(Ledger.contentPermissions(view, publicKey(owner))).maySealNewContent).toBe(true);
      expect(view.inspectState().capabilities).toEqual([1, 2]);
    }
    expect(comparable(before)).not.toEqual(comparable(removed));
    // Rotation remains a separate management action and clears only the reminder.
    o.append(owner, [7, 1, filled(21), filled(31, 72)]);
    expect(ok(o.verify()).inspectState().epoch).toMatchObject({
      number: 1,
      rotationRequired: false,
    });
  });

  it.each(['owner', 'admin'] as const)(
    '%s removes Member/Guest while only Owner removes Admin',
    (role) => {
      for (const targetRole of [1, 2, 3]) {
        const o = org();
        o.append(owner, o.join(bob, 11));
        o.append(owner, o.join(carol, 12));
        if (role === 'admin') o.append(owner, [3, id(11), 1]);
        if (targetRole !== 2) o.append(owner, [3, id(12), targetRole]);
        o.append(owner, [9, [1]]);
        o.append(role === 'owner' ? owner : bob, [10, id(12)]);
        expect(code(o.verify())).toBe(
          role === 'admin' && targetRole === 1 ? 'unauthorized' : 'accepted'
        );
      }
    }
  );

  it('requires a prior capability, rejects Owner/missing targets and non-management devices', () => {
    const undeclared = org();
    undeclared.records.splice(1);
    undeclared.append(owner, undeclared.join(bob, 11));
    undeclared.append(owner, [10, id(11)]);
    const refused = undeclared.verify();
    expect(Result.isFailure(refused) && refused.failure).toMatchObject({
      code: 'invalid-operation',
      position: 1,
    });
    for (const target of [id(10), id(99)]) {
      const o = removable();
      o.append(owner, [10, target]);
      expect(code(o.verify())).toBe('unauthorized');
    }
    for (const signer of [bob, phone, machine, recovery]) {
      const o = removable();
      o.append(owner, o.join(carol, 12));
      o.append(signer, [10, id(12)]);
      expect(code(o.verify())).toBe('unauthorized');
    }
  });

  it('preserves capability gating in retained state and endorsed snapshots', () => {
    const o = removable();
    const view = ok(o.verify());
    const fromSnapshot = ok(Snapshots.verifyLedgerSnapshot(endorsed(view)));
    const record = o.append(owner, [10, id(11)]);
    for (const base of [view, restored(view), fromSnapshot]) {
      const next = ok(Ledger.extendLedger(base, [record], checkpoint(o.records)));
      expect(comparable(next)).toEqual(comparable(ok(o.verify())));
    }
  });

  it('requires a new member instance, new join and new keys when rejoining', () => {
    const o = removable();
    o.append(owner, [10, id(11)]);
    const removed = ok(o.verify());
    const attempt = (op: readonly CborValue[]) => {
      const record = signed([removed.head.toBytes(), owner.pk, op], owner);
      return Ledger.extendLedger(removed, [record], {
        head: Ledger.hashRecordBytes(record),
        length: removed.length + 1,
      });
    };
    expect(code(attempt(o.join(bob, 11)))).toBe('replay');
    expect(code(attempt(o.join(bob, 12)))).toBe('replay');
    const replacement = keys(50);
    // Account identity may return; its member instance and device keys cannot.
    const rejoin = admitMemberOperation(replacement, {
      genesis: o.anchor.toBytes(),
      membershipId: id(12),
      requestId: id(12),
      userId: filled(11),
      expiresAt: null,
    }) as readonly CborValue[];
    const next = ok(attempt(rejoin));
    expect(
      next
        .inspectState()
        .members.get(keyId(id(12)))
        ?.userId.toBytes()
    ).toEqual(filled(11));
    expect(next.inspectState().devices.has(deviceIdHex(bob.deviceId))).toBe(false);
    expect(next.inspectState().devices.has(deviceIdHex(replacement.deviceId))).toBe(true);
  });
});

describe('independent removal command and state integrity', () => {
  it('prepares and signs capability and removal commands against their real parent', async () => {
    const o = org();
    o.append(owner, o.join(bob, 11));
    let view = ok(o.verify());
    for (const command of [
      { _tag: 'DeclareCapabilities' as const, capabilities: [1] },
      { _tag: 'RemoveMember' as const, membershipId: ok(Bytes.membershipId(id(11))) },
    ]) {
      const proposal = ok(Admission.prepareLedgerCommand(view, owner.deviceId, command));
      const original = await Effect.runPromise(
        Commands.signLedgerRecord(proposal, owner.ledgerSigner)
      );
      o.records.push(new Uint8Array(original));
      view = ok(Ledger.extendLedger(view, [original], checkpoint(o.records)));
    }
    expect(view.inspectState().members.has(keyId(id(11)))).toBe(false);
    expect(view.inspectState().epoch).toMatchObject({ number: 0, rotationRequired: true });
    expect(comparable(view)).toEqual(comparable(ok(o.verify())));
  });

  it('rejects malformed removal fields, retired tag2 and unsupported or noncanonical capability state', () => {
    for (const operation of [[10], [10, id(11), 0], [10, filled(11)], [2, id(11)]]) {
      const o = org();
      o.append(owner, operation);
      expect(Result.isFailure(o.verify())).toBe(true);
    }
    const o = org();
    o.append(owner, [9, [1]]);
    const view = ok(o.verify());
    for (const [caps, expected] of [
      [[3], 'upgrade-required'],
      [[1, 1], 'canonical'],
      [[0], 'canonical'],
      [[1, 0], 'canonical'],
    ] as const) {
      const saved = ok(Ledger.exportVerifiedState(view));
      const root = ok(decodeRetainedCbor(saved.bytes)) as CborValue[];
      (root[1] as CborValue[])[6] = [...caps];
      expect(
        code(
          Ledger.restoreVerifiedState({
            ...saved,
            stateDigest: undefined,
            bytes: ok(encodeRetainedCbor(root)),
          })
        )
      ).toBe(expected);
      const snapshot = editedSnapshot(view, owner, (state) => {
        state[6] = [...caps];
      });
      expect(code(Snapshots.verifyLedgerSnapshot(snapshot))).toBe(expected);
    }
  });
});

describe('capability 2 control-plane recovery', () => {
  it('requires a prior capability and an Owner personal device, and validates the abandoned interval', () => {
    for (const scenario of [
      'undeclared',
      'admin',
      'machine',
      'recovery',
      'base-current',
      'next-gap',
      'reused',
    ] as const) {
      const o = org();
      if (scenario === 'undeclared') o.records.splice(1);
      else o.append(owner, [9, [2]]);
      o.append(owner, o.join(bob, 11));
      o.append(owner, [3, id(11), 1]);
      o.append(owner, o.device(machine, 1));
      o.append(owner, o.device(recovery, 2));
      o.append(owner, [7, 1, filled(21), filled(22, 72)]);
      const signer =
        scenario === 'admin'
          ? bob
          : scenario === 'machine'
            ? machine
            : scenario === 'recovery'
              ? recovery
              : owner;
      o.append(signer, [
        11,
        scenario === 'next-gap' ? 3 : 2,
        filled(scenario === 'reused' ? 21 : 23),
        scenario === 'base-current' ? 1 : 0,
        filled(24, 72),
      ]);
      expect(code(o.verify())).toBe(
        scenario === 'undeclared' || scenario === 'base-current' || scenario === 'next-gap'
          ? 'invalid-operation'
          : scenario === 'reused'
            ? 'replay'
            : 'unauthorized'
      );
    }
  });

  it('preserves abandonment links and commitments through retained state and signed snapshots', async () => {
    const f = envelopeFixture();
    const next = ok(Bytes.epochKey(filled(41))),
      latest = ok(Bytes.epochKey(filled(42)));
    f.append([9, [2]]);
    f.append([
      7,
      1,
      ok(EpochKeys.commitEpochKey(f.context.genesis, 1, next)).toBytes(),
      filled(1, 72),
    ]);
    f.append([7, 2, filled(43), filled(2, 72)]);
    const packet = ok(
      EpochKeys.sealHistoryPacket({
        genesis: f.context.genesis,
        epoch: 3,
        baseEpoch: 0,
        currentKey: latest,
        previousKey: f.secret,
      })
    );
    f.append([
      11,
      3,
      ok(EpochKeys.commitEpochKey(f.context.genesis, 3, latest)).toBytes(),
      0,
      packet,
    ]);
    const view = f.view();
    const scope = {
      genesis: hex(f.context.genesis),
      epoch: 1,
      resource: 'abandoned-document',
      purpose: 'doc-update' as const,
    };
    const documentKey = ok(EpochKeys.deriveDocumentKey(scope, next));
    try {
      const refused = await Effect.runPromise(
        Effect.result(
          EpochKeys.sealDocument({
            scope,
            documentKey,
            signer: f.owner.ledgerSigner,
            ledger: () => Effect.succeed(view),
            plaintext: filled(1, 1),
          })
        )
      );
      expect(Result.isFailure(refused) && refused.failure).toMatchObject({ code: 'unauthorized' });
    } finally {
      EpochKeys.disposeDocumentKey(documentKey);
    }
    const restored = ok(Ledger.restoreVerifiedState(ok(Ledger.exportVerifiedState(view))));
    for (const candidate of [
      view,
      restored,
      ok(Snapshots.verifyLedgerSnapshot(endorsed(view, f.owner))),
    ]) {
      expect(ok(Ledger.epochHistoryPacket(candidate, 1)).abandoned).toBe(true);
      expect(ok(Ledger.epochHistoryPacket(candidate, 2)).abandoned).toBe(true);
      expect(ok(Ledger.epochHistoryPacket(candidate, 3)).baseEpoch).toBe(0);
      const history = ok(EpochKeys.recoverLedgerHistory(candidate, latest));
      expect([...history.keys()]).toEqual([3, 0]);
      expect(
        ok(EpochKeys.commitEpochKey(candidate.genesis, 0, history.get(0)!)).equals(
          ok(Ledger.epochHistoryPacket(candidate, 0)).commitment
        )
      ).toBe(true);
    }
    for (const change of [
      { epoch: 4, baseEpoch: 0 },
      { epoch: 3, baseEpoch: 1 },
      { epoch: 3, baseEpoch: 0, genesis: ok(Bytes.genesisHash(filled(88))) },
    ]) {
      expect(
        Result.isFailure(
          EpochKeys.openHistoryPacket({
            currentKey: latest,
            packet,
            genesis: f.context.genesis,
            ...change,
          })
        )
      ).toBe(true);
    }
    f.append([11, 4, filled(44), 1, filled(3, 72)]);
    expect(() => f.view()).toThrow();
  });

  it('bounds active and cumulative devices per member instance only after declaration', () => {
    const o = org();
    o.append(owner, [9, [2]]);
    let view = ok(o.verify());
    const apply = (op: readonly CborValue[]) => {
      if (Ledger.isCheckpointPosition(view.length)) {
        const proposal = ok(
          Admission.prepareLedgerCommand(view, owner.deviceId, { _tag: 'Checkpoint' })
        );
        const mark = new Uint8Array(
          Effect.runSync(Commands.signLedgerRecord(proposal, owner.ledgerSigner))
        );
        o.records.push(mark);
        view = ok(Ledger.extendLedger(view, [mark], checkpoint(o.records)));
      }
      const record = o.append(owner, op);
      const result = Ledger.extendLedger(view, [record], checkpoint(o.records));
      if (Result.isSuccess(result)) view = result.success;
      else o.records.pop();
      return result;
    };
    const active: Keys[] = [];
    for (let index = 0; index < 31; index++) {
      const target = keys(30 + index);
      active.push(target);
      expect(code(apply(o.device(target, 0)))).toBe('accepted');
    }
    expect(view.inspectState().devices.size).toBe(32);
    expect(code(apply(o.device(keys(61), 0)))).toBe('device-quota-exceeded');
    for (const target of active) expect(code(apply([5, target.pk]))).toBe('accepted');
    for (let index = 31; index < 127; index++) {
      const target = keys(30 + index);
      expect(code(apply(o.device(target, 0)))).toBe('accepted');
      expect(code(apply([5, target.pk]))).toBe('accepted');
    }
    expect(code(apply(o.device(keys(157), 0)))).toBe('device-quota-exceeded');
    expect(code(apply([7, 1, filled(21), filled(22, 72)]))).toBe('accepted');
    const legacy = org();
    legacy.records.splice(1);
    for (let index = 0; index < 33; index++)
      legacy.append(owner, legacy.device(keys(30 + index), 0));
    const refused = legacy.verify();
    expect(Result.isFailure(refused) && refused.failure).toMatchObject({
      code: 'invalid-operation',
      position: 1,
    });
  });

  it('keeps more than 32 abandonment links in current-only snapshot and retained byte tables', () => {
    const f = envelopeFixture();
    f.append([9, [2]]);
    for (let i = 0; i < 40; i++) {
      f.append([7, 2 * i + 1, filled(100 + 2 * i), filled(1, 72)]);
      f.append([11, 2 * i + 2, filled(101 + 2 * i), 2 * i, filled(2, 72)]);
    }
    const view = f.view();
    const snapshot = ok(Snapshots.verifyLedgerSnapshot(endorsed(view, f.owner)));
    const retained = ok(Ledger.restoreVerifiedState(ok(Ledger.exportVerifiedState(view))));
    for (const candidate of [snapshot, retained]) {
      expect(ok(Ledger.epochHistoryPacket(candidate, 80)).baseEpoch).toBe(78);
      for (let epoch = 0; epoch <= 80; epoch++)
        expect(ok(Ledger.epochHistoryPacket(candidate, epoch)).abandoned).toBe(epoch % 2 === 1);
    }
  });

  it('permits Guest personal and recovery pairing but rejects a Guest machine admission after declaration', () => {
    for (const kind of [0, 1, 2]) {
      const o = org();
      o.append(owner, o.join(bob, 11));
      o.append(owner, [3, id(11), 3]);
      o.append(owner, [9, [2]]);
      o.append(bob, o.device(phone, kind, id(11)));
      expect(code(o.verify())).toBe(kind === 1 ? 'unauthorized' : 'accepted');
    }
  });

  it('rejects low-order and out-of-range X-Wing keys at genesis, member and device admission', () => {
    const low = owner.enc.slice();
    low.fill(0, 1184, 1216);
    low[1184] = 1;
    const badMod = owner.enc.slice();
    badMod[0] = 0x01;
    badMod[1] = 0x0d; // 3329 >= q
    for (const badKey of [low, badMod]) {
      const withKey = (key: Keys): Keys => ({
        ...key,
        bundle: { ...key.bundle, encryptionPublicKey: badKey },
      });
      const g = signRecord(owner, genesisBody(withKey(owner), filled(10), id(10), filled(20)));
      expect(
        code(
          Ledger.verifyLedger({
            anchor: ok(Bytes.genesisHash(Ledger.hashRecordBytes(g).toBytes())),
            records: [g],
            checkpoint: checkpoint([g]),
          })
        )
      ).toBe('invalid-key');
      for (const kind of [0, 1, 2]) {
        const o = org();
        o.append(owner, o.device(withKey(phone), kind));
        expect(code(o.verify())).toBe('invalid-key');
      }
      const o = org();
      o.append(owner, o.join(withKey(bob), 11));
      expect(code(o.verify())).toBe('invalid-key');
    }
  });
});
