import { Result } from 'effect';
import { describe, expect, it } from 'vitest';
import * as Bytes from '../../src/internal/foundation/bytes';
import { copyEpochKeyBytes } from '../../src/internal/foundation/epoch-key';
import { commitEpochKey, openHistoryPacket } from '../../src/internal/keys/history';
import {
  checkAdmissionEvidence,
  possessionDigestOf,
  verifyCloudMachineEvidence,
  verifyDeviceEvidence,
  verifyMemberEvidence,
} from '../../src/internal/ledger/evidence';
import {
  decodeRecord,
  hashRecordBody,
  type DecodedRecord,
} from '../../src/internal/ledger/records';
import {
  checkpointDigestOfView,
  epochHistoryPacket,
  extendLedger,
  internalViewState,
  ledgerStateDigest,
  restoreVerifiedState,
  verifyLedger,
  type LedgerView,
} from '../../src/internal/ledger/replay';
import { tablesOf } from '../../src/internal/ledger/snapshot-codec';
import {
  cloudMachineLeaf,
  decodeSnapshotManifestV7,
  decodeSnapshotV7,
  encodeRetainedStateV7,
  encodeSnapshotV7,
  merkleTreeHash,
  snapshotManifestV7,
  stateDigestInput,
  type AuthorizationTables,
} from '../../src/internal/ledger/state-v7';
import vector from '../cloud-machines-v1-vector.json';

const ok = Result.getOrThrow;
const fromHex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

const records = vector.records.map(fromHex);
const genesis = ok(Bytes.genesisHash(fromHex(vector.genesis)));
const decoded = (index: number): DecodedRecord => ok(decodeRecord(records[index]!));

const verifyPrefix = (length: number): LedgerView => {
  const head = ok(Bytes.recordHash(fromHex(vector.recordHashes[length - 1]!)));
  return ok(
    verifyLedger({
      anchor: genesis,
      records: records.slice(0, length),
      checkpoint: { head, length },
    })
  );
};

const viewFromSnapshot = (
  snapshotHex: string,
  expectedStateDigest: string,
  expectedManifestHex: string
): LedgerView => {
  const snapshotBytes = fromHex(snapshotHex);
  const decodedSnap = ok(decodeSnapshotV7(snapshotBytes));
  expect(toHex(decodedSnap.stateDigest)).toBe(expectedStateDigest);
  expect(toHex(ok(encodeSnapshotV7(decodedSnap.tables)))).toBe(snapshotHex);
  const manifest = ok(snapshotManifestV7(snapshotBytes, decodedSnap.stateDigest));
  expect(toHex(manifest.manifestBytes)).toBe(expectedManifestHex);
  ok(decodeSnapshotManifestV7(manifest.manifestBytes, snapshotBytes.length));
  const retainedBytes = ok(
    encodeRetainedStateV7({
      tables: decodedSnap.tables,
      source: {
        kind: 'checkpoint-join',
        anchorPosition: decodedSnap.tables.position,
        anchorHead: decodedSnap.tables.head,
        anchorStateDigest: decodedSnap.stateDigest,
      },
      hashesOffset: decodedSnap.tables.position,
      hashes: [decodedSnap.tables.head],
      epochPublications: [],
    })
  );
  return ok(
    restoreVerifiedState({
      bytes: retainedBytes,
      genesis,
      head: ok(Bytes.recordHash(decodedSnap.tables.head)),
      length: decodedSnap.tables.position + 1,
      stateDigest: ok(Bytes.recordHash(decodedSnap.stateDigest)),
    })
  );
};

const extendOne = (base: LedgerView, recordBytes: Uint8Array) => {
  const rec = ok(decodeRecord(recordBytes));
  const head = hashRecordBody(rec.bodyBytes);
  return extendLedger(base, [recordBytes], { head, length: base.length + 1 });
};

describe('cloud machines v1 independent vector', () => {
  it('verifies the 11-record chain, cloud-machine lifecycle, and tag 16 epoch publication', () => {
    expect(records).toHaveLength(vector.recordCount);
    records.forEach((_, index) => {
      expect(toHex(hashRecordBody(decoded(index).bodyBytes).toBytes()), `position ${index}`).toBe(
        vector.recordHashes[index]
      );
    });

    const viewPos8 = verifyPrefix(vector.keyedPositions.revokeCloudBetaTag15 + 1);
    expect(viewPos8.inspectState().epoch.rotationRequired).toBe(true);

    const viewPos10 = verifyPrefix(records.length);
    const state10 = viewPos10.inspectState();
    expect(viewPos10.length).toBe(11);
    expect(state10.capabilities).toEqual([1, 2]);
    expect(state10.epoch.number).toBe(1);
    expect(toHex(state10.epoch.keyCommitment.toBytes())).toBe(vector.tag16Epoch1.commitment);
    expect(state10.epoch.rotationRequired).toBe(false);

    const stagingRecipients = [...state10.devices.values()]
      .map((d) => toHex(d.deviceId.toBytes()))
      .sort();
    expect(stagingRecipients).toEqual(vector.tag16Epoch1.expectedStagingRecipients);

    const k0 = ok(Bytes.epochKey(fromHex(vector.tag16Epoch1.previousEpochKey)));
    const k1 = ok(Bytes.epochKey(fromHex(vector.tag16Epoch1.epochKey)));
    expect(toHex(ok(commitEpochKey(genesis, 1, k1)).toBytes())).toBe(vector.tag16Epoch1.commitment);

    const historyRow = ok(epochHistoryPacket(viewPos10, 1));
    expect(toHex(historyRow.packet)).toBe(vector.tag16Epoch1.historyPacket);
    const opened = ok(
      openHistoryPacket({
        genesis,
        epoch: 1,
        currentKey: k1,
        packet: historyRow.packet,
      })
    );
    expect(toHex(copyEpochKeyBytes(opened))).toBe(toHex(copyEpochKeyBytes(k0)));
  });

  it('reproduces state digests, Merkle roots, and cloudMachines leaves at positions 0 and 10', () => {
    for (const point of [
      vector.stateDigests.pos0EmptyCloudMachines,
      vector.stateDigests.pos10WithCloudMachines,
    ]) {
      const view = verifyPrefix(point.position + 1);
      const roots = {
        membershipsRoot: merkleTreeHash(point.membershipsLeaves.map(fromHex)),
        devicesRoot: merkleTreeHash(point.devicesLeaves.map(fromHex)),
        closedJoinsRoot: merkleTreeHash(point.closedJoinsLeaves.map(fromHex)),
        epochsRoot: merkleTreeHash(point.epochsLeaves.map(fromHex)),
        cloudMachinesRoot: merkleTreeHash(point.cloudMachinesLeaves.map(fromHex)),
      };
      expect(toHex(roots.membershipsRoot)).toBe(point.membershipsRoot);
      expect(toHex(roots.devicesRoot)).toBe(point.devicesRoot);
      expect(toHex(roots.closedJoinsRoot)).toBe(point.closedJoinsRoot);
      expect(toHex(roots.epochsRoot)).toBe(point.epochsRoot);
      expect(toHex(roots.cloudMachinesRoot)).toBe(point.cloudMachinesRoot);

      const input = ok(
        stateDigestInput({
          genesis: genesis.toBytes(),
          position: point.position,
          head: fromHex(point.head),
          rotationRequired: point.rotationRequired,
          capabilities: point.capabilities,
          ...roots,
        })
      );
      expect(toHex(input)).toBe(point.stateDigestInputHex);
      expect(toHex(ok(ledgerStateDigest(view)).toBytes()), `pos ${point.position}`).toBe(
        point.stateDigest
      );
      expect(toHex(ok(checkpointDigestOfView(view)).toBytes()), `pos ${point.position}`).toBe(
        point.stateDigest
      );
    }
  });

  it('encodes and decodes SnapshotV7 and SnapshotManifestV7 byte for byte at positions 0 and 10', () => {
    for (const [snap, digest] of [
      [vector.snapshotsV7.pos0EmptyCloudMachines, vector.stateDigests.pos0EmptyCloudMachines],
      [vector.snapshotsV7.pos10WithCloudMachines, vector.stateDigests.pos10WithCloudMachines],
    ] as const) {
      const view = verifyPrefix(digest.position + 1);
      const tables = ok(tablesOf(internalViewState(view)! as never));
      expect(toHex(ok(encodeSnapshotV7(tables)))).toBe(snap.snapshotHex);

      const decodedSnap = ok(decodeSnapshotV7(fromHex(snap.snapshotHex)));
      expect(toHex(decodedSnap.stateDigest)).toBe(snap.stateDigest);
      expect(
        (decodedSnap.tables.cloudMachines ?? []).map((row) => toHex(ok(cloudMachineLeaf(row))))
      ).toEqual(digest.cloudMachinesLeaves);

      const snapBytes = fromHex(snap.snapshotHex);
      const manifest = ok(snapshotManifestV7(snapBytes, decodedSnap.stateDigest));
      expect(toHex(manifest.manifestBytes)).toBe(snap.manifestHex);
      ok(decodeSnapshotManifestV7(manifest.manifestBytes, snapBytes.length));
    }
  });

  it('verifies all possession evidences including possess-cloud/v1', () => {
    for (const p of vector.possessions) {
      const recordBytes = records[p.recordPosition]!;
      const record = decoded(p.recordPosition);
      const evidence = fromHex(p.evidenceHex);
      expect(toHex(possessionDigestOf(evidence).toBytes())).toBe(p.possessionDigest);
      ok(checkAdmissionEvidence(recordBytes, evidence));
      if (record.body.type !== 'ordinary') throw new Error('ordinary record expected');
      const op = record.body.operation;
      if (op.type === 'admitMember') {
        ok(
          verifyMemberEvidence(evidence, {
            genesis,
            requestId: op.request.requestId,
            userId: op.request.userId,
            keyBundle: op.request.keyBundle,
            expiresAt: op.request.expiresAt,
            possessionDigest: op.request.possessionDigest,
          })
        );
      } else if (op.type === 'admitDevice') {
        const view = verifyPrefix(p.recordPosition);
        const signer = [...view.inspectState().devices.values()].find((d) =>
          d.deviceId.equals(record.body.signer)
        )!;
        ok(
          verifyDeviceEvidence(evidence, {
            genesis,
            targetMembershipId: signer.membershipId,
            kind: op.kind,
            keyBundle: op.keyBundle,
            ...(op.machineId !== undefined ? { machineId: op.machineId } : {}),
            possessionDigest: op.possessionDigest,
          })
        );
      } else if (op.type === 'admitCloudMachine') {
        const fields = {
          genesis,
          keyBundle: op.keyBundle,
          machineId: op.machineId,
          possessionDigest: op.possessionDigest,
        };
        ok(verifyCloudMachineEvidence(evidence, fields));
        const wrongId = verifyCloudMachineEvidence(evidence, {
          ...fields,
          machineId: `${op.machineId}-wrong`,
        });
        expect(Result.isFailure(wrongId) && wrongId.failure.code).toBe('bad-proof');
      } else {
        throw new Error(`unexpected operation ${op.type}`);
      }
    }
  });

  it('enforces 64 active cloud machines and admits a 513th over time from SnapshotV7', () => {
    const q64 = vector.quotaScenarios.active64;
    const view64 = viewFromSnapshot(
      q64.baseSnapshotV7.snapshotHex,
      q64.baseSnapshotV7.stateDigest,
      q64.baseSnapshotV7.manifestHex
    );
    expect(view64.length).toBe(q64.history.recordCount);
    expect(toHex(view64.head.toBytes())).toBe(q64.history.finalHead);
    expect(toHex(ok(ledgerStateDigest(view64)).toBytes())).toBe(q64.history.finalStateDigest);

    const rekey64Rec = fromHex(q64.rekeyAt64ActiveAllowed.recordHex);
    const rekey64Decoded = ok(decodeRecord(rekey64Rec));
    if (
      rekey64Decoded.body.type !== 'ordinary' ||
      rekey64Decoded.body.operation.type !== 'admitCloudMachine'
    ) {
      throw new Error('expected admitCloudMachine');
    }
    ok(
      verifyCloudMachineEvidence(fromHex(q64.rekeyAt64ActiveAllowed.evidenceHex), {
        genesis,
        keyBundle: rekey64Decoded.body.operation.keyBundle,
        machineId: rekey64Decoded.body.operation.machineId,
        possessionDigest: rekey64Decoded.body.operation.possessionDigest,
      })
    );
    const afterRekey64 = extendOne(view64, rekey64Rec);
    expect(Result.isSuccess(afterRekey64), 'rekeyAt64ActiveAllowed').toBe(true);

    const init65Rec = fromHex(q64.initialAt64ActiveRejected.recordHex);
    const init65Res = extendOne(view64, init65Rec);
    expect(Result.isFailure(init65Res), 'initialAt64ActiveRejected').toBe(true);
    if (Result.isFailure(init65Res)) {
      expect(init65Res.failure.code).toBe(q64.initialAt64ActiveRejected.expectedError);
    }

    const q512 = vector.quotaScenarios.lifetime512;
    const view512 = viewFromSnapshot(
      q512.baseSnapshotV7.snapshotHex,
      q512.baseSnapshotV7.stateDigest,
      q512.baseSnapshotV7.manifestHex
    );
    expect(view512.length).toBe(q512.history.recordCount);
    expect(toHex(view512.head.toBytes())).toBe(q512.history.finalHead);
    expect(toHex(ok(ledgerStateDigest(view512)).toBytes())).toBe(q512.history.finalStateDigest);
    expect(q512.history.checkpoints.map((cp) => cp.position)).toEqual([129, 258, 387, 516]);
    const snap512Tables = ok(decodeSnapshotV7(fromHex(q512.baseSnapshotV7.snapshotHex))).tables;
    const cm512Rows = snap512Tables.cloudMachines ?? [];
    expect(cm512Rows).toHaveLength(512);
    expect(cm512Rows.filter((row) => row.active)).toHaveLength(1);
    expect(new Set(cm512Rows.map((row) => toHex(row.generationId))).size).toBe(1);
    expect(new Set(cm512Rows.map((row) => Buffer.from(row.machineId).toString('utf8')))).toEqual(
      new Set([q512.history.machineIdUtf8])
    );

    // The vector predates the removal of the 512 lifetime cap, hence its field names.
    for (const item of [q512.initialAt512LifetimeRejected, q512.rekeyAt512LifetimeRejected]) {
      const next = ok(extendOne(view512, fromHex(item.recordHex)));
      const tables = ok(tablesOf(internalViewState(next)! as never));
      const table = ok(decodeSnapshotV7(ok(encodeSnapshotV7(tables)))).tables.cloudMachines ?? [];
      expect(table).toHaveLength(513);
    }
  });

  it('rejects every cloud-machine counterexample with its expected error', () => {
    const view10 = verifyPrefix(records.length);

    for (const v of vector.invalidCases) {
      if (v.name === 'possess-cloud-digest-mismatch') {
        const evidence = fromHex(v.evidenceHex!);
        expect(toHex(possessionDigestOf(evidence).toBytes())).not.toBe(v.expectedPossessionDigest);
        const check = checkAdmissionEvidence(records[v.atPosition]!, evidence);
        expect(Result.isFailure(check) && check.failure.code, v.name).toBe(v.expectedError);
        const rec = decoded(v.atPosition);
        if (rec.body.type !== 'ordinary' || rec.body.operation.type !== 'admitCloudMachine') {
          throw new Error('admitCloudMachine expected');
        }
        const verified = verifyCloudMachineEvidence(evidence, {
          genesis,
          keyBundle: rec.body.operation.keyBundle,
          machineId: rec.body.operation.machineId,
          possessionDigest: rec.body.operation.possessionDigest,
        });
        expect(Result.isFailure(verified) && verified.failure.code, v.name).toBe(v.expectedError);
        continue;
      }

      if (v.name === 'cloud-machine-signs-tag-13') {
        const recBytes = fromHex(v.recordHex!);
        const rec = ok(decodeRecord(recBytes));
        if (rec.body.type !== 'ordinary' || rec.body.operation.type !== 'checkpoint') {
          throw new Error('checkpoint expected');
        }
        const baseTables = ok(tablesOf(internalViewState(view10)! as never));
        const syntheticTables: AuthorizationTables = {
          ...baseTables,
          position: 128,
          head: rec.body.previousHash.toBytes(),
        };
        const snapBytes = ok(encodeSnapshotV7(syntheticTables));
        const decodedSnap = ok(decodeSnapshotV7(snapBytes));
        expect(toHex(rec.body.operation.stateDigest.toBytes()), v.name).toBe(
          toHex(decodedSnap.stateDigest)
        );
        const retainedBytes = ok(
          encodeRetainedStateV7({
            tables: decodedSnap.tables,
            source: {
              kind: 'checkpoint-join',
              anchorPosition: 128,
              anchorHead: decodedSnap.tables.head,
              anchorStateDigest: decodedSnap.stateDigest,
            },
            hashesOffset: 128,
            hashes: [decodedSnap.tables.head],
            epochPublications: [],
          })
        );
        const view128 = ok(
          restoreVerifiedState({
            bytes: retainedBytes,
            genesis,
            head: rec.body.previousHash,
            length: 129,
            stateDigest: ok(Bytes.recordHash(decodedSnap.stateDigest)),
          })
        );
        const res = extendOne(view128, recBytes);
        expect(Result.isFailure(res), v.name).toBe(true);
        if (Result.isFailure(res)) {
          expect(res.failure.code, v.name).toBe(v.expectedError);
          expect(res.failure.position, v.name).toBe(v.atPosition);
        }
        continue;
      }

      const res = extendOne(view10, fromHex(v.recordHex!));
      expect(Result.isFailure(res), v.name).toBe(true);
      if (Result.isFailure(res)) {
        expect(res.failure.code, v.name).toBe(v.expectedError);
        expect(res.failure.position, v.name).toBe(v.atPosition);
      }
    }
  });
});
