import { deviceByTransportKey } from '@lody/e2ee-core/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Deferred, Effect, Fiber, Result } from 'effect';
import * as P from '@lody/e2ee-core/protocol';
import { admitMachineSharingFrame } from '@lody/e2ee-core/host';
import { envelopeFixture } from './keys/fixture';
import type { TestDevice } from './ledger-devices';
import { HashMap } from 'effect';
import { internalViewState } from '../src/internal/ledger/replay';
import type { InternalState } from '../src/internal/ledger/policy';
import type { DeviceKind } from '../src/internal/ledger/records';
import { deriveXWingPublicKey } from '../src/internal/crypto/xwing';
import { disposeEpochKey, epochKey as importEpochKey } from '../src/internal/foundation/epoch-key';
import {
  decodeMachineSharingCbor,
  decodeMachineSharingOuterCbor,
  encodeMachineSharingCbor,
  encodeMachineSharingOuterCbor,
} from '../src/internal/foundation/cbor';
import { encodeRetainedStateV7, type RetainedStateV7 } from '../src/internal/ledger/state-v7';
import { componentKeyDigests } from '../src/internal/ledger/policy';
import { deviceKeyBundle, type DeviceKeyBundle } from '../src/internal/crypto/device-keys';
import { decodeCbor } from '../src/internal/foundation/cbor';
import policyOfferV2Vector from './policy-offer-v2-vector.json';

const ok = Result.getOrThrow;
const hex = (value: { toBytes(): Uint8Array }) => Buffer.from(value.toBytes()).toString('hex');
const filled = (n: number, size = 32) => new Uint8Array(size).fill(n);
const xwingPk = (n: number) => deriveXWingPublicKey(filled(n))!;
const failure = (value: Result.Result<unknown, { code: string }>) =>
  Result.isFailure(value) ? value.failure.code : 'accepted';
const resultOf = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(effect));
const admit = (input: Parameters<typeof admitMachineSharingFrame>[0]) =>
  resultOf(admitMachineSharingFrame(input));
const openPolicyP = (input: Parameters<typeof P.openMachineSharingPolicy>[0]) =>
  resultOf(P.openMachineSharingPolicy(input));
const openPolicyR = (input: Parameters<typeof P.openMachineSharingPolicy>[0]) =>
  Effect.result(P.openMachineSharingPolicy(input));
const deviceHex = (signer: P.DeviceKeySigner) => Buffer.from(signer.deviceId).toString('hex');
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach((f) => f());
  vi.restoreAllMocks();
});

async function fixture() {
  let nonce = 0;
  vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((out) => {
    (out as Uint8Array).fill(++nonce);
    return out;
  });
  const f = envelopeFixture(1);
  cleanup.push(() => disposeEpochKey(f.secret));
  let view = f.view();
  const records: Uint8Array[] = f.records();
  const command = async (intent: P.LedgerCommand, signer: TestDevice = f.owner) => {
    const prepared = ok(P.prepareLedgerCommand(view, signer.deviceId, intent));
    const original = await Effect.runPromise(P.signLedgerRecord(prepared, signer.ledgerSigner));
    records.push(original);
    view = ok(
      P.extendLedger(view, [original], {
        head: P.hashRecordBytes(original),
        length: view.length + 1,
      })
    );
  };
  const bob = f.ed(20, xwingPk(120)),
    second = f.ed(21, xwingPk(121)),
    recovery = f.ed(22, xwingPk(122));
  const bobMembership = ok(P.Bytes.membershipId(filled(20, 16)));
  const request = await Effect.runPromise(
    P.prepareMemberJoin({
      genesis: view.genesis,
      requestId: ok(P.Bytes.requestId(filled(20, 16))),
      userId: ok(P.Bytes.userId(filled(20))),
      expiresAt: null,
      signer: bob.ledgerSigner,
    })
  );
  await command({ _tag: 'AdmitMember', membershipId: bobMembership, request: request.request });
  for (const [target, kind] of [
    [second, 'personal'],
    [recovery, 'recovery'],
  ] as const) {
    await command(
      (
        await Effect.runPromise(
          P.prepareDeviceAdmission({
            genesis: view.genesis,
            membershipId: view.inspectState().owner,
            kind,
            signer: target.ledgerSigner,
          })
        )
      ).command
    );
  }
  const machineGeneration = (device = f.phone.publicKey) => {
    const byKey = new Map<string, P.MachineSharingAdmission & { replaces: string | null }>();
    records.forEach((record, i) => {
      const body = ok(P.decodeRecord(record)).body;
      if (
        body.type === 'ordinary' &&
        body.operation.type === 'admitDevice' &&
        body.operation.kind === 'machine'
      )
        byKey.set(hex(ok(P.Bytes.deviceId(P.deviceIdOf(body.operation.keyBundle)))), {
          record,
          length: i + 1,
          replaces: body.operation.replaces ? hex(body.operation.replaces) : null,
        });
    });
    const admissionChain: P.MachineSharingAdmission[] = [];
    let key: string | null = hex(deviceByTransportKey(view.inspectState(), device)!.deviceId);
    while (key !== null) {
      const step: P.MachineSharingAdmission & { replaces: string | null } = byKey.get(key)!;
      admissionChain.unshift(step);
      key = step.replaces;
    }
    return ok(
      P.verifyMachineSharingGeneration({
        ledger: view,
        machineId: 'fixture-machine',
        device,
        admissionChain,
      })
    );
  };
  const generation = machineGeneration();
  const binding: P.MachineSharingBinding = {
    workspaceId: 'workspace-a',
    generation: generation.generation,
    genesisHash: hex(view.genesis),
    machineId: 'fixture-machine',
    ownerMembershipId: hex(view.inspectState().owner),
  };
  const scope = ok(P.machineSharingContentScope(binding, 0));
  const key = ok(P.deriveDocumentKey(scope, f.secret));
  cleanup.push(() => P.disposeDocumentKey(key));
  const policy: P.MachineSharingPolicy = {
    ...binding,
    revision: 1,
    previousDigest: null,
    requestId: '31'.repeat(16),
    sharedWithTeam: true,
    projects: ['project-a'],
    sessions: [],
    signer: hex(f.owner.deviceId),
    issuedAt: 1234,
  };
  const seal = (body = policy, signer = f.owner.ledgerSigner) =>
    Effect.runPromise(
      P.sealMachineSharingPolicy({
        machineGeneration: generation,
        policy: body,
        epoch: 0,
        documentKey: key,
        signer,
        ledger: () => Effect.succeed(view),
      })
    );
  const open = (frame: Uint8Array, previous: P.MachineSharingHead | null = null, revision = 1) =>
    resultOf(
      P.openMachineSharingPolicy({
        machineGeneration: generation,
        ledger: view,
        binding,
        epoch: 0,
        documentKey: key,
        frame,
        expectedHead: { revision, digest: ok(P.machineSharingDigest(frame)) },
        previous,
      })
    );
  const authorize = (
    evidence: P.VerifiedMachineSharingPolicy | null,
    signer = bob.publicKey,
    localProjectId?: string
  ) =>
    P.authorizeMachineExecution({
      machineGeneration: generation,
      ledger: view,
      policy: evidence,
      signer,
      target: {
        workspaceId: binding.workspaceId,
        genesisHash: binding.genesisHash,
        machineId: binding.machineId,
        generation: binding.generation,
        device: f.phone.publicKey,
      },
      localProjectId,
    });
  return {
    ...f,
    bob,
    bobMembership,
    second,
    recovery,
    binding,
    machineGeneration,
    generation,
    scope,
    key,
    policy,
    seal,
    open,
    authorize,
    command,
    current: () => view,
    ledgerRecords: () => records,
  };
}

describe('owner-signed complete machine sharing policies', () => {
  it('shares and revokes one conversation without enabling machine execution', async () => {
    const f = await fixture();
    const initial = { sharedWithTeam: false, projects: [], sessions: [] };
    const shared = ok(
      P.updateMachineSharingState(initial, {
        kind: 'session',
        sessionId: 'session-a',
        level: 'read',
      })
    );
    expect(shared).toEqual({
      ...initial,
      sessions: [{ sessionId: 'session-a', audience: 'team' as const, level: 'read' }],
    });
    const body = { ...f.policy, ...shared };
    const encoded = ok(P.encodeMachineSharingPolicy(body));
    expect((ok(decodeMachineSharingCbor(encoded)) as P.CborValue[])[0]).toBe(4);
    const verified = ok(await f.open(await f.seal(body)));
    expect(verified.inspect().sessions).toEqual(shared.sessions);
    expect(f.authorize(verified)).toEqual({ allowed: false, reason: 'machine-not-shared' });
    expect(
      ok(
        P.updateMachineSharingState(shared, {
          kind: 'session',
          sessionId: 'session-a',
          level: null,
        })
      )
    ).toEqual(initial);
    await expect(f.seal(body, f.bob.ledgerSigner)).rejects.toMatchObject({
      code: 'policy-signer-ineligible',
    });
  });

  it('rejects duplicate or unsupported conversation grants and isolates inspected grants', async () => {
    const f = await fixture();
    const sessions = [
      { sessionId: 'session-a', audience: 'team' as const, level: 'read' as const },
    ];
    for (const invalid of [
      [...sessions, ...sessions],
      [{ sessionId: '', level: 'read' }],
      [{ sessionId: 'a', level: 'write' }],
    ]) {
      expect(
        Result.isFailure(
          P.encodeMachineSharingPolicy({ ...f.policy, sessions: invalid } as P.MachineSharingPolicy)
        )
      ).toBe(true);
    }
    const verified = ok(await f.open(await f.seal({ ...f.policy, sessions })));
    (verified.inspect().sessions[0] as { sessionId: string }).sessionId = 'changed';
    expect(verified.inspect().sessions).toEqual(sessions);
  });

  it('preserves project records while applying the existing atomic switch semantics', () => {
    const privateState = { sharedWithTeam: false, projects: [], sessions: [] };
    const enabled = ok(
      P.updateMachineSharingState(privateState, {
        kind: 'project',
        localProjectId: 'project-a',
        sharedWithTeam: true,
      })
    );
    expect(enabled).toEqual({ sharedWithTeam: true, projects: ['project-a'], sessions: [] });
    const disabled = ok(
      P.updateMachineSharingState(enabled, { kind: 'machine', sharedWithTeam: false })
    );
    expect(disabled).toEqual({ sharedWithTeam: false, projects: ['project-a'], sessions: [] });
    expect(
      ok(
        P.updateMachineSharingState(enabled, {
          kind: 'project',
          localProjectId: 'project-a',
          sharedWithTeam: false,
        })
      )
    ).toEqual({ sharedWithTeam: true, projects: [], sessions: [] });
    expect(privateState).toEqual({ sharedWithTeam: false, projects: [], sessions: [] });
  });
  it('retains independent team/member audiences canonically and removes only the selected grant', async () => {
    const f = await fixture();
    const initial = { sharedWithTeam: false, projects: [], sessions: [] };
    const individual = ok(
      P.updateMachineSharingState(initial, {
        kind: 'session',
        sessionId: 'root',
        audience: { userId: 'reader' },
        level: 'read',
      })
    );
    const all = ok(
      P.updateMachineSharingState(individual, {
        kind: 'session',
        sessionId: 'root',
        audience: 'team',
        level: 'read',
      })
    );
    expect(all.sessions).toHaveLength(2);
    const policy = { ...f.policy, ...all };
    const wire = ok(P.encodeMachineSharingPolicy(policy));
    const reordered = { ...policy, sessions: [...policy.sessions].reverse() };
    expect(ok(P.encodeMachineSharingPolicy(reordered))).toEqual(wire);
    expect(ok(await f.open(await f.seal(policy))).inspect().sessions).toEqual(all.sessions);
    expect(
      ok(
        P.updateMachineSharingState(all, {
          kind: 'session',
          sessionId: 'root',
          audience: 'team',
          level: null,
        })
      )
    ).toEqual(individual);
    expect(
      ok(
        P.updateMachineSharingState(all, {
          kind: 'session',
          sessionId: 'root',
          audience: { userId: 'reader' },
          level: null,
        })
      ).sessions
    ).toEqual([{ sessionId: 'root', audience: 'team', level: 'read' }]);
    expect(
      Result.isFailure(
        P.encodeMachineSharingPolicy({ ...policy, sessions: [...all.sessions, all.sessions[0]!] })
      )
    ).toBe(true);
    expect(
      Result.isFailure(
        P.encodeMachineSharingPolicy({
          ...policy,
          sessions: [{ sessionId: 'root', level: 'read' } as never],
        })
      )
    ).toBe(true);
  });

  it('round trips canonical state and keeps projects independent of the machine switch', async () => {
    const f = await fixture();
    const body = { ...f.policy, projects: ['project-z', 'project-a'], sharedWithTeam: false };
    const encoded = ok(P.encodeMachineSharingPolicy(body));
    expect(ok(P.decodeMachineSharingPolicy(encoded))).toEqual({
      ...body,
      projects: ['project-a', 'project-z'],
    });
    expect(
      ok(P.encodeMachineSharingPolicy({ ...body, projects: [...body.projects].reverse() }))
    ).toEqual(encoded);
    const verified = ok(await f.open(await f.seal(body)));
    expect(f.authorize(verified, f.bob.publicKey, 'project-a')).toEqual({
      allowed: false,
      reason: 'machine-not-shared',
    });
    expect(f.authorize(null, f.owner.publicKey, 'private-project')).toEqual({
      allowed: true,
      reason: 'owner',
    });
  });

  it('requires both switches for cross-member projects and accepts future qualified members', async () => {
    const f = await fixture();
    const verified = ok(await f.open(await f.seal()));
    expect(f.authorize(verified)).toEqual({ allowed: true, reason: 'team' });
    expect(f.authorize(verified, f.bob.publicKey, 'project-a')).toEqual({
      allowed: true,
      reason: 'team',
    });
    expect(f.authorize(verified, f.bob.publicKey, 'project-b')).toEqual({
      allowed: false,
      reason: 'project-not-shared',
    });
    expect(f.authorize(null)).toEqual({ allowed: false, reason: 'policy-unavailable' });
    const future = f.ed(23, xwingPk(123)),
      futureMembership = ok(P.Bytes.membershipId(filled(23, 16)));
    const request = await Effect.runPromise(
      P.prepareMemberJoin({
        genesis: f.current().genesis,
        requestId: ok(P.Bytes.requestId(filled(23, 16))),
        userId: ok(P.Bytes.userId(filled(23))),
        expiresAt: null,
        signer: future.ledgerSigner,
      })
    );
    await f.command({
      _tag: 'AdmitMember',
      membershipId: futureMembership,
      request: request.request,
    });
    expect(f.authorize(verified, future.publicKey).allowed).toBe(true);
    await f.command({ _tag: 'SetRole', membershipId: f.bobMembership, role: 'admin' });
    expect(f.authorize(verified).allowed).toBe(true);
    await f.command({ _tag: 'SetRole', membershipId: f.bobMembership, role: 'guest' });
    expect(f.authorize(verified)).toEqual({ allowed: false, reason: 'requester-ineligible' });
    expect(f.authorize(verified, f.recovery.publicKey)).toEqual({
      allowed: false,
      reason: 'requester-ineligible',
    });
  });

  it('allows only known requester and target device kinds, refusing a future kind', async () => {
    const f = await fixture();
    const evidence = ok(await f.open(await f.seal()));
    expect(f.authorize(evidence, f.bob.publicKey, 'project-a')).toEqual({
      allowed: true,
      reason: 'team',
    });
    const asFutureKind = (device: TestDevice) => {
      const state = internalViewState(f.current()) as InternalState;
      const key = hex(device.publicKey);
      const row = HashMap.get(state.devices, key);
      if (row._tag !== 'Some') throw new Error('fixture device');
      state.devices = HashMap.set(state.devices, key, {
        ...row.value,
        kind: 'observer' as DeviceKind,
      });
      return () => {
        state.devices = HashMap.set(state.devices, key, row.value);
      };
    };
    let restore = asFutureKind(f.bob);
    expect(ok(P.contentPermissions(f.current(), f.bob.publicKey)).mayWriteDocument).toBe(false);
    expect(f.authorize(evidence, f.bob.publicKey, 'project-a')).toEqual({
      allowed: false,
      reason: 'requester-ineligible',
    });
    restore();
    restore = asFutureKind(f.phone);
    expect(f.authorize(evidence, f.bob.publicKey, 'project-a')).toEqual({
      allowed: false,
      reason: 'target-ineligible',
    });
    restore();
  });

  it('rejects workspace, genesis, machine, ownership and signer substitutions', async () => {
    const f = await fixture(),
      frame = await f.seal();
    const head = { revision: 1, digest: ok(P.machineSharingDigest(frame)) };
    for (const change of [
      { workspaceId: 'other' },
      { genesisHash: '99'.repeat(32) },
      { machineId: 'other' },
      { ownerMembershipId: '99'.repeat(16) },
    ]) {
      expect(
        Result.isFailure(
          await openPolicyP({
            machineGeneration: f.generation,
            ledger: f.current(),
            binding: { ...f.binding, ...change },
            epoch: 0,
            documentKey: f.key,
            frame,
            expectedHead: head,
            previous: null,
          })
        )
      ).toBe(true);
    }
    for (const signer of [f.bob.ledgerSigner, f.phone.ledgerSigner, f.recovery.ledgerSigner]) {
      const outcome = await Effect.runPromise(
        Effect.result(
          P.sealMachineSharingPolicy({
            machineGeneration: f.generation,
            policy: { ...f.policy, signer: deviceHex(signer) },
            epoch: 0,
            documentKey: f.key,
            signer,
            ledger: () => Effect.succeed(f.current()),
          })
        )
      );
      expect(failure(outcome)).toBe('policy-signer-ineligible');
    }
    const verified = ok(await f.open(frame));
    expect(
      P.authorizeMachineExecution({
        machineGeneration: f.generation,
        ledger: f.current(),
        policy: verified,
        signer: f.bob.publicKey,
        target: {
          workspaceId: 'workspace-a',
          genesisHash: f.binding.genesisHash,
          generation: f.binding.generation,
          machineId: 'wrong',
          device: f.phone.publicKey,
        },
      })
    ).toEqual({ allowed: false, reason: 'target-ineligible' });
    expect(f.authorize({ ...verified } as P.VerifiedMachineSharingPolicy)).toEqual({
      allowed: false,
      reason: 'policy-unverified',
    });
  });

  it('retains server-accepted policies after signer revocation without allowing new signing', async () => {
    const f = await fixture(),
      original = await f.seal({ ...f.policy, projects: ['project-a', 'project-z'] });
    const verified = ok(await f.open(original));
    await f.command({ _tag: 'RevokeDevice', target: f.owner.deviceId }, f.second);
    expect(f.authorize(verified)).toEqual({ allowed: true, reason: 'team' });
    expect(ok(await f.open(original)).inspect().projects).toEqual(['project-a', 'project-z']);
    await expect(f.seal()).rejects.toMatchObject({ code: 'policy-signer-ineligible' });
    const next = {
      ...f.policy,
      revision: verified.head.revision + 1,
      previousDigest: verified.head.digest,
      requestId: '32'.repeat(16),
      signer: hex(f.second.deviceId),
    };
    const current = ok(await f.open(await f.seal(next, f.second.ledgerSigner), verified.head, 2));
    expect(f.authorize(current).allowed).toBe(true);
    expect(current.inspect().projects).toEqual(['project-a']);
  });

  it('rejects a retired machine key while preserving policy across same-member replacement', async () => {
    const f = await fixture(),
      verified = ok(await f.open(await f.seal()));
    const replacement = f.ed(24, xwingPk(124));
    const admission = await Effect.runPromise(
      P.prepareDeviceAdmission({
        genesis: f.current().genesis,
        membershipId: f.current().inspectState().owner,
        kind: 'machine',
        machineId: f.binding.machineId,
        signer: replacement.ledgerSigner,
      })
    );
    await f.command({ ...admission.command, replaces: f.phone.deviceId });
    expect(f.machineGeneration(replacement.publicKey).generation).toBe(f.binding.generation);
    expect(f.authorize(verified)).toEqual({ allowed: false, reason: 'target-ineligible' });
    expect(
      P.authorizeMachineExecution({
        ledger: f.current(),
        policy: verified,
        signer: f.bob.publicKey,
        machineGeneration: f.machineGeneration(replacement.publicKey),
        target: { ...f.binding, device: replacement.publicKey },
      })
    ).toEqual({ allowed: true, reason: 'team' });
  });

  it('fences old intents/evidence after remove and same-member readmission, then bootstraps a new revision-one resource without old policy history', async () => {
    const f = await fixture(),
      oldFrame = await f.seal(),
      oldPolicy = ok(await f.open(oldFrame));
    const pending = await f.seal({
      ...f.policy,
      revision: 2,
      previousDigest: oldPolicy.head.digest,
      requestId: '42'.repeat(16),
    });
    await f.command({ _tag: 'RevokeDevice', target: f.phone.deviceId });
    const machine = f.ed(27, xwingPk(127));
    await f.command(
      (
        await Effect.runPromise(
          P.prepareDeviceAdmission({
            genesis: f.current().genesis,
            membershipId: f.current().inspectState().owner,
            kind: 'machine',
            machineId: f.binding.machineId,
            signer: machine.ledgerSigner,
          })
        )
      ).command
    );
    const generation = f.machineGeneration(machine.publicKey);
    expect(generation.generation).not.toBe(f.binding.generation);
    const binding = { ...f.binding, generation: generation.generation };
    const target = { ...binding, device: machine.publicKey };
    const authorize = (policy: P.VerifiedMachineSharingPolicy | null) =>
      P.authorizeMachineExecution({
        ledger: f.current(),
        machineGeneration: generation,
        target,
        signer: f.bob.publicKey,
        policy,
        localProjectId: 'project-a',
      });
    expect(authorize(oldPolicy)).toEqual({ allowed: false, reason: 'policy-binding-mismatch' });
    expect(authorize(null)).toEqual({ allowed: false, reason: 'policy-unavailable' });
    expect(
      Result.isFailure(
        await admit({
          ledger: f.current(),
          binding: f.binding,
          machineGeneration: generation,
          epoch: 0,
          frame: pending,
          authenticatedDevice: f.owner.publicKey,
        })
      )
    ).toBe(true);
    expect(
      Result.isFailure(
        await admit({
          ledger: f.current(),
          binding,
          machineGeneration: generation,
          epoch: 0,
          frame: pending,
          authenticatedDevice: f.owner.publicKey,
        })
      )
    ).toBe(true);
    expect(
      Result.isFailure(
        await openPolicyP({
          ledger: f.current(),
          binding: f.binding,
          machineGeneration: f.generation,
          epoch: 0,
          frame: oldFrame,
          documentKey: f.key,
          expectedHead: oldPolicy.head,
          previous: null,
        })
      )
    ).toBe(true);
    const scope = ok(P.machineSharingContentScope(binding, 0));
    expect(scope.resource).not.toBe(f.scope.resource);
    const key = ok(P.deriveDocumentKey(scope, f.secret));
    cleanup.push(() => P.disposeDocumentKey(key));
    const policy = {
      ...f.policy,
      ...binding,
      sharedWithTeam: false,
      projects: [],
      revision: 1,
      previousDigest: null,
      requestId: '43'.repeat(16),
    };
    const seal = (body: P.MachineSharingPolicy) =>
      Effect.runPromise(
        P.sealMachineSharingPolicy({
          policy: body,
          machineGeneration: generation,
          epoch: 0,
          documentKey: key,
          signer: f.owner.ledgerSigner,
          ledger: () => Effect.succeed(f.current()),
        })
      );
    const open = (frame: Uint8Array, previous: P.MachineSharingHead | null, revision: number) =>
      openPolicyP({
        ledger: f.current(),
        binding,
        machineGeneration: generation,
        epoch: 0,
        documentKey: key,
        frame,
        previous,
        expectedHead: { revision, digest: ok(P.machineSharingDigest(frame)) },
      });
    const first = ok(await open(await seal(policy), null, 1));
    expect(authorize(first)).toEqual({ allowed: false, reason: 'machine-not-shared' });
    const shared = {
      ...policy,
      ...ok(
        P.updateMachineSharingState(policy, {
          kind: 'project',
          localProjectId: 'project-a',
          sharedWithTeam: true,
        })
      ),
      revision: 2,
      previousDigest: first.head.digest,
      requestId: '44'.repeat(16),
    };
    expect(authorize(ok(await open(await seal(shared), first.head, 2)))).toEqual({
      allowed: true,
      reason: 'team',
    });
  });

  it('requires ledger-included initial admission and an unbroken replacement chain, never a server generation hint', async () => {
    const f = await fixture(),
      root = { record: f.records()[2]!, length: 3 };
    expect(
      ok(
        P.verifyMachineSharingGeneration({
          ledger: f.current(),
          machineId: f.binding.machineId,
          device: f.phone.publicKey,
          admissionChain: [root],
        })
      ).generation
    ).toBe(f.binding.generation);
    const corrupted = root.record.slice();
    const compact = ok(P.restoreVerifiedState(ok(P.exportVerifiedState(f.current()))));
    expect(
      Result.isSuccess(
        P.verifyMachineSharingGeneration({
          ledger: compact,
          machineId: f.binding.machineId,
          device: f.phone.publicKey,
          admissionChain: [root],
        })
      )
    ).toBe(true);
    corrupted[8]! ^= 1;
    for (const admissionChain of [
      [],
      [{ ...root, length: 4 }],
      [{ ...root, record: corrupted }],
      [root, root],
    ])
      expect(
        Result.isFailure(
          P.verifyMachineSharingGeneration({
            ledger: f.current(),
            machineId: f.binding.machineId,
            device: f.phone.publicKey,
            admissionChain,
          })
        )
      ).toBe(true);
    const frame = await f.seal();
    expect(
      Result.isSuccess(
        await openPolicyP({
          ledger: compact,
          binding: f.binding,
          machineGeneration: f.machineGeneration(),
          epoch: 0,
          documentKey: f.key,
          frame,
          previous: null,
          expectedHead: { revision: 1, digest: ok(P.machineSharingDigest(frame)) },
        })
      )
    ).toBe(true);
    expect(
      Result.isFailure(
        await admit({
          ledger: f.current(),
          binding: f.binding,
          machineGeneration: { ...f.generation } as P.VerifiedMachineSharingGeneration,
          epoch: 0,
          frame,
          authenticatedDevice: f.owner.publicKey,
        })
      )
    ).toBe(true);
  });

  it('qualifies a machine generation identically before and after restart when the replacing device was later revoked', async () => {
    const f = await fixture();
    const replacement = f.ed(23, xwingPk(123));
    const admission = await Effect.runPromise(
      P.prepareDeviceAdmission({
        genesis: f.current().genesis,
        membershipId: f.current().inspectState().owner,
        kind: 'machine',
        machineId: 'fixture-machine',
        signer: replacement.ledgerSigner,
      })
    );
    await f.command({ ...admission.command, replaces: f.phone.deviceId }, f.second);
    const replacedAt = f.current().length;
    await f.command({ _tag: 'RevokeDevice', target: f.second.deviceId });
    const admissionChain = [
      { record: f.ledgerRecords()[2]!, length: 3 },
      { record: f.ledgerRecords()[replacedAt - 1]!, length: replacedAt },
    ];
    const qualify = (ledger: P.LedgerView) =>
      P.verifyMachineSharingGeneration({
        ledger,
        machineId: 'fixture-machine',
        device: replacement.publicKey,
        admissionChain,
      });
    const live = f.current();
    const restarted = ok(P.restoreVerifiedState(ok(P.exportVerifiedState(live))));
    expect(ok(qualify(live)).generation).toBe(f.binding.generation);
    expect(ok(qualify(restarted)).generation).toBe(f.binding.generation);
  });

  it('refuses policies from a newer ledger on an older/forged view and never trusts detached state', async () => {
    const f = await fixture(),
      before = f.current();
    await f.command({ _tag: 'SetRole', membershipId: f.bobMembership, role: 'admin' });
    const verified = ok(await f.open(await f.seal()));
    const input = {
      machineGeneration: f.generation,
      policy: verified,
      signer: f.bob.publicKey,
      target: { ...f.binding, device: f.phone.publicKey },
    };
    expect(P.authorizeMachineExecution({ ...input, ledger: before })).toEqual({
      allowed: false,
      reason: 'policy-ledger-conflict',
    });
    expect(P.authorizeMachineExecution({ ...input, ledger: { ...f.current() } })).toEqual({
      allowed: false,
      reason: 'ledger-unverified',
    });
    const detached = verified.inspect();
    (detached.projects as string[]).push('private');
    expect(f.authorize(verified, f.bob.publicKey, 'private').allowed).toBe(false);
    expect(
      P.authorizeMachineExecution({
        ...input,
        machineGeneration: f.generation,
        ledger: f.current(),
        target: { ...input.target, workspaceId: 'other' },
      })
    ).toEqual({ allowed: false, reason: 'policy-binding-mismatch' });
    expect(f.authorize(verified, f.bob.publicKey, '')).toEqual({
      allowed: false,
      reason: 'invalid-project',
    });
  });

  it('does not let a removed and rejoined owner inherit the old machine policy', async () => {
    const f = await fixture(),
      verified = ok(await f.open(await f.seal()));
    const retiredMembership = f.current().inspectState().owner;
    await f.command({ _tag: 'TransferOwner', successorMembershipId: f.bobMembership });
    await f.command({ _tag: 'DeclareCapabilities', capabilities: [1] }, f.bob);
    await f.command({ _tag: 'RemoveMember', membershipId: retiredMembership }, f.bob);
    expect(f.authorize(verified)).toEqual({ allowed: false, reason: 'target-ineligible' });
    const rejoined = f.ed(25, xwingPk(125)),
      machine = f.ed(26, xwingPk(126)),
      newMembership = ok(P.Bytes.membershipId(filled(25, 16)));
    const request = await Effect.runPromise(
      P.prepareMemberJoin({
        genesis: f.current().genesis,
        requestId: ok(P.Bytes.requestId(filled(25, 16))),
        userId: ok(P.Bytes.userId(filled(10))),
        expiresAt: null,
        signer: rejoined.ledgerSigner,
      })
    );
    await f.command(
      { _tag: 'AdmitMember', membershipId: newMembership, request: request.request },
      f.bob
    );
    const admission = await Effect.runPromise(
      P.prepareDeviceAdmission({
        genesis: f.current().genesis,
        membershipId: newMembership,
        kind: 'machine',
        machineId: f.binding.machineId,
        signer: machine.ledgerSigner,
      })
    );
    await f.command(admission.command, rejoined);
    const input = {
      machineGeneration: f.machineGeneration(machine.publicKey),
      ledger: f.current(),
      signer: f.bob.publicKey,
      target: {
        ...f.binding,
        generation: f.machineGeneration(machine.publicKey).generation,
        device: machine.publicKey,
      },
    };
    expect(P.authorizeMachineExecution({ ...input, policy: verified })).toEqual({
      allowed: false,
      reason: 'policy-binding-mismatch',
    });
    expect(P.authorizeMachineExecution({ ...input, policy: null })).toEqual({
      allowed: false,
      reason: 'policy-unavailable',
    });
    expect(
      P.authorizeMachineExecution({ ...input, policy: null, signer: rejoined.publicKey })
    ).toEqual({ allowed: true, reason: 'owner' });
  });

  it('accepts latest revisions and enforces idempotent and fork/rollback pins', async () => {
    const f = await fixture(),
      original = await f.seal(),
      first = ok(await f.open(original));
    expect(Result.isSuccess(await f.open(original, first.head))).toBe(true);
    const close = {
      ...f.policy,
      revision: 2,
      previousDigest: first.head.digest,
      sharedWithTeam: false,
    };
    const nextFrame = await f.seal(close),
      next = ok(await f.open(nextFrame, first.head, 2));
    expect(f.authorize(next)).toEqual({ allowed: false, reason: 'machine-not-shared' });
    expect(failure(await f.open(original, next.head))).toBe('policy-version-conflict');
    expect(Result.isSuccess(await f.open(nextFrame, null, 2))).toBe(true);
    expect(failure(await f.open(await f.seal(), first.head))).toBe('policy-version-conflict');
    expect(
      Result.isSuccess(
        await f.open(await f.seal({ ...close, previousDigest: '77'.repeat(32) }), first.head, 2)
      )
    ).toBe(true);
    expect(
      Result.isSuccess(await f.open(await f.seal({ ...close, revision: 3 }), first.head, 3))
    ).toBe(true);
  });

  it('isolates the business purpose from ordinary documents and detects signature/AEAD damage', async () => {
    const f = await fixture(),
      plaintext = ok(P.encodeMachineSharingPolicy(f.policy));
    const ordinary = await Effect.runPromise(
      P.sealDocument({
        scope: f.scope,
        documentKey: f.key,
        signer: f.owner.ledgerSigner,
        ledger: () => Effect.succeed(f.current()),
        plaintext,
      })
    );
    expect(Result.isFailure(await f.open(ordinary))).toBe(true);
    const original = await f.seal();
    for (const position of [50, original.length - 1]) {
      const damaged = original.slice();
      damaged[position]! ^= 1;
      expect(Result.isFailure(await f.open(damaged))).toBe(true);
    }
    const rows = ok(decodeMachineSharingCbor(plaintext)) as P.CborValue[];
    for (const [position, value] of [
      [0, 1],
      [1, 2],
      [6, 0],
      [10, filled(0, 31)],
      [11, -1],
    ] as const) {
      const changed = [...rows];
      changed[position] = value;
      const encoded = encodeMachineSharingCbor(changed);
      expect(
        Result.isFailure(encoded) || Result.isFailure(P.decodeMachineSharingPolicy(ok(encoded)))
      ).toBe(true);
    }
    plaintext.fill(0);
  });

  it('admits opaque originals only for the authenticated current owner personal device', async () => {
    const f = await fixture(),
      frame = await f.seal();
    const input = {
      machineGeneration: f.generation,
      ledger: f.current(),
      binding: f.binding,
      epoch: 0,
      frame,
      authenticatedDevice: f.owner.publicKey,
    };
    expect(ok(await admit(input))).toEqual({
      digest: ok(P.machineSharingDigest(frame)),
    });
    for (const authenticatedDevice of [f.bob.publicKey, f.phone.publicKey, f.recovery.publicKey])
      expect(Result.isFailure(await admit({ ...input, authenticatedDevice }))).toBe(true);
    for (const signer of [f.bob.ledgerSigner, f.phone.ledgerSigner]) {
      const policyBytes = ok(
        P.encodeMachineSharingPolicy({ ...f.policy, signer: deviceHex(signer) })
      );
      const domain = new TextEncoder().encode('lody-e2ee/machine-sharing/v4\0');
      const sig = await Effect.runPromise(signer.signControl(domain, policyBytes));
      const outer = ok(
        encodeMachineSharingOuterCbor([
          policyBytes,
          [
            signer.keyBundle.controlPublicKey,
            signer.keyBundle.signingPublicKey,
            signer.keyBundle.encryptionPublicKey,
            signer.keyBundle.transportPublicKey,
          ],
          sig,
        ])
      );
      const forged = await Effect.runPromise(
        P.sealDocument({
          scope: f.scope,
          documentKey: f.key,
          signer,
          ledger: () => Effect.succeed(f.current()),
          plaintext: outer,
          additionalData: domain,
        })
      );
      policyBytes.fill(0);
      outer.fill(0);
      expect(failure(await f.open(forged))).toBe(
        signer === f.bob.ledgerSigner ? 'policy-binding-mismatch' : 'policy-signer-ineligible'
      );
      expect(Result.isFailure(await admit({ ...input, frame: forged }))).toBe(true);
    }
    await f.command({ _tag: 'RevokeDevice', target: f.owner.deviceId }, f.second);
    expect(failure(await admit({ ...input, ledger: f.current() }))).toBe(
      'policy-signer-ineligible'
    );
  });

  it('bounds project identities, rejects duplicates and preserves strict UTF-8 without normalization', async () => {
    const f = await fixture();
    for (const projects of [
      ['same', 'same'],
      [''],
      ['\ud800'],
      ['x'.repeat(257)],
      Array.from({ length: 4097 }, (_, n) => String(n)),
    ])
      expect(Result.isFailure(P.encodeMachineSharingPolicy({ ...f.policy, projects }))).toBe(true);
    const policy = {
      ...f.policy,
      machineId: '\ufeffé',
      projects: ['é', 'e\u0301', '\ufeffa', '\0'],
    };
    expect(
      ok(P.decodeMachineSharingPolicy(ok(P.encodeMachineSharingPolicy(policy)))).projects
    ).toHaveLength(4);
    expect(ok(P.machineSharingContentScope(policy, 0)).resource).toBe(
      `machine-access:${Buffer.from(policy.machineId).toString('base64url')}:${policy.ownerMembershipId}:${policy.generation}`
    );
    const many = { ...f.policy, projects: Array.from({ length: 100 }, (_, n) => `project-${n}`) };
    expect(
      ok(P.decodeMachineSharingPolicy(ok(P.encodeMachineSharingPolicy(many)))).projects
    ).toHaveLength(100);
    expect(
      Result.isFailure(
        P.encodeMachineSharingPolicy({
          ...f.policy,
          projects: Array.from({ length: 4096 }, (_, n) => `${n}`.padEnd(256, 'x')),
        })
      )
    ).toBe(true);
    expect(Result.isFailure(P.decodeMachineSharingPolicy(new Uint8Array(256 * 1024 + 1)))).toBe(
      true
    );
  });

  it('captures policy before native signing waits and rechecks current ownership afterwards', async () => {
    const f = await fixture();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>(),
            release = yield* Deferred.make<void>();
          const mutable = { ...f.policy, projects: ['project-a'] };
          const signer: P.DeviceKeySigner = {
            ...f.owner.ledgerSigner,
            signDevice: (domain, encoding) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                return yield* f.owner.ledgerSigner.signDevice(domain, encoding);
              }),
          };
          const fiber = yield* Effect.forkChild(
            P.sealMachineSharingPolicy({
              machineGeneration: f.generation,
              policy: mutable,
              epoch: 0,
              documentKey: f.key,
              signer,
              ledger: () => Effect.succeed(f.current()),
            })
          );
          yield* Deferred.await(entered);
          mutable.sharedWithTeam = false;
          mutable.projects.push('private');
          yield* Deferred.succeed(release, undefined);
          const frame = yield* Fiber.join(fiber),
            verified = ok(yield* Effect.promise(() => f.open(frame)));
          expect(f.authorize(verified).allowed).toBe(true);
          expect(f.authorize(verified, f.bob.publicKey, 'private').allowed).toBe(false);
        })
      )
    );
  });

  it('rejects revocation learned while the native signer is suspended', async () => {
    const f = await fixture();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>(),
            release = yield* Deferred.make<void>();
          const signer: P.DeviceKeySigner = {
            ...f.owner.ledgerSigner,
            signDevice: (domain, encoding) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                return yield* f.owner.ledgerSigner.signDevice(domain, encoding);
              }),
          };
          const fiber = yield* Effect.forkChild(
            Effect.result(
              P.sealMachineSharingPolicy({
                machineGeneration: f.generation,
                policy: f.policy,
                epoch: 0,
                documentKey: f.key,
                signer,
                ledger: () => Effect.succeed(f.current()),
              })
            )
          );
          yield* Deferred.await(entered);
          yield* Effect.promise(() =>
            f.command({ _tag: 'RevokeDevice', target: f.owner.deviceId }, f.second)
          );
          yield* Deferred.succeed(release, undefined);
          expect(Result.isFailure(yield* Fiber.join(fiber))).toBe(true);
        })
      )
    );
  });

  it('derives generation directly from verified state without admissionChain and sorts projects by unsigned raw UTF-8 bytes', async () => {
    const f = await fixture();
    const compact = ok(P.restoreVerifiedState(ok(P.exportVerifiedState(f.current()))));
    expect(
      ok(
        P.verifyMachineSharingGeneration({
          ledger: f.current(),
          machineId: f.binding.machineId,
          device: f.phone.publicKey,
        })
      ).generation
    ).toBe(f.binding.generation);
    expect(
      ok(
        P.verifyMachineSharingGeneration({
          ledger: compact,
          machineId: f.binding.machineId,
          device: f.phone.publicKey,
        })
      ).generation
    ).toBe(f.binding.generation);
    // U+E000 (UTF-8: EE 80 80) < U+10000 (UTF-8: F0 90 80 80), opposite of UTF-16 code-unit order.
    const encoded = ok(
      P.encodeMachineSharingPolicy({ ...f.policy, projects: ['\u{10000}', '\uE000'] })
    );
    expect(ok(P.decodeMachineSharingPolicy(encoded)).projects).toEqual(['\uE000', '\u{10000}']);
  });

  it('refuses to seal when the signer bundle disagrees with its deviceId or produces an invalid composite signature', async () => {
    const f = await fixture();
    const staleBundleSigner: P.DeviceKeySigner = {
      ...f.owner.ledgerSigner,
      keyBundle: {
        ...f.owner.ledgerSigner.keyBundle,
        encryptionPublicKey: xwingPk(250),
      },
    };
    const staleOutcome = await resultOf(
      P.sealMachineSharingPolicy({
        machineGeneration: f.generation,
        policy: f.policy,
        epoch: 0,
        documentKey: f.key,
        signer: staleBundleSigner,
        ledger: () => Effect.succeed(f.current()),
      })
    );
    expect(failure(staleOutcome)).toBe('policy-signer-ineligible');

    const badSigSigner: P.DeviceKeySigner = {
      ...f.owner.ledgerSigner,
      signControl: (domain, payload) =>
        Effect.map(f.owner.ledgerSigner.signControl(domain, payload), (sig) => {
          const corrupted = new Uint8Array(sig);
          corrupted[0]! ^= 1;
          return corrupted;
        }),
    };
    const badSigOutcome = await resultOf(
      P.sealMachineSharingPolicy({
        machineGeneration: f.generation,
        policy: f.policy,
        epoch: 0,
        documentKey: f.key,
        signer: badSigSigner,
        ledger: () => Effect.succeed(f.current()),
      })
    );
    expect(failure(badSigOutcome)).toBe('bad-content-signature');
  });
});

describe('formats-v1 §18.2 policy-offer-v2-vector.json', () => {
  const fromHex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
  const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

  function bundleFromTuple(tuple: P.CborValue): DeviceKeyBundle {
    if (!Array.isArray(tuple) || tuple.length !== 4) throw new Error('expected 4-element bundle');
    return ok(
      deviceKeyBundle({
        controlPublicKey: tuple[0] as Uint8Array,
        signingPublicKey: tuple[1] as Uint8Array,
        encryptionPublicKey: tuple[2] as Uint8Array,
        transportPublicKey: tuple[3] as Uint8Array,
      })
    );
  }

  it('matches policyBytes, resource, sessions ordering, accepts all validCases and rejects all invalidCases', async () => {
    const v = policyOfferV2Vector.machineSharingPolicyV4;
    const ownerOuter = ok(
      decodeMachineSharingOuterCbor(fromHex(v.validCases[0]!.plaintextHex))
    ) as P.CborValue[];
    const ownerBundle = bundleFromTuple(ownerOuter[1]!);
    expect(toHex(P.deviceIdOf(ownerBundle))).toBe(v.ownerDeviceId);

    const joinEv = ok(
      decodeCbor(fromHex(policyOfferV2Vector.memberOffers.joinKeyPackageV2.package.evidenceHex))
    ) as P.CborValue[];
    const bobBundle = bundleFromTuple((joinEv[0] as P.CborValue[])[3]!);
    expect(toHex(P.deviceIdOf(bobBundle))).toBe(
      policyOfferV2Vector.memberOffers.joinKeyPackageV2.joinerDeviceId
    );

    const machineFixture = envelopeFixture(1);
    cleanup.push(() => disposeEpochKey(machineFixture.secret));
    const machineBundle = machineFixture.phone.ledgerSigner.keyBundle;
    const machineDeviceId = P.deviceIdOf(machineBundle);
    const machineTransportKey = ok(P.Bytes.signingPublicKey(machineBundle.transportPublicKey));

    const genesis = fromHex(v.genesis);
    const head = new Uint8Array(32).fill(0x33);
    const ownerMem = fromHex(v.ownerMembershipId);
    const bobMem = new Uint8Array(16).fill(0xb2);
    const ownerUser = new Uint8Array(32).fill(0xa1);
    const bobUser = new Uint8Array(32).fill(0xa2);
    const generationId = fromHex(v.generationDeviceId);
    const machineId = 'machine/é';
    const workspaceId = 'ws_01JTEST';

    const makeDeviceRow = (
      deviceId: Uint8Array,
      membershipId: Uint8Array,
      kind: 'personal' | 'machine',
      bundle: DeviceKeyBundle,
      machine?: { machineId: Uint8Array; generationId: Uint8Array }
    ) => {
      const d = componentKeyDigests(bundle);
      return {
        deviceId,
        membershipId,
        kind,
        active: true as const,
        mlDsaKeyDigest: d.mlDsa.toBytes(),
        controlP384KeyDigest: d.controlP384.toBytes(),
        signingP384KeyDigest: d.signingP384.toBytes(),
        encryptionKeyDigest: d.encryption.toBytes(),
        transportKeyDigest: d.transport.toBytes(),
        controlPublicKey: bundle.controlPublicKey,
        signingPublicKey: bundle.signingPublicKey,
        encryptionPublicKey: bundle.encryptionPublicKey,
        transportPublicKey: bundle.transportPublicKey,
        ...(machine ? { machine } : {}),
      };
    };

    const devices = [
      makeDeviceRow(P.deviceIdOf(ownerBundle), ownerMem, 'personal', ownerBundle),
      makeDeviceRow(P.deviceIdOf(bobBundle), bobMem, 'personal', bobBundle),
      makeDeviceRow(machineDeviceId, ownerMem, 'machine', machineBundle, {
        machineId: new TextEncoder().encode(machineId),
        generationId,
      }),
    ].sort((a, b) => Buffer.compare(a.deviceId, b.deviceId));

    const memberships = [
      { membershipId: ownerMem, userId: ownerUser, role: 'owner' as const },
      { membershipId: bobMem, userId: bobUser, role: 'member' as const },
    ].sort((a, b) => Buffer.compare(a.membershipId, b.membershipId));

    const retained: RetainedStateV7 = {
      tables: {
        genesis,
        position: 0,
        head: genesis,
        rotationRequired: false,
        capabilities: [],
        memberships,
        devices,
        epochs: [
          { epoch: 0, commitment: new Uint8Array(32).fill(0xe0) },
          {
            epoch: v.orgEpoch,
            commitment: new Uint8Array(32).fill(0xe2),
            packet: new Uint8Array(72).fill(1),
          },
        ],
        closedJoins: [
          {
            deviceId: P.deviceIdOf(bobBundle),
            requestId: fromHex(policyOfferV2Vector.memberOffers.joinKeyPackageV2.requestId),
          },
        ],
      },
      source: { kind: 'full-history' },
      hashesOffset: 0,
      hashes: [genesis],
      epochPublications: [],
    };
    const retainedBytes = ok(encodeRetainedStateV7(retained));
    const ledger = ok(
      P.restoreVerifiedState({
        bytes: retainedBytes,
        genesis: ok(P.Bytes.genesisHash(genesis)),
        head: ok(P.Bytes.recordHash(genesis)),
        length: 1,
      })
    );

    const machineGeneration = ok(
      P.verifyMachineSharingGeneration({
        ledger,
        machineId,
        device: machineTransportKey,
      })
    );
    expect(machineGeneration.generation).toBe(v.generationDeviceId);

    const binding: P.MachineSharingBinding = {
      workspaceId,
      generation: v.generationDeviceId,
      genesisHash: v.genesis,
      machineId,
      ownerMembershipId: v.ownerMembershipId,
    };
    const scope = ok(P.machineSharingContentScope(binding, v.orgEpoch));
    expect(scope.resource).toBe(v.resource);

    const epochKey = ok(importEpochKey(fromHex(v.epochKey)));
    cleanup.push(() => disposeEpochKey(epochKey));
    const documentKey = ok(P.deriveDocumentKey(scope, epochKey));
    cleanup.push(() => P.disposeDocumentKey(documentKey));

    let previous: P.MachineSharingHead | null = null;
    for (const c of v.validCases) {
      const frame = fromHex(c.frameHex);
      expect(ok(P.machineSharingDigest(frame))).toBe(c.frameDigest);
      const decoded = ok(P.decodeMachineSharingPolicy(fromHex(c.policyBytesHex)));
      expect(toHex(ok(P.encodeMachineSharingPolicy(decoded)))).toBe(c.policyBytesHex);
      if (c.revision === 1) {
        expect(
          decoded.sessions.map(
            (s) =>
              `${Buffer.from(s.sessionId).toString('hex')}:${s.audience === 'team' ? '0' : `1${Buffer.from(s.audience.userId).toString('hex')}`}`
          )
        ).toEqual(v.sessionsSortKeys);
      }
      const verified: P.VerifiedMachineSharingPolicy = ok(
        await openPolicyP({
          machineGeneration,
          ledger,
          binding,
          epoch: v.orgEpoch,
          documentKey,
          frame,
          expectedHead: { revision: c.revision, digest: c.frameDigest },
          previous,
        })
      );
      expect(verified.inspect()).toEqual(decoded);
      previous = verified.head;
    }

    for (const bad of v.invalidCases) {
      const frame = fromHex(bad.frameHex);
      const digest = ok(P.machineSharingDigest(frame));
      const result = await openPolicyP({
        machineGeneration,
        ledger,
        binding,
        epoch: v.orgEpoch,
        documentKey,
        frame,
        expectedHead: { revision: bad.revision ?? 1, digest },
        previous: null,
      });
      expect(Result.isFailure(result), `expected invalidCase ${bad.name} to fail`).toBe(true);
    }
  });
});
