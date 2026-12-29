import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Flock } from '@loro-dev/flock-wasm';
import {
  AgentConfigControlOperationSchema,
  getMachineFlockAgentConfigs,
  readMachineFlockRowsFromFlock,
  type AgentConfigId,
  type MachineFlockWritableFlock,
  type MachineId,
} from '@lody/shared';
import type { LocalMachineRpcRequest } from '@lody/shared/local-machine-rpc';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MachineAgentStore } from '@/lib/machine-agent-store';

const SECRET = 'synthetic-key-never-valid';
const machineId = 'machine-id' as MachineId;
const state = vi.hoisted(() => ({
  shared: undefined as unknown,
  handle: undefined as unknown as (request: unknown) => unknown,
  capabilities: {} as Record<string, number>,
  contentMode: 'e2ee' as 'e2ee' | undefined,
  ownerUserId: 'owner',
  thisMachine: 'machine-id',
  written: 0,
}));

vi.mock('@/utils/file-lock', () => ({
  fileLocksLegacy: { withLock: async (_key: string, action: () => Promise<unknown>) => action() },
}));
vi.mock('@/lib/command-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/command-runtime')>()),
  getAuthContextOrThrow: () => ({ machineId: state.thisMachine, userId: 'owner' }),
  resolveWorkspaceOrThrow: async () => ({ id: 'workspace-id', contentMode: state.contentMode }),
  withWorkspaceManager: async (
    _auth: unknown,
    _workspace: unknown,
    _name: string,
    action: (manager: object) => Promise<void>
  ) =>
    action({
      repo: {
        openFlockDoc: async () => ({ flock: state.shared }),
        getDocMeta: async () => undefined,
        getMeta: () => ({ scan: async () => [] }),
        flush: async () => void state.written++,
      },
      getMachinePresenceView: async () => ({ online: new Set(['machine-id']), synced: true }),
      markMachineFlockDocDirty: () => void state.written++,
      syncMachineFlockDoc: async () => true,
    }),
  listAliveDocMetas: async () => [
    {
      meta: {
        id: 'machine-id',
        name: 'Box',
        ownerUserId: state.ownerUserId,
        protocolCapabilities: state.capabilities,
      },
    },
  ],
  runOneShotCommand: async (_name: string, _options: unknown, action: () => Promise<void>) =>
    action(),
  ensureWorkspaceMetaSynced: async () => void state.written++,
  localMachineRpc: async (request: unknown) => state.handle(request),
  withMachineRpcClient: async (
    target: { machineId: string },
    action: (client: object) => Promise<unknown>
  ) =>
    action({
      requestMachineAgentConfig: async (params: unknown) =>
        (state.handle({ machineId: target.machineId, params }) as { outcome: unknown }).outcome,
    }),
}));

let directory: string;
let lines: string[];
let store: MachineAgentStore;
let shared: MachineFlockWritableFlock;

beforeEach(async () => {
  vi.resetModules();
  directory = await mkdtemp(join(tmpdir(), 'lody-agent-command-'));
  shared = new Flock() as unknown as MachineFlockWritableFlock;
  store = new MachineAgentStore({
    file: join(directory, 'agents.json'),
    machineId,
    now: () => 1_000,
  });
  store.completeMigration(shared, { localAgentTypes: [], legacyConfigs: [] });
  store.onChange(() => store.publish(shared));
  Object.assign(state, {
    shared,
    written: 0,
    contentMode: 'e2ee',
    ownerUserId: 'owner',
    thisMachine: 'machine-id',
    capabilities: { machineAgentConfig: 1, magpieImport: 1, providerSetup: 1, builtinPi: 1 },
    handle: (request: LocalMachineRpcRequest) => ({
      type: 'machine/agent-config',
      action: 'operation',
      outcome: store.control(AgentConfigControlOperationSchema.parse(request.params)),
    }),
  });
  lines = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const run = async (...args: string[]) => {
  lines = [];
  vi.resetModules();
  const { agentConfigCommand } = await import('./agent-config');
  await agentConfigCommand.parseAsync(args, { from: 'user' });
  return lines.join('\n');
};
const stored = () => getMachineFlockAgentConfigs(readMachineFlockRowsFromFlock(store.flock));
const create = async () =>
  (await run(
    'create',
    '--agent-type',
    'claude',
    '--name',
    'Work',
    '--env',
    `ANTHROPIC_API_KEY=${SECRET}`,
    '--env',
    'OTHER=1'
  )) as AgentConfigId;

it.each([
  ['an encrypted workspace', 'e2ee', 'machine-id'],
  ['an ordinary workspace', undefined, 'machine-id'],
  ['another machine of an ordinary workspace', undefined, 'laptop'],
] as const)('creates, edits and deletes through the machine in %s', async (_name, mode, from) => {
  Object.assign(state, { contentMode: mode, thisMachine: from });
  vi.stubEnv('LODY_MACHINE_ID', 'machine-id');
  const id = await create();
  expect(stored()[id]?.env).toEqual({ ANTHROPIC_API_KEY: SECRET, OTHER: '1' });

  await run('update', 'Work', '--name', 'Renamed', '--unset-env', 'OTHER', '--env', 'NEW=2');
  expect(stored()[id]).toMatchObject({ name: 'Renamed' });
  expect(stored()[id]?.env).toEqual({ ANTHROPIC_API_KEY: SECRET, NEW: '2' });

  await run('delete', 'Renamed');
  expect(stored()).toEqual({});
  expect(state.written).toBe(0);
});

it('shows which values are set and cannot reveal them', async () => {
  await create();
  const shown = await run('show', 'Work');
  expect(shown).toContain('ANTHROPIC_API_KEY=[configured]');
  expect(shown).not.toContain(SECRET);
  await expect(run('show', 'Work', '--show-secrets')).rejects.toThrow('cannot be shown');
});

it('imports Magpie providers once and leaves them on the machine', async () => {
  const first = JSON.parse(await run('import-magpie', '--targets', 'pi,dsh', '--json'));
  expect(first.providers.map((entry: { status: string }) => entry.status)).toEqual([
    'queued',
    'created',
  ]);
  const again = JSON.parse(await run('import-magpie', '--targets', 'pi,dsh', '--json'));
  expect(again.providers.map((entry: { agentConfigId: string }) => entry.agentConfigId)).toEqual(
    first.providers.map((entry: { agentConfigId: string }) => entry.agentConfigId)
  );
  expect(Object.values(stored()).map((config) => config.agentType)).toEqual(['deepseek']);
  expect(JSON.stringify([...shared.scan()])).not.toContain('127.0.0.1');
});

it('asks for an update instead of writing the shared document for an older machine', async () => {
  state.capabilities = { magpieImport: 1, providerSetup: 1, builtinPi: 1 };
  await expect(create()).rejects.toThrow('Update Lody on Box');
  await expect(run('import-magpie', '--targets', 'pi')).rejects.toThrow('Update Lody on Box');
  expect([...shared.scan()]).toEqual([]);
});

it("names the owner's right before it contacts another member's machine", async () => {
  Object.assign(state, {
    contentMode: undefined,
    thisMachine: 'laptop',
    ownerUserId: 'someone-else',
  });
  vi.stubEnv('LODY_MACHINE_ID', 'machine-id');
  await expect(create()).rejects.toThrow('Only the owner of Box can change its Agents');
  expect(stored()).toEqual({});
});

it("changes the workspace's own cloud machine for a member", async () => {
  Object.assign(state, {
    contentMode: undefined,
    thisMachine: 'laptop',
    ownerUserId: 'svc_ws_workspace-id',
  });
  vi.stubEnv('LODY_MACHINE_ID', 'machine-id');
  await create();
  expect(Object.values(stored())).toHaveLength(1);
});
