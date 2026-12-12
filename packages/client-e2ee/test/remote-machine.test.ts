import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { ledgerSignerFor } from './ledger-signer';
import { Effect, Exit, Result, Scope } from 'effect';
import { IDBFactory } from 'fake-indexeddb';
import { getFunctionName } from 'convex/server';
import {
  Bytes,
  hashRecordBytes,
  prepareDeviceAdmission,
  signGenesisRecord,
  signLedgerRecord,
  prepareLedgerCommand,
  prepareMemberJoin,
  prepareEpochEnvelope,
  openEpochEnvelope,
  commitEpochKey,
  verifyLedger,
  deviceByTransportKey,
  type DeviceIdHex,
  type LedgerView,
} from '@lody/e2ee-core/protocol';
import { importBrowserDevice } from '@lody/e2ee-core/adapters/browser-crypto';
import {
  makeRemoteMachinePairing,
  type RemoteMachineJournal,
} from '@lody/e2ee-client/remote-machine';
import type { LocalE2eePrepareResponseV2 as LocalE2eePrepareResponse } from '@lody/shared/e2ee-local-pairing';
import {
  remoteMachineClaimMacV1,
  verifyRemoteMachineCommandV2,
  type RemoteMachineStatusV2 as RemoteMachineStatus,
  type RemoteMachineOfferV2 as RemoteMachineOffer,
} from '@lody/shared/e2ee-remote-pairing';
import { signDeviceCredentialBindingV2 } from '@lody/shared/e2ee-device-signature';
import { remoteMachineStore } from '../src/remote-machine-store';
import { makePersonalCloudNetwork, hex, raw, type PersonalCloudConnection } from '../src/network';

beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));
afterEach(() => vi.unstubAllGlobals());
const run = Effect.runPromise;
async function fixture() {
  const scope = await run(Scope.make());
  const device = await run(
    Scope.provide(
      importBrowserDevice({
        signingPrivate: new Uint8Array(32).fill(10),
        encryptionPrivate: new Uint8Array(32).fill(11),
      }),
      scope
    )
  );
  const machine = await run(
    Scope.provide(
      importBrowserDevice({
        signingPrivate: new Uint8Array(32).fill(12),
        encryptionPrivate: new Uint8Array(32).fill(13),
      }),
      scope
    )
  );
  const deviceLedger = await run(Scope.provide(ledgerSignerFor(device), scope));
  const machineLedger = await run(Scope.provide(ledgerSignerFor(machine), scope));
  const membershipId = Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(10)));
  const initialKey = Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(42)));
  const signed = await run(
    signGenesisRecord({
      signer: deviceLedger,
      initialKey,
      membershipId,
      userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(8))),
    })
  );
  let approver = device,
    approverLedger = deviceLedger;
  const declaration = await run(
    signLedgerRecord(
      Result.getOrThrow(
        prepareLedgerCommand(
          Result.getOrThrow(
            verifyLedger({
              anchor: signed.genesis,
              records: [signed.record],
              checkpoint: { head: hashRecordBytes(signed.record), length: 1 },
            })
          ),
          Result.getOrThrow(Bytes.deviceId(deviceLedger.deviceId)),
          { _tag: 'DeclareCapabilities', capabilities: [1, 2] }
        )
      ),
      deviceLedger
    )
  );
  const records: Uint8Array[] = [signed.record, declaration];
  const verify = (): LedgerView =>
    Result.getOrThrow(
      verifyLedger({
        anchor: signed.genesis,
        records,
        checkpoint: { head: hashRecordBytes(records[records.length - 1]!), length: records.length },
      })
    );
  let view = verify();
  let backendRecords: Uint8Array[] = [...records];
  let offer: RemoteMachineOffer | undefined;
  let lastCommand: string | undefined;
  let material: LocalE2eePrepareResponse | null = null;
  let claimMac: string | null = null;
  let phase: RemoteMachineStatus['status'] = 'pending';
  let appendGate: { entered(): void; wait: Promise<void>; done(): void } | undefined;
  let lostAck = false;
  let distributionFailure = false;
  let revokedRefusal = false;
  let wrongSession = false;
  let account: string | null = 'account-A';
  const sent: { recordHex: string; requestId: string }[] = [];
  const mailbox: { recipient: string; epoch: number }[] = [];
  const reply = (details = false): RemoteMachineStatus => ({
    pairingSessionId: wrongSession ? 'ff'.repeat(16) : offer!.pairingSessionId,
    status: phase,
    expiresAt: offer!.expiresAt,
    material,
    claimMac,
    location: details
      ? { city: 'Test City', region: 'Test Region', country: 'Test Country' }
      : { city: 'Test City', country: 'Test Country' },
    ...(details ? { reported: { hostname: 'build-01', os: 'Ubuntu 24.04.1 LTS' } } : {}),
    ...(['cancelled', 'expired'].includes(phase) ? { noAdmissionReserved: sent.length === 0 } : {}),
  });
  const invoke = async (
    ref: Parameters<typeof getFunctionName>[0],
    input: unknown
  ): Promise<unknown> => {
    const name = getFunctionName(ref);
    const args = input as Record<string, unknown>;
    if (args.workspaceId !== 'workspace-A') throw new Error('wrong workspace');
    if (revokedRefusal) throw { data: { code: 'e2ee_pairing_key_revoked' } };
    if (name === 'e2eeMachinePairing:begin') {
      expect((args.offer as Record<string, unknown>).claimSecret).toBeUndefined();
      offer = args.offer as RemoteMachineOffer;
      claimMac = null;
      return reply();
    }
    if (name === 'e2eeMachinePairing:inspect' || name === 'e2eeMachinePairing:authorizeExisting')
      return reply(args.includeDetails === true);
    if (name === 'e2eeMachinePairing:cancel') {
      if (phase === 'admitting' || phase === 'admitted') return reply();
      phase = 'cancelled';
      return reply();
    }
    if (name === 'e2eeWorkspaces:appendRecord') {
      sent.push({ recordHex: args.recordHex as string, requestId: args.requestId as string });
      const held = appendGate;
      if (held) {
        phase = 'admitting';
        held.entered();
        await held.wait;
      }
      const record = raw(args.recordHex as string);
      if (!backendRecords.some((r) => hex(r) === hex(record))) backendRecords.push(record);
      phase = 'admitted';
      held?.done();
      if (lostAck) throw new Error('lost acknowledgement');
      return { status: 'committed' };
    }
    throw new Error(`unexpected endpoint ${name}`);
  };
  const network = makePersonalCloudNetwork({
    scope: { accountId: 'account-A', workspaceId: 'workspace-A', genesis: signed.genesis },
    client: {
      query: invoke,
      mutation: invoke,
      action: invoke,
    } as PersonalCloudConnection['client'],
    currentAccount: () => Effect.succeed(account),
  });
  const store = remoteMachineStore('test-remote-machine');
  let unauthorized = false;
  const make = (overrides?: { readonly records?: () => Effect.Effect<readonly Uint8Array[]> }) => {
    const workflow = makeRemoteMachinePairing({
      accountId: 'account-A',
      workspaceId: 'workspace-A',
      genesisRecordHex: hex(signed.record),
      credential: 'credential',
      signer: approver,
      ledgerSigner: approverLedger,
      endpoints: {
        deploymentUrl: 'https://deployment.example',
        ingressUrl: 'https://ingress.example',
      },
      relay: network.remoteMachine,
      store,
      current: () =>
        unauthorized ? Effect.fail(new Error('e2ee_device_revoked')) : Effect.succeed(view),
      local: (work) => work,
      records: overrides?.records ?? (() => Effect.succeed(records)),
      appendDuePrefix: () => Effect.void,
      refresh: () =>
        Effect.sync(() => {
          records.splice(0, records.length, ...backendRecords);
          view = verify();
        }),
      keyRound: (recipient) =>
        distributionFailure
          ? Effect.fail(new Error('mailbox unavailable'))
          : Effect.gen(function* () {
              expect(recipient).toBe(hex(machineLedger.deviceId));
              expect(view.inspectState().devices.has(recipient as DeviceIdHex)).toBe(true);
              const context = {
                genesis: signed.genesis,
                epoch: Result.getOrThrow(Bytes.epochNumber(0)),
                sender: Result.getOrThrow(Bytes.deviceId(approverLedger.deviceId)),
                recipient: Result.getOrThrow(Bytes.deviceId(machineLedger.deviceId)),
              };
              const frame = yield* prepareEpochEnvelope({
                context,
                key: initialKey,
                signer: approverLedger,
                ledger: () => Effect.succeed(view),
              });
              const installed = yield* openEpochEnvelope({
                context,
                pair: machine.encryption,
                frame,
                ledger: () => Effect.succeed(view),
              });
              expect(Result.getOrThrow(commitEpochKey(signed.genesis, 0, installed))).toEqual(
                Result.getOrThrow(commitEpochKey(signed.genesis, 0, initialKey))
              );
              mailbox.push({ recipient, epoch: view.inspectState().epoch.number });
              phase = 'ready';
            }),
    });
    return {
      ...workflow,
      begin: () =>
        Effect.tap(workflow.begin(), (started) =>
          Effect.sync(() => {
            lastCommand = started.command;
          })
        ),
    };
  };
  const claim = async (options?: {
    readonly claimMac?: string | null;
    readonly tamperMaterial?: Partial<LocalE2eePrepareResponse>;
  }) => {
    const proof = await run(
      prepareDeviceAdmission({
        genesis: signed.genesis,
        membershipId: Result.getOrThrow(Bytes.membershipId(raw(offer!.membershipId))),
        kind: 'machine',
        machineId: 'machine-A',
        signer: machineLedger,
      })
    );
    const credentialHash = new Uint8Array(32).fill(0x73);
    const bound = await run(
      signDeviceCredentialBindingV2(
        {
          genesis: signed.genesis.toBytes(),
          pairingSessionId: raw(offer!.pairingSessionId),
          credentialHash,
        },
        machineLedger
      )
    );
    const nextMaterial: LocalE2eePrepareResponse = {
      ok: true,
      version: 2,
      type: 'prepare',
      machineId: 'machine-A',
      pairingSessionId: offer!.pairingSessionId,
      deviceId: hex(machineLedger.deviceId),
      possessionEvidenceHex: hex(proof.evidence),
      credentialHash: hex(credentialHash),
      bindingSignature: hex(bound),
      protection: 'file',
    };
    if (options && 'claimMac' in options) {
      claimMac = options.claimMac ?? null;
    } else {
      const encoded = lastCommand?.split('--offer ')[1]?.trim();
      const parsed = encoded
        ? await run(
            verifyRemoteMachineCommandV2(
              JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
            )
          )
        : null;
      claimMac = parsed?.claimSecret
        ? await remoteMachineClaimMacV1({
            claimSecret: parsed.claimSecret,
            pairingSessionId: offer!.pairingSessionId,
            genesisHash: offer!.genesisHash,
            material: nextMaterial,
          })
        : null;
    }
    material = options?.tamperMaterial
      ? { ...nextMaterial, ...options.tamperMaterial }
      : nextMaterial;
    phase = 'claimed';
  };
  const command = async (command: Parameters<typeof prepareLedgerCommand>[2]) => {
    const proposal = Result.getOrThrow(
      prepareLedgerCommand(view, Result.getOrThrow(Bytes.deviceId(deviceLedger.deviceId)), command)
    );
    backendRecords.push(await run(signLedgerRecord(proposal, deviceLedger)));
    records.splice(0, records.length, ...backendRecords);
    view = verify();
  };
  const addMember = async (role: 'admin' | 'member' | 'guest') => {
    const personal = await run(
      Scope.provide(
        importBrowserDevice({
          signingPrivate: new Uint8Array(32).fill(20),
          encryptionPrivate: new Uint8Array(32).fill(21),
        }),
        scope
      )
    );
    const personalLedger = await run(Scope.provide(ledgerSignerFor(personal), scope));
    const membership = Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(20)));
    const { request } = await run(
      prepareMemberJoin({
        genesis: signed.genesis,
        requestId: Result.getOrThrow(Bytes.requestId(membership.toBytes())),
        userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(20))),
        expiresAt: 9000000000000,
        signer: personalLedger,
      })
    );
    await command({ _tag: 'AdmitMember', membershipId: membership, request });
    if (role !== 'member') await command({ _tag: 'SetRole', membershipId: membership, role });
    approver = personal;
    approverLedger = personalLedger;
    return membership;
  };
  return {
    make,
    machineDeviceId: Result.getOrThrow(Bytes.deviceId(machineLedger.deviceId)),
    holdAppend: () => {
      let entered!: () => void, release!: () => void, done!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const settled = new Promise<void>((resolve) => {
        done = resolve;
      });
      appendGate = { entered, wait, done };
      return {
        started,
        settled,
        release: () => {
          appendGate = undefined;
          release();
        },
      };
    },
    store,
    claim,
    sent,
    mailbox,
    command,
    addMember,
    membershipId,
    device,
    machine,
    set lostAck(value: boolean) {
      lostAck = value;
    },
    set distributionFailure(value: boolean) {
      distributionFailure = value;
    },
    set revokedRefusal(value: boolean) {
      revokedRefusal = value;
    },
    set wrongSession(value: boolean) {
      wrongSession = value;
    },
    set unauthorized(value: boolean) {
      unauthorized = value;
    },
    set account(value: string | null) {
      account = value;
    },
    get view() {
      return view;
    },
    get material() {
      return material!;
    },
    /** The machine's Ed25519 transport key, which names it in the device table. */
    get machineKey() {
      return hex(machine.publicKey.toBytes());
    },
    close: () => run(Scope.close(scope, Exit.void)),
  };
}
it('runs the portable command, fingerprint, admission and key delivery lifecycle through the public cloud DTOs', async () => {
  const f = await fixture();
  try {
    const workflow = f.make();
    const before = Date.now();
    const begin = await run(workflow.begin());
    const after = Date.now();
    expect(begin.status).toBe('pending');
    expect(begin.command).toBe(`lody machine pair --offer ${begin.payload}`);
    const offer = JSON.parse(atob(begin.payload.replace(/-/g, '+').replace(/_/g, '/')));
    expect(offer.workspaceId).toBe('workspace-A');
    expect(offer.claimSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(offer.expiresAt).toBeGreaterThanOrEqual(before + 30 * 60_000);
    expect(offer.expiresAt).toBeLessThanOrEqual(after + 30 * 60_000);
    expect(begin.createdAt).toBe(offer.expiresAt - 30 * 60_000);
    await f.claim();
    const preview = await run(workflow.inspect(begin.pairingSessionId));
    expect(preview.summary).toMatch(/^[0-9a-f]{8}( [0-9a-f]{8}){7}$/);
    expect(preview.location).toEqual({
      city: 'Test City',
      region: 'Test Region',
      country: 'Test Country',
    });
    expect(preview.reported).toEqual({ hostname: 'build-01', os: 'Ubuntu 24.04.1 LTS' });
    await expect(
      run(workflow.approve(begin.pairingSessionId, 'wrong fingerprint'))
    ).rejects.toThrow('e2ee_conflict');
    expect(f.sent).toEqual([]);
    expect(await run(workflow.approve(begin.pairingSessionId, preview.summary!))).toEqual({
      admitted: true,
      ready: true,
    });
    expect(deviceByTransportKey(f.view.inspectState(), f.machineKey)?.kind).toBe('machine');
    const machine = deviceByTransportKey(f.view.inspectState(), f.machineKey)!;
    expect(f.mailbox).toEqual([{ recipient: hex(machine.deviceId.toBytes()), epoch: 0 }]);
    expect((await run(workflow.inspect(begin.pairingSessionId))).status).toBe('ready');
  } finally {
    await f.close();
  }
});
it('reopens retained command and approval after a committed append loses its acknowledgement and delivery fails', async () => {
  const f = await fixture();
  try {
    const first = f.make();
    const begin = await run(first.begin());
    await f.claim();
    const preview = await run(first.inspect(begin.pairingSessionId));
    f.lostAck = true;
    f.distributionFailure = true;
    await expect(run(first.approve(begin.pairingSessionId, preview.summary!))).rejects.toThrow(
      'mailbox unavailable'
    );
    const original = await run(f.store.read());
    expect(original?.request).not.toBeNull();
    await expect(run(first.cancel(begin.pairingSessionId))).rejects.toThrow('e2ee_conflict');
    expect(await run(f.store.read())).toEqual(original);
    f.distributionFailure = false;
    const reopened = f.make();
    const reopenedBegin = await run(reopened.begin());
    expect(reopenedBegin.pairingSessionId).toBe(begin.pairingSessionId);
    const decodeOfferOnly = (cmd: string) => {
      const { claimSecret: _secret, ...rest } = JSON.parse(
        Buffer.from(cmd.split('--offer ')[1]!.trim(), 'base64url').toString('utf8')
      ) as Record<string, unknown>;
      return rest;
    };
    expect(decodeOfferOnly(reopenedBegin.command)).toEqual(decodeOfferOnly(begin.command));
    expect(await run(reopened.approve(begin.pairingSessionId, preview.summary!))).toEqual({
      admitted: true,
      ready: true,
    });
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]).toEqual(f.sent[0]);
    expect(f.view.length).toBe(3);
  } finally {
    await f.close();
  }
});
it('cancels before signing and creates a fresh command while retaining the archived original', async () => {
  const f = await fixture();
  try {
    const first = await run(f.make().begin());
    expect((await run(f.make().cancel(first.pairingSessionId))).status).toBe('cancelled');
    const old = await run(f.store.read());
    expect(old?.retired).toBe(true);
    const next = await run(f.make().begin());
    expect(next.pairingSessionId).not.toBe(first.pairingSessionId);
    expect(f.sent).toEqual([]);
    expect(f.mailbox).toEqual([]);
    const archived = await new Promise<RemoteMachineJournal>((resolve, reject) => {
      const request = indexedDB.open('test-remote-machine');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('originals');
        const read = tx.objectStore('originals').get(first.pairingSessionId);
        tx.oncomplete = () => {
          db.close();
          resolve(read.result);
        };
      };
    });
    expect(archived).toEqual(old);
  } finally {
    await f.close();
  }
});
it('rejects a claimed identity once its signing key has been revoked, even on approval resume', async () => {
  const f = await fixture();
  try {
    const w = f.make();
    const first = await run(w.begin());
    await f.claim();
    const preview = await run(w.inspect(first.pairingSessionId));
    await run(w.approve(first.pairingSessionId, preview.summary!));
    await f.command({ _tag: 'RevokeDevice', target: f.machineDeviceId });
    await expect(run(f.make().approve(first.pairingSessionId, preview.summary!))).rejects.toThrow(
      'e2ee_pairing_key_revoked'
    );
    expect(f.sent).toHaveLength(1);
  } finally {
    await f.close();
  }
});
it('fails closed on loss of the approving device, mismatched relay session and account changes', async () => {
  const f = await fixture();
  try {
    const w = f.make();
    const first = await run(w.begin());
    await f.claim();
    f.wrongSession = true;
    await expect(run(w.inspect(first.pairingSessionId))).rejects.toThrow('e2ee_conflict');
    f.wrongSession = false;
    f.unauthorized = true;
    await expect(run(w.begin())).rejects.toThrow('e2ee_device_revoked');
    await expect(run(w.approve(first.pairingSessionId, 'anything'))).rejects.toThrow(
      'e2ee_device_revoked'
    );
    f.unauthorized = false;
    f.account = 'account-B';
    await expect(run(w.inspect(first.pairingSessionId))).rejects.toThrow();
    expect(f.sent).toEqual([]);
    expect(f.mailbox).toEqual([]);
  } finally {
    await f.close();
  }
});

it.each(['admin', 'member'] as const)(
  'allows an active %s to approve only its own machine',
  async (role) => {
    const f = await fixture();
    try {
      const member = await f.addMember(role);
      const w = f.make();
      const first = await run(w.begin());
      await f.claim();
      const preview = await run(w.inspect(first.pairingSessionId));
      expect(await run(w.approve(first.pairingSessionId, preview.summary!))).toEqual({
        admitted: true,
        ready: true,
      });
      expect(
        deviceByTransportKey(f.view.inspectState(), f.machineKey)?.membershipId.equals(member)
      ).toBe(true);
    } finally {
      await f.close();
    }
  }
);
it('refuses guest begin and approval after the approver is downgraded to guest', async () => {
  const f = await fixture();
  try {
    const membership = await f.addMember('member');
    const w = f.make();
    const first = await run(w.begin());
    await f.claim();
    const preview = await run(w.inspect(first.pairingSessionId));
    await f.command({ _tag: 'SetRole', membershipId: membership, role: 'guest' });
    await expect(run(w.begin())).rejects.toThrow('e2ee_management_unauthorized');
    await expect(run(w.approve(first.pairingSessionId, preview.summary!))).rejects.toThrow(
      'e2ee_management_unauthorized'
    );
    expect(f.sent).toEqual([]);
    expect(f.mailbox).toEqual([]);
  } finally {
    await f.close();
  }
});
it('retains originals when the backend refuses a revoked pairing key', async () => {
  const f = await fixture();
  try {
    const w = f.make();
    const first = await run(w.begin());
    await f.claim();
    const preview = await run(w.inspect(first.pairingSessionId));
    const before = await run(f.store.read());
    f.revokedRefusal = true;
    await expect(run(w.approve(first.pairingSessionId, preview.summary!))).rejects.toThrow(
      'e2ee_pairing_key_revoked'
    );
    expect(await run(f.store.read())).toEqual(before);
    expect(f.sent).toEqual([]);
  } finally {
    await f.close();
  }
});
it('refuses a persisted command for another workspace and rejects a stale original writer', async () => {
  const f = await fixture();
  try {
    const w = f.make();
    await run(w.begin());
    const old = (await run(f.store.read()))!;
    await run(f.store.save(old, { ...old, offer: { ...old.offer, workspaceId: 'workspace-B' } }));
    await expect(run(w.begin())).rejects.toThrow('e2ee_conflict');
    await expect(run(f.store.save(old, { ...old, retired: true }))).rejects.toThrow(
      'e2ee_remote_pairing_storage'
    );
    expect(f.sent).toEqual([]);
    expect(f.mailbox).toEqual([]);
  } finally {
    await f.close();
  }
});

it('refuses approval after its member is removed from the verified ledger', async () => {
  const f = await fixture();
  try {
    const membership = await f.addMember('member');
    const w = f.make();
    const first = await run(w.begin());
    await f.claim();
    const preview = await run(w.inspect(first.pairingSessionId));
    await f.command({ _tag: 'DeclareCapabilities', capabilities: [1] });
    await f.command({ _tag: 'RemoveMember', membershipId: membership });
    await expect(run(w.begin())).rejects.toThrow('e2ee_management_unauthorized');
    await expect(run(w.approve(first.pairingSessionId, preview.summary!))).rejects.toThrow(
      'e2ee_management_unauthorized'
    );
    expect(f.sent).toEqual([]);
    expect(f.mailbox).toEqual([]);
  } finally {
    await f.close();
  }
});

it('resumes the same admission after its waiting caller is interrupted during dispatch', async () => {
  const f = await fixture();
  try {
    const w = f.make();
    const first = await run(w.begin());
    await f.claim();
    const preview = await run(w.inspect(first.pairingSessionId));
    const gate = f.holdAppend();
    const abort = new AbortController();
    const pending = Effect.runPromiseExit(w.approve(first.pairingSessionId, preview.summary!), {
      signal: abort.signal,
    });
    await gate.started;
    abort.abort();
    expect(Exit.isFailure(await pending)).toBe(true);
    const original = (await run(f.store.read()))!.request;
    expect(original).not.toBeNull();
    expect(f.mailbox).toEqual([]);
    gate.release();
    await gate.settled;
    expect(await run(f.make().approve(first.pairingSessionId, preview.summary!))).toEqual({
      admitted: true,
      ready: true,
    });
    expect(f.sent).toEqual([original, original]);
    expect(f.view.length).toBe(3);
  } finally {
    await f.close();
  }
});

it('approve and cancel succeed after LedgerFeed.rebase() when raw suffix records are empty', async () => {
  const f = await fixture();
  try {
    const rebased = f.make({ records: () => Effect.succeed([]) });
    const first = await run(rebased.begin());
    await f.claim();
    const preview = await run(rebased.inspect(first.pairingSessionId));
    expect(await run(rebased.approve(first.pairingSessionId, preview.summary!))).toEqual({
      admitted: true,
      ready: true,
    });
    // Admission landed while raw suffix is empty after rebase: cancel must settle via hasVerifiedRecordHash.
    const cancelled = await run(rebased.cancel(first.pairingSessionId));
    expect(cancelled.status).toBe('cancelled');
    expect((await run(f.store.read()))?.retired).toBe(true);
  } finally {
    await f.close();
  }
});

it('rejects missing, forged, tampered, or reload-orphaned claimMac before admission', async () => {
  const f = await fixture();
  try {
    const w = f.make();
    const started = await run(w.begin());
    await f.claim({ claimMac: null });
    const missing = await run(w.inspect(started.pairingSessionId));
    expect(missing.macVerified).toBe(false);
    expect(missing.summary).toBeNull();
    await expect(run(w.approve(started.pairingSessionId, '00000000'))).rejects.toThrow(
      'e2ee_pairing_mac_invalid'
    );

    await f.claim({ claimMac: '00'.repeat(32) });
    const forged = await run(w.inspect(started.pairingSessionId));
    expect(forged.macVerified).toBe(false);
    expect(forged.summary).toBeNull();
    await expect(run(w.approve(started.pairingSessionId, '00000000'))).rejects.toThrow(
      'e2ee_pairing_mac_invalid'
    );

    await f.claim({ tamperMaterial: { protection: 'os-keystore' } });
    const tampered = await run(w.inspect(started.pairingSessionId));
    expect(tampered.macVerified).toBe(false);
    expect(tampered.summary).toBeNull();
    await expect(run(w.approve(started.pairingSessionId, '00000000'))).rejects.toThrow(
      'e2ee_pairing_mac_invalid'
    );

    await f.claim();
    const valid = await run(w.inspect(started.pairingSessionId));
    expect(valid.macVerified).toBe(true);
    expect(valid.summary).toMatch(/^[0-9a-f]{8}( [0-9a-f]{8}){7}$/);

    const reloaded = f.make();
    const afterReload = await run(reloaded.inspect(started.pairingSessionId));
    expect(afterReload.macVerified).toBe(false);
    await expect(run(reloaded.approve(started.pairingSessionId, valid.summary!))).rejects.toThrow(
      'e2ee_pairing_mac_invalid'
    );
    expect(f.sent).toEqual([]);
    expect(f.mailbox).toEqual([]);
  } finally {
    await f.close();
  }
});
