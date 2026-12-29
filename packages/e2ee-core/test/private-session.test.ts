import { afterEach, expect, it } from 'vitest';
import { Effect, Result } from 'effect';
import { PrivateSessions as P, VerifiedLedger, InstalledEpochHistory } from '@lody/e2ee-core';
import { DeviceIdentity } from '@lody/e2ee-core/services';
import { makeStreamsUpdateBinding } from '@lody/e2ee-core/adapters/loro-streams';
import { createEncryptionHandle } from '../src/internal/foundation/encryption-handle';

import { keyId } from '../src/internal/foundation/identifiers';
import * as Bytes from '../src/internal/foundation/bytes';
import { commitEpochKey, sealHistoryPacket } from '../src/internal/keys/history';
import { openPrivate } from '../src/internal/private-session/content';
import { bytes, retain } from '../src/internal/private-session/keys';
import vector from './private-session-vector.json';
import { hashRecordBytes, verifyLedger } from '../src/internal/ledger';
import {
  admitDeviceOperation,
  admitMemberOperation,
  genesisBody,
  initialDeclaration,
  ordinaryBody,
  signRecord,
  testDevice,
  type TestDevice,
} from './ledger-devices';

const ok = <A, E>(r: Result.Result<A, E>) => Result.getOrThrow(r);
const fill = (n: number, len = 32) => new Uint8Array(len).fill(n);
const id = (d: TestDevice) => keyId(d.deviceId.toBytes());
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of close.splice(0)) await stop();
});
function fixture() {
  const alice = testDevice(31),
    phone = testDevice(32),
    bob = testDevice(33),
    machine = testDevice(34);
  const owner = fill(1, 16),
    bobMem = fill(2, 16),
    workspace = fill(60);
  const commit = ok(
    commitEpochKey(ok(Bytes.genesisHash(fill(0))), 0, ok(Bytes.epochKey(workspace)))
  );
  const root = signRecord(alice, genesisBody(alice, fill(1), owner, commit.toBytes()));
  const records = [root, initialDeclaration(root, alice)];
  const anchor = ok(Bytes.genesisHash(hashRecordBytes(root).toBytes()));
  const genesis = anchor.toBytes();
  function append(signer: TestDevice, entry: ReturnType<typeof admitDeviceOperation>) {
    records.push(
      signRecord(signer, ordinaryBody(hashRecordBytes(records.at(-1)!).toBytes(), signer, entry))
    );
  }
  append(alice, admitDeviceOperation(phone, { genesis, membershipId: owner, kind: 'personal' }));
  append(
    alice,
    admitMemberOperation(bob, {
      genesis,
      membershipId: bobMem,
      requestId: fill(5, 16),
      userId: fill(2),
      expiresAt: null,
    })
  );
  // The shared machine belongs to Bob. Its human owner never receives Alice's branch.
  append(
    bob,
    admitDeviceOperation(machine, {
      genesis,
      membershipId: bobMem,
      kind: 'machine',
      machineId: new TextEncoder().encode('shared'),
    })
  );
  const verify = () =>
    ok(
      verifyLedger({
        anchor,
        records,
        checkpoint: { length: records.length, head: hashRecordBytes(records.at(-1)!) },
      })
    );
  let view = verify();
  const keys = [workspace];
  const readEpochKey = (epoch: number) => Effect.sync(() => ok(Bytes.epochKey(keys[epoch])));
  function rotate() {
    const epoch = keys.length;
    keys.push(fill(60 + epoch));
    const currentKey = ok(Bytes.epochKey(keys[epoch])),
      previousKey = ok(Bytes.epochKey(keys[epoch - 1]));
    append(alice, [
      7,
      epoch,
      ok(commitEpochKey(anchor, epoch, currentKey)).toBytes(),
      ok(sealHistoryPacket({ genesis: anchor, epoch, currentKey, previousKey })),
    ]);
    view = verify();
  }
  const history = Effect.provideService(InstalledEpochHistory, {
    read: readEpochKey,
    recover: () => Effect.succeed([]),
    invalidate: () => {},
  });
  const ledger = Effect.provideService(VerifiedLedger, {
    current: () => Effect.succeed(view),
    ensureCurrent: () => Effect.void,
    upgradeRequired: () => Effect.succeed(null),
  });
  const as = (d: TestDevice) => {
    const enc = ok(createEncryptionHandle(fill(d.seed)));
    close.push(enc.closeAsync);
    return Effect.provideService(DeviceIdentity, { ...d, encryptionKeyPair: enc.encryption });
  };
  const user = ok(P.createUserSecret(keyId(genesis), keyId(owner)));
  const pair = ok(P.forMachine(user, id(machine)));
  const bind = (
    author: TestDevice,
    privateSession?: P.PrivateSessionKeyring,
    model: 'roost' | 'loro' = 'roost',
    session = 'A',
    refreshPrivate?: Effect.Effect<unknown, unknown>
  ) =>
    makeStreamsUpdateBinding({
      genesis: anchor,
      resource: 'roost:ws:sh:' + session,
      model,
      privateSession,
      refreshPrivate,
      writeEpoch: 'current',
      ledger: () => Effect.succeed(view),
      readEpochKey,
      signer: author.ledgerSigner,
    });
  function retirePhone() {
    append(alice, [5, phone.deviceId.toBytes()]);
    view = verify();
  }
  return { alice, phone, bob, machine, user, pair, as, ledger, history, bind, rotate, retirePhone };
}
const context = {
  protocol: 'loro-streams-crdt-payload-protection',
  version: 2,
  kind: 'update_batch',
} as const;
const aad = new Uint8Array([4, 5, 6]);
const input = {
  context,
  plaintext: new TextEncoder().encode('private history'),
  additionalData: () => aad,
};
const openInput = (sealed: { sealed: Uint8Array; header: Uint8Array }) => ({
  ...sealed,
  context,
  additionalData: aad,
});

it('only the private owner can change readers, removed readers force a fresh cut and history grants cannot expose the queue', async () => {
  const f = fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = ok(P.newSessionId(f.pair.scope));
        expect(ok(P.parseSessionId(session))).toMatchObject({
          machine: id(f.machine),
          member: f.pair.scope.member,
          version: f.pair.scope.version,
        });
        const bob = keyId(fill(2, 16));
        const publish = yield* P.preparePolicy(session, [bob]).pipe(f.as(f.alice));
        expect(publish.cuts).toEqual([P.INITIAL_CUT]);
        expect(
          Result.isFailure(
            yield* Effect.result(P.preparePolicy(session, ['workspace'], publish).pipe(f.as(f.bob)))
          )
        ).toBe(true);
        const revoke = yield* P.preparePolicy(session, [], publish).pipe(f.as(f.phone));
        expect(revoke.cuts).toEqual([P.INITIAL_CUT, revoke.request]);
        const stale = yield* P.preparePolicy(session, [], publish).pipe(f.as(f.alice));
        expect(stale.request).not.toBe(revoke.request);
        const full = yield* P.preparePolicy(session, ['workspace'], revoke).pipe(f.as(f.alice));
        expect(full.cuts).toEqual(revoke.cuts);
        for (const attempt of [publish, stale, { ...revoke, audience: ['workspace'] }]) {
          expect(
            Result.isFailure(yield* Effect.result(P.verifyPolicy(session, attempt, revoke)))
          ).toBe(true);
        }
        expect(
          Result.isFailure(
            yield* Effect.result(P.verifyPolicy(session, { ...publish, audience: ['workspace'] }))
          )
        ).toBe(true);
        const control = ok(P.forControl(f.pair, session));
        expect(
          Result.isFailure(
            yield* Effect.result(P.prepareWorkspaceShare(control).pipe(f.as(f.alice)))
          )
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* Effect.result(P.prepareDelivery(control, id(f.bob)).pipe(f.as(f.alice)))
          )
        ).toBe(true);
        expect(
          Result.isFailure(yield* Effect.result(f.bind(f.bob, undefined, 'roost', session)))
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* Effect.result(f.bind(f.alice, ok(P.keyring(control, 0)), 'roost', session))
          )
        ).toBe(true);
        P.dispose(control);
      }).pipe(f.ledger, f.history)
    )
  );
});
it('retiring the issuing phone preserves installed machine history and reader grants, but blocks fresh branch admission', async () => {
  const f = fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const request = { kind: 'pair', scope: f.pair.scope } as const;
        const envelope = yield* P.prepareDelivery(f.pair, id(f.machine)).pipe(f.as(f.phone));
        const first = yield* P.receiveDelivery(request, id(f.phone), envelope).pipe(
          f.as(f.machine)
        );
        P.dispose(first);
        const key = ok(P.forSession(f.pair, 'A'));
        const grant = yield* P.prepareDelivery(key, id(f.bob)).pipe(f.as(f.phone));
        const writer = yield* f.bind(f.alice, ok(P.keyring(key, 0)));
        const sealed = yield* writer.seal(input);
        f.retirePhone();
        expect(
          Result.isFailure(
            yield* Effect.result(
              P.receiveDelivery(request, id(f.phone), envelope).pipe(f.as(f.machine))
            )
          )
        ).toBe(true);
        const reopened = yield* P.receiveDelivery(
          request,
          id(f.phone),
          envelope,
          'retained-branch'
        ).pipe(f.as(f.machine));
        const reader = yield* P.receiveDelivery(
          { kind: 'read', scope: key.scope },
          id(f.phone),
          grant
        ).pipe(f.as(f.bob));
        if (reopened.kind !== 'pair' || reader.kind !== 'read')
          throw new Error('wrong private role');
        const m = yield* f.bind(f.machine, ok(P.keyring(ok(P.forSession(reopened, 'A')), 0)));
        const b = yield* f.bind(f.bob, ok(P.keyring(reader, 0)));
        expect(yield* m.open(openInput(sealed))).toEqual(input.plaintext);
        expect(yield* b.open(openInput(sealed))).toEqual(input.plaintext);
        for (const secret of [key, reopened, reader]) P.dispose(secret);
      }).pipe(f.ledger, f.history)
    )
  );
});
it('one signed delivery per shared machine supports offline threads without granting the machine owner or sibling devices access', async () => {
  const f = fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const delivery = yield* P.prepareDelivery(f.pair, id(f.machine)).pipe(f.as(f.alice));
        const request = { kind: 'pair', scope: f.pair.scope } as const;
        const receive = () => P.receiveDelivery(request, id(f.alice), delivery);
        for (const d of [f.phone, f.bob])
          expect(Result.isFailure(yield* Effect.result(receive().pipe(f.as(d))))).toBe(true);
        const pair = yield* receive().pipe(f.as(f.machine));
        if (pair.kind !== 'pair') throw new Error('wrong delivered key');
        const reader = ok(P.forSession(pair, 'A'));
        const a = ok(P.forSession(f.pair, 'A'));
        const writer = yield* f.bind(f.alice, ok(P.keyring(a, 0)));
        const original = yield* writer.seal(input);
        const cli = yield* f.bind(f.machine, ok(P.keyring(reader, 0)));
        expect(yield* cli.open(openInput(original))).toEqual(input.plaintext);
        const reply = yield* cli.seal(input);
        expect(yield* writer.open(openInput(reply))).toEqual(input.plaintext);
        const team = yield* f.bind(f.bob);
        expect(yield* team.open(openInput(reply))).not.toEqual(input.plaintext);
        const own = yield* team.seal(input);
        expect(yield* team.open(openInput(own))).toEqual(input.plaintext);
        expect(Result.isFailure(yield* Effect.result(writer.open(openInput(own))))).toBe(true);
        const sibling = ok(P.keyring(ok(P.forSession(pair, 'B')), 0));
        expect(Result.isFailure(yield* Effect.result(f.bind(f.machine, sibling)))).toBe(true);
        const b = yield* f.bind(f.machine, sibling, 'roost', 'B');
        expect(Result.isFailure(yield* Effect.result(b.open(openInput(original))))).toBe(true);
        expect(yield* b.open(openInput(yield* b.seal(input)))).toEqual(input.plaintext);
        delivery[delivery.length - 1] ^= 1;
        expect(Result.isFailure(yield* Effect.result(receive().pipe(f.as(f.machine))))).toBe(true);
      }).pipe(f.ledger)
    )
  );
});

it('only an approved personal device of the same member receives the user secret, even on a shared machine', async () => {
  const f = fixture();
  await Effect.runPromise(
    Effect.gen(function* () {
      for (const d of [f.bob, f.machine])
        expect(
          Result.isFailure(
            yield* Effect.result(P.prepareDelivery(f.user, id(d)).pipe(f.as(f.alice)))
          )
        ).toBe(true);
      const envelope = yield* P.prepareDelivery(f.user, id(f.phone)).pipe(f.as(f.alice));
      const secret = yield* P.receiveDelivery(
        { kind: 'user', scope: f.user.scope },
        id(f.alice),
        envelope
      ).pipe(f.as(f.phone));
      if (secret.kind !== 'user') throw new Error('wrong key');
      const pair = ok(P.forMachine(secret, id(f.machine)));
      expect(pair.scope).toEqual(f.pair.scope);
      P.dispose(secret);
      expect(Result.isFailure(P.forMachine(secret, id(f.machine)))).toBe(true);
    }).pipe(f.ledger)
  );
});

it('a delayed rotation keeps writing, then excludes the former reader without losing history or letting readers write', async () => {
  const f = fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const s = ok(P.forSession(f.pair, 'A'));
        const ring = ok(P.keyring(s, 0));
        const writer = yield* f.bind(f.alice, ring);
        const envelope = yield* P.prepareDelivery(s, id(f.bob)).pipe(f.as(f.alice));
        const grant = yield* P.receiveDelivery(
          { kind: 'read', scope: s.scope },
          id(f.alice),
          envelope
        ).pipe(f.as(f.bob));
        if (grant.kind !== 'read') throw new Error('wrong key');
        const reader = yield* f.bind(f.bob, ok(P.keyring(grant, 0)));
        const old = yield* writer.seal(input);
        expect(yield* reader.open(openInput(old))).toEqual(input.plaintext);
        expect(Result.isFailure(yield* Effect.result(reader.seal(input)))).toBe(true);
        const next = ok(P.forSession(f.pair, 'A', '11'.repeat(16)));
        ok(P.install(ring, next, 1));
        ok(P.install(ring, s, 0));
        expect(Result.isFailure(P.install(ring, s, 2))).toBe(true);
        expect(
          Result.isFailure(P.install(ring, ok(P.forSession(f.pair, 'A', '22'.repeat(16))), 1))
        ).toBe(true);
        const fresh = yield* writer.seal(input);
        const behind = ok(P.keyring(s, 0));
        const machine = yield* f.bind(
          f.machine,
          behind,
          'roost',
          'A',
          Effect.suspend(() => Effect.fromResult(P.install(behind, next, 1)))
        );
        // New history may arrive before the directory tick. Retry the original frame.
        expect(yield* machine.open(openInput(fresh))).toEqual(input.plaintext);
        expect(yield* writer.open(openInput(yield* machine.seal(input)))).toEqual(input.plaintext);
        expect(yield* writer.open(openInput(old))).toEqual(input.plaintext);
        expect(yield* writer.open(openInput(fresh))).toEqual(input.plaintext);
        expect(Result.isFailure(yield* Effect.result(reader.open(openInput(fresh))))).toBe(true);
      }).pipe(f.ledger)
    )
  );
});

it('one offline workspace publication opens all retained epochs without rewriting originals or granting a sibling session', async () => {
  const f = fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const a = ok(P.forSession(f.pair, 'A'));
        const writer = yield* f.bind(f.alice, ok(P.keyring(a, 0)));
        const originals = [yield* writer.seal(input)];
        for (let i = 0; i < 2; i++) {
          f.rotate();
          originals.push(yield* writer.seal(input));
        }
        const publication = yield* P.prepareWorkspaceShare(a).pipe(f.as(f.alice));
        const other = ok(P.forSession(f.pair, 'B'));
        expect(
          Result.isFailure(yield* Effect.result(P.openWorkspaceShare(other.scope, publication)))
        ).toBe(true);
        const grant = yield* P.openWorkspaceShare(a.scope, publication);
        const reader = yield* f.bind(f.bob, ok(P.keyring(grant, 0)));
        for (const frame of originals)
          expect(yield* reader.open(openInput(frame))).toEqual(input.plaintext);
        expect(
          Result.isFailure(yield* Effect.result(P.prepareWorkspaceShare(grant).pipe(f.as(f.bob))))
        ).toBe(true);
      }).pipe(f.ledger, f.history)
    )
  );
});

it('the TypeScript reader opens the same LPS1 bytes emitted by the Rust machine for each retained generation', () => {
  const { genesis, member, version, machine } = vector.scope;
  const user = retain<P.UserSecret>('user', { genesis, member, version }, bytes(vector.user));
  const pair = ok(P.forMachine(user, machine));
  for (const v of vector.contents) {
    const secret = ok(P.forSession(pair, v.session, v.cut));
    const ring = ok(P.keyring(secret, v.epoch === 9 ? 1 : 0));
    const w = ok(Bytes.epochKey(bytes(v.workspace)));
    const context = {
      genesis,
      resource: v.resource,
      epoch: v.epoch,
      purpose: 'roost-update' as const,
    };
    expect(ok(openPrivate(ring, w, context, bytes(v.frame)))).toEqual(bytes(v.plain));
  }
});

it('private Loro snapshots use the same installed revision and never accept a normal workspace snapshot', async () => {
  const f = fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const keys = ok(P.keyring(ok(P.forSession(f.pair, 'A')), 0));
        const privateDoc = yield* f.bind(f.alice, keys, 'loro');
        const ordinary = yield* f.bind(f.alice, undefined, 'loro');
        const snap = { ...context, kind: 'snapshot' as const, continuationOffset: '0_1' };
        const signed = yield* privateDoc.seal({ ...input, context: snap });
        expect(yield* privateDoc.open({ ...openInput(signed), context: snap })).toEqual(
          input.plaintext
        );
        const team = yield* ordinary.seal({ ...input, context: snap });
        expect(
          Result.isFailure(
            yield* Effect.result(privateDoc.open({ ...openInput(team), context: snap }))
          )
        ).toBe(true);
        expect(yield* ordinary.open({ ...openInput(team), context: snap })).toEqual(
          input.plaintext
        );
      })
    )
  );
});
