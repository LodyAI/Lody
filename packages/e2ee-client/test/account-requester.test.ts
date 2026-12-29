import { Deferred, Effect, Exit, Fiber, Result } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { accountUserId, hashRecordBytes } from '@lody/e2ee-core/protocol';
import { envelopeFixture } from '../../e2ee-core/test/keys/fixture';
import {
  admitDeviceOperation,
  deviceEvidence,
  testDevice,
} from '../../e2ee-core/test/ledger-devices';
import { pairingEvidence } from './pairing-evidence';
import {
  makeAccountE2eeRuntime,
  makePortableAccountPairingApprover,
  makePortableAccountPairingRequester,
  type AccountPairingApproverSession,
  type AccountPairingIdentityHost,
  type AccountPairingKeyDeliveryEvent,
} from '../src/account-requester';

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
/** The `possess/v3` evidence the fixture's admitted phone signed for its admission. */
const phoneEvidence = (f: ReturnType<typeof envelopeFixture>) =>
  deviceEvidence(f.phone, {
    genesis: f.context.genesis.toBytes(),
    membershipId: new Uint8Array(16).fill(10),
    kind: 'personal',
  }).evidence;
/** The request row the new device sent: the phone's admission evidence. */
const asked = (f: ReturnType<typeof envelopeFixture>, possessionEvidence = phoneEvidence(f)) => ({
  possessionEvidence,
  credentialHash: new Uint8Array(32).fill(4),
});

/** A real signed ledger: the owner's genesis, then the owner admitting a personal phone. */
function fixture() {
  const f = envelopeFixture(0, 100, Result.getOrThrow(accountUserId('acc1')).toBytes());
  const genesisHash = hex(f.context.genesis.toBytes());
  const page = {
    workspaceId: 'w1',
    genesisHash,
    checkpoint: { length: f.records().length, headHash: hex(f.view().head.toBytes()) },
    startIndex: 0,
    recordsHex: f.records().map(hex),
    position: 'opaque/final',
    nextCursor: null,
  };
  const [[membershipId]] = [...f.view().inspectState().members.entries()];
  const calls: { kind: string; value?: unknown }[] = [];
  let pending: { pairingSessionId: string } | null = null;
  let identity: Uint8Array = phoneEvidence(f);
  const host: AccountPairingIdentityHost = {
    workspaceId: 'w1',
    genesisHash,
    prepareAccountIdentity: (pin) =>
      Effect.sync(() => {
        calls.push({ kind: 'prepare', value: pin });
        return {
          possessionEvidence: identity,
          credentialHash: new Uint8Array(32).fill(4),
        };
      }),
    pendingPersonalJoin: () => Effect.succeed(pending),
    acceptAccountHistory: (value) => Effect.sync(() => void calls.push({ kind: 'accept', value })),
    activate: () => Effect.sync(() => void calls.push({ kind: 'activate' })),
  };
  const requester = (
    accountId = 'acc1',
    overrides: Partial<Parameters<typeof makePortableAccountPairingRequester>[0]> = {}
  ) =>
    makePortableAccountPairingRequester({
      workspaces: () => [{ workspaceId: 'w1', name: 'Alpha', genesisHash }],
      host: () => Effect.succeed(host),
      history: () => Effect.succeed(page),
      accountId,
      ...overrides,
    });
  return {
    f,
    calls,
    requester,
    membershipId: membershipId!,
    setPending: (value: typeof pending) => (pending = value),
    setIdentity: (value: Uint8Array) => (identity = value),
  };
}

describe('portable account pairing requester', () => {
  it('proves possession for the membership the verified history gives this account', async () => {
    const { f, calls, requester, membershipId } = fixture();
    const [workspace] = await Effect.runPromise(requester()());
    await Effect.runPromise(workspace!.identity());
    expect(calls).toEqual([
      {
        kind: 'prepare',
        value: {
          genesisRecordHex: hex(f.genesisRecord),
          membershipId,
          // The same verified history, so the host can classify a revoked identity.
          history: [expect.objectContaining({ startIndex: 0, nextCursor: null })],
        },
      },
    ]);
    // Another account finds no membership and prepares nothing.
    const [other] = await Effect.runPromise(requester('acc2')());
    const refused = await Effect.runPromiseExit(other!.identity());
    expect(Exit.isFailure(refused)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('installs with the signer of the authenticated admission record as endorser, then activates', async () => {
    const { f, calls, requester, membershipId } = fixture();
    const [workspace] = await Effect.runPromise(requester()());
    const admission = f.records().at(-1)!;
    const recordHash = hashRecordBytes(admission).toBytes();
    await Effect.runPromise(workspace!.acceptHistory(recordHash, asked(f)));
    expect(calls.filter((call) => call.kind !== 'prepare')).toEqual([
      {
        kind: 'accept',
        value: {
          endorser: hex(f.owner.raw),
          genesisRecordHex: hex(f.genesisRecord),
          membershipId,
          pairingSessionId: hex(recordHash).slice(0, 32),
          admissionRecordHash: recordHash,
          pages: [expect.objectContaining({ startIndex: 0, nextCursor: null })],
        },
      },
      { kind: 'activate' },
    ]);
  });

  it('refuses a record hash missing from the verified history and an unrelated pending join', async () => {
    const { f, calls, requester, setPending } = fixture();
    const [workspace] = await Effect.runPromise(requester()());
    const missing = await Effect.runPromiseExit(
      workspace!.acceptHistory(new Uint8Array(32).fill(7), asked(f))
    );
    expect(Exit.isFailure(missing)).toBe(true);
    setPending({ pairingSessionId: 'aa'.repeat(16) });
    const blocked = await Effect.runPromiseExit(
      workspace!.acceptHistory(hashRecordBytes(f.records().at(-1)!).toBytes(), asked(f))
    );
    expect(JSON.stringify(blocked)).toContain('pairing-journal-busy');
    expect(calls.filter((call) => call.kind !== 'prepare')).toEqual([]);
  });

  it('refuses an admission record that does not admit this device as a personal device of its membership', async () => {
    const { f, calls, requester, setIdentity } = fixture();
    const [workspace] = await Effect.runPromise(requester()());
    const admission = hashRecordBytes(f.records().at(-1)!).toBytes();
    const genesis = await Effect.runPromiseExit(
      workspace!.acceptHistory(hashRecordBytes(f.genesisRecord).toBytes(), asked(f))
    );
    expect(JSON.stringify(genesis)).toContain('invalid-ledger');
    setIdentity(pairingEvidence(1));
    const otherDevice = await Effect.runPromiseExit(workspace!.acceptHistory(admission, asked(f)));
    expect(JSON.stringify(otherDevice)).toContain('invalid-ledger');
    setIdentity(phoneEvidence(f));
    const otherPossession = await Effect.runPromiseExit(
      workspace!.acceptHistory(
        admission,
        asked(
          f,
          deviceEvidence(f.phone, {
            genesis: f.context.genesis.toBytes(),
            membershipId: new Uint8Array(16).fill(11),
            kind: 'personal',
          }).evidence
        )
      )
    );
    expect(JSON.stringify(otherPossession)).toContain('invalid-ledger');
    expect(calls.filter((call) => call.kind !== 'prepare')).toEqual([]);
    await Effect.runPromise(workspace!.acceptHistory(admission, asked(f)));
    expect(calls.filter((call) => call.kind === 'accept')).toHaveLength(1);
  });

  it('refuses a non-personal admission of this device', async () => {
    const f = envelopeFixture(2, 100, Result.getOrThrow(accountUserId('acc1')).toBytes());
    const genesisHash = hex(f.context.genesis.toBytes());
    const accepted: unknown[] = [];
    const recovery = asked(
      f,
      deviceEvidence(f.phone, {
        genesis: f.context.genesis.toBytes(),
        membershipId: new Uint8Array(16).fill(10),
        kind: 'recovery',
      }).evidence
    );
    const req = makePortableAccountPairingRequester({
      workspaces: () => [{ workspaceId: 'w1', name: 'Alpha', genesisHash }],
      host: () =>
        Effect.succeed({
          workspaceId: 'w1',
          genesisHash,
          prepareAccountIdentity: () => Effect.succeed(recovery),
          pendingPersonalJoin: () => Effect.succeed(null),
          acceptAccountHistory: (value) => Effect.sync(() => void accepted.push(value)),
        }),
      history: () =>
        Effect.succeed({
          workspaceId: 'w1',
          genesisHash,
          checkpoint: { length: f.records().length, headHash: hex(f.view().head.toBytes()) },
          startIndex: 0,
          recordsHex: f.records().map(hex),
          position: 'opaque/final',
          nextCursor: null,
        }),
      accountId: 'acc1',
    });
    const [workspace] = await Effect.runPromise(req());
    const refused = await Effect.runPromiseExit(
      workspace!.acceptHistory(hashRecordBytes(f.records().at(-1)!).toBytes(), recovery)
    );
    expect(JSON.stringify(refused)).toContain('invalid-ledger');
    expect(accepted).toEqual([]);
  });

  it('reuses prefetched historyBatch across admissionSigner and acceptHistory without unbatched history RPCs', async () => {
    const { f, calls, requester } = fixture();
    const genesisHash = hex(f.context.genesis.toBytes());
    const admissionHash = hashRecordBytes(f.records().at(-1)!).toBytes();
    const initialRecords = f.records().slice(0, -1).map(hex);
    const deltaRecord = hex(f.records().at(-1)!);
    let singleHistoryCalls = 0;
    const batchCalls: Array<readonly { workspaceId: string; after?: string }[]> = [];
    const listWorkspaces = requester('acc1', {
      history: () => {
        singleHistoryCalls += 1;
        return Effect.fail(new Error('unexpected unbatched history call'));
      },
      historyBatch: (items) => {
        batchCalls.push(items);
        return Effect.succeed({
          items: items.map((item) => ({
            workspaceId: item.workspaceId,
            status: 'ok' as const,
            result: item.after
              ? {
                  workspaceId: item.workspaceId,
                  genesisHash,
                  checkpoint: {
                    length: f.records().length,
                    headHash: hex(f.view().head.toBytes()),
                  },
                  startIndex: initialRecords.length,
                  recordsHex: [deltaRecord],
                  position: 'opaque/final',
                  nextCursor: null,
                }
              : {
                  workspaceId: item.workspaceId,
                  genesisHash,
                  checkpoint: {
                    length: initialRecords.length,
                    headHash: hex(
                      hashRecordBytes(f.records()[initialRecords.length - 1]!).toBytes()
                    ),
                  },
                  startIndex: 0,
                  recordsHex: initialRecords,
                  position: 'opaque/initial',
                  nextCursor: null,
                },
          })),
        });
      },
    });
    const [wsBefore] = await Effect.runPromise(listWorkspaces());
    await Effect.runPromise(wsBefore!.identity());
    const [wsAfter] = await Effect.runPromise(listWorkspaces());
    await Effect.runPromise(wsAfter!.prepareHistoryBatch!(['w1']));
    const signer = await Effect.runPromise(wsAfter!.admissionSigner(admissionHash));
    expect(hex(signer)).toBe(hex(f.owner.deviceId.toBytes()));
    await Effect.runPromise(wsAfter!.acceptHistory(admissionHash, asked(f)));
    expect(singleHistoryCalls).toBe(0);
    expect(batchCalls).toEqual([
      [{ workspaceId: 'w1' }],
      [{ workspaceId: 'w1', after: 'opaque/initial' }],
    ]);
    expect(calls.some((call) => call.kind === 'accept')).toBe(true);
  });

  it('uses historyBatch for short ledgers even when joinSource is configured and falls back to joinSource when historyBatch is paginated', async () => {
    const f1 = envelopeFixture(0, 100, Result.getOrThrow(accountUserId('acc1')).toBytes());
    const f2 = envelopeFixture(0, 101, Result.getOrThrow(accountUserId('acc1')).toBytes());
    const g1 = hex(f1.context.genesis.toBytes());
    const g2 = hex(f2.context.genesis.toBytes());
    const admission1 = hashRecordBytes(f1.records().at(-1)!).toBytes();
    const admission2 = hashRecordBytes(f2.records().at(-1)!).toBytes();
    const init1 = f1.records().slice(0, -1).map(hex);
    const init2 = f2.records().slice(0, -1).map(hex);
    let singleHistoryCalls = 0;
    let joinSourceCalls = 0;
    const acceptedHistory: string[] = [];
    const acceptedCheckpoint: string[] = [];
    const batchCalls: Array<readonly { workspaceId: string; after?: string }[]> = [];
    const makeHost = (
      workspaceId: string,
      f: ReturnType<typeof envelopeFixture>
    ): AccountPairingIdentityHost => ({
      workspaceId,
      genesisHash: hex(f.context.genesis.toBytes()),
      prepareAccountIdentity: () => Effect.succeed(asked(f)),
      pendingPersonalJoin: () => Effect.succeed(null),
      acceptAccountHistory: () => Effect.sync(() => void acceptedHistory.push(workspaceId)),
      acceptAccountCheckpoint: () => Effect.sync(() => void acceptedCheckpoint.push(workspaceId)),
    });
    const makeSource = (f: ReturnType<typeof envelopeFixture>) => ({
      readRecords: (fromIndex: number, limit: number) =>
        Effect.sync(() => {
          joinSourceCalls += 1;
          const all = f.records();
          const slice = all.slice(fromIndex, fromIndex + limit);
          return {
            records: slice.map((r) => new Uint8Array(r)),
            tip: { length: all.length, head: f.view().head },
            nextOffset: `offset/${fromIndex + slice.length}`,
          };
        }),
      readSnapshot: () => Effect.fail(new Error('unexpected snapshot read') as never),
    });

    // Short ledgers: two workspaces complete with 1 initial + 1 delta historyBatch and 0 joinSource calls.
    const shortReq = makePortableAccountPairingRequester({
      accountId: 'acc1',
      workspaces: () => [
        { workspaceId: 'w1', name: 'Alpha', genesisHash: g1 },
        { workspaceId: 'w2', name: 'Beta', genesisHash: g2 },
      ],
      host: (id) => Effect.succeed(id === 'w1' ? makeHost('w1', f1) : makeHost('w2', f2)),
      history: () => {
        singleHistoryCalls += 1;
        return Effect.fail(new Error('unexpected unbatched history call'));
      },
      joinSource: (id) => makeSource(id === 'w1' ? f1 : f2),
      historyBatch: (items) => {
        batchCalls.push(items);
        return Effect.succeed({
          items: items.map((item) => {
            const f = item.workspaceId === 'w1' ? f1 : f2;
            const init = item.workspaceId === 'w1' ? init1 : init2;
            const genesisHash = item.workspaceId === 'w1' ? g1 : g2;
            return {
              workspaceId: item.workspaceId,
              status: 'ok' as const,
              result: item.after
                ? {
                    workspaceId: item.workspaceId,
                    genesisHash,
                    checkpoint: {
                      length: f.records().length,
                      headHash: hex(f.view().head.toBytes()),
                    },
                    startIndex: init.length,
                    recordsHex: [hex(f.records().at(-1)!)],
                    position: `pos/${item.workspaceId}/final`,
                    nextCursor: null,
                  }
                : {
                    workspaceId: item.workspaceId,
                    genesisHash,
                    checkpoint: {
                      length: init.length,
                      headHash: hex(hashRecordBytes(f.records()[init.length - 1]!).toBytes()),
                    },
                    startIndex: 0,
                    recordsHex: init,
                    position: `pos/${item.workspaceId}/init`,
                    nextCursor: null,
                  },
            };
          }),
        });
      },
    });
    const before = await Effect.runPromise(shortReq());
    for (const ws of before) await Effect.runPromise(ws.identity());
    const after = await Effect.runPromise(shortReq());
    await Effect.runPromise(after[0]!.prepareHistoryBatch!(['w1', 'w2']));
    expect(hex(await Effect.runPromise(after[0]!.admissionSigner(admission1)))).toBe(
      hex(f1.owner.deviceId.toBytes())
    );
    await Effect.runPromise(after[0]!.acceptHistory(admission1, asked(f1)));
    await Effect.runPromise(after[1]!.acceptHistory(admission2, asked(f2)));
    expect(singleHistoryCalls).toBe(0);
    expect(joinSourceCalls).toBe(0);
    expect(batchCalls).toEqual([
      [{ workspaceId: 'w1' }, { workspaceId: 'w2' }],
      [
        { workspaceId: 'w1', after: 'pos/w1/init' },
        { workspaceId: 'w2', after: 'pos/w2/init' },
      ],
    ]);
    expect(acceptedHistory).toEqual(['w1', 'w2']);
    expect(acceptedCheckpoint).toEqual([]);

    // Paginated ledger (nextCursor !== null): falls back to joinSource + acceptAccountCheckpoint and skips future batches.
    batchCalls.length = 0;
    const pagedReq = makePortableAccountPairingRequester({
      accountId: 'acc1',
      workspaces: () => [{ workspaceId: 'w1', name: 'Alpha', genesisHash: g1 }],
      host: () => Effect.succeed(makeHost('w1', f1)),
      history: () => {
        singleHistoryCalls += 1;
        return Effect.fail(new Error('unexpected unbatched history call'));
      },
      joinSource: () => makeSource(f1),
      historyBatch: (items) => {
        batchCalls.push(items);
        return Effect.succeed({
          items: items.map((item) => ({
            workspaceId: item.workspaceId,
            status: 'ok' as const,
            result: {
              workspaceId: item.workspaceId,
              genesisHash: g1,
              checkpoint: { length: f1.records().length, headHash: hex(f1.view().head.toBytes()) },
              startIndex: 0,
              recordsHex: [hex(f1.records()[0]!)],
              position: 'pos/w1/page0',
              nextCursor: 'cursor/page1',
            },
          })),
        });
      },
    });
    const [pagedBefore] = await Effect.runPromise(pagedReq());
    await Effect.runPromise(pagedBefore!.identity());
    const [pagedAfter] = await Effect.runPromise(pagedReq());
    await Effect.runPromise(pagedAfter!.prepareHistoryBatch!(['w1']));
    expect(hex(await Effect.runPromise(pagedAfter!.admissionSigner(admission1)))).toBe(
      hex(f1.owner.deviceId.toBytes())
    );
    await Effect.runPromise(pagedAfter!.acceptHistory(admission1, asked(f1)));
    expect(singleHistoryCalls).toBe(0);
    expect(joinSourceCalls).toBeGreaterThan(0);
    expect(batchCalls).toEqual([[{ workspaceId: 'w1' }]]);
    expect(acceptedCheckpoint).toEqual(['w1']);
  });

  it('installs an admission still in force that is delivered again for a newer request of the same keys', async () => {
    const f = envelopeFixture(0, 100, Result.getOrThrow(accountUserId('acc1')).toBytes());
    const laptop = testDevice(12);
    const fields = {
      genesis: f.context.genesis.toBytes(),
      membershipId: new Uint8Array(16).fill(10),
      kind: 'personal' as const,
    };
    const operation = admitDeviceOperation(laptop, fields) as unknown[];
    operation[3] = new Uint8Array(32).fill(0x5e);
    f.append(operation as never);
    const genesisHash = hex(f.context.genesis.toBytes());
    const newer = asked(f, deviceEvidence(laptop, fields).evidence);
    const accepted: unknown[] = [];
    const req = makePortableAccountPairingRequester({
      workspaces: () => [{ workspaceId: 'w1', name: 'Alpha', genesisHash }],
      host: () =>
        Effect.succeed({
          workspaceId: 'w1',
          genesisHash,
          prepareAccountIdentity: () => Effect.succeed(newer),
          pendingPersonalJoin: () => Effect.succeed(null),
          acceptAccountHistory: (value) => Effect.sync(() => void accepted.push(value)),
        }),
      history: () =>
        Effect.succeed({
          workspaceId: 'w1',
          genesisHash,
          checkpoint: { length: f.records().length, headHash: hex(f.view().head.toBytes()) },
          startIndex: 0,
          recordsHex: f.records().map(hex),
          position: 'opaque/final',
          nextCursor: null,
        }),
      accountId: 'acc1',
    });
    const [workspace] = await Effect.runPromise(req());
    const original = hashRecordBytes(f.records().at(-1)!).toBytes();
    const forged = await Effect.runPromiseExit(
      workspace!.acceptHistory(
        original,
        asked(
          f,
          deviceEvidence(laptop, { ...fields, membershipId: new Uint8Array(16).fill(11) }).evidence
        )
      )
    );
    expect(JSON.stringify(forged)).toContain('invalid-ledger');
    await Effect.runPromise(workspace!.acceptHistory(original, newer));
    expect(accepted).toHaveLength(1);
  });

  it('names the signer of the admission record a hash finds in verified history', async () => {
    const { f, requester } = fixture();
    const [workspace] = await Effect.runPromise(requester()());
    const signer = await Effect.runPromise(
      workspace!.admissionSigner(hashRecordBytes(f.records().at(-1)!).toBytes())
    );
    expect(hex(signer)).toBe(hex(f.owner.deviceId.toBytes()));
    const missing = await Effect.runPromiseExit(
      workspace!.admissionSigner(new Uint8Array(32).fill(7))
    );
    expect(Exit.isFailure(missing)).toBe(true);
  });

  it('reuses verified history from identity() and queries only incremental records on acceptHistory()', async () => {
    const f = envelopeFixture(0, 100, Result.getOrThrow(accountUserId('acc1')).toBytes());
    const genesisHash = hex(f.context.genesis.toBytes());
    const allRecords = f.records();
    const initialRecords = allRecords.slice(0, -1);
    const admission = allRecords.at(-1)!;
    const queries: { workspaceId: string; after?: string }[] = [];
    const req = makePortableAccountPairingRequester({
      workspaces: () => [{ workspaceId: 'w1', name: 'Alpha', genesisHash }],
      host: () =>
        Effect.succeed({
          workspaceId: 'w1',
          genesisHash,
          prepareAccountIdentity: () =>
            Effect.succeed({
              possessionEvidence: phoneEvidence(f),
              credentialHash: new Uint8Array(32).fill(4),
            }),
          pendingPersonalJoin: () => Effect.succeed(null),
          acceptAccountHistory: () => Effect.void,
          activate: () => Effect.void,
        }),
      history: (input) =>
        Effect.sync(() => {
          queries.push(input);
          if (input.after === 'pos-1') {
            return {
              workspaceId: 'w1',
              genesisHash,
              checkpoint: { length: allRecords.length, headHash: hex(f.view().head.toBytes()) },
              startIndex: initialRecords.length,
              recordsHex: [hex(admission)],
              position: 'pos-2',
              nextCursor: null,
            };
          }
          return {
            workspaceId: 'w1',
            genesisHash,
            checkpoint: {
              length: initialRecords.length,
              headHash: hex(hashRecordBytes(initialRecords.at(-1)!).toBytes()),
            },
            startIndex: 0,
            recordsHex: initialRecords.map(hex),
            position: 'pos-1',
            nextCursor: null,
          };
        }),
      accountId: 'acc1',
    });
    const [first] = await Effect.runPromise(req());
    await Effect.runPromise(first!.identity());
    const [second] = await Effect.runPromise(req());
    await Effect.runPromise(second!.acceptHistory(hashRecordBytes(admission).toBytes(), asked(f)));
    expect(queries).toEqual([{ workspaceId: 'w1' }, { workspaceId: 'w1', after: 'pos-1' }]);
  });

  it('merges explicit workspace hints when the requester list has not populated yet', async () => {
    const { f } = fixture();
    const genesisHash = hex(f.context.genesis.toBytes());
    const req = makePortableAccountPairingRequester({
      workspaces: () => [],
      host: (workspaceId) =>
        workspaceId === 'w1'
          ? Effect.succeed({
              workspaceId: 'w1',
              genesisHash,
              prepareAccountIdentity: () =>
                Effect.succeed({
                  possessionEvidence: pairingEvidence(1),
                  credentialHash: new Uint8Array(32).fill(4),
                }),
              pendingPersonalJoin: () => Effect.succeed(null),
              acceptAccountHistory: () => Effect.void,
            })
          : Effect.succeed(null),
      history: () =>
        Effect.succeed({
          workspaceId: 'w1',
          genesisHash,
          checkpoint: { length: f.records().length, headHash: hex(f.view().head.toBytes()) },
          startIndex: 0,
          recordsHex: f.records().map(hex),
          position: 'pos-1',
          nextCursor: null,
        }),
      accountId: 'acc1',
    });
    const withoutHints = await Effect.runPromise(req());
    expect(withoutHints).toEqual([]);
    const withHints = await Effect.runPromise(
      req([{ workspaceId: 'w1', name: 'Alpha', genesisHash }])
    );
    expect(withHints.map((item) => item.workspaceId)).toEqual(['w1']);
  });

  it('opens only the workspace hosts a single-workspace or retained request names', async () => {
    // Each host open reads that workspace's local store; other workspaces stay closed.
    const opened: string[] = [];
    const req = makePortableAccountPairingRequester({
      workspaces: () => [
        { workspaceId: 'w1', name: 'Alpha', genesisHash: '11'.repeat(32) },
        { workspaceId: 'w2', name: 'Beta', genesisHash: '22'.repeat(32) },
      ],
      host: (workspaceId) => {
        opened.push(workspaceId);
        return Effect.succeed(null);
      },
      history: () => Effect.die('unused'),
      accountId: 'acc1',
    });
    await Effect.runPromise(req(undefined, { workspaceId: 'w1' }));
    expect(opened).toEqual(['w1']);
    opened.length = 0;
    await Effect.runPromise(req(undefined, { geneses: new Set(['22'.repeat(32)]) }));
    expect(opened).toEqual(['w2']);
    opened.length = 0;
    await Effect.runPromise(req());
    expect(opened).toEqual(['w1', 'w2']);
  });
});

describe('account-level runtime', () => {
  it('routes listed methods by workspace and advertises nothing else', async () => {
    const seen: string[] = [];
    const runtime = makeAccountE2eeRuntime({
      methods: ['status', 'preparePersonalJoin'],
      account: async () => null,
      runtimeFor: (workspaceId) =>
        workspaceId === 'w1'
          ? ({
              status: async (id: string) => (seen.push(`status:${id}`), { workspaceId: id }),
              preparePersonalJoin: async (offer: { workspaceId: string }) => (
                seen.push(`prepare:${offer.workspaceId}`),
                { pairingSessionId: 'p', signingPublicKey: 'k', status: 'pending' }
              ),
            } as never)
          : undefined,
    });
    await runtime.status!('w1');
    await runtime.preparePersonalJoin!({ workspaceId: 'w1' } as never);
    expect(seen).toEqual(['status:w1', 'prepare:w1']);
    await expect(runtime.status!('w2')).rejects.toMatchObject({ code: 'unsupported' });
    expect('revokeDevice' in runtime).toBe(false);
    expect('requestAccountPairing' in runtime).toBe(false);
  });
});

describe('portable account pairing approver key delivery', () => {
  /** An approving session whose mailbox never confirms an envelope for the new device. */
  const approverSession = (
    rounds: { count: number; released?: number; modes?: (string | undefined)[] },
    device = 1
  ): AccountPairingApproverSession => ({
    release: () =>
      Effect.sync(() => {
        rounds.released = (rounds.released ?? 0) + 1;
      }),
    binding: {
      device: { toBytes: () => new Uint8Array(32).fill(device) },
      deviceId: { toBytes: () => new Uint8Array(32).fill(device + 0x80) },
    },
    accountApproval: {
      sign: () => Effect.die('unused'),
      settle: () => Effect.succeed('committed' as const),
      access: () => Effect.succeed({ workspaceId: 'w1', credential: 'synthetic' }),
    },
    refresh: () => Effect.void,
    keyRound: (mode) =>
      Effect.sync(() => {
        rounds.count += 1;
        rounds.modes?.push(mode);
      }),
    keyDeliveryEvidence: () => Effect.succeed('e2ee_key_not_sent'),
  });
  const fixedRetry = (sleeps: number[]) => ({
    delays: [10, 20, 40],
    sleep: (ms: number) => Effect.sync(() => sleeps.push(ms)),
  });
  const deliver = async (
    sessions: (AccountPairingApproverSession | null)[],
    retry: typeof fixedRetry | null = fixedRetry
  ) => {
    const events: AccountPairingKeyDeliveryEvent[] = [];
    const sleeps: number[] = [];
    let ended: () => void = () => {};
    const done = new Promise<void>((resolve) => (ended = resolve));
    const first = sessions.shift()!;
    const workspaces = await Effect.runPromise(
      makePortableAccountPairingApprover({
        workspaces: () => [{ workspaceId: 'w1', name: 'Alpha', genesisHash: '11'.repeat(32) }],
        session: () => Effect.succeed(events.length === 0 ? first : (sessions.shift() ?? null)),
        appendRecord: () => Effect.void,
        onKeyDelivery: (event) => {
          events.push(event);
          if (event.state === 'ended' || event.state === 'delivered') ended();
        },
        ...(retry ? { keyDeliveryRetry: retry(sleeps) } : {}),
      })()
    );
    await Effect.runPromise(workspaces[0]!.deliverKeys!(new Uint8Array(32).fill(2), 'r1'));
    await done;
    return { events, sleeps };
  };

  it('stops a delivery that never reaches the mailbox after its retry bound', async () => {
    const rounds = { count: 0, released: 0 };
    const session = approverSession(rounds);
    const { events, sleeps } = await deliver([session, session, session, session]);
    expect(rounds.count).toBe(4);
    // Every attempt released the session it held: no reader stays open in the backoff.
    expect(rounds.released).toBe(4);
    expect(sleeps).toEqual([10, 20, 40]);
    expect(events.map((event) => event.state)).toEqual([
      'running',
      'retrying',
      'retrying',
      'retrying',
      'ended',
    ]);
    expect(events.at(-1)!.code).toBe('e2ee_key_not_sent');
  });

  it('catches up with the ledger before retrying a delivery the mailbox refused as stale', async () => {
    const rounds = { count: 0, modes: [] as (string | undefined)[] };
    let ledgerCurrent = false;
    const session = {
      ...approverSession(rounds),
      refresh: () =>
        Effect.sync(() => {
          ledgerCurrent = true;
        }),
      keyDeliveryEvidence: () =>
        Effect.succeed(ledgerCurrent ? ('delivered' as const) : ('e2ee_key_not_sent' as const)),
    };
    const { events } = await deliver([session, session]);
    expect(events.at(-1)!.state).toBe('delivered');
    expect(rounds.count).toBe(2);
    // The first attempt only sends from the approving device, which just signed the
    // admission; a retry runs the full round so a device lacking the key receives it first.
    expect(rounds.modes).toEqual(['distribute', 'full']);
  });

  it('still retries the round when the ledger catch-up fails', async () => {
    const rounds = { count: 0 };
    const session = { ...approverSession(rounds), refresh: () => Effect.fail('offline') };
    const { events } = await deliver([session, session, session, session]);
    expect(rounds.count).toBe(4);
    expect(events.at(-1)!.code).toBe('e2ee_key_not_sent');
  });

  it('continues the retries with the default schedule when a ledger catch-up hangs', async () => {
    vi.useFakeTimers();
    try {
      const rounds = { count: 0, released: 0 };
      let cancelled = 0;
      const session = {
        ...approverSession(rounds),
        refresh: () =>
          Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                cancelled += 1;
              })
            )
          ),
      };
      const delivered = deliver(
        Array.from({ length: 9 }, () => session),
        null
      );
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
      const { events } = await delivered;
      expect(rounds.count).toBe(9);
      expect(rounds.released).toBe(9);
      expect(cancelled).toBe(8);
      expect(events.at(-1)!.state).toBe('ended');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends without another round once the approving session is no longer available to the account', async () => {
    const rounds = { count: 0 };
    const { events } = await deliver([approverSession(rounds), null]);
    expect(rounds.count).toBe(1);
    expect(events.map((event) => [event.state, event.code])).toEqual([
      ['running', undefined],
      ['retrying', 'e2ee_key_not_sent'],
      ['ended', 'e2ee_key_delivery_closed'],
    ]);
  });

  it('lets the approval publish once the first delivery attempt ends, never after its retry backoff', async () => {
    const rounds = { count: 0, released: 0 };
    const states: string[] = [];
    const [workspace] = await Effect.runPromise(
      makePortableAccountPairingApprover({
        workspaces: () => [{ workspaceId: 'w1', name: 'Alpha', genesisHash: '11'.repeat(32) }],
        session: () => Effect.succeed(approverSession(rounds)),
        appendRecord: () => Effect.void,
        onKeyDelivery: (event) => states.push(event.state),
        // The backoff never ends: waiting on it would stall the approval forever.
        keyDeliveryRetry: { delays: [10], sleep: () => Effect.never },
      })()
    );
    const firstPass = await Effect.runPromise(
      workspace!.deliverKeys!(new Uint8Array(32).fill(2), 'r1')
    );
    expect(Effect.isEffect(firstPass)).toBe(true);
    await Effect.runPromise(firstPass as Effect.Effect<void>);
    expect(states).toEqual(['running', 'retrying']);
    // The attempt's session was released before the backoff began.
    expect([rounds.count, rounds.released]).toEqual([1, 1]);
  });

  it("never continues on another account's session for the same workspace", async () => {
    // Account A's first delivery fails; during the backoff account B signs in and opens
    // the same workspace, so the lookup now returns B's session (B's own device).
    const original = { count: 0, released: 0 };
    const other = { count: 0, released: 0 };
    const otherSession = approverSession(other, 9);
    let evidenceAsked = false;
    const { events } = await deliver([
      approverSession(original),
      {
        ...otherSession,
        keyDeliveryEvidence: (device) => {
          evidenceAsked = true;
          return otherSession.keyDeliveryEvidence(device);
        },
      },
    ]);
    expect(original.count).toBe(1);
    expect(other.count).toBe(0);
    // The foreign session is released without any other call.
    expect([original.released, other.released]).toEqual([1, 1]);
    expect(evidenceAsked).toBe(false);
    expect(events.map((event) => [event.state, event.code])).toEqual([
      ['running', undefined],
      ['retrying', 'e2ee_key_not_sent'],
      ['ended', 'e2ee_key_delivery_owner_changed'],
    ]);
  });

  it('releases the sessions it already opened when a later workspace fails to list', async () => {
    const rounds = { count: 0, released: 0 };
    const exit = await Effect.runPromiseExit(
      makePortableAccountPairingApprover({
        workspaces: () => [
          { workspaceId: 'w1', name: 'Alpha', genesisHash: '11'.repeat(32) },
          { workspaceId: 'w2', name: 'Beta', genesisHash: '22'.repeat(32) },
        ],
        session: (workspaceId) =>
          workspaceId === 'w1'
            ? Effect.succeed(approverSession(rounds))
            : Effect.fail(new Error('synthetic approval session failure')),
        appendRecord: () => Effect.void,
      })()
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(rounds.released).toBe(1);
  });

  it('reports a failed release of a delivery session instead of dropping it', async () => {
    const rounds = { count: 0 };
    const failure = new Error('synthetic close failure');
    const reported: [string, unknown][] = [];
    let ended: () => void = () => {};
    const done = new Promise<void>((resolve) => (ended = resolve));
    const session = {
      ...approverSession(rounds),
      keyDeliveryEvidence: () => Effect.succeed('delivered'),
      release: () => Effect.fail(failure),
    };
    const [workspace] = await Effect.runPromise(
      makePortableAccountPairingApprover({
        workspaces: () => [{ workspaceId: 'w1', name: 'Alpha', genesisHash: '11'.repeat(32) }],
        session: () => Effect.succeed(session),
        appendRecord: () => Effect.void,
        onKeyDelivery: (event) => {
          if (event.state === 'delivered' || event.state === 'ended') ended();
        },
        diagnostics: (scope, cause) => reported.push([scope, cause]),
      })()
    );
    await Effect.runPromise(workspace!.deliverKeys!(new Uint8Array(32).fill(2), 'r1'));
    await done;
    expect(reported).toEqual([['account-pairing-key-delivery-release', failure]]);
    // The workflow's own release reaches it as a failure to record, not a success.
    expect(Exit.isFailure(await Effect.runPromiseExit(workspace!.release!()))).toBe(true);
  });

  it('releases the sessions it already opened when listing is interrupted', async () => {
    const rounds = { count: 0, released: 0 };
    let opened: () => void = () => {};
    const firstOpened = new Promise<void>((resolve) => (opened = resolve));
    const listing = makePortableAccountPairingApprover({
      workspaces: () => [
        { workspaceId: 'w1', name: 'Alpha', genesisHash: '11'.repeat(32) },
        { workspaceId: 'w2', name: 'Beta', genesisHash: '22'.repeat(32) },
      ],
      // The second lookup never settles: a page cancellation interrupts the listing.
      session: (workspaceId) =>
        workspaceId === 'w1'
          ? Effect.sync(() => {
              opened();
              return approverSession(rounds);
            })
          : Effect.never,
      appendRecord: () => Effect.void,
    })();
    const fiber = Effect.runFork(listing);
    await firstOpened;
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(rounds.released).toBe(1);
  });

  it('looks up at most four approving workspaces at once and lists them in hint order', async () => {
    // Approval latency over many workspaces must not grow with one lookup per workspace,
    // while the approval preview keeps the account's workspace order.
    const hints = Array.from({ length: 6 }, (_, index) => ({
      workspaceId: `w${index}`,
      name: `Workspace ${index}`,
      genesisHash: '11'.repeat(32),
    }));
    const gates = new Map(hints.map((hint) => [hint.workspaceId, Deferred.makeUnsafe<void>()]));
    const rounds = { count: 0, released: 0 };
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    const listing = makePortableAccountPairingApprover({
      workspaces: () => hints,
      session: (workspaceId) =>
        Effect.gen(function* () {
          started.push(workspaceId);
          active += 1;
          peak = Math.max(peak, active);
          yield* Deferred.await(gates.get(workspaceId)!);
          active -= 1;
          return approverSession(rounds);
        }),
      appendRecord: () => Effect.void,
    })();
    const fiber = Effect.runFork(listing);
    await vi.waitFor(() => expect(started).toHaveLength(4));
    // Settle in reverse order; later lookups start only as earlier ones finish.
    for (const hint of [...hints].reverse())
      Effect.runSync(Deferred.succeed(gates.get(hint.workspaceId)!, undefined));
    const workspaces = await Effect.runPromise(Fiber.join(fiber));
    expect(peak).toBe(4);
    expect(workspaces.map((item) => item.workspaceId)).toEqual(hints.map((h) => h.workspaceId));
  });

  it('releases a session whose lookup settles after another workspace failed to list', async () => {
    const rounds = { count: 0, released: 0 };
    const gate = Deferred.makeUnsafe<void>();
    let failed: () => void = () => {};
    const failure = new Promise<void>((resolve) => (failed = resolve));
    const fiber = Effect.runFork(
      makePortableAccountPairingApprover({
        workspaces: () => [
          { workspaceId: 'w1', name: 'Alpha', genesisHash: '11'.repeat(32) },
          { workspaceId: 'w2', name: 'Beta', genesisHash: '22'.repeat(32) },
        ],
        // The first lookup is still opening its session when the second one fails.
        session: (workspaceId) =>
          workspaceId === 'w1'
            ? Effect.as(Deferred.await(gate), approverSession(rounds))
            : Effect.suspend(() => {
                failed();
                return Effect.fail(new Error('synthetic approval session failure'));
              }),
        appendRecord: () => Effect.void,
      })()
    );
    await failure;
    Effect.runSync(Deferred.succeed(gate, undefined));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(rounds.released).toBe(1);
  });

  it('opens only workspaces matching the approver filter', async () => {
    const opened: string[] = [];
    const rounds = { count: 0, released: 0 };
    const workspaces = await Effect.runPromise(
      makePortableAccountPairingApprover({
        workspaces: () => [
          { workspaceId: 'w1', name: 'Alpha', genesisHash: '11'.repeat(32) },
          { workspaceId: 'w2', name: 'Beta', genesisHash: '22'.repeat(32) },
        ],
        session: (workspaceId) =>
          Effect.sync(() => {
            opened.push(workspaceId);
            return approverSession(rounds);
          }),
        appendRecord: () => Effect.void,
      })({ geneses: new Set(['22'.repeat(32)]), workspaceIds: new Set(['w2']) })
    );
    expect(opened).toEqual(['w2']);
    expect(workspaces.map((item) => item.workspaceId)).toEqual(['w2']);
    await Effect.runPromise(workspaces[0]!.release!());
    expect(rounds.released).toBe(1);
  });
});
