import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Result } from 'effect';
import { Flock } from '@loro-dev/flock-wasm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { makeRealtimeContentBinding } from '@lody/e2ee-core/adapters/loro-streams';
import { makeNodeE2eeCustody } from '@lody/e2ee-core/adapters/node-custody';
import { Bytes, extendLedger, hashRecordBytes } from '@lody/e2ee-core/protocol';
import { encodeE2eeRpcRequestBody, requestSealedAgentConfig } from '@lody/loro-streams-rpc';
import { E2eeRpcOriginals, makeE2eeRpcNative } from '@lody/loro-streams-rpc/e2ee-native';
import type {
  AgentConfigControlOperation,
  LocalMachineRpcRequest,
  MachineFlockWritableFlock,
  MachineId,
} from '@lody/shared';
import { e2eeRpcResource } from '../../../packages/loro-streams-rpc/src/e2ee-resource';
import { makeEncryptedFeatureReceiver } from '../src/lib/e2ee/feature-rpc';
import { RealtimeJournal } from '../src/lib/e2ee/realtime-journal';
import { bindMachineAgentStore } from '../src/lib/machine-agent-rows';
import { MachineAgentStore } from '../src/lib/machine-agent-store';
import { MachineRuntime } from '../src/lib/machine-runtime';
import { MessageHandler } from '../src/lib/message-handler';
import {
  prepareDeviceAdmission,
  prepareJoinRequest,
  prepareLedgerCommand,
  signLedgerRecord,
} from './e2ee-ledger-v2';
import { reuseRuntimeKeyPairs } from './e2ee-runtime-key-pairs';
import {
  execute,
  executionFixture,
  hex,
  page,
  testIntentSigner,
  wrapper,
} from './e2ee-runtime-helpers';

reuseRuntimeKeyPairs();

const SECRET = 'SYNTHETIC_AGENT_KEY';
const machineId = 'machine' as MachineId;
const save = (id: string, sequence: number): AgentConfigControlOperation => ({
  action: 'save',
  operationId: `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
  expectedRevision: null,
  config: {
    id,
    machineId,
    name: id,
    cliType: 'builtin',
    agentType: 'claude',
    env: { ANTHROPIC_API_KEY: SECRET },
  },
});

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'agent-config-rpc-'));
});
afterEach(() => rm(directory, { recursive: true, force: true }));

/** Real ledger, authorization, journal, channel and handler; only the network is replaced. */
const harness = Effect.gen(function* () {
  const { fixture, runtime, makeGate, device } = yield* executionFixture(directory);
  let current = fixture.current;
  const append = Effect.fnUntraced(function* (command: Parameters<typeof prepareLedgerCommand>[2]) {
    const record = yield* signLedgerRecord(
      Result.getOrThrow(prepareLedgerCommand(current, fixture.owner.publicKey, command)),
      fixture.owner
    );
    fixture.records.push(record);
    current = Result.getOrThrow(
      extendLedger(current, [record], {
        length: fixture.records.length,
        head: hashRecordBytes(record),
      })
    );
    yield* runtime.ingest(page(fixture.records));
  });
  const newDevice = (name: string) =>
    makeNodeE2eeCustody({ directory: join(directory, name), wrapper }).pipe(
      Effect.flatMap((custody) => custody.prepareDevice())
    );
  const phone = yield* newDevice('phone');
  yield* append(
    yield* prepareDeviceAdmission({
      genesis: fixture.genesis,
      membershipId: fixture.membershipId,
      signer: phone,
      encryptionPublicKey: phone.enc,
      kind: 'personal',
    })
  );
  const admin = yield* newDevice('admin');
  const adminMembership = Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(71)));
  yield* append({
    _tag: 'AdmitMember',
    membershipId: adminMembership,
    request: yield* prepareJoinRequest({
      genesis: fixture.genesis,
      requestId: Result.getOrThrow(Bytes.requestId(new Uint8Array(16).fill(72))),
      userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(73))),
      encryptionPublicKey: admin.enc,
      expiresAt: null,
      signer: admin,
    }),
  });
  yield* append({ _tag: 'SetRole', membershipId: adminMembership, role: 'admin' });

  const file = join(directory, 'agent-configs.json');
  const store = new MachineAgentStore({ file, machineId, now: () => 1 });
  store.completeMigration(new Flock() as unknown as MachineFlockWritableFlock, {
    localAgentTypes: [],
    legacyConfigs: [],
  });
  const repo = {};
  bindMachineAgentStore(repo, store);
  let kicks = 0;
  let handled = 0;
  const clearedCapabilities: Array<{ machineId: string; configId: string }> = [];
  const invalidatedLaunchConfigs: string[] = [];
  const handler = Object.create(MessageHandler.prototype) as MessageHandler;
  Object.assign(handler, {
    encryptedAttachments: true,
    workspaceId: 'workspace',
    machineId,
    workspaceDocument: {
      repo,
      clearAcpCapabilities: vi.fn(async (targetMachineId: string, configId: string) => {
        clearedCapabilities.push({ machineId: targetMachineId, configId });
      }),
    },
    executionService: {
      noteProviderLaunchConfigChanged: vi.fn((configId: string) => {
        invalidatedLaunchConfigs.push(configId);
      }),
    },
    logger: { warn: vi.fn() },
    providerSetupManager: { kick: async () => void kicks++ },
  });
  const machine = Object.create(MachineRuntime.prototype) as MachineRuntime;
  Object.assign(machine, {
    handler,
    options: {
      handlerConfig: {
        encryptedWorkspace: true,
        workspaceId: 'workspace',
        machineId,
        userId: 'owner',
      },
    },
  });

  const gate = yield* makeGate(() => Effect.succeed({ allowed: true, isCurrent: () => true }));
  const binding = (signer: typeof phone) => (resource: string) =>
    makeRealtimeContentBinding({
      genesis: fixture.genesis,
      resource,
      signer: signer.ledgerSigner,
      ledger: runtime.executionLedger,
      readEpochKey: () => Effect.fromResult(Bytes.epochKey(new Uint8Array(32).fill(20))),
    });
  const native = (name: string, signer: typeof phone) =>
    makeE2eeRpcNative({
      workspaceId: 'workspace',
      requesterDevice: hex(signer.publicKey.toBytes()),
      originals: new E2eeRpcOriginals(join(directory, `${name}.sqlite`)),
      ledger: runtime.executionLedger,
      signIntent: testIntentSigner(fixture.genesis, signer),
      binding: binding(signer),
    });
  const journal = RealtimeJournal.create(join(directory, 'journal.sqlite'), Date.now);
  /** Everything a holder of the workspace key can read from the channel. */
  const channel: unknown[] = [];
  const receive = yield* makeEncryptedFeatureReceiver({
    workspaceId: 'workspace',
    machineId,
    genesis: hex(fixture.genesis.toBytes()),
    native: native('receiver', device),
    journal: () => journal,
    authorize: gate.authorizeOwnedExecution,
    authorizeRead: gate.authorizeRead,
    authoritySignal: () =>
      AbortSignal.any([runtime.executionAuthoritySignal(), gate.authoritySignal]),
    isOpen: () => true,
    handle: (request, context) => {
      handled++;
      return machine.handleEncryptedFeatureRpc(request, context);
    },
  });
  let sequence = 0;
  const client = (name: string, signer: typeof phone) => {
    const rpc = native(name, signer);
    const prepare = (params: unknown) => {
      const input = {
        requestId: (++sequence).toString(16).padStart(32, '0'),
        request: {
          workspaceId: 'workspace',
          machineId,
          method: 'machine/agent-config',
          params,
        } as LocalMachineRpcRequest,
      };
      channel.push(params);
      return rpc.prepareFeature(input).pipe(Effect.map((frame) => ({ input, frame })));
    };
    /** The reply, or undefined when the machine ends the exchange without answering. */
    const deliver = Effect.fnUntraced(function* ({
      input,
      frame,
    }: Effect.Success<ReturnType<typeof prepare>>) {
      let response: string | undefined;
      const settled = Promise.withResolvers<void>();
      for (const part of frame.frames ?? [frame.frameHex])
        yield* receive(
          { id: frame.requestId, frame: part },
          {
            deliver: async (_id, bytes) => {
              const accepted = await Effect.runPromise(
                rpc.acceptFeatureResponse(input, Buffer.from(bytes).toString('hex'))
              );
              if (accepted) {
                channel.push(accepted);
                response = JSON.stringify(accepted);
              }
            },
            end: async () => settled.resolve(),
          }
        );
      yield* Effect.promise(() => settled.promise);
      return response === undefined
        ? undefined
        : (JSON.parse(response) as { ok: true; result: unknown } | { ok: false; error: string });
    });
    const send = (params: unknown) => prepare(params).pipe(Effect.flatMap(deliver));
    const control = (operation: AgentConfigControlOperation, sent: unknown[] = []) =>
      Effect.promise(() =>
        requestSealedAgentConfig({
          workspaceId: 'workspace',
          machineId,
          operation,
          send: async (params) => {
            sent.push(params);
            const reply = await Effect.runPromise(send(params));
            if (!reply) throw new Error('no reply');
            return { requesterDevice: hex(signer.publicKey.toBytes()), response: reply };
          },
        }).catch((error: Error) => error.message)
      );
    return { prepare, deliver, send, control };
  };
  /** A modified client: no ownership check of its own, so only the machine can refuse. */
  const forge = Effect.fnUntraced(function* (signer: typeof phone, params: unknown) {
    const requestId = (++sequence).toString(16).padStart(32, '0');
    const request = { workspaceId: 'workspace', machineId, method: 'machine/agent-config', params };
    const json = new TextEncoder().encode(JSON.stringify({ requestId, request }));
    const part = new Uint8Array(8 + json.length);
    new DataView(part.buffer).setUint32(4, 1);
    part.set(json, 8);
    const sealed = yield* (yield* binding(signer)(e2eeRpcResource(machineId))).sealRequest(
      encodeE2eeRpcRequestBody({
        requestId: Uint8Array.from(Buffer.from(requestId, 'hex')),
        expiresAt: Date.now() + 60_000,
        method: request.method,
        params: part,
      })
    );
    let answers = 0;
    const settled = Promise.withResolvers<void>();
    yield* receive(
      { id: requestId, frame: Buffer.from(sealed).toString('hex') },
      { deliver: async () => void answers++, end: async () => settled.resolve() }
    );
    yield* Effect.promise(() => settled.promise);
    return answers;
  });
  return {
    append,
    phone,
    adminDevice: admin,
    forge,
    owner: client('owner-phone', phone),
    admin: client('admin-device', admin),
    channel,
    store,
    machine,
    clearedCapabilities,
    invalidatedLaunchConfigs,
    kicks: () => kicks,
    handled: () => handled,
  };
});

it("saves the owner's Agent without exposing its key to the channel, the journal or a reader", () =>
  execute(
    Effect.gen(function* () {
      const { owner, channel, store, kicks, clearedCapabilities, invalidatedLaunchConfigs } =
        yield* harness;
      const sent: unknown[] = [];
      expect(yield* owner.control(save('work', 1), sent)).toEqual({
        ok: true,
        id: 'work',
        revision: 1,
      });
      expect(kicks()).toBe(1);
      expect(clearedCapabilities).toEqual([{ machineId, configId: 'work' }]);
      expect(invalidatedLaunchConfigs).toEqual(['work']);
      expect(yield* owner.control(save('work', 1))).toMatchObject({ ok: true, revision: 1 });
      const listed = yield* owner.control({ action: 'list' });
      expect(listed).toMatchObject({
        ok: true,
        configs: [{ id: 'work', env: { ANTHROPIC_API_KEY: { set: true } } }],
      });
      expect(JSON.stringify([listed, channel])).not.toContain(SECRET);
      expect(JSON.stringify(channel)).not.toContain('work');
      for (const name of yield* Effect.promise(() => readdir(directory)))
        if (name.includes('.sqlite'))
          expect(
            (yield* Effect.promise(() => readFile(join(directory, name)))).includes(SECRET)
          ).toBe(false);
      expect(yield* owner.send(sent[1])).toMatchObject({ ok: false });
      expect(store.control({ action: 'list' })).toMatchObject({ configs: [{ revision: 1 }] });
    })
  ));

it('refuses another member, an administrator included, even on a fully shared machine', () =>
  execute(
    Effect.gen(function* () {
      const { admin, adminDevice, phone, forge, handled } = yield* harness;
      expect(yield* admin.control(save('unsaved', 1))).toBe('e2ee_machine_not_owned');
      const prepare = (last: number) => ({
        action: 'prepare',
        exchangeId: `00000000-0000-4000-8000-00000000000${last}`,
      });
      expect(yield* forge(adminDevice, prepare(1))).toBe(0);
      expect(handled()).toBe(0);
      expect(yield* forge(phone, prepare(2))).toBe(1);
      expect(handled()).toBe(1);
    })
  ));

it('refuses a device revoked after it prepared a change', () =>
  execute(
    Effect.gen(function* () {
      const { owner, append, phone, store } = yield* harness;
      let late: Effect.Success<ReturnType<typeof owner.prepare>> | undefined;
      const outcome = yield* Effect.promise(() =>
        requestSealedAgentConfig({
          workspaceId: 'workspace',
          machineId,
          operation: save('late', 1),
          send: async (params) => {
            const prepared = await Effect.runPromise(owner.prepare(params));
            if (params.action === 'execute') {
              late = prepared;
              throw new Error('held');
            }
            const response = await Effect.runPromise(owner.deliver(prepared));
            if (!response) throw new Error('no reply');
            return { requesterDevice: hex(phone.publicKey.toBytes()), response };
          },
        }).catch((error: Error) => error.message)
      );
      expect(outcome).toBe('held');
      if (!late) throw new Error('the change was not prepared');
      yield* append({ _tag: 'RevokeDevice', target: phone.publicKey });
      const held = late;
      const delivered = yield* owner.deliver(held).pipe(Effect.result);
      expect(Result.isSuccess(delivered) ? delivered.success : undefined).toBeUndefined();
      expect(store.control({ action: 'list' })).toMatchObject({ configs: [] });
    })
  ));

it('accepts plain operations only from this computer and sealed ones only from the channel', () =>
  execute(
    Effect.gen(function* () {
      const { owner, machine, store } = yield* harness;
      expect(yield* owner.send(save('plain', 1))).toMatchObject({ ok: false });
      expect(store.control({ action: 'list' })).toMatchObject({ configs: [] });
      const local = (params: unknown) =>
        Effect.promise(() =>
          machine.dispatchLocalMachineRpc({
            workspaceId: 'workspace',
            machineId,
            method: 'machine/agent-config',
            params,
          } as Parameters<MachineRuntime['dispatchLocalMachineRpc']>[0])
        );
      expect(yield* local(save('desktop', 2))).toMatchObject({
        ok: true,
        result: { outcome: { ok: true } },
      });
      expect(
        yield* local({ action: 'prepare', exchangeId: '00000000-0000-4000-8000-000000000009' })
      ).toMatchObject({ ok: false });
      expect(yield* owner.control({ action: 'list' })).toMatchObject({
        configs: [{ id: 'desktop' }],
      });
    })
  ));
