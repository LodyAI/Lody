import { deviceByTransportKey } from '@lody/e2ee-core/protocol';
import { describe, expect, it } from 'vitest';
import { Deferred, Effect, Fiber, Result } from 'effect';
import * as Protocol from '@lody/e2ee-core/protocol';
import {
  decodeRetainedCbor,
  decodeSnapshotCbor,
  encodeSnapshotCbor,
  encodeRetainedCbor,
  type CborValue,
} from '../../src/internal/foundation/cbor';
import { decodeMachineId, encodeMachineId } from '../../src/internal/ledger/machine-id';
import * as Bytes from '../../src/internal/foundation/bytes';
import { deviceIdOf } from '../../src/internal/crypto/device-keys';
import type { DeviceKeySigner } from '../../src/internal/crypto/device-signer';
import { keyId } from '../../src/internal/foundation/identifiers';
import {
  applyOperation,
  cloneState,
  genesisState,
  inspectState,
  stateGet,
  type InternalState,
} from '../../src/internal/ledger/policy';
import {
  decodeRecord,
  hashRecordBytes,
  keyBundleCbor,
  type Operation,
} from '../../src/internal/ledger/records';
import {
  admitDeviceOperation,
  admitMemberOperation,
  genesisBody,
  initialDeclaration,
  ordinaryBody,
  signRecord,
  testDevice,
  type TestDevice,
} from '../ledger-devices';

const ok = Result.getOrThrow;
const bytes = (n: number, length = 32) => new Uint8Array(length).fill(n);
const id = (key: { toBytes(): Uint8Array }) => keyId(key.toBytes());
const owner = testDevice(1),
  bob = testDevice(2),
  oldMachine = testDevice(40),
  replacement = testDevice(41),
  otherMachine = testDevice(42);
const ownerMembership = bytes(1, 16);
const genesisRecord = signRecord(owner, genesisBody(owner, bytes(10), ownerMembership, bytes(77)));
const genesisHash = ok(Bytes.genesisHash(hashRecordBytes(genesisRecord).toBytes()));
const declarationRecord = initialDeclaration(genesisRecord, owner);
const admit = (
  target: TestDevice,
  machineId: string,
  replaces: Bytes.DeviceId | null = null
): Operation => ({
  type: 'admitDevice',
  kind: 'machine',
  keyBundle: target.bundle,
  possessionDigest: ok(Bytes.possessionDigest(bytes(0))),
  machineId,
  replaces,
});

describe('signed machine bindings and current-only state', () => {
  const signed = (view: Protocol.LedgerView, op: CborValue) =>
    signRecord(owner, ordinaryBody(view.head.toBytes(), owner, op));
  const initial = () => {
    const head = hashRecordBytes(declarationRecord);
    return ok(
      Protocol.verifyLedger({
        anchor: genesisHash,
        records: [genesisRecord, declarationRecord],
        checkpoint: { head, length: 2 },
      })
    );
  };
  const record = (
    view: Protocol.LedgerView,
    target: TestDevice,
    machine: Uint8Array,
    options: { replaces?: TestDevice | null } = {}
  ) =>
    signed(
      view,
      admitDeviceOperation(target, {
        genesis: view.genesis.toBytes(),
        membershipId: view.inspectState().owner.toBytes(),
        kind: 'machine',
        machineId: machine,
        replaces: options.replaces?.deviceId.toBytes() ?? null,
      })
    );
  const extend = (view: Protocol.LedgerView, original: Uint8Array) =>
    Protocol.extendLedger(view, [original], {
      head: hashRecordBytes(original),
      length: view.length + 1,
    });
  const snapshot = (view: Protocol.LedgerView) => {
    const proposal = ok(Protocol.prepareLedgerSnapshot(view, owner.publicKey));
    return ok(
      Protocol.verifyLedgerSnapshot({
        snapshot: ok(
          Protocol.encodeSignedSnapshot(
            proposal.bodyBytes,
            ok(Bytes.signature(owner.signBytes(proposal.signingBytes)))
          )
        ),
        trust: {
          source: 'external-confirmation',
          genesis: view.genesis,
          head: view.head,
          length: view.length,
          endorser: owner.publicKey,
          membershipId: view.inspectState().owner,
          kind: 'personal',
          role: 'owner',
          headSignature: ok(Bytes.signature(owner.signBytes(proposal.headAttestationSigningBytes))),
        },
      })
    );
  };

  it('keeps UTF-8 bytes exact without normalization, BOM stripping or surrogate repair', () => {
    for (const text of ['a'.repeat(256), 'é'.repeat(128), 'é', 'e\u0301', '\ufeffmachine', '\0']) {
      const raw = ok(encodeMachineId(text));
      expect(ok(decodeMachineId(raw))).toBe(text);
      expect(raw).toEqual(new TextEncoder().encode(text));
    }
    expect(ok(encodeMachineId('é'))).not.toEqual(ok(encodeMachineId('e\u0301')));
    for (const input of ['', 'a'.repeat(257), 'é'.repeat(129), '\ud800', '\udfff'])
      expect(Result.isFailure(encodeMachineId(input))).toBe(true);
    for (const raw of [
      new Uint8Array(),
      bytes(1, 257),
      Uint8Array.of(0xc0, 0xaf),
      Uint8Array.of(0xed, 0xa0, 0x80),
      Uint8Array.of(0xff),
    ])
      expect(Result.isFailure(decodeMachineId(raw))).toBe(true);
  });

  it('admits a machine with its exact binding, rejecting missing or malformed IDs and machine fields on personal devices', () => {
    const before = initial(),
      original = record(before, oldMachine, ok(encodeMachineId('machine')));
    const parsed = ok(decodeRecord(original)).body;
    if (parsed.type !== 'ordinary' || parsed.operation.type !== 'admitDevice')
      throw new Error('fixture');
    const common = [
      4,
      1,
      keyBundleCbor(oldMachine.bundle),
      parsed.operation.possessionDigest.toBytes(),
    ];
    for (const op of [
      common,
      [...common, new Uint8Array(), null],
      [...common, Uint8Array.of(0xff), null],
      [4, 0, ...common.slice(2), ok(encodeMachineId('machine')), null],
    ]) {
      expect(Result.isFailure(extend(before, signed(before, op)))).toBe(true);
      expect(before.length).toBe(2);
      expect(before.inspectState().devices.size).toBe(1);
    }
    expect(
      deviceByTransportKey(
        ok(extend(before, original)).inspectState(),
        oldMachine.publicKey.toBytes()
      )?.machineId
    ).toBe('machine');
  });

  it('restores exact machine bindings, then replaces atomically while preserving write/seal permission and rotation advice', () => {
    const base = initial(),
      machine = ok(encodeMachineId('machine'));
    const admitted = ok(extend(base, record(base, oldMachine, machine)));
    const retained = ok(Protocol.exportVerifiedState(admitted));
    const sources = [admitted, snapshot(admitted), ok(Protocol.restoreVerifiedState(retained))];
    const original = record(admitted, replacement, machine, {
      replaces: oldMachine,
    });
    for (const source of sources) {
      expect(
        deviceByTransportKey(source.inspectState(), oldMachine.publicKey.toBytes())?.machineId
      ).toBe('machine');
      expect(Result.isFailure(extend(source, record(source, otherMachine, machine)))).toBe(true);
      const replaced = ok(extend(source, original));
      expect(!!deviceByTransportKey(replaced.inspectState(), oldMachine.publicKey.toBytes())).toBe(
        false
      );
      expect(
        deviceByTransportKey(replaced.inspectState(), replacement.publicKey.toBytes())?.machineId
      ).toBe('machine');
      expect(
        ok(Protocol.contentPermissions(replaced, replacement.publicKey)).mayWriteDocument
      ).toBe(true);
      expect(
        ok(Protocol.contentPermissions(replaced, replacement.publicKey)).maySealNewContent
      ).toBe(true);
      expect(replaced.inspectState().epoch.rotationRequired).toBe(true);
      expect(ok(Protocol.contentPermissions(replaced, oldMachine.publicKey)).mayWriteDocument).toBe(
        false
      );
      expect(
        Result.isSuccess(Protocol.historicalContentIdentity(replaced, oldMachine.publicKey))
      ).toBe(true);
      const reopened = ok(
        Protocol.restoreVerifiedState(ok(Protocol.exportVerifiedState(replaced)))
      );
      expect(ok(Protocol.ledgerStateDigest(reopened)).toBytes()).toEqual(
        ok(Protocol.ledgerStateDigest(replaced)).toBytes()
      );
      expect(reopened.inspectState().epoch.rotationRequired).toBe(true);
    }
  });

  const BINDINGS = 9;
  it('rejects corrupted retained machine bindings without changing the earlier verified view', () => {
    const base = initial(),
      view = ok(extend(base, record(base, oldMachine, ok(encodeMachineId('machine')))));
    const saved = ok(Protocol.exportVerifiedState(view));
    for (const edit of ['missing', 'invalid-utf8', 'wrong-index'] as const) {
      const root = ok(decodeRetainedCbor(saved.bytes)) as CborValue[],
        state = root[1] as CborValue[];
      const bindings = new Uint8Array(state[BINDINGS] as Uint8Array);
      if (edit === 'missing') state[BINDINGS] = new Uint8Array();
      else if (edit === 'invalid-utf8') {
        bindings[38] = 0xff;
        state[BINDINGS] = bindings;
      } else {
        bindings.set(bytes(255, 4), 0);
        state[BINDINGS] = bindings;
      }
      expect(
        Result.isFailure(
          Protocol.restoreVerifiedState({
            ...saved,
            stateDigest: undefined,
            bytes: ok(encodeRetainedCbor(root)),
          })
        )
      ).toBe(true);
      expect(view.length).toBe(3);
    }
  });

  const countingSigner = (
    device: TestDevice,
    onSign: () => Effect.Effect<void> = () => Effect.void
  ) => {
    const calls = { count: 0 };
    const signer: DeviceKeySigner = {
      deviceId: device.ledgerSigner.deviceId,
      keyBundle: device.ledgerSigner.keyBundle,
      signControl: (ctx, message) =>
        Effect.andThen(
          Effect.andThen(
            Effect.sync(() => calls.count++),
            onSign
          ),
          device.ledgerSigner.signControl(ctx, message)
        ),
      signDevice: (domain, encoding) =>
        Effect.andThen(
          Effect.andThen(
            Effect.sync(() => calls.count++),
            onSign
          ),
          device.ledgerSigner.signDevice(domain, encoding)
        ),
    };
    return { signer, calls };
  };
  it('rejects invalid producer strings before signing any machine proof', async () => {
    const before = initial();
    const { signer, calls } = countingSigner(oldMachine);
    for (const machineId of ['', 'x'.repeat(257), '\ud800']) {
      const outcome = await Effect.runPromise(
        Effect.result(
          Protocol.prepareDeviceAdmission({
            genesis: before.genesis,
            membershipId: before.inspectState().owner,
            kind: 'machine',
            machineId,
            signer,
          })
        )
      );
      expect(Result.isFailure(outcome)).toBe(true);
    }
    expect(calls.count).toBe(0);
  });
  it('captures machine identity before a borrowed signer waits', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const before = initial(),
            entered = yield* Deferred.make<void>(),
            release = yield* Deferred.make<void>();
          const { signer } = countingSigner(oldMachine, () =>
            Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release))
          );
          const input = {
            genesis: before.genesis,
            membershipId: before.inspectState().owner,
            kind: 'machine' as const,
            machineId: 'original-machine',
            signer,
          };
          const fiber = yield* Effect.forkChild(Protocol.prepareDeviceAdmission(input));
          yield* Deferred.await(entered);
          input.machineId = 'substituted-machine';
          yield* Deferred.succeed(release, undefined);
          const original = yield* Fiber.join(fiber);
          expect(original.command.machineId).toBe('original-machine');
          const proposal = ok(
            Protocol.prepareLedgerCommand(before, owner.deviceId, original.command)
          );
          const admitted = ok(
            extend(before, yield* Protocol.signLedgerRecord(proposal, owner.ledgerSigner))
          );
          expect(
            deviceByTransportKey(admitted.inspectState(), oldMachine.publicKey.toBytes())?.machineId
          ).toBe('original-machine');
        })
      )
    );
  });
  it('rejects duplicate active machine bindings in a qualified snapshot and own retained state', () => {
    const base = initial();
    const first = ok(extend(base, record(base, oldMachine, ok(encodeMachineId('machine-a')))));
    const view = ok(extend(first, record(first, otherMachine, ok(encodeMachineId('machine-b')))));
    const change = (state: CborValue[]) => {
      const table = new Uint8Array(state[BINDINGS] as Uint8Array);
      const width = 38 + 'machine-a'.length;
      expect(table.length).toBe(2 * width);
      table.set(new TextEncoder().encode('machine-a'), 38);
      table.set(new TextEncoder().encode('machine-a'), width + 38);
      state[BINDINGS] = table;
    };
    const retained = ok(Protocol.exportVerifiedState(view)),
      root = ok(decodeRetainedCbor(retained.bytes)) as CborValue[];
    change(root[1] as CborValue[]);
    expect(
      Result.isFailure(
        Protocol.restoreVerifiedState({
          ...retained,
          stateDigest: undefined,
          bytes: ok(encodeRetainedCbor(root)),
        })
      )
    ).toBe(true);
    const proposal = ok(Protocol.prepareLedgerSnapshot(view, owner.publicKey));
    const body = ok(decodeSnapshotCbor(proposal.bodyBytes)) as CborValue[];
    const snapshotValue = ok(decodeRetainedCbor(body[5] as Uint8Array)) as CborValue[];
    change(snapshotValue);
    body[5] = ok(encodeRetainedCbor(snapshotValue));
    const changed = ok(encodeSnapshotCbor(body));
    expect(
      Result.isFailure(
        Protocol.verifyLedgerSnapshot({
          snapshot: ok(
            Protocol.encodeSignedSnapshot(
              changed,
              ok(Bytes.signature(owner.signBytes(Protocol.snapshotSigningBytes(changed))))
            )
          ),
          trust: {
            source: 'external-confirmation',
            genesis: view.genesis,
            head: view.head,
            length: view.length,
            endorser: owner.publicKey,
            membershipId: view.inspectState().owner,
            kind: 'personal',
            role: 'owner',
            headSignature: ok(
              Bytes.signature(owner.signBytes(proposal.headAttestationSigningBytes))
            ),
          },
        })
      )
    ).toBe(true);
    expect(view.inspectState().devices.size).toBe(3);
  });
});
function fixture() {
  const genesis = ok(decodeRecord(genesisRecord)).body;
  if (genesis.type !== 'genesis') throw new Error('fixture genesis');
  const hash = hashRecordBytes(genesisRecord);
  const state = genesisState(genesis, genesisHash, hash);
  const bobMembership = ok(Bytes.membershipId(bytes(2, 16)));
  const bobRecord = ok(
    decodeRecord(
      signRecord(
        owner,
        ordinaryBody(
          hash.toBytes(),
          owner,
          admitMemberOperation(bob, {
            genesis: genesisHash.toBytes(),
            membershipId: bobMembership.toBytes(),
            requestId: bytes(3, 16),
            userId: bytes(20),
            expiresAt: null,
          })
        )
      )
    )
  ).body;
  if (bobRecord.type !== 'ordinary' || bobRecord.operation.type !== 'admitMember')
    throw new Error('fixture member');
  ok(applyOperation(state, bobRecord, deviceIdOf));
  const run = (operation: Operation, signer = owner.deviceId, target = state) =>
    applyOperation(target, { type: 'ordinary', previousHash: hash, signer, operation }, deviceIdOf);
  return { state, run, owner: owner.deviceId, bob: bob.deviceId, bobMembership };
}
function evidence(state: InternalState) {
  return {
    ...inspectState(state),
    machines: [...state.machineDevices],
    history: [...state.deviceHistory],
    usedKeys: [...state.usedComponentKeys],
  };
}

describe('machine binding authorization transitions (wire encoding independent)', () => {
  it('reserves a machineId across all members and leaves a rejected branch unchanged', () => {
    const f = fixture();
    ok(f.run(admit(oldMachine, 'machine-1')));
    const before = evidence(f.state);
    const branch = cloneState(f.state);
    expect(Result.isFailure(f.run(admit(otherMachine, 'machine-1'), f.bob, branch))).toBe(true);
    expect(evidence(branch)).toEqual(before);
    expect(evidence(f.state)).toEqual(before);
  });

  it('atomically replaces only the exact active key, preserves history and retains rotation advice', () => {
    const f = fixture();
    ok(f.run(admit(oldMachine, 'machine-1')));
    const original = evidence(f.state),
      branch = cloneState(f.state);
    ok(f.run(admit(replacement, 'machine-1', oldMachine.deviceId), f.owner, branch));
    expect(evidence(f.state)).toEqual(original);
    expect(stateGet(branch.devices, id(oldMachine.publicKey))).toBeUndefined();
    expect(stateGet(branch.devices, id(replacement.publicKey))?.machineId).toBe('machine-1');
    expect(stateGet(branch.deviceHistory, id(oldMachine.deviceId))?.machineId).toBe('machine-1');
    expect(stateGet(branch.machineDevices, 'machine-1')).toBe(id(replacement.deviceId));
    expect(branch.epoch.rotationRequired).toBe(true);
    expect(Result.isFailure(f.run(admit(oldMachine, 'machine-2'), f.owner, branch))).toBe(true);
  });

  it('does not let another member replace a machine, even when that member is Owner', () => {
    const f = fixture();
    ok(f.run(admit(oldMachine, 'machine-1'), f.bob));
    const before = evidence(f.state);
    const result = f.run(admit(replacement, 'machine-1', oldMachine.deviceId));
    expect(Result.isFailure(result) && result.failure.code).toBe('unauthorized');
    expect(evidence(f.state)).toEqual(before);
  });

  it.each(['wrong-id', 'wrong-key', 'retired-key'] as const)(
    'refuses %s replacements before changing either identity',
    (kind) => {
      const f = fixture();
      ok(f.run(admit(oldMachine, 'machine-1')));
      if (kind === 'retired-key') ok(f.run({ type: 'revokeDevice', target: oldMachine.deviceId }));
      const before = evidence(f.state);
      expect(
        Result.isFailure(
          f.run(
            admit(
              replacement,
              kind === 'wrong-id' ? 'machine-2' : 'machine-1',
              kind === 'wrong-key' ? otherMachine.deviceId : oldMachine.deviceId
            )
          )
        )
      ).toBe(true);
      expect(evidence(f.state)).toEqual(before);
    }
  );

  it('releases an active binding on revoke while preserving historical key non-reuse', () => {
    const f = fixture();
    ok(f.run(admit(oldMachine, 'machine-1')));
    ok(f.run({ type: 'revokeDevice', target: oldMachine.deviceId }));
    expect(stateGet(f.state.machineDevices, 'machine-1')).toBeUndefined();
    ok(f.run(admit(replacement, 'machine-1')));
    expect(f.state.epoch.rotationRequired).toBe(true);
    expect(stateGet(f.state.deviceHistory, id(oldMachine.deviceId))).toBeDefined();
    expect(Result.isFailure(f.run(admit(oldMachine, 'machine-2')))).toBe(true);
  });

  it('releases removed-member bindings without resurrecting the removed device', () => {
    const f = fixture();
    ok(f.run(admit(oldMachine, 'machine-1'), f.bob));
    const member = f.bobMembership;
    ok(
      f.run({
        type: 'removeMemberAndPublishEpoch',
        membershipId: member,
        epoch: ok(Bytes.epochNumber(1)),
        commitment: ok(Bytes.epochCommitment(bytes(99))),
        previousEpochKey: bytes(9, 72),
      })
    );
    expect(stateGet(f.state.machineDevices, 'machine-1')).toBeUndefined();
    expect(stateGet(f.state.devices, id(oldMachine.publicKey))).toBeUndefined();
    ok(f.run(admit(replacement, 'machine-1')));
    expect(stateGet(f.state.deviceHistory, id(oldMachine.deviceId))).toBeDefined();
  });
});
