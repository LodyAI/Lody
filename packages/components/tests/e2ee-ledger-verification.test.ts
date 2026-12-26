import { readFileSync } from 'node:fs';
import { ledgerVector } from './e2ee-ledger-vector';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Result } from 'effect';
import { buildSnapshotArchive } from '@lody/e2ee-core/host';
import {
  verifyCheckpointJoin,
  exportVerifiedState,
  hasVerifiedTip,
  Bytes,
  extendLedger,
  hashRecordBytes,
} from '@lody/e2ee-core/protocol';
import { envelopeFixture } from '../../e2ee-core/test/keys/fixture';
import { ledgerOverview } from '../src/lib/e2ee-ledger-overview';
import { appendLedgerHistory, hostLedgerHistory, bytesToHex } from '../src/lib/e2ee-ledger-history';
import {
  compareVerificationCode,
  ledgerVerificationCode,
} from '../src/lib/e2ee-ledger-verification';
import type { E2eeWorkspaceHistoryPage } from '@lody/cloud-api';
import { auditLedgerHistory, mergeAuditedLedgerHistory } from '../src/lib/e2ee-ledger-audit';

describe('e2ee-ledger-verification', () => {
  // Independent synthetic ledger v2 vector signed by fixed test keys.
  const vector = ledgerVector;
  const head = vector.records[10]!.hash;
  const history = appendLedgerHistory(
    null,
    {
      workspaceId: 'w',
      genesisHash: vector.anchor,
      checkpoint: { headHash: head, length: 11 },
      startIndex: 0,
      nextCursor: null,
      recordsHex: vector.records.slice(0, 11).map((record) => record.hex),
    },
    { workspaceId: 'w', genesisHash: vector.anchor, localPin: vector.anchor }
  );
  const sixth = history.records[5]!.hash;
  const code = ledgerVerificationCode(history);

  it('preserves earlier checkpoints across the real host export and restore boundary', () => {
    const exported = Result.getOrThrow(exportVerifiedState(history.view));
    const received = {
      status: {
        workspaceId: 'w',
        genesisHash: vector.anchor,
        length: history.view.length,
        headHash: head,
        stateDigest: bytesToHex(exported.stateDigest.toBytes()),
        position: 'opaque',
        epoch: history.view.inspectState().epoch.number,
        rotationRequired: false,
        deviceKind: 'personal' as const,
        hasCurrentKey: true,
        continuityPending: false,
      },
      stateHex: bytesToHex(exported.bytes),
      recordsHex: history.records.map((record) => record.rawHex),
    };
    const restored = hostLedgerHistory(received);
    expect(
      Result.getOrThrow(
        hasVerifiedTip(restored.view, {
          length: 6,
          head: Result.getOrThrow(Bytes.recordHash(Buffer.from(sixth, 'hex'))),
        })
      )
    ).toBe(true);
    const damaged = [...received.recordsHex];
    const bytes = Buffer.from(damaged[1]!, 'hex');
    bytes[bytes.length - 1]! ^= 1;
    damaged[1] = bytes.toString('hex');
    expect(() => hostLedgerHistory({ ...received, recordsHex: damaged })).toThrow();
  });

  it('incrementally extends an existing full-history host view while still rejecting mutated prefixes or state digests', () => {
    const prefixHex = vector.records.slice(0, 11).map((record) => record.hex);
    const fullHex = vector.records.map((record) => record.hex);
    const fullHistory = appendLedgerHistory(
      null,
      {
        workspaceId: 'w',
        genesisHash: vector.anchor,
        checkpoint: { headHash: vector.records.at(-1)!.hash, length: vector.records.length },
        startIndex: 0,
        nextCursor: null,
        recordsHex: fullHex,
      },
      { workspaceId: 'w', genesisHash: vector.anchor, localPin: vector.anchor }
    );
    const exportedPrefix = Result.getOrThrow(exportVerifiedState(history.view));
    const prefixView = hostLedgerHistory({
      status: {
        workspaceId: 'w',
        genesisHash: vector.anchor,
        length: history.view.length,
        headHash: head,
        stateDigest: bytesToHex(exportedPrefix.stateDigest.toBytes()),
        position: 'opaque-11',
        epoch: history.view.inspectState().epoch.number,
        rotationRequired: false,
        deviceKind: 'personal',
        hasCurrentKey: true,
        continuityPending: false,
      },
      stateHex: bytesToHex(exportedPrefix.bytes),
      recordsHex: prefixHex,
    });
    const exportedFull = Result.getOrThrow(exportVerifiedState(fullHistory.view));
    const fullInput = {
      status: {
        workspaceId: 'w',
        genesisHash: vector.anchor,
        length: fullHistory.view.length,
        headHash: bytesToHex(fullHistory.view.head.toBytes()),
        stateDigest: bytesToHex(exportedFull.stateDigest.toBytes()),
        position: 'opaque-14',
        epoch: fullHistory.view.inspectState().epoch.number,
        rotationRequired: true,
        deviceKind: 'personal' as const,
        hasCurrentKey: true,
        continuityPending: false,
      },
      stateHex: bytesToHex(exportedFull.bytes),
      recordsHex: fullHex,
    };
    const extended = hostLedgerHistory(fullInput, prefixView);
    expect(extended.view.length).toBe(fullHistory.view.length);
    expect(bytesToHex(extended.view.head.toBytes())).toBe(
      bytesToHex(fullHistory.view.head.toBytes())
    );
    expect(
      bytesToHex(Result.getOrThrow(exportVerifiedState(extended.view)).stateDigest.toBytes())
    ).toBe(bytesToHex(exportedFull.stateDigest.toBytes()));
    expect(extended.records.map((record) => record.hash)).toEqual(
      fullHistory.records.map((record) => record.hash)
    );
    expect(hostLedgerHistory(fullInput, extended).view.head.equals(fullHistory.view.head)).toBe(
      true
    );

    const badDigestInput = {
      ...fullInput,
      status: { ...fullInput.status, stateDigest: 'ff'.repeat(32) },
    };
    expect(() => hostLedgerHistory(badDigestInput, prefixView)).toThrow();

    const corruptedPrefix = [...fullHex];
    const bytes = Buffer.from(corruptedPrefix[2]!, 'hex');
    bytes[bytes.length - 1]! ^= 1;
    corruptedPrefix[2] = bytes.toString('hex');
    expect(() =>
      hostLedgerHistory({ ...fullInput, recordsHex: corruptedPrefix }, prefixView)
    ).toThrow();
  });

  describe('ledger verification code', () => {
    it('matches only the same digest at the same version', () => {
      expect(compareVerificationCode(history, { stateDigest: code.stateDigest })).toEqual({
        kind: 'match',
        version: 11,
      });
      expect(
        compareVerificationCode(history, { version: 11, stateDigest: 'ab'.repeat(32) })
      ).toEqual({
        kind: 'mismatch',
      });
      // The right head with a different state is still a mismatch.
      expect(
        compareVerificationCode(history, {
          version: 11,
          headHash: head,
          stateDigest: 'ab'.repeat(32),
        })
      ).toEqual({ kind: 'mismatch' });
      expect(compareVerificationCode(history, { stateDigest: 'ab'.repeat(32) })).toEqual({
        kind: 'unknown',
      });
    });

    it('tells an older or newer ledger apart from a forked one', () => {
      const other = 'ab'.repeat(32);
      expect(
        compareVerificationCode(history, { version: 6, headHash: sixth, stateDigest: other })
      ).toEqual({ kind: 'theirs-older', version: 6, prefixConfirmed: true });
      expect(compareVerificationCode(history, { version: 6, stateDigest: other })).toEqual({
        kind: 'theirs-older',
        version: 6,
        prefixConfirmed: false,
      });
      expect(
        compareVerificationCode(history, { version: 5, headHash: sixth, stateDigest: other })
      ).toEqual({ kind: 'mismatch' });
      expect(compareVerificationCode(history, { version: 12, stateDigest: other })).toEqual({
        kind: 'theirs-newer',
        version: 12,
      });
    });
  });

  it('displays genuine checkpoint-joined state with sparse absolute records without inventing a prefix or losing its safety code', () => {
    const fixture = envelopeFixture();
    while (fixture.records().length < 129) fixture.append([9, [1, 2]]);
    const beforeCheckpoint = fixture.view();
    const archive = Result.getOrThrow(buildSnapshotArchive(beforeCheckpoint));
    fixture.append([5, fixture.phone.deviceId.toBytes()]);
    const records = fixture.records();
    const checkpointRecord = records[129]!;
    const suffix = records[130]!;
    const snapshot = Result.getOrThrow(
      verifyCheckpointJoin({
        genesis: fixture.context.genesis,
        position: 129,
        checkpointRecord,
        checkpointHash: hashRecordBytes(checkpointRecord),
        snapshot: archive.snapshotBytes,
        budget: 130 * 4096,
      })
    );
    expect(snapshot.verification).toBe('endorsed-snapshot');
    const view = Result.getOrThrow(
      extendLedger(snapshot, [suffix], { head: hashRecordBytes(suffix), length: 131 })
    );
    const retained = Result.getOrThrow(exportVerifiedState(view));
    const state = view.inspectState();
    const received = {
      status: {
        workspaceId: 'synthetic',
        genesisHash: bytesToHex(view.genesis.toBytes()),
        length: view.length,
        headHash: bytesToHex(view.head.toBytes()),
        stateDigest: bytesToHex(retained.stateDigest.toBytes()),
        position: 'opaque-suffix',
        epoch: state.epoch.number,
        rotationRequired: state.epoch.rotationRequired,
        deviceKind: 'personal' as const,
        hasCurrentKey: true,
        continuityPending: false,
      },
      stateHex: bytesToHex(retained.bytes),
      recordsHex: [bytesToHex(fixture.genesisRecord), bytesToHex(suffix)],
      recordPositions: [0, 130],
    };
    const loaded = hostLedgerHistory(received);
    expect(loaded.records.map((record) => record.index)).toEqual([0, 130]);
    const comparison = ledgerVerificationCode(loaded);
    expect(comparison.headHash).toBe(bytesToHex(view.head.toBytes()));
    expect(compareVerificationCode(loaded, comparison)).toEqual({ kind: 'match', version: 131 });
    expect(
      compareVerificationCode(loaded, {
        version: 2,
        headHash: bytesToHex(hashRecordBytes(records[1]!).toBytes()),
        stateDigest: '00'.repeat(32),
      })
    ).toEqual({ kind: 'theirs-older', version: 2, prefixConfirmed: false });
    expect(
      compareVerificationCode(loaded, {
        version: 130,
        headHash: bytesToHex(snapshot.head.toBytes()),
        stateDigest: '00'.repeat(32),
      })
    ).toEqual({ kind: 'theirs-older', version: 130, prefixConfirmed: true });
    expect(
      compareVerificationCode(loaded, {
        version: 1,
        headHash: bytesToHex(view.genesis.toBytes()),
        stateDigest: '00'.repeat(32),
      })
    ).toEqual({ kind: 'theirs-older', version: 1, prefixConfirmed: true });
    // Retained v7 state keeps every historical device's deviceId and membership, so a
    // device revoked in the unloaded range still shows its owner.
    expect(ledgerOverview(loaded).events[1]).toMatchObject({
      type: 'revokeDevice',
      actor: { membershipId: '0a'.repeat(16) },
      owner: { membershipId: '0a'.repeat(16) },
    });
    expect(() => hostLedgerHistory({ ...received, recordPositions: [0, 0] })).toThrow(
      'incomplete-local'
    );
    expect(() => hostLedgerHistory({ ...received, recordPositions: undefined })).toThrow(
      'incomplete-local'
    );
  }, 30_000);
});

describe('e2ee-ledger-audit', () => {
  const vector = ledgerVector;
  const checkpoint = {
    headHash: vector.records[10]!.hash,
    length: 11,
  };
  const page: E2eeWorkspaceHistoryPage = {
    workspaceId: 'w',
    genesisHash: vector.anchor,
    checkpoint,
    startIndex: 0,
    recordsHex: vector.records.slice(0, 11).map((record) => record.hex),
    position: 'p11',
    nextCursor: null,
  };
  const trusted = appendLedgerHistory(null, page, {
    workspaceId: 'w',
    genesisHash: vector.anchor,
    localPin: vector.anchor,
  });
  const expected = { ...checkpoint, stateDigest: ledgerVerificationCode(trusted).stateDigest };
  const base = {
    workspaceId: 'w',
    genesisHash: vector.anchor,
    expected,
    signal: new AbortController().signal,
  };

  describe('explicit ledger audit', () => {
    it('replays multiple pages to the same state without mutating the trusted view', async () => {
      const progress: number[] = [];
      const result = await auditLedgerHistory({
        ...base,
        progress: (n) => progress.push(n),
        read: async (request) => {
          expect(request.checkpoint).toEqual(checkpoint);
          return request.cursor
            ? { ...page, startIndex: 4, recordsHex: page.recordsHex.slice(4) }
            : {
                ...page,
                recordsHex: page.recordsHex.slice(0, 4),
                position: 'p4',
                nextCursor: 'c4',
              };
        },
      });
      expect(result).toMatchObject({ length: 11, stateDigest: expected.stateDigest });
      expect(result.history.records).toHaveLength(11);
      expect(progress).toEqual([4, 11]);
      expect(ledgerVerificationCode(trusted).stateDigest).toBe(expected.stateDigest);
    });

    it.each(['signature', 'gap', 'endpoint', 'digest'] as const)(
      'rejects %s and preserves original evidence',
      async (fault) => {
        const records = [...page.recordsHex];
        if (fault === 'signature') records[0] = records[0].slice(0, -2) + 'ff';
        await expect(
          auditLedgerHistory({
            ...base,
            expected: fault === 'digest' ? { ...expected, stateDigest: '00'.repeat(32) } : expected,
            progress: () => undefined,
            read: async () => ({
              ...page,
              recordsHex: records,
              ...(fault === 'gap' ? { startIndex: 1 } : {}),
              ...(fault === 'endpoint' ? { checkpoint: { ...checkpoint, length: 12 } } : {}),
            }),
          })
        ).rejects.toThrow();
        expect(ledgerVerificationCode(trusted).stateDigest).toBe(expected.stateDigest);
      }
    );
  });
});

describe('e2ee-ledger-overview', () => {
  // Independent synthetic ledger v2 vector signed by fixed test keys.
  const vector = ledgerVector;
  const head = vector.records.at(-1)!.hash;

  function history() {
    return appendLedgerHistory(
      null,
      {
        workspaceId: 'w',
        genesisHash: vector.anchor,
        checkpoint: { headHash: head, length: vector.records.length },
        startIndex: 0,
        nextCursor: null,
        recordsHex: vector.records.map((record) => record.hex),
      },
      { workspaceId: 'w', genesisHash: vector.anchor, localPin: vector.anchor }
    );
  }
  const member = (ordinal: number, byte: string) => ({ ordinal, membershipId: byte.repeat(16) });

  describe('readable ledger overview', () => {
    it('labels members by admission order and attributes each record to its signer', () => {
      const overview = ledgerOverview(history());
      expect(overview.events.map((event) => event.type)).toEqual([
        'genesis',
        'declareCapabilities',
        'admitMember',
        'setRole',
        'admitMember',
        'setRole',
        'admitDevice',
        'admitDevice',
        'admitDevice',
        'admitDevice',
        'revokeDeviceAndPublishEpoch',
        'abandonEpoch',
        'admitDevice',
        'revokeDevice',
        'admitDevice',
      ]);
      expect(overview.events[1]).toEqual({
        type: 'declareCapabilities',
        actor: member(1, 'b1'),
        capabilities: '1, 2',
      });
      // Tag 12 revokes the owner's own phone and publishes epoch 1 in one record.
      expect(overview.events[10]).toMatchObject({
        type: 'revokeDeviceAndPublishEpoch',
        actor: member(1, 'b1'),
        owner: member(1, 'b1'),
        epoch: 1,
      });
      // A Guest (capability 2) admits its own recovery device; the record names that signer.
      expect(overview.events[12]).toMatchObject({
        type: 'admitDevice',
        actor: member(3, 'b3'),
        kind: 'recovery',
      });
      // The revoked machine was admitted by member 1, so it is shown as theirs.
      expect(overview.events[13]).toMatchObject({
        type: 'revokeDevice',
        actor: member(1, 'b1'),
        owner: member(1, 'b1'),
      });
    });

    it('lists current members owner first, with their devices and the epoch', () => {
      const overview = ledgerOverview(history());
      expect(overview.members).toEqual([
        expect.objectContaining({ ...member(1, 'b1'), role: 'owner' }),
        expect.objectContaining({ ...member(2, 'b2'), role: 'admin' }),
        expect.objectContaining({ ...member(3, 'b3'), role: 'guest' }),
      ]);
      expect(
        overview.members.map((item) => item.devices.map((device) => device.kind).sort())
      ).toEqual([['machine', 'personal', 'recovery'], ['personal'], ['personal', 'recovery']]);
      expect(overview.deviceCount).toBe(6);
      expect(overview.epoch).toEqual({ number: 2, rotationRequired: true });
    });

    it('merges audited full records into sparse local snapshot history when tip is confirmed', () => {
      const full = history();
      const sparse = {
        ...full,
        records: [full.records[0]!, full.records[full.records.length - 2]!, full.records[full.records.length - 1]!],
      };
      const merged = mergeAuditedLedgerHistory(sparse, full);
      expect(merged.records.map((r) => r.index)).toEqual(full.records.map((r) => r.index));
      // Audited records take precedence over stale/misplaced local middle records.
      const corruptedMiddle = {
        ...sparse,
        records: [
          full.records[0]!,
          { ...full.records[1]!, index: full.records.length - 2 },
          full.records[full.records.length - 1]!,
        ],
      };
      const repaired = mergeAuditedLedgerHistory(corruptedMiddle, full);
      expect(repaired.records[full.records.length - 2]!.hash).toBe(
        full.records[full.records.length - 2]!.hash
      );
      // Unchanged when audited history is null or already complete.
      expect(mergeAuditedLedgerHistory(sparse, null)).toBe(sparse);
      expect(mergeAuditedLedgerHistory(full, full)).toBe(full);
    });
  });
});
