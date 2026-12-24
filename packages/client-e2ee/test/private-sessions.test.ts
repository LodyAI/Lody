import { Effect, Result } from 'effect';
import { afterEach, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { getFunctionName } from 'convex/server';
import { admitMemberOperation, testDevice } from '../../e2ee-core/test/ledger-devices';
import { PrivateSessions as P, VerifiedLedger, InstalledEpochHistory } from '@lody/e2ee-core';
import { DeviceIdentity } from '@lody/e2ee-core/services';
import { makeStreamsUpdateBinding } from '@lody/e2ee-core/adapters/loro-streams';
import { Bytes } from '@lody/e2ee-core/protocol';
import { createEncryptionHandle } from '../../e2ee-core/src/internal/foundation/encryption-handle';
import { envelopeFixture } from '../../e2ee-core/test/keys/fixture';
import { privateSessions } from '../../e2ee-client/src/private-sessions';
import { privateKeyStore } from '../src/private-key-store';
import { hex, raw, makePersonalCloudNetwork, type PersonalCloudConnection } from '../src/network';
import vector from '../../e2ee-core/test/hpke-vector.json';

afterEach(() => vi.unstubAllGlobals());

function setup() {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const f = envelopeFixture(1);
  const scope = { workspaceId: 'ws', accountId: 'account', genesis: f.context.genesis };
  const self = hex(f.owner.deviceId.toBytes());
  const machine = hex(f.phone.deviceId.toBytes());
  const owner = Result.getOrThrow(createEncryptionHandle(new Uint8Array(32).fill(100)));
  const puts: { recipient: string; frameHex: string; version: string; expectedVersion?: null }[] =
    [];
  let reads = 0;
  let offline = false;
  const network = makePersonalCloudNetwork({
    scope,
    currentAccount: () => Effect.succeed(scope.accountId),
    client: {
      query: async (ref, args) => {
        reads++;
        expect(getFunctionName(ref)).toBe('e2eePrivateKeys:read');
        expect(args).toEqual({
          workspaceId: 'ws',
          membershipId: '0a'.repeat(16),
          credential: 'credential',
        });
        if (offline) throw new Error('offline');
        return null;
      },
      mutation: async (ref, args) => {
        expect(getFunctionName(ref)).toBe('e2eePrivateKeys:put');
        const row = args as (typeof puts)[number];
        puts.push(row);
        if (offline || puts.filter((p) => p.recipient === row.recipient).length === 1)
          throw new Error('reply lost');
        return { status: 'replayed', current: row.version };
      },
    } as PersonalCloudConnection['client'],
  });
  const host = (name = 'installed') =>
    privateSessions({ ...privateKeyStore(name), ...network.privateKeys('credential') });
  const ledger = Effect.provideService(VerifiedLedger, {
    current: f.ledger,
    ensureCurrent: () => Effect.void,
    upgradeRequired: () => Effect.succeed(null),
  });
  const personal = Effect.provideService(DeviceIdentity, {
    ...f.owner,
    encryptionKeyPair: owner.encryption,
  });
  return {
    f,
    host,
    ledger,
    personal,
    self,
    machine,
    puts,
    owner,
    offline: () => {
      offline = true;
    },
    reads: () => reads,
  };
}
const input = {
  context: { protocol: 'loro-streams-crdt-payload-protection', version: 2, kind: 'update_batch' },
  additionalData: () => new Uint8Array([5]),
  plaintext: new Uint8Array([1, 2, 3]),
} as const;

it('a lost receipt reuses each exact ciphertext across restarts and installed conversations keep syncing without the mailbox', async () => {
  const h = setup();
  const { f, host, puts } = h;
  const recipient = Result.getOrThrow(createEncryptionHandle(raw(vector.epoch.skR)));
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        expect(Result.isFailure(yield* Effect.result(host().initialize()))).toBe(true);
        const version = yield* host().initialize();
        expect(puts[0].recipient).toBe(h.self);
        expect(puts[0].expectedVersion).toBeNull();
        expect(puts[0]).toEqual(puts[1]);
        expect(
          Result.isFailure(yield* Effect.result(host().deliver(version, h.machine, 'machine')))
        ).toBe(true);
        yield* host().deliver(version, h.machine, 'machine');
        expect(puts[2]).toEqual(puts[3]);
        expect(puts[2].recipient).toBe(h.machine);
        expect(puts[2].expectedVersion).toBeUndefined();
        const request = {
          kind: 'pair',
          scope: {
            genesis: hex(f.context.genesis.toBytes()),
            member: '0a'.repeat(16),
            version,
            machine: h.machine,
          },
        } as const;
        const branch = yield* P.receiveDelivery(request, h.self, raw(puts[2].frameHex)).pipe(
          Effect.provideService(DeviceIdentity, {
            ...f.phone,
            encryptionKeyPair: recipient.encryption,
          })
        );
        if (branch.kind !== 'pair') throw new Error('missing machine branch');
        yield* Effect.addFinalizer(() => Effect.sync(() => P.dispose(branch)));
        h.offline();
        const before = h.reads();
        expect(
          Result.isFailure(
            yield* Effect.result(host('different-installation').localRing(version, h.machine, 'A'))
          )
        ).toBe(true);
        for (const session of ['A', 'B']) {
          const ring = yield* host().localRing(version, h.machine, session);
          const key = Result.getOrThrow(P.forSession(branch, session));
          yield* Effect.addFinalizer(() => Effect.sync(() => P.dispose(key)));
          const bind = (privateSession: P.PrivateSessionKeyring, device: typeof f.owner) =>
            makeStreamsUpdateBinding({
              privateSession,
              resource: 'roost:ws:sh:' + session,
              genesis: f.context.genesis,
              model: 'roost',
              writeEpoch: 'current',
              signer: device.ledgerSigner,
              ledger: f.ledger,
              readEpochKey: () => Effect.fromResult(Bytes.epochKey(raw(vector.epoch.pt))),
            });
          const writer = yield* bind(ring, f.owner);
          const reader = yield* bind(Result.getOrThrow(P.keyring(key, 0)), f.phone);
          for (let i = 0; i < 3; i++) {
            const frame = yield* writer.seal(input);
            expect(
              yield* reader.open({
                ...frame,
                context: input.context,
                additionalData: input.additionalData(),
              })
            ).toEqual(input.plaintext);
          }
        }
        expect(h.reads()).toBe(before);
        expect(puts).toHaveLength(4);
      }).pipe(
        h.ledger,
        h.personal,
        Effect.ensuring(h.owner.close),
        Effect.ensuring(recipient.close)
      )
    )
  );
});

it('a recipient can cold-open granted history, lose future cuts and regain them through a member or workspace share', async () => {
  const h = setup(),
    f = h.f;
  const bob = testDevice(35),
    membershipId = new Uint8Array(16).fill(23);
  f.append(
    admitMemberOperation(bob, {
      genesis: f.context.genesis.toBytes(),
      membershipId,
      requestId: new Uint8Array(16).fill(44),
      userId: new Uint8Array(32).fill(12),
      expiresAt: null,
    })
  );
  const handle = Result.getOrThrow(createEncryptionHandle(new Uint8Array(32).fill(35)));
  const reader = Effect.provideService(DeviceIdentity, {
    ...bob,
    encryptionKeyPair: handle.encryption,
  });
  let policy: P.Policy | undefined,
    grant: P.Grant | null = null,
    online = true,
    allow = false;
  const releases: number[] = [];
  const host = (name: string) =>
    privateSessions({
      ...privateKeyStore(name),
      read: () => Effect.succeed(null),
      put: (row) => Effect.succeed({ status: 'stored', current: row.version }),
      policy: () =>
        online
          ? Effect.succeed(policy ? { policy, grant: name === 'bob' ? grant : null } : null)
          : Effect.fail('offline'),
      change: (_, next) =>
        Effect.sync(() => {
          if (!allow) return false;
          policy = next;
          grant = null;
          return true;
        }),
      release: (_, request, recipient, frames) =>
        Effect.sync(() => {
          expect(request).toBe(policy?.request);
          expect(recipient).toBe(
            policy?.audience.includes('workspace') ? 'workspace' : hex(bob.deviceId.toBytes())
          );
          grant = { sender: h.self, frames };
          releases.push(frames.length);
          return true;
        }),
    });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const alice = host('alice');
        const version = yield* alice.resume();
        yield* alice.deliver(version, h.machine, 'machine', true);
        expect(yield* host('alice').deliveryTargets).toEqual({ version, machines: [h.machine] });
        const session = Result.getOrThrow(
          P.newSessionId({
            member: '0a'.repeat(16),
            genesis: hex(f.context.genesis.toBytes()),
            version,
            machine: h.machine,
          })
        );
        const active = yield* alice.sync(session, false);
        const bind = (privateSession: P.PrivateSessionKeyring, device: typeof f.owner) =>
          makeStreamsUpdateBinding({
            privateSession,
            resource: 'roost:ws:sh:' + session,
            genesis: f.context.genesis,
            model: 'roost',
            writeEpoch: 'current',
            signer: device.ledgerSigner,
            ledger: f.ledger,
            readEpochKey: () => Effect.fromResult(Bytes.epochKey(raw(vector.epoch.pt))),
          });
        const writer = yield* bind(active.ring, f.owner);
        const first = yield* writer.seal(input);
        const share = () => alice.share(session, P.INITIAL_CUT, [hex(membershipId)], active);
        expect(Result.isFailure(yield* Effect.result(share()))).toBe(true);
        expect(releases).toEqual([]);
        allow = true;
        const shared = yield* share();
        expect(
          Result.isFailure(
            yield* Effect.result(
              alice.share(session, shared, ['ff'.repeat(16), hex(membershipId)], active)
            )
          )
        ).toBe(true);
        expect(policy?.request).toBe(shared);
        const cold = () => host('bob').sync(session, false).pipe(reader);
        yield* cold();
        online = false;
        const bobRoom = yield* bind((yield* cold()).ring, bob);
        const open = (frame: typeof first) => ({
          ...frame,
          context: input.context,
          additionalData: input.additionalData(),
        });
        expect(yield* bobRoom.open(open(first))).toEqual(input.plaintext);
        online = true;
        const revoked = yield* alice.share(session, shared, [], active);
        const directory = yield* host('bob').directory().pipe(reader);
        expect(directory.sessions).toContain(session);
        expect(directory.heads.has(session)).toBe(false);
        const next = yield* writer.seal(input);
        expect(Result.isFailure(yield* Effect.result(bobRoom.open(open(next))))).toBe(true);
        const again = yield* alice.share(session, revoked, [hex(membershipId)], active);
        const renewed = yield* host('bob').sync(session, true).pipe(reader);
        const room = yield* bind(renewed.ring, bob);
        for (const frame of [first, next])
          expect(yield* room.open(open(frame))).toEqual(input.plaintext);
        const publicRequest = yield* alice.share(session, again, ['workspace'], active);
        const team = yield* host('bob').sync(session, true).pipe(reader);
        const teamRoom = yield* bind(team.ring, bob);
        for (const frame of [first, next])
          expect(yield* teamRoom.open(open(frame))).toEqual(input.plaintext);
        // Both previously retained cuts are public. No member-specific grant
        // is needed, and closing the workspace share stops future reads.
        yield* alice.share(session, publicRequest, [], active);
        online = false;
        const after = yield* writer.seal(input);
        expect(Result.isFailure(yield* Effect.result(teamRoom.open(open(after))))).toBe(true);
        expect(yield* teamRoom.open(open(first))).toEqual(input.plaintext);
        expect(releases).toEqual([1, 2, 2]);
      }).pipe(
        h.ledger,
        h.personal,
        Effect.provideService(InstalledEpochHistory, {
          read: () => Effect.sync(() => Result.getOrThrow(Bytes.epochKey(raw(vector.epoch.pt)))),
          recover: () => Effect.succeed([]),
          invalidate: () => {},
        }),
        Effect.ensuring(h.owner.close),
        Effect.ensuring(handle.close)
      )
    )
  );
});
it('two tabs creating the first user key retain one original before either can publish a competing branch', async () => {
  const h = setup();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const outcomes = yield* Effect.all(
          [Effect.result(h.host().initialize()), Effect.result(h.host().initialize())],
          { concurrency: 2 }
        );
        expect(outcomes.filter(Result.isSuccess)).toHaveLength(1);
        expect(h.puts).toHaveLength(2);
        expect(h.puts[0]).toEqual(h.puts[1]);
        expect(yield* h.host().initialize()).toBe(h.puts[0].version);
      }).pipe(h.ledger, h.personal, Effect.ensuring(h.owner.close))
    )
  );
});

it('revoking the destination after a lost reply stops the stored original from being sent again', async () => {
  const h = setup();
  await Effect.runPromise(
    Effect.gen(function* () {
      expect(Result.isFailure(yield* Effect.result(h.host().initialize()))).toBe(true);
      const version = yield* h.host().initialize();
      const deliver = () => h.host().deliver(version, h.machine, 'machine');
      expect(Result.isFailure(yield* Effect.result(deliver()))).toBe(true);
      expect(h.puts).toHaveLength(3);
      h.f.append([5, h.f.phone.deviceId.toBytes()]);
      expect(Result.isFailure(yield* Effect.result(deliver()))).toBe(true);
      expect(h.puts).toHaveLength(3);
    }).pipe(h.ledger, h.personal, Effect.ensuring(h.owner.close))
  );
});
