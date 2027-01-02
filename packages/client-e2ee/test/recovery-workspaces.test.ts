import { afterEach, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { memoryLocks } from './memory-locks';

type Fixture = typeof import('./recovery-workspaces-batch-fixture');

let open: Fixture | undefined;
const load = async () => {
  vi.resetModules();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('navigator', {
    userAgent: globalThis.navigator?.userAgent ?? 'node',
    language: 'en-US',
    languages: ['en-US'],
    hardwareConcurrency: 1,
    locks: memoryLocks(),
  });
  open = await import('./recovery-workspaces-batch-fixture');
  await open.boot();
  return open;
};
afterEach(async () => {
  await open?.close();
  open = undefined;
  vi.unstubAllGlobals();
});

it('offers a partly restored workspace again until a later restore brings its newest key', async () => {
  const f = await load();
  await f.commitStagedEpoch({ publish: false });
  const first = await f.portRestore();
  expect(first.restored).toEqual({
    outcome: 'restored',
    results: ['A', 'B', 'C'].map((id) => ({
      workspaceId: id,
      name: id,
      outcome: 'Committed',
      partialEpochKey: true,
    })),
  });
  expect(first.observed).toHaveLength(3);
  expect(first.observed).toEqual(
    expect.arrayContaining(first.restored.outcome === 'restored' ? [...first.restored.results] : [])
  );
  expect(await f.pinPhase('A')).toBe('ready');
  expect((await f.portPlan()).uncovered.map((row) => row.id)).toEqual(['A', 'B', 'C']);
  const partial = await f.openStatus('A');
  expect(partial).toMatchObject({ hasCurrentKey: false });

  f.publishStagedEpoch();
  const second = await f.portRestore();
  expect(second.restored).toEqual({
    outcome: 'restored',
    results: ['A', 'B', 'C'].map((id) => ({ workspaceId: id, name: id, outcome: 'Committed' })),
  });
  expect(await f.pinPhase('A')).toBe('ready');
  expect((await f.portPlan()).uncovered).toEqual([]);
  expect((await f.portPlan()).covered.map((row) => row.id)).toEqual(['A', 'B', 'C']);
  expect(signingKey(await f.openStatus('A'))).toBe(signingKey(partial));
  expect(await f.openStatus('A')).toMatchObject({ hasCurrentKey: true });
}, 60_000);

it('restores a revoked device as a replacement identity instead of reusing its revoked key', async () => {
  const f = await load();
  await f.portRestore();
  const before = await f.openStatus('A');
  expect(before).toMatchObject({ hasCurrentKey: true });
  const revoked = await f.revokePersonalDevices('A');
  expect(revoked).toEqual([(before as { signingPublicKey: string }).signingPublicKey]);
  expect(await f.openStatus('A')).toEqual({ refused: 'e2ee_device_revoked' });
  expect(await f.pinPhase('A')).toBe('cancelled');
  expect((await f.portPlan()).uncovered.map((row) => row.id)).toEqual(['A']);

  const again = await f.portRestore();
  expect(again.restored).toEqual({
    outcome: 'restored',
    results: [{ workspaceId: 'A', name: 'A', outcome: 'Committed' }],
  });
  const after = await f.openStatus('A');
  expect(after).toMatchObject({ hasCurrentKey: true });
  expect((after as { signingPublicKey: string }).signingPublicKey).not.toBe(revoked[0]);
  expect(await f.pinPhase('A')).toBe('ready');
  const devices = f
    .state()
    .records.find((row) => row.id === 'A')!
    .devices.map((row) => row.id);
  expect(devices).toContain((after as { signingPublicKey: string }).signingPublicKey);
  expect(devices).not.toContain(revoked[0]);
  // Only the replacement's key is left here; the other workspaces keep theirs.
  expect(await f.protectionKeys('A')).toBe(1);
  expect(await f.protectionKeys('B')).toBe(1);
}, 60_000);

const signingKey = (status: Awaited<ReturnType<Fixture['openStatus']>>) =>
  (status as { signingPublicKey: string }).signingPublicKey;

it('finishes a partial restore of a revoked device on the same replacement identity', async () => {
  const f = await load();
  await f.portRestore();
  const [revoked] = await f.revokePersonalDevices('A');
  expect(await f.openStatus('A')).toEqual({ refused: 'e2ee_device_revoked' });
  await f.commitStagedEpoch({ publish: false });
  const partial = await f.portRestore();
  expect(partial.restored).toMatchObject({
    results: [{ workspaceId: 'A', outcome: 'Committed', partialEpochKey: true }],
  });
  expect(await f.pinPhase('A')).toBe('ready');
  const replacement = signingKey(await f.openStatus('A'));
  expect(replacement).not.toBe(revoked);

  f.publishStagedEpoch();
  const done = await f.execute()(
    f.controller().restore({ file: new Uint8Array(f.fileBytes()) }, ['A'])
  );
  expect(done).toMatchObject([{ workspaceId: 'A', outcome: 'Committed' }]);
  expect(await f.pinPhase('A')).toBe('ready');
  expect(await f.openStatus('A')).toEqual({ signingPublicKey: replacement, hasCurrentKey: true });
}, 60_000);

it('resumes an interrupted replacement restore instead of reopening the revoked identity', async () => {
  const f = await load();
  await f.portRestore();
  const [revoked] = await f.revokePersonalDevices('A');
  expect(await f.openStatus('A')).toEqual({ refused: 'e2ee_device_revoked' });
  f.loseNextAppendReply();
  const interrupted = await f.portRestore();
  expect(interrupted.restored).toMatchObject({
    results: [{ workspaceId: 'A', outcome: 'Failed' }],
  });
  expect(await f.pinPhase('A')).toBe('pending');

  const resumed = await f.portRestore();
  expect(resumed.restored).toMatchObject({
    results: [{ workspaceId: 'A', outcome: 'Committed' }],
  });
  const after = await f.openStatus('A');
  expect(after).toMatchObject({ hasCurrentKey: true });
  expect(signingKey(after)).not.toBe(revoked);
  expect(await f.pinPhase('A')).toBe('ready');
}, 60_000);

it('replaces a partially restored identity that is revoked before its restore finishes', async () => {
  const f = await load();
  await f.commitStagedEpoch({ publish: false });
  await f.portRestore();
  expect(await f.pinPhase('A')).toBe('ready');
  const [revoked] = await f.revokePersonalDevices('A');
  f.publishStagedEpoch();
  const again = await f.execute()(
    f.controller().restore({ file: new Uint8Array(f.fileBytes()) }, ['A'])
  );
  expect(again).toMatchObject([{ workspaceId: 'A', name: 'A', outcome: 'Committed' }]);
  const after = await f.openStatus('A');
  expect(after).toMatchObject({ hasCurrentKey: true });
  expect(signingKey(after)).not.toBe(revoked);
  expect(await f.pinPhase('A')).toBe('ready');
  // The restore itself found the signed revocation, so it also removed the old key.
  expect(await f.protectionKeys('A')).toBe(1);
}, 60_000);

it('retires a revoked pending ordinary pin during recovery instead of failing with conflict', async () => {
  const f = await load();
  const [revoked] = await f.seedRevokedPendingOrdinaryPin('A');
  expect(await f.pinPhase('A')).toBe('pending');
  expect((await f.portPlan()).uncovered.map((row) => row.id)).toContain('A');

  const recovered = await f.portRestore();
  expect(recovered.restored).toEqual({
    outcome: 'restored',
    results: ['A', 'B', 'C'].map((id) => ({ workspaceId: id, name: id, outcome: 'Committed' })),
  });
  expect(await f.pinPhase('A')).toBe('ready');
  const after = await f.openStatus('A');
  expect(after).toMatchObject({ hasCurrentKey: true });
  expect(signingKey(after)).not.toBe(revoked);
}, 60_000);

it('ingests appendRecord historyPage to skip redundant history refresh, falls back on gap, and narrows key distribution to the recovery device', async () => {
  const f = await load();
  await f.admitted();

  f.setInlineAppendHistory('contiguous');
  f.resetIoCounters();
  const contiguous = await f.setupWorkspace('A');
  expect(contiguous).toEqual([{ workspaceId: 'A', name: 'A', outcome: 'recoverable' }]);
  const s1 = f.state();
  expect(s1.historyReads).toBe(0);
  expect(s1.mailboxFetches.length).toBeGreaterThan(0);
  expect(s1.mailboxFetches.every((row) => row.kind === 'recovery')).toBe(true);
  const recoveryDevicesA = s1.records
    .find((row) => row.id === 'A')!
    .devices.filter((d) => d.kind === 'recovery')
    .map((d) => d.deviceId);
  expect(s1.mailboxStatuses.length).toBeGreaterThan(0);
  expect(s1.mailboxStatuses.every((row) => recoveryDevicesA.includes(row.recipient))).toBe(true);

  f.setInlineAppendHistory('gap');
  f.resetIoCounters();
  const gapped = await f.setupWorkspace('B');
  expect(gapped).toEqual([{ workspaceId: 'B', name: 'B', outcome: 'recoverable' }]);
  expect(f.state().historyReads).toBe(1);
}, 60_000);

it('deduplicates history and vault entry reads during single-workspace disaster recovery while preserving continuity checks', async () => {
  const f = await load();
  f.resetIoCounters();
  const rows = await f.execute()(
    f.controller().restore({ file: new Uint8Array(f.fileBytes()) }, ['A'])
  );
  expect(rows).toEqual([{ workspaceId: 'A', name: 'A', outcome: 'Committed' }]);
  const io = f.state();
  expect(io.historyReads).toBeLessThanOrEqual(2);
  expect(io.entryReads).toBeLessThanOrEqual(2);
  expect(await f.openStatus('A')).toMatchObject({ hasCurrentKey: true });
}, 60_000);

it('restores through R alone when its next record is the due checkpoint at position 129', async () => {
  const f = await load();
  await f.padLedger('A', 129);
  const from = f.appendLog().length;
  const rows = await f.execute()(
    f.controller().restore({ file: new Uint8Array(f.fileBytes()) }, ['A'])
  );
  expect(rows).toEqual([{ workspaceId: 'A', name: 'A', outcome: 'Committed' }]);
  expect(f.appendLog().slice(from)).toEqual([
    { position: 129, type: 'checkpoint', credentialHash: false },
    { position: 130, type: 'admitDevice', credentialHash: true },
  ]);
  expect(await f.openStatus('A')).toMatchObject({ hasCurrentKey: true });
}, 60_000);

it.each(['restore', 'setup'] as const)(
  'finishes a %s whose record was never sent after another record took its position',
  async (kind) => {
    const f = await load();
    if (kind === 'setup') await f.admitted();
    const attempt = () =>
      f.execute()(f.controller()[kind]({ file: new Uint8Array(f.fileBytes()) }, ['A']));
    const from = f.appendLog().length;
    f.dropNextAppend();
    expect(await attempt()).toMatchObject([{ workspaceId: 'A', outcome: 'Failed' }]);
    const length = f.state().records.find((row) => row.id === 'A')!.records.length;
    await f.padLedger('A', length + 1);
    expect(await attempt()).toEqual([
      { workspaceId: 'A', name: 'A', outcome: kind === 'restore' ? 'Committed' : 'recoverable' },
    ]);
    // Never sent, refused for its position, then signed again for the new tail.
    expect(f.appendLog().length - from).toBe(3);
  },
  60_000
);

it('stops showing a workspace as backed up once its recovery device is revoked', async () => {
  const f = await load();
  await f.admitted();
  await f.setupWorkspace('A');
  const status = async () => (await f.portPlan()).covered.find((row) => row.id === 'A')?.status;
  expect(await status()).toEqual({ kind: 'verified', update: 0 });
  f.resetIoCounters();
  await status();
  expect(f.state().historyReads).toBe(0);
  expect(await f.revokeRecoveryDevices('A')).not.toEqual([]);
  expect(await f.openStatus('A')).toMatchObject({ hasCurrentKey: true });
  expect(await status()).toEqual({ kind: 'revoked' });
}, 60_000);

it('knows a workspace was restored from the current backup only while that backup opens it', async () => {
  const f = await load();
  const status = async (id: string) =>
    (await f.portPlan()).covered.find((row) => row.id === id)?.status;
  // Another computer made the backup, so this one starts without its journal.
  await new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase('lody-e2ee:web:recovery:v1:"abc"');
    request.onsuccess = resolve;
    request.onerror = reject;
  });
  await f.portRestore();
  expect(await status('A')).toEqual({ kind: 'notSet', restored: true });
  // This device's own backup replaces the hint.
  await f.setupWorkspace('B');
  expect(await status('B')).toEqual({ kind: 'verified', update: 0 });
  await f.revokeRecoveryDevices('A');
  expect(await f.openStatus('A')).toMatchObject({ hasCurrentKey: true });
  expect(await status('A')).toEqual({ kind: 'notSet' });
}, 60_000);

it('does not count a restore from a backup that was since replaced', async () => {
  const f = await load();
  // Restores every workspace, then makes another vault current without covering them.
  await f.admitted();
  const devices = f.state().records.find((row) => row.id === 'A')!.devices;
  expect(devices.some((row) => row.kind === 'recovery')).toBe(true);
  expect((await f.portPlan()).covered.map((row) => row.status)).toEqual([
    { kind: 'notSet' },
    { kind: 'notSet' },
    { kind: 'notSet' },
  ]);
}, 60_000);

it('resumes the original an earlier attempt landed instead of resubmitting a fresh signature', async () => {
  const { Effect, Result } = await import('effect');
  const { importBrowserDevice } = await import('@lody/e2ee-core/adapters/browser-crypto');
  const P = await import('@lody/e2ee-core/protocol');
  const { landedOriginal } = await import('../src/recovery-workspaces');
  const { ledgerSignerFor } = await import('./ledger-signer');
  const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
  const [first, second, genesisRecord] = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const device = yield* importBrowserDevice({
          signingPrivate: new Uint8Array(32).fill(31),
          encryptionPrivate: new Uint8Array(32).fill(32),
        });
        const signer = yield* ledgerSignerFor(device);
        const genesis = yield* P.signGenesisRecord({
          signer,
          initialKey: Result.getOrThrow(P.Bytes.epochKey(new Uint8Array(32).fill(33))),
          membershipId: Result.getOrThrow(P.Bytes.membershipId(new Uint8Array(16).fill(34))),
          userId: Result.getOrThrow(P.Bytes.userId(new Uint8Array(32).fill(35))),
        });
        const view = Result.getOrThrow(
          P.verifyLedger({
            anchor: genesis.genesis,
            records: [genesis.record],
            checkpoint: { head: P.hashRecordBytes(genesis.record), length: 1 },
          })
        );
        const proposal = Result.getOrThrow(
          P.prepareLedgerCommand(view, Result.getOrThrow(P.Bytes.deviceId(signer.deviceId)), {
            _tag: 'DeclareCapabilities',
            capabilities: [1, 2],
          })
        );
        return [
          yield* P.signLedgerRecord(proposal, signer),
          yield* P.signLedgerRecord(proposal, signer),
          genesis.record,
        ] as const;
      })
    )
  );
  expect(toHex(first)).not.toBe(toHex(second));
  expect(P.hashRecordBytes(first).equals(P.hashRecordBytes(second))).toBe(true);
  const pages = [{ recordsHex: [toHex(genesisRecord), toHex(first)] }];
  expect(toHex(landedOriginal(pages, second)!)).toBe(toHex(first));
  expect(landedOriginal([{ recordsHex: [toHex(genesisRecord)] }], second)).toBeUndefined();
});
