import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { decode } from '@ipld/dag-cbor';
import { Effect, Result } from 'effect';
import { describe, expect, it } from 'vitest';
import * as Bytes from '../../src/internal/foundation/bytes';
import { deriveDeviceKeySet } from '../../src/internal/crypto/device-keys';
import {
  decodeRecord,
  hashRecordBody,
  hashRecordBytes,
  type DecodedRecord,
} from '../../src/internal/ledger/records';
import {
  possessionDigestOf,
  verifyDeviceEvidence,
  verifyMemberEvidence,
} from '../../src/internal/ledger/evidence';
import {
  checkpointDigestOfView,
  internalViewState,
  ledgerStateDigest,
  extendLedger,
  verifyLedger,
  type LedgerView,
} from '../../src/internal/ledger/replay';
import { tablesOf } from '../../src/internal/ledger/snapshot-codec';
import { encodeSnapshotV7 } from '../../src/internal/ledger/state-v7';
import {
  importRecoveryIdentity,
  disposeRecoveryIdentity,
} from '../../src/internal/recovery/identity';
import { ownRecoveryPackage, type RecoveryPrivatePackage } from '../../src/internal/recovery/vault';
import { canonical } from '../../src/internal/recovery/crypto';
import {
  SELF_SERVICE_QUOTA,
  selfServiceChargeBytes,
  selfServiceRetryAt,
} from '../../src/host/quota';
import vector from '../ledger-v2-vector.json';
import rejections from '../ledger-rejections-v1-vector.json';

const fromHex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const records = vector.records.map(fromHex);
const genesis = Result.getOrThrow(Bytes.genesisHash(fromHex(vector.genesis.recordHash)));
const verifyPrefix = (length: number, replaced?: { at: number; record: Uint8Array }) => {
  const prefix: Uint8Array[] = records.slice(0, length);
  if (replaced) prefix[replaced.at] = replaced.record;
  const head = Result.getOrThrow(Bytes.recordHash(fromHex(vector.recordHashes[length - 1]!)));
  return verifyLedger({ anchor: genesis, records: prefix, checkpoint: { head, length } });
};
const decoded = (index: number): DecodedRecord => Result.getOrThrow(decodeRecord(records[index]!));

describe('ledger v2 independent vector', () => {
  it('hashes every record body with rec/v2 and verifies the 130-record chain end to end', () => {
    expect(records).toHaveLength(vector.recordCount);
    records.forEach((_, index) =>
      expect(toHex(hashRecordBody(decoded(index).bodyBytes).toBytes()), `position ${index}`).toBe(
        vector.recordHashes[index]
      )
    );
    const genesisRecord = decoded(0);
    expect(genesisRecord.body.type).toBe('genesis');
    if (genesisRecord.body.type === 'genesis')
      expect(toHex(genesisRecord.body.signer.toBytes())).toBe(vector.genesis.creatorDeviceId);
    const view = Result.getOrThrow(verifyPrefix(records.length));
    expect(view.length).toBe(130);
    expect(view.inspectState().capabilities).toEqual([1, 2]);
    const checkpoint = decoded(vector.keyedPositions.checkpoint129Tag13);
    expect(checkpoint.body.type === 'ordinary' && checkpoint.body.operation.type).toBe(
      'checkpoint'
    );
  });

  it('reproduces the canonical state digest at positions 0, 14 and 128 and the checkpoint digest', () => {
    for (const point of [
      vector.stateDigests.pos0,
      vector.stateDigests.pos14,
      vector.stateDigests.pos128,
    ]) {
      const view = Result.getOrThrow(verifyPrefix(point.position + 1));
      expect(
        toHex(Result.getOrThrow(ledgerStateDigest(view)).toBytes()),
        `pos ${point.position}`
      ).toBe(point.stateDigest);
      expect(toHex(Result.getOrThrow(checkpointDigestOfView(view)).toBytes())).toBe(
        point.stateDigest
      );
    }
  });

  it('encodes snapshot v7 at position 128 byte for byte', () => {
    const view = Result.getOrThrow(verifyPrefix(vector.snapshotV7.position + 1));
    const tables = Result.getOrThrow(tablesOf(internalViewState(view)! as never));
    expect(toHex(Result.getOrThrow(encodeSnapshotV7(tables)))).toBe(vector.snapshotV7.snapshotHex);
  });

  it('rejects every independent counterexample at its position', () => {
    const expected: Record<string, string> = {
      'checkpoint-at-wrong-position': 'invalid-operation',
      'non-checkpoint-at-129': 'invalid-operation',
      'checkpoint-wrong-parent-position': 'invalid-operation',
      'checkpoint-state-digest-mismatch': 'state-digest-mismatch',
      'duplicate-component-key-mldsa': 'replay',
      'duplicate-component-key-p384-cross-role': 'replay',
      'duplicate-component-key-xwing-revoked': 'replay',
      'duplicate-component-key-transport': 'replay',
      'guest-admit-machine-under-cap2': 'unauthorized',
      'record-oversize-over-8192': 'oversize',
      'genesis-record-version-1': 'unknown-version',
    };
    for (const v of vector.invalidCases) {
      if (v.name === 'possession-digest-mismatch') {
        const record = decoded(v.atPosition);
        expect(possessionDigestOf(fromHex(v.evidenceHex!)).toBytes()).not.toEqual(
          fromHex(v.expectedPossessionDigest!)
        );
        expect(record.body.type === 'ordinary' && record.body.operation.type).toBe('admitDevice');
        continue;
      }
      const result = verifyPrefix(v.atPosition + 1, {
        at: v.atPosition,
        record: fromHex(v.recordHex!),
      });
      expect(Result.isFailure(result), v.name).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure.code, v.name).toBe(expected[v.name]);
        expect(result.failure.position, v.name).toBe(v.atPosition);
      }
    }
  });

  it('verifies all eight possession evidences against their admission records', () => {
    for (const p of vector.possessions) {
      const record = decoded(p.recordPosition);
      const evidence = fromHex(p.evidenceHex);
      expect(toHex(possessionDigestOf(evidence).toBytes())).toBe(p.possessionDigest);
      if (record.body.type !== 'ordinary') throw new Error('ordinary record expected');
      const op = record.body.operation;
      if (op.type === 'admitMember') {
        Result.getOrThrow(
          verifyMemberEvidence(evidence, {
            genesis,
            requestId: op.request.requestId,
            userId: op.request.userId,
            keyBundle: op.request.keyBundle,
            expiresAt: op.request.expiresAt,
            possessionDigest: op.request.possessionDigest,
          })
        );
        continue;
      }
      if (op.type !== 'admitDevice') throw new Error(`unexpected ${op.type}`);
      const view = Result.getOrThrow(verifyPrefix(p.recordPosition));
      const signer = [...view.inspectState().devices.values()].find((d) =>
        d.deviceId.equals(record.body.signer)
      )!;
      const fields = {
        genesis,
        targetMembershipId: signer.membershipId,
        kind: op.kind,
        keyBundle: op.keyBundle,
        ...(op.machineId !== undefined ? { machineId: op.machineId } : {}),
        possessionDigest: op.possessionDigest,
      };
      Result.getOrThrow(verifyDeviceEvidence(evidence, fields));
      const other = verifyDeviceEvidence(evidence, {
        ...fields,
        targetMembershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16))),
      });
      expect(Result.isFailure(other) && other.failure.code).toBe('bad-proof');
    }
  });

  it('derives every vector device id from its seeds', () => {
    for (const d of vector.devices) {
      const set = Result.getOrThrow(
        deriveDeviceKeySet({
          signatureSeed: fromHex(d.signatureSeed),
          encryptionSeed: fromHex(d.encryptionSeed),
          transportSeed: fromHex(d.transportSeed),
        })
      );
      expect(toHex(set.deviceId), d.name).toBe(d.deviceId);
    }
  });

  it('reads the recovery package v2 plaintext, re-encodes it exactly and imports R', async () => {
    const plaintext = fromHex(vector.recoveryPackageV2.plaintextCborHex);
    const decodedPackage = Result.getOrThrow(
      Result.try(() => ownRecoveryPackage(decode(plaintext) as RecoveryPrivatePackage))
    );
    expect(toHex(canonical(decodedPackage))).toBe(vector.recoveryPackageV2.plaintextCborHex);
    const deviceId = await Effect.runPromise(
      Effect.acquireUseRelease(
        importRecoveryIdentity(decodedPackage),
        (identity) => Effect.succeed(toHex(identity.deviceId)),
        disposeRecoveryIdentity
      )
    );
    expect(deviceId).toBe(vector.recoveryPackageV2.fields.deviceId);
  });

  it('charges self-service records by exact size and exempts checkpoints and governance', () => {
    const k = vector.keyedPositions;
    const charge = (position: number) =>
      Result.getOrThrow(selfServiceChargeBytes(records[position]!));
    for (const position of [k.admitOwnerPhone, k.admitMachine1, k.revokeMachine2Tag5])
      expect(charge(position), `position ${position}`).toBe(records[position]!.length);
    expect(charge(k.revokePhoneAndPublishEpoch1Tag12)).toBe(
      records[k.revokePhoneAndPublishEpoch1Tag12]!.length
    );
    for (const position of [k.genesis, k.checkpoint129Tag13, k.admitBob, k.setRoleBobAdmin])
      expect(charge(position), `position ${position}`).toBeNull();
    const size = charge(k.admitOwnerPhone)!;
    const fit = Math.floor(SELF_SERVICE_QUOTA.hourlyBytes / size);
    const history = Array.from({ length: fit }, (_, i) => ({ issuedAt: 1_000 + i, bytes: size }));
    expect(selfServiceRetryAt(history.slice(0, fit - 1), 2_000, size)).toBeNull();
    expect(selfServiceRetryAt(history, 2_000, size)).toBe(1_000 + 3_600_000);
    const daily = Math.floor(SELF_SERVICE_QUOTA.dailyBytes / size);
    const spread = Array.from({ length: daily }, (_, i) => ({
      issuedAt: i * 1_800_000,
      bytes: size,
    }));
    const now = (daily - 1) * 1_800_000 + 60_000;
    expect(selfServiceRetryAt(spread, now, size)).toBe(spread[0]!.issuedAt + 86_400_000);
    expect(selfServiceRetryAt([], 0, SELF_SERVICE_QUOTA.hourlyBytes + 1)).toBe(Infinity);
  });
});

describe('single-violation ledger vectors (ledger-rejections-v1-vector.json)', () => {
  type Extension = { base: number; setup: number[]; recordHex: string };
  const views = new Map<number, LedgerView>();
  const baseView = (length: number) => {
    if (!views.has(length)) views.set(length, Result.getOrThrow(verifyPrefix(length)));
    return views.get(length)!;
  };
  /** Appends one record; a record without a hash is given a placeholder head it never reaches. */
  const append = (view: LedgerView, record: Uint8Array) => {
    const head = Result.getOrElse(
      Result.try(() => hashRecordBytes(record)),
      () => genesis
    );
    return extendLedger(view, [record], {
      head: Result.getOrThrow(Bytes.recordHash(head.toBytes())),
      length: view.length + 1,
    });
  };
  const verify = (v: Extension) => {
    const record = fromHex(v.recordHex);
    if (v.base === 0) return verifyPrefix(1, { at: 0, record });
    const parent = v.setup.reduce(
      (view, index) => Result.getOrThrow(append(view, fromHex(rejections.setupRecords[index]!))),
      baseView(v.base)
    );
    return append(parent, record);
  };

  it('extends exactly the frozen ledger vector', () => {
    const frozen = readFileSync(new URL('../ledger-v2-vector.json', import.meta.url));
    expect(createHash('sha256').update(frozen).digest('hex')).toBe(rejections.ledgerVectorSha256);
  });

  it.each(rejections.controls)('accepts control $name', (v) => {
    Result.getOrThrow(verify(v));
  });

  it.each(rejections.cases)('rejects $name', (v) => {
    const result = verify(v);
    expect(Result.isFailure(result) ? result.failure.code : 'accepted', v.rule).toBe(
      v.expectedError
    );
    expect(Result.isFailure(result) && result.failure.position).toBe(v.base + v.setup.length);
  });
});
