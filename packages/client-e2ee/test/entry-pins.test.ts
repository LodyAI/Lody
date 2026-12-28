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

const offlineOwner = (name: string) => {
  const session = createStore<PlatformSessionState>({
    status: 'loading',
    localAccountId: 'account-A',
  });
  const pins = personalEntryPins(name);
  const hosts: Parameters<Parameters<typeof personalEntry>[0]['ports']>[0][] = [];
  const closed: string[] = [];
  const dialed: string[] = [];
  vi.mocked(makePersonalWorkspaceRuntime).mockImplementation((options) =>
    Effect.acquireRelease(
      Effect.succeed({
        open: async (id: string, _observed: unknown, _account: unknown, readerOwner: string) => {
          if ((await Effect.runPromise(options.account()))?.userId !== options.accountId)
            throw new Error('synthetic runtime refused its account');
          return {
            workspaceId: id,
            deviceKind: 'personal',
            memberRole: 'owner',
            hasCurrentKey: true,
            readerOwner,
          };
        },
        openContent: async () => new Uint8Array([7]),
        irohReady: async () => Boolean(dialed.push('ready')),
        irohCall: async () => void dialed.push('call'),
        close: async () => {},
      } as unknown as Effect.Success<ReturnType<typeof makePersonalWorkspaceRuntime>>),
      () => Effect.sync(() => void closed.push(options.workspaceId))
    )
  );
  const owner = personalEntry({
    run: Effect.runPromise,
    pins,
    ports: (input) => {
      hosts.push(input);
      return Layer.effectContext(Effect.die('synthetic runtime owns the device'));
    },
    ledgerRecords: () => () => Effect.succeed([]),
    iroh: true,
  });
  return {
    session,
    pins,
    hosts,
    closed,
    dialed,
    owner,
    runtime: owner.createRuntime({ session })!,
  };
};
const sealedInput = {
  room: {},
  context: {},
  header: new Uint8Array(),
  additionalData: new Uint8Array(),
  sealed: new Uint8Array(),
} as never;

it('opens a paired workspace from the retained account while every network call waits for the live login', async () => {
  const { session, pins, hosts, owner, runtime } = offlineOwner('offline-open-pins');
  const offer = await offerFor('workspace-A', 10);
  await Effect.runPromise(pins.prepare('account-A', offer));
  await Effect.runPromise(pins.finish('account-A', offer, 'ready'));
  try {
    const status = await runtime.open(offer.workspaceId, undefined, 'account-A', 'reader');
    expect(status.readerOwner).toBe('reader');
    expect(await runtime.openContent(offer.workspaceId, sealedInput)).toEqual(new Uint8Array([7]));
    expect(await runtime.account!()).toEqual({ userId: 'account-A', source: 'offline' });
    expect(hosts).toHaveLength(1);
    expect(hosts[0]!.mode).toBe('open-existing');
    expect(await Effect.runPromise(hosts[0]!.localAccount())).toBe('account-A');
    const observed: (string | null)[] = [];
    const network = Effect.runPromise(hosts[0]!.currentAccount()).then((id) => observed.push(id));
    expect(await runtime.openContent(offer.workspaceId, sealedInput)).toEqual(new Uint8Array([7]));
    expect(observed).toEqual([]);
    session.set(signedIn('account-A'));
    await network;
    expect(observed).toEqual(['account-A']);
  } finally {
    await owner.close();
  }
});

it('dials a machine directly only under the live login, and gives up after a bounded wait', async () => {
  const { session, pins, dialed, owner, runtime } = offlineOwner('offline-iroh-pins');
  const offer = await offerFor('workspace-A', 10);
  await Effect.runPromise(pins.prepare('account-A', offer));
  await Effect.runPromise(pins.finish('account-A', offer, 'ready'));
  const call = () => runtime.irohCall!(offer.workspaceId, 'machine', {} as never, 1_000);
  try {
    await runtime.open(offer.workspaceId, undefined, 'account-A', 'reader');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ready = runtime.irohReady!(offer.workspaceId, 'machine');
    const refused = expect(call()).rejects.toMatchObject({ code: 'network' });
    await vi.waitUntil(() => vi.getTimerCount() === 2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await ready).toBe(false);
    await refused;
    expect(dialed).toEqual([]);

    const resumed = call();
    session.set(signedIn('account-A'));
    await resumed;
    expect(await runtime.irohReady!(offer.workspaceId, 'machine')).toBe(true);
    expect(dialed).toEqual(['call', 'ready']);
  } finally {
    vi.useRealTimers();
    await owner.close();
  }
});

it.each([
  ['another account', signedIn('account-B')],
  ['a confirmed sign-out', { status: 'unauthenticated' }],
  ['a retained login of another account', { status: 'loading', localAccountId: 'account-B' }],
] as const)('stops serving the retained account after %s', async (_name, next) => {
  const { session, pins, hosts, owner, runtime } = offlineOwner('offline-switch-pins');
  const offer = await offerFor('workspace-A', 10);
  await Effect.runPromise(pins.prepare('account-A', offer));
  await Effect.runPromise(pins.finish('account-A', offer, 'ready'));
  try {
    await runtime.open(offer.workspaceId, undefined, 'account-A', 'reader');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    session.set(next);
    const refused = Promise.all(
      [
        runtime.openContent(offer.workspaceId, sealedInput),
        runtime.open(offer.workspaceId, undefined, 'account-A', 'again'),
      ].map((work) => expect(work).rejects.toMatchObject({ _tag: 'PersonalHostError' }))
    );
    if (next.status === 'loading') {
      await vi.waitUntil(() => vi.getTimerCount() === 2);
      await vi.advanceTimersByTimeAsync(15_000);
    }
    await refused;
    expect(hosts).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    await owner.close();
  }
});

it.each(['never paired', 'cancelled', 'pending'] as const)(
  'keeps a %s device locked offline for a bounded time, then follows the live login',
  async (phase) => {
    const { session, pins, hosts, owner, runtime } = offlineOwner(`offline-${phase}-pins`);
    const offer = await offerFor('workspace-A', 10);
    if (phase !== 'never paired') await Effect.runPromise(pins.prepare('account-A', offer));
    if (phase === 'cancelled') {
      await Effect.runPromise(pins.finish('account-A', offer, 'ready'));
      await Effect.runPromise(pins.retire('account-A', offer));
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const refused = expect(
        runtime.open(offer.workspaceId, undefined, 'account-A', 'reader')
      ).rejects.toMatchObject({ code: 'network' });
      await vi.waitUntil(() => vi.getTimerCount() > 0);
      await vi.advanceTimersByTimeAsync(15_000);
      await refused;
      expect(hosts).toEqual([]);
      const resumed = runtime.open(offer.workspaceId, undefined, 'account-A', 'reader');
      session.set(signedIn('account-A'));
      if (phase === 'never paired') {
        await expect(resumed).rejects.toMatchObject({ code: 'approval-required' });
        expect(hosts).toEqual([]);
        return;
      }
      expect((await resumed).readerOwner).toBe('reader');
      expect(hosts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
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

it.each(['e2ee_member_removed', 'e2ee_device_revoked', undefined] as const)(
  'only confirmed member removal permits a new invitation after reload (%s)',
  async (code) => {
    const pins = personalEntryPins('member-removal');
    const run = <A>(work: Effect.Effect<A, unknown>) => Effect.runPromise(work);
    const old = await offerFor('workspace-A', 10);
    const next = { ...old, membershipId: '21'.repeat(16), pairingSessionId: '21'.repeat(16) };
    const identity = {
      device: old.endorser,
      deviceId: 'ab'.repeat(32),
      installationId: 'cd'.repeat(32),
    };
    await run(pins.prepare('A', old, 'member'));
    await run(pins.finish('A', old, 'ready'));
    await run(pins.retire('A', old, false, code ? { code, identity } : undefined));
    if (code) await run(pins.erased('A', old.workspaceId, identity));
    pins.close();

    await run(pins.prepare('A', next, 'member'));
    pins.close();
    const confirms = () => run(pins.confirmsMemberRemoval('A', next, identity.installationId));
    expect(await confirms()).toBe(code === 'e2ee_member_removed');
    expect(await run(pins.confirmsMemberRemoval('A', next, 'ee'.repeat(32)))).toBe(false);
    expect(await run(pins.confirmsMemberRemoval('A', old, identity.installationId))).toBe(false);
    await run(pins.finish('A', next, 'ready'));
    expect(await confirms()).toBe(false);
    pins.close();
  }
);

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

it('mobile entry cancels pairing offline locally and re-pairs retained devices using account-session checkpoint verification', async () => {
  const { accountUserId, decodeRecord, encodePairingRequest } =
    await import('@lody/e2ee-core/protocol');
  const { envelopeFixture } = await import('../../../packages/e2ee-core/test/keys/fixture');
  const { deviceEvidence } = await import('../../../packages/e2ee-core/test/ledger-devices');
  const { makeIndexedDbAccountPairingStore } =
    await import('../../e2ee-client/src/account-pairing-browser');
  const { accountPairingOffer, PersonalHostError } = await import('@lody/e2ee-client');
  const { makePersonalCloudAccountPairingPorts } = await import('../src/account-pairing');
  const signed = envelopeFixture(0, 100, Result.getOrThrow(accountUserId('acc1')).toBytes());
  const genesisHex = hex(signed.context.genesis.toBytes());
  const records = signed.records().map(hex);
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

  // Cancel must succeed purely locally with zero network calls even when offline.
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
  seedStore.close();

  const session = createStore<PlatformSessionState>(signedIn('acc1'));
  let networkCalls = 0;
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
        workspaces: async () => {
          networkCalls++;
          return [];
        },
        history: async () => {
          networkCalls++;
          throw new Error('offline');
        },
      },
    },
  });

  const runtime = entry.createRuntime({ session })!;
  await runtime.cancelAccountPairing!({ expectedLookupId: lookupId });
  expect(networkCalls).toBe(0);
  const checkStore = makeIndexedDbAccountPairingStore({ accountId: 'acc1' });
  expect(await Effect.runPromise(checkStore.terminal(lookupId))).toBe('cancelled');
  checkStore.close();
  await entry.close();

  // Re-pairing with a retained device verifies via account-session read and passes verifiedView.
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
  await reapplyRuntime.cancelAccountPairing!({ expectedLookupId: secondReq.lookupId! });

  // A cancelled pin whose deviceCredential fails with identity-lost safely degrades to account-session read.
  await Effect.runPromise(pins.retire('acc1', pendingAccountOffer, true));
  observedVerifiedViews.length = 0;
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
        deviceCredential: () => Effect.fail(new PersonalHostError({ code: 'identity-lost' })),
      }) as never
  );
  const thirdReq = await reapplyRuntime.requestAccountPairing!({});
  expect(thirdReq.status).toBe('waiting');
  await reapplyRuntime.cancelAccountPairing!({ expectedLookupId: thirdReq.lookupId! });
  await reapplyEntry.close();
  pins.close();
});
