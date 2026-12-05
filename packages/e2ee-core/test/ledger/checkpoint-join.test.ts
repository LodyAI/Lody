import { Result } from 'effect';
import { describe, expect, it } from 'vitest';
import * as Bytes from '../../src/internal/foundation/bytes';
import {
  authenticateBackwardChain,
  resolveAdmissionAnchor,
  verifyCheckpointJoin,
} from '../../src/internal/ledger/checkpoint-join';
import { ledgerStateDigest, verifyLedger, extendLedger } from '../../src/internal/ledger/replay';
import vector from '../ledger-v2-vector.json';

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const code = (result: Result.Result<unknown, { readonly code: string }>) =>
  Result.isFailure(result) ? result.failure.code : 'ok';
const records = vector.records.map(fromHex);
const hashOf = (position: number) =>
  Result.getOrThrow(Bytes.recordHash(fromHex(vector.recordHashes[position]!)));
const genesis = Result.getOrThrow(Bytes.genesisHash(fromHex(vector.genesis.recordHash)));
const full = Result.getOrThrow(
  verifyLedger({ anchor: genesis, records, checkpoint: { head: hashOf(129), length: 130 } })
);
const snapshot = fromHex(vector.snapshotV7.snapshotHex);
const budget = 130 * 4096;
const join = (overrides: Partial<Parameters<typeof verifyCheckpointJoin>[0]> = {}) =>
  verifyCheckpointJoin({
    genesis,
    position: 129,
    checkpointRecord: records[129]!,
    checkpointHash: hashOf(129),
    snapshot,
    budget,
    ...overrides,
  });

describe('checkpoint join (formats-v1 §4.7, §7–§8)', () => {
  it('joins at the checkpoint with the same head, length and state as full replay', () => {
    const view = Result.getOrThrow(join());
    expect(view.length).toBe(130);
    expect(view.historyStart).toBe(128);
    expect(view.head.equals(hashOf(129))).toBe(true);
    expect(toHex(Result.getOrThrow(ledgerStateDigest(view)).toBytes())).toBe(
      toHex(Result.getOrThrow(ledgerStateDigest(full)).toBytes())
    );
    expect(view.inspectState().devices.size).toBe(full.inspectState().devices.size);
  });

  it('refuses a wrong anchor hash, snapshot, position or budget', () => {
    expect(code(join({ checkpointHash: hashOf(128) }))).toBe('checkpoint-mismatch');
    const tampered = new Uint8Array(snapshot);
    tampered[tampered.length - 1]! ^= 1;
    expect(code(join({ snapshot: tampered }))).not.toBe('ok');
    expect(code(join({ position: 258 }))).toBe('checkpoint-mismatch');
    expect(code(join({ position: 128 }))).toBe('canonical');
    expect(code(join({ budget: snapshot.length - 1 }))).toBe('oversize');
    expect(code(join({ checkpointRecord: records[128]! }))).toBe('checkpoint-mismatch');
  });

  it('accepts an unpinned first-use checkpoint only on its own digest', () => {
    expect(code(join({ checkpointHash: undefined }))).toBe('ok');
  });

  it('retains pre-anchor history authenticated backward from the checkpoint', () => {
    const view = Result.getOrThrow(join({ preAnchor: records.slice(100, 129) }));
    expect(view.historyStart).toBe(100);
    expect(code(join({ preAnchor: records.slice(100, 128) }))).toBe('checkpoint-mismatch');
    const swapped = records.slice(100, 129);
    [swapped[3], swapped[4]] = [swapped[4]!, swapped[3]!];
    expect(code(join({ preAnchor: swapped }))).toBe('wrong-parent');
  });

  it('authenticates a chain backward and rejects a gap', () => {
    expect(
      Result.getOrThrow(authenticateBackwardChain(records.slice(5, 10), hashOf(9))).map((hash) =>
        toHex(hash.toBytes())
      )
    ).toEqual(vector.recordHashes.slice(5, 10));
    expect(code(authenticateBackwardChain([records[5]!, records[7]!], hashOf(7)))).toBe(
      'wrong-parent'
    );
  });

  it('resolves an account-pairing admission back to its checkpoint anchor', () => {
    const admitBob = vector.keyedPositions.admitBob;
    const resolved = Result.getOrThrow(
      resolveAdmissionAnchor({
        admissionRecordHash: hashOf(admitBob),
        start: 0,
        records: records.slice(0, admitBob + 1),
      })
    );
    expect(resolved.position).toBe(0);
    expect(toHex(resolved.checkpointHash.toBytes())).toBe(toHex(genesis.toBytes()));
    const genesisView = Result.getOrThrow(
      verifyLedger({
        anchor: genesis,
        records: [resolved.checkpointRecord],
        checkpoint: { head: hashOf(0), length: 1 },
      })
    );
    const admitted = Result.getOrThrow(
      extendLedger(genesisView, resolved.suffix, { head: hashOf(admitBob), length: admitBob + 1 })
    );
    expect(admitted.head.equals(hashOf(admitBob))).toBe(true);
    expect(
      code(
        resolveAdmissionAnchor({
          admissionRecordHash: hashOf(admitBob),
          start: 0,
          records: records.slice(0, admitBob),
        })
      )
    ).toBe('checkpoint-mismatch');
    expect(
      code(
        resolveAdmissionAnchor({
          admissionRecordHash: hashOf(admitBob),
          start: 129,
          records: records.slice(0, admitBob + 1),
        })
      )
    ).toBe('canonical');
  });
});
