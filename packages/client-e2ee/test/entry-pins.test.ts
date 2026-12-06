import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ledgerSignerFor } from './ledger-signer';
import { Effect, Layer, Result } from 'effect';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { Bytes, signGenesisRecord } from '@lody/e2ee-core/protocol';
import { importBrowserDevice } from '@lody/e2ee-core/adapters/browser-crypto';
import {
  makePersonalWorkspaceRuntime,
  personalRuntimeAccountRequester,
  type PersonalPairingOffer,
} from '@lody/e2ee-client';
import { createStore, type PlatformSessionState } from '@lody/platform';
import { personalEntry } from '../src/entry';
import { personalEntryPins } from '../src/entry-pins';

vi.mock('@lody/e2ee-client', async (original) => {
  const actual = await original<typeof import('@lody/e2ee-client')>();
  return {
    ...actual,
    makePersonalWorkspaceRuntime: vi.fn(),
    personalRuntimeAccountRequester: vi.fn((rt) => actual.personalRuntimeAccountRequester(rt)),
  };
});
afterEach(() => {
  vi.mocked(makePersonalWorkspaceRuntime).mockReset();
  vi.mocked(personalRuntimeAccountRequester).mockClear();
});
const signedIn = (id: string): PlatformSessionState => ({
  status: 'authenticated',
  user: { id, name: id, email: 'a@example.test', image: null },
});

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
});
afterEach(() => {
  vi.unstubAllGlobals();
});
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
/** A verifiable synthetic personal offer for one workspace. */
const offerFor = (workspaceId: string, seed: number) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const device = yield* importBrowserDevice({
          signingPrivate: new Uint8Array(32).fill(seed),
          encryptionPrivate: new Uint8Array(32).fill(seed + 1),
        });
        const signed = yield* signGenesisRecord({
          signer: yield* ledgerSignerFor(device),
          initialKey: Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(seed + 2))),
          membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(seed))),
          userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(8))),
        });
        return {
          version: 1,
          workspaceId,
          genesisHash: hex(signed.genesis.toBytes()),
          genesisRecordHex: hex(signed.record),
          endorser: hex(device.publicKey.toBytes()),
          membershipId: hex(new Uint8Array(16).fill(seed)),
          pairingSessionId: hex(new Uint8Array(16).fill(seed + 3)),
        } satisfies PersonalPairingOffer;
      })
    )
  );

it('an approving device finds every workspace it is ready in for the signed-in account, and only those', async () => {
  const pins = personalEntryPins('lody-e2ee:web:v1:entry-pins');
  const run = <A>(work: Effect.Effect<A, unknown>) => Effect.runPromise(work);
  const [w1, w2, pending, cancelled, other] = await Promise.all([
    offerFor('workspace-1', 10),
    offerFor('workspace-2', 20),
    offerFor('workspace-3', 30),
    offerFor('workspace-4', 40),
    offerFor('workspace-5', 50),
  ]);
  for (const offer of [w1, w2, pending, cancelled]) await run(pins.prepare('account-A', offer));
  await run(pins.finish('account-A', w1, 'ready'));
  await run(pins.finish('account-A', w2, 'ready'));
  await run(pins.finish('account-A', cancelled, 'cancelled'));
  await run(pins.prepare('account-B', other));
  await run(pins.finish('account-B', other, 'ready'));

  const ready = await run(pins.listReady('account-A'));
  expect(ready.map((pin) => pin.offer.workspaceId).sort()).toEqual(['workspace-1', 'workspace-2']);
  expect(ready.find((pin) => pin.offer.workspaceId === 'workspace-2')?.offer).toEqual(w2);
  await expect(run(pins.listReady('account-C'))).resolves.toEqual([]);
});

it.each(['authenticated', 'unauthenticated', 'switched'] as const)(
  'recordCreated waits for cold session resolution and handles %s',
  async (outcome) => {
    const session = createStore<PlatformSessionState>({ status: 'loading' });
    const pins = personalEntryPins('creation-pins');
    const offer = await offerFor('workspace-A', 10);
    const owner = personalEntry({
      run: Effect.runPromise,
      pins,
      ports: () => Layer.effectContext(Effect.die('must not acquire a host')),
      ledgerRecords: () => () => Effect.succeed([]),
      recordCreated: async ({ accountId, workspaceId, genesisHash }) => {
        expect({ workspaceId, genesisHash }).toEqual({
          workspaceId: offer.workspaceId,
          genesisHash: offer.genesisHash,
        });
        await Effect.runPromise(pins.prepare(accountId, offer));
        await Effect.runPromise(pins.finish(accountId, offer, 'ready'));
        if (outcome === 'switched') session.set(signedIn('account-B'));
      },
    });
    try {
      const runtime = owner.createRuntime({ session })!;
      const recording = runtime.recordCreated!({
        workspaceId: offer.workspaceId,
        genesisHash: offer.genesisHash,
      });
      const settled = recording.then(
        () => null,
        (error: unknown) => error
      );
      expect(await Effect.runPromise(pins.read('account-A', offer.workspaceId))).toBeNull();
      session.set(
        outcome === 'unauthenticated' ? { status: 'unauthenticated' } : signedIn('account-A')
      );
      if (outcome === 'authenticated') expect(await settled).toBeNull();
      else expect(await settled).toMatchObject({ code: 'scope-mismatch' });
      expect((await Effect.runPromise(pins.read('account-A', offer.workspaceId)))?.phase).toBe(
        outcome === 'unauthenticated' ? undefined : 'ready'
      );
      expect(await Effect.runPromise(pins.read('account-B', offer.workspaceId))).toBeNull();
    } finally {
      await owner.close();
    }
  }
);

it('forwards recovery-only confirmation to the runtime before removing the last device', async () => {
  const session = createStore<PlatformSessionState>(signedIn('account-A'));
  const pins = personalEntryPins('revoke-pins');
  const offer = await offerFor('workspace-A', 10);
  await Effect.runPromise(pins.prepare('account-A', offer));
  await Effect.runPromise(pins.finish('account-A', offer, 'ready'));
  const devices = new Set([offer.endorser]);
  vi.mocked(makePersonalWorkspaceRuntime).mockReturnValue(
    Effect.succeed({
      revokeDevice: async (
        id: string,
        device: string,
        confirmation?: { confirmedRecoveryOnly: true }
      ) => {
        expect(id).toBe(offer.workspaceId);
        if (confirmation?.confirmedRecoveryOnly !== true) throw new Error('confirmation required');
        devices.delete(device);
      },
    } as unknown as Effect.Success<ReturnType<typeof makePersonalWorkspaceRuntime>>)
  );
  const owner = personalEntry({
    run: Effect.runPromise,
    pins,
    ports: () => Layer.effectContext(Effect.die('synthetic runtime owns the device')),
    ledgerRecords: () => () => Effect.succeed([]),
  });
  try {
    const runtime = owner.createRuntime({ session })!;
    await expect(runtime.revokeDevice!(offer.workspaceId, offer.endorser)).rejects.toThrow(
      'confirmation required'
    );
    expect(devices.size).toBe(1);
    await runtime.revokeDevice!(offer.workspaceId, offer.endorser, { confirmedRecoveryOnly: true });
    expect(devices.size).toBe(0);
  } finally {
    await owner.close();
  }
});

it('claimMemberJoin retains the open reader after admission so retries skip claim and reopen', async () => {
  const pins = personalEntryPins('member-join-retry-pins');
  const offer = await offerFor('ws-join-retry', 21);
  await Effect.runPromise(pins.prepare('acc-1', offer, 'member'));
  const session = createStore<PlatformSessionState>(signedIn('acc-1'));
  let claims = 0;
  let opens = 0;
  let refreshes = 0;
  let closes = 0;
  let keyArrived = false;
  vi.mocked(makePersonalWorkspaceRuntime).mockReturnValue(
    Effect.succeed({
      claimMemberJoin: async () => {
        claims++;
        return { ready: false, state: 'committed' as const };
      },
      open: async (_id: string, _obs: unknown, _acc: unknown, readerOwner?: string) => {
        opens++;
        return {
          workspaceId: offer.workspaceId,
          genesisHash: offer.genesisHash,
          signingPublicKey: '00'.repeat(32),
          epoch: 0,
          hasCurrentKey: false,
          memberRole: 'member' as const,
          deviceKind: 'personal' as const,
          readerOwner: readerOwner ?? 'r1',
        };
      },
      refresh: async () => {
        refreshes++;
        return {
          workspaceId: offer.workspaceId,
          genesisHash: offer.genesisHash,
          signingPublicKey: '00'.repeat(32),
          epoch: 0,
          hasCurrentKey: keyArrived,
          memberRole: 'member' as const,
          deviceKind: 'personal' as const,
        };
      },
      close: async () => {
        closes++;
      },
    } as unknown as Effect.Success<ReturnType<typeof makePersonalWorkspaceRuntime>>)
  );
  const owner = personalEntry({
    run: Effect.runPromise,
    pins,
    ports: () => Layer.effectContext(Effect.die('synthetic runtime owns the device')),
    ledgerRecords: () => () => Effect.succeed([]),
  });
  try {
    const runtime = owner.createRuntime({ session })!;
    expect(await runtime.claimMemberJoin!(offer.workspaceId, offer.pairingSessionId)).toEqual({
      ready: false,
      state: 'committed',
    });
    expect((await Effect.runPromise(pins.read('acc-1', offer.workspaceId)))?.phase).toBe('ready');
    expect({ claims, opens, refreshes, closes }).toEqual({
      claims: 1,
      opens: 1,
      refreshes: 1,
      closes: 0,
    });

    expect(await runtime.claimMemberJoin!(offer.workspaceId, offer.pairingSessionId)).toEqual({
      ready: false,
      state: 'committed',
    });
    expect({ claims, opens, refreshes, closes }).toEqual({
      claims: 1,
      opens: 1,
      refreshes: 2,
      closes: 0,
    });

    keyArrived = true;
    expect(await runtime.claimMemberJoin!(offer.workspaceId, offer.pairingSessionId)).toEqual({
      ready: true,
      state: 'committed',
    });
    expect({ claims, opens, refreshes, closes }).toEqual({
      claims: 1,
      opens: 1,
      refreshes: 3,
      closes: 1,
    });
  } finally {
    await owner.close();
  }
});

it('retires stale entry.offer when another tab replaces a cancelled offer before claimPersonalJoin', async () => {
  const pins = personalEntryPins('cross-tab-offer-replace-pins');
  const offer1 = await offerFor('ws-cross-tab', 31);
  const offer2: PersonalPairingOffer = {
    ...offer1,
    pairingSessionId: '44'.repeat(16),
  };
  await Effect.runPromise(pins.prepare('acc-1', offer1));
  const session = createStore<PlatformSessionState>(signedIn('acc-1'));
  let claimCount = 0;
  vi.mocked(makePersonalWorkspaceRuntime).mockImplementation(() =>
    Effect.succeed({
      claimPersonalJoin: async (_id: string, pairingId: string) => {
        claimCount++;
        return {
          ready: pairingId === offer2.pairingSessionId,
          status:
            pairingId === offer2.pairingSessionId ? ('approved' as const) : ('pending' as const),
        };
      },
    } as unknown as Effect.Success<ReturnType<typeof makePersonalWorkspaceRuntime>>)
  );
  const owner = personalEntry({
    run: Effect.runPromise,
    pins,
    ports: () => Layer.effectContext(Effect.die('synthetic runtime owns the device')),
    ledgerRecords: () => () => Effect.succeed([]),
  });
  try {
    const runtime = owner.createRuntime({ session })!;
    expect(await runtime.claimPersonalJoin!(offer1.workspaceId, offer1.pairingSessionId)).toEqual({
      ready: false,
      status: 'pending',
    });

    await Effect.runPromise(pins.finish('acc-1', offer1, 'cancelled'));
    await Effect.runPromise(pins.prepare('acc-1', offer2));

    expect(await runtime.claimPersonalJoin!(offer2.workspaceId, offer2.pairingSessionId)).toEqual({
      ready: true,
      status: 'approved',
    });
    expect(claimCount).toBe(2);
    const saved = await Effect.runPromise(pins.read('acc-1', offer2.workspaceId));
    expect(saved?.phase).toBe('ready');
    expect(saved?.offer.pairingSessionId).toBe(offer2.pairingSessionId);
  } finally {
    await owner.close();
  }
});

it('reports corrupt pins in listAccountPins and closes its cached IDBDatabase on close()', async () => {
  const dbName = 'corrupt-and-close-pins';
  const pins = personalEntryPins(dbName);
  const offer = await offerFor('ws-healthy', 41);
  await Effect.runPromise(pins.prepare('acc-1', offer));
  await Effect.runPromise(pins.finish('acc-1', offer, 'ready'));

  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('pins', 'readwrite');
      tx.objectStore('pins').put(
        { version: 1, corrupt: true },
        JSON.stringify(['acc-1', 'ws-bad'])
      );
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onabort = tx.onerror = () => reject(tx.error);
    };
  });

  const listed = await Effect.runPromise(pins.listAccountPins('acc-1'));
  expect(listed.ready.map((p) => p.offer.workspaceId)).toEqual(['ws-healthy']);
  expect([...listed.corruptWorkspaceIds]).toEqual(['ws-bad']);

  let openCount = 0;
  const origOpen = indexedDB.open.bind(indexedDB);
  const openSpy = vi.spyOn(indexedDB, 'open').mockImplementation((...args) => {
    openCount++;
    return origOpen(...args);
  });
  try {
    expect((await Effect.runPromise(pins.read('acc-1', 'ws-healthy')))?.phase).toBe('ready');
    expect(openCount).toBe(0);
    pins.close();
    expect((await Effect.runPromise(pins.read('acc-1', 'ws-healthy')))?.phase).toBe('ready');
    expect(openCount).toBe(1);
    pins.close();
  } finally {
    openSpy.mockRestore();
  }
});

it('mobile entry re-verifies ready pins after receipt crash and refreshes incomplete workspace list cache on missing genesis', async () => {
  const { accountUserId, encodePairingRequest, hashRecordBytes } =
    await import('@lody/e2ee-core/protocol');
  const { envelopeFixture } = await import('../../../packages/e2ee-core/test/keys/fixture');
  const { deviceEvidence } = await import('../../../packages/e2ee-core/test/ledger-devices');
  const { makeIndexedDbAccountPairingStore } =
    await import('../../e2ee-client/src/account-pairing-browser');
  const signedB = envelopeFixture(0, 100, Result.getOrThrow(accountUserId('acc1')).toBytes());
  const genesisHexB = hex(signedB.context.genesis.toBytes());
  const recordsB = signedB.records().map(hex);
  const admissionHashHexB = hex(hashRecordBytes(signedB.records().at(-1)!).toBytes());
  const evidenceB = deviceEvidence(signedB.phone, {
    genesis: signedB.context.genesis.toBytes(),
    membershipId: new Uint8Array(16).fill(10),
    kind: 'personal',
  }).evidence as Uint8Array;
  const pageB = {
    workspaceId: 'ws-b',
    genesisHash: genesisHexB,
    checkpoint: { length: recordsB.length, headHash: hex(signedB.view().head.toBytes()) },
    startIndex: 0,
    recordsHex: recordsB,
    position: 'opaque/final',
    nextCursor: null,
  };
  const offerB = {
    version: 1 as const,
    workspaceId: 'ws-b',
    genesisHash: genesisHexB,
    genesisRecordHex: recordsB[0]!,
    endorser: '00'.repeat(32),
    membershipId: '11'.repeat(16),
    pairingSessionId: '22'.repeat(16),
  };
  const pins = personalEntryPins('mobile-reverify-pins');
  await Effect.runPromise(pins.prepare('acc1', offerB));
  await Effect.runPromise(pins.finish('acc1', offerB, 'ready'));

  const lookupId = 'ab'.repeat(16);
  const requestBytes = Result.getOrThrow(
    encodePairingRequest({
      account: 'acc1',
      lookupId: new Uint8Array(Buffer.from(lookupId, 'hex')),
      direction: 'requester-shows',
      deviceName: 'Mobile',
      expiresAt: Date.now() + 600_000,
      rows: [
        {
          genesis: signedB.context.genesis.toBytes(),
          possessionEvidence: evidenceB,
          credentialHash: new Uint8Array(32).fill(2),
        },
      ],
    })
  );
  const seedStore = makeIndexedDbAccountPairingStore({ accountId: 'acc1' });
  await Effect.runPromise(
    seedStore.insertRequest({
      lookupId,
      request: requestBytes,
      requestTag: 'cd'.repeat(32),
      direction: 'requester-shows',
      expiresAt: Date.now() + 600_000,
    })
  );
  await Effect.runPromise(
    seedStore.addJoined(lookupId, `verify:accept:1:${genesisHexB}:${admissionHashHexB}:ws-b`)
  );
  seedStore.close();

  let listCalls = 0;
  let historyCalls = 0;
  let includeB = false;
  const fakeRuntime = { close: async () => undefined } as never;
  vi.mocked(makePersonalWorkspaceRuntime).mockReturnValue(Effect.succeed(fakeRuntime));
  const session = createStore<PlatformSessionState>(signedIn('acc1'));
  const entry = personalEntry({
    run: Effect.runPromise,
    pins,
    ports: () => Layer.effectContext(Effect.die('unused')),
    ledgerRecords: () => () => Effect.succeed([]),
    accountPairing: {
      deviceName: 'Mobile',
      store: (accountId) => makeIndexedDbAccountPairingStore({ accountId }),
      relay: {
        submit: () => Effect.die('unused'),
        read: () => Effect.succeed(null),
        decline: () => Effect.void,
        publish: () => Effect.void,
        claim: () => Effect.succeed(null),
      },
      appendRecord: () =>
        Promise.resolve({ status: 'committed' as const, recordHash: genesisHexB }),
      requester: {
        workspaces: async () => {
          listCalls++;
          return [
            { workspaceId: 'ws-c', name: 'C', genesisHash: 'ee'.repeat(32) },
            ...(includeB ? [{ workspaceId: 'ws-b', name: 'B', genesisHash: genesisHexB }] : []),
          ];
        },
        history: async () => {
          if (!includeB) throw new Error('e2ee_network');
          historyCalls++;
          return pageB;
        },
      },
    },
  });

  const runtime = entry.createRuntime({ session })!;
  await expect(runtime.accountPairingRequest!()).rejects.toThrow('e2ee_network');
  expect(listCalls).toBe(1);
  expect(historyCalls).toBe(0);

  includeB = true;
  const recovered = await runtime.accountPairingRequest!();
  expect(listCalls).toBe(2);
  expect(historyCalls).toBeGreaterThan(0);
  expect(recovered?.status).toBe('joined');
  await entry.close();
  pins.close();
});

it('mobile entry cancels pairing after member removal even when workspace disappeared from account list', async () => {
  const { accountUserId, encodePairingRequest, hashRecordBytes } =
    await import('@lody/e2ee-core/protocol');
  const { envelopeFixture } = await import('../../../packages/e2ee-core/test/keys/fixture');
  const { deviceEvidence } = await import('../../../packages/e2ee-core/test/ledger-devices');
  const { makeIndexedDbAccountPairingStore } =
    await import('../../e2ee-client/src/account-pairing-browser');
  const signed = envelopeFixture(0, 100, Result.getOrThrow(accountUserId('acc1')).toBytes());
  const genesisHex = hex(signed.context.genesis.toBytes());
  const records = signed.records().map(hex);
  const admissionHashHex = hex(hashRecordBytes(signed.records().at(-1)!).toBytes());
  const evidence = deviceEvidence(signed.phone, {
    genesis: signed.context.genesis.toBytes(),
    membershipId: new Uint8Array(16).fill(10),
    kind: 'personal',
  }).evidence as Uint8Array;
  const page = {
    workspaceId: 'ws-gone',
    genesisHash: genesisHex,
    checkpoint: { length: records.length, headHash: hex(signed.view().head.toBytes()) },
    startIndex: 0,
    recordsHex: records,
    position: 'opaque/final',
    nextCursor: null,
  };
  const pins = personalEntryPins('mobile-removed-cancel-pins');
  const { accountPairingOffer } = await import('@lody/e2ee-client');
  const { decodeRecord } = await import('@lody/e2ee-core/protocol');
  const decodedGenesis = Result.getOrThrow(decodeRecord(signed.records()[0]!));
  const membershipIdHex =
    decodedGenesis.body.type === 'genesis' ? hex(decodedGenesis.body.membershipId.toBytes()) : '';
  const pendingAccountOffer = accountPairingOffer(
    { workspaceId: 'ws-gone', genesis: signed.context.genesis },
    { genesisRecordHex: records[0]!, membershipId: membershipIdHex }
  );
  await Effect.runPromise(pins.prepare('acc1', pendingAccountOffer));
  const boundCredential = 'fe'.repeat(32);
  const fakeRuntime = { close: async () => undefined } as never;
  vi.mocked(makePersonalWorkspaceRuntime).mockReturnValue(Effect.succeed(fakeRuntime));
  vi.mocked(personalRuntimeAccountRequester).mockImplementation(
    () =>
      ({
        workspaceId: 'ws-gone',
        genesisHash: genesisHex,
        prepareAccountIdentity: () => Effect.die('unused'),
        pendingPersonalJoin: () => Effect.succeed(null),
        acceptAccountHistory: () => Effect.die('unused'),
        deviceCredential: () => Effect.succeed(boundCredential),
      }) as never
  );
  const seenCredentials: (string | undefined)[] = [];
  const lookupId = 'bc'.repeat(16);
  const requestBytes = Result.getOrThrow(
    encodePairingRequest({
      account: 'acc1',
      lookupId: new Uint8Array(Buffer.from(lookupId, 'hex')),
      direction: 'requester-shows',
      deviceName: 'Mobile',
      expiresAt: Date.now() + 600_000,
      rows: [
        {
          genesis: signed.context.genesis.toBytes(),
          possessionEvidence: evidence,
          credentialHash: new Uint8Array(32).fill(2),
        },
      ],
    })
  );
  const seedStore = makeIndexedDbAccountPairingStore({ accountId: 'acc1' });
  await Effect.runPromise(
    seedStore.insertRequest({
      lookupId,
      request: requestBytes,
      requestTag: 'de'.repeat(32),
      direction: 'requester-shows',
      expiresAt: Date.now() + 600_000,
    })
  );
  await Effect.runPromise(
    seedStore.addJoined(lookupId, `verify:accept:1:${genesisHex}:${admissionHashHex}:ws-gone`)
  );
  seedStore.close();

  const { makePersonalCloudAccountPairingPorts } = await import('../src/account-pairing');
  const cloudPairing = makePersonalCloudAccountPairingPorts({
    client: {
      action: async (_api: unknown, args: unknown) => {
        const req = args as { credential?: string; fromIndex?: number; limit?: number };
        seenCredentials.push(req.credential);
        if (req.credential !== boundCredential) throw new Error('e2ee_network');
        const fromIndex = req.fromIndex ?? 0;
        const end = req.limit !== undefined ? fromIndex + req.limit : undefined;
        return {
          ...page,
          startIndex: fromIndex,
          recordsHex: records.slice(fromIndex, end),
        };
      },
    } as never,
    currentAccount: () => Effect.succeed('acc1'),
  });

  const session = createStore<PlatformSessionState>(signedIn('acc1'));
  const entry = personalEntry({
    run: Effect.runPromise,
    pins,
    ports: () => Layer.effectContext(Effect.die('unused')),
    ledgerRecords: () => () => Effect.succeed([]),
    accountPairing: {
      deviceName: 'Mobile',
      store: (accountId) => makeIndexedDbAccountPairingStore({ accountId }),
      relay: {
        submit: () => Effect.die('unused'),
        read: () => Effect.succeed(null),
        decline: () => Effect.void,
        publish: () => Effect.void,
        claim: () => Effect.succeed(null),
      },
      appendRecord: () => Promise.resolve({ status: 'committed' as const, recordHash: genesisHex }),
      requester: {
        workspaces: async () => [],
        history: cloudPairing.requester!.history,
        joinSource: cloudPairing.requester!.joinSource,
      },
    },
  });

  const runtime = entry.createRuntime({ session })!;
  await runtime.cancelAccountPairing!({ expectedLookupId: lookupId });
  expect(seenCredentials.length).toBeGreaterThan(0);
  expect(seenCredentials.every((c) => c === boundCredential)).toBe(true);
  const checkStore = makeIndexedDbAccountPairingStore({ accountId: 'acc1' });
  expect(await Effect.runPromise(checkStore.terminal(lookupId))).toBe('cancelled');
  checkStore.close();

  await Effect.runPromise(pins.retire('acc1', pendingAccountOffer, true));
  const lookupCancelledPin = 'bd'.repeat(16);
  const requestCancelledPin = Result.getOrThrow(
    encodePairingRequest({
      account: 'acc1',
      lookupId: new Uint8Array(Buffer.from(lookupCancelledPin, 'hex')),
      direction: 'requester-shows',
      deviceName: 'Mobile',
      expiresAt: Date.now() + 600_000,
      rows: [
        {
          genesis: signed.context.genesis.toBytes(),
          possessionEvidence: evidence,
          credentialHash: new Uint8Array(32).fill(2),
        },
      ],
    })
  );
  const seedCancelledStore = makeIndexedDbAccountPairingStore({ accountId: 'acc1' });
  await Effect.runPromise(
    seedCancelledStore.insertRequest({
      lookupId: lookupCancelledPin,
      request: requestCancelledPin,
      requestTag: 'df'.repeat(32),
      direction: 'requester-shows',
      expiresAt: Date.now() + 600_000,
    })
  );
  await Effect.runPromise(
    seedCancelledStore.addJoined(
      lookupCancelledPin,
      `verify:accept:1:${genesisHex}:${admissionHashHex}:ws-gone`
    )
  );
  seedCancelledStore.close();
  seenCredentials.length = 0;
  await runtime.cancelAccountPairing!({ expectedLookupId: lookupCancelledPin });
  expect(seenCredentials.length).toBeGreaterThan(0);
  expect(seenCredentials.every((c) => c === boundCredential)).toBe(true);
  const checkCancelledStore = makeIndexedDbAccountPairingStore({ accountId: 'acc1' });
  expect(await Effect.runPromise(checkCancelledStore.terminal(lookupCancelledPin))).toBe(
    'cancelled'
  );
  checkCancelledStore.close();

  const observedVerifiedViews: unknown[] = [];
  vi.mocked(personalRuntimeAccountRequester).mockImplementation(
    () =>
      ({
        workspaceId: 'ws-gone',
        genesisHash: genesisHex,
        prepareAccountIdentity: (pin: { verifiedView?: unknown }) => {
          observedVerifiedViews.push(pin.verifiedView);
          return Effect.succeed({
            possessionEvidence: evidence,
            credentialHash: new Uint8Array(32).fill(2),
          });
        },
        pendingPersonalJoin: () => Effect.succeed(null),
        acceptAccountHistory: () => Effect.die('unused'),
        deviceCredential: () => Effect.succeed(boundCredential),
      }) as never
  );
  const submittedToRelay: unknown[] = [];
  const newRequestCreds: (string | undefined)[] = [];
  const cloudForReapply = makePersonalCloudAccountPairingPorts({
    client: {
      action: async (_api: unknown, args: unknown) => {
        const req = args as { credential?: string; fromIndex?: number; limit?: number };
        newRequestCreds.push(req.credential);
        if (req.credential !== undefined) throw new Error('e2ee_device_not_found');
        const fromIndex = req.fromIndex ?? 0;
        const end = req.limit !== undefined ? fromIndex + req.limit : undefined;
        return {
          ...page,
          startIndex: fromIndex,
          recordsHex: records.slice(fromIndex, end),
        };
      },
    } as never,
    currentAccount: () => Effect.succeed('acc1'),
  });
  await Effect.runPromise(pins.prepare('acc1', pendingAccountOffer));
  const reapplyEntry = personalEntry({
    run: Effect.runPromise,
    pins,
    ports: () => Layer.effectContext(Effect.die('unused')),
    ledgerRecords: () => () => Effect.succeed([]),
    accountPairing: {
      deviceName: 'Mobile',
      store: (accountId) => makeIndexedDbAccountPairingStore({ accountId }),
      relay: {
        submit: (req) =>
          Effect.sync(() => {
            submittedToRelay.push(req);
            return undefined as never;
          }),
        read: () => Effect.succeed(null),
        decline: () => Effect.void,
        publish: () => Effect.void,
        claim: () => Effect.succeed(null),
      },
      appendRecord: () => Promise.resolve({ status: 'committed' as const, recordHash: genesisHex }),
      requester: {
        workspaces: async () => [{ workspaceId: 'ws-gone', name: 'Gone', genesisHash: genesisHex }],
        history: cloudForReapply.requester!.history,
        joinSource: cloudForReapply.requester!.joinSource,
      },
    },
  });
  const reapplyRuntime = reapplyEntry.createRuntime({ session })!;
  const secondReq = await reapplyRuntime.requestAccountPairing!({});
  expect(secondReq.status).toBe('waiting');
  expect(submittedToRelay.length).toBe(1);
  expect(newRequestCreds.length).toBeGreaterThan(0);
  expect(newRequestCreds.every((c) => c === undefined)).toBe(true);
  expect((observedVerifiedViews[0] as { length?: number } | undefined)?.length).toBe(
    records.length
  );
  await Effect.runPromise(pins.prepare('acc-fresh', pendingAccountOffer));
  expect((await Effect.runPromise(pins.read('acc-fresh', 'ws-gone')))?.needsRevocationCheck).toBe(
    undefined
  );
  await reapplyRuntime.cancelAccountPairing!({ expectedLookupId: secondReq.lookupId! });

  await Effect.runPromise(pins.retire('acc1', pendingAccountOffer, true));
  let failPrepareOnce = true;
  observedVerifiedViews.length = 0;
  vi.mocked(personalRuntimeAccountRequester).mockImplementation(
    () =>
      ({
        workspaceId: 'ws-gone',
        genesisHash: genesisHex,
        prepareAccountIdentity: (pin: { verifiedView?: unknown }) => {
          observedVerifiedViews.push(pin.verifiedView);
          if (failPrepareOnce) {
            failPrepareOnce = false;
            return Effect.fail(new Error('storage-crash-before-write'));
          }
          return Effect.succeed({
            possessionEvidence: evidence,
            credentialHash: new Uint8Array(32).fill(2),
          });
        },
        pendingPersonalJoin: () => Effect.succeed(null),
        acceptAccountHistory: () => Effect.die('unused'),
        deviceCredential: () => Effect.succeed(boundCredential),
      }) as never
  );
  await expect(reapplyRuntime.requestAccountPairing!({})).rejects.toThrow('e2ee_invalid-input');
  const pinAfterCrash = await Effect.runPromise(pins.read('acc1', 'ws-gone'));
  expect(pinAfterCrash?.phase).toBe('pending');
  expect(pinAfterCrash?.needsRevocationCheck).toBe(true);
  observedVerifiedViews.length = 0;
  const thirdReq = await reapplyRuntime.requestAccountPairing!({});
  expect(thirdReq.status).toBe('waiting');
  expect((observedVerifiedViews[0] as { length?: number } | undefined)?.length).toBe(
    records.length
  );
  await reapplyRuntime.cancelAccountPairing!({ expectedLookupId: thirdReq.lookupId! });
  await reapplyEntry.close();

  const { PersonalHostError } = await import('@lody/e2ee-client');
  vi.mocked(personalRuntimeAccountRequester).mockImplementation(
    () =>
      ({
        workspaceId: 'ws-gone',
        genesisHash: genesisHex,
        prepareAccountIdentity: () => Effect.die('unused'),
        pendingPersonalJoin: () => Effect.succeed(null),
        acceptAccountHistory: () => Effect.die('unused'),
        deviceCredential: () => Effect.fail(new PersonalHostError({ code: 'storage' })),
      }) as never
  );
  const lookupCredFail = 'be'.repeat(16);
  const requestCredFail = Result.getOrThrow(
    encodePairingRequest({
      account: 'acc1',
      lookupId: new Uint8Array(Buffer.from(lookupCredFail, 'hex')),
      direction: 'requester-shows',
      deviceName: 'Mobile',
      expiresAt: Date.now() + 600_000,
      rows: [
        {
          genesis: signed.context.genesis.toBytes(),
          possessionEvidence: evidence,
          credentialHash: new Uint8Array(32).fill(2),
        },
      ],
    })
  );
  const seedFailStore = makeIndexedDbAccountPairingStore({ accountId: 'acc1' });
  await Effect.runPromise(
    seedFailStore.insertRequest({
      lookupId: lookupCredFail,
      request: requestCredFail,
      requestTag: 'e1'.repeat(32),
      direction: 'requester-shows',
      expiresAt: Date.now() + 600_000,
    })
  );
  await Effect.runPromise(
    seedFailStore.addJoined(
      lookupCredFail,
      `verify:accept:1:${genesisHex}:${admissionHashHex}:ws-gone`
    )
  );
  seedFailStore.close();
  seenCredentials.length = 0;
  await expect(
    runtime.cancelAccountPairing!({ expectedLookupId: lookupCredFail })
  ).rejects.toThrow();
  expect(seenCredentials).toEqual([]);
  await entry.close();
  pins.close();
});
