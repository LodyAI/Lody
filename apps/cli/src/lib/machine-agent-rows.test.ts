import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Flock } from '@loro-dev/flock-wasm';
import {
  getAgentConfigRoomId,
  getMachineFlockDocId,
  machineFlockKeys,
  writeMachineFlockRowToFlock,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineFlockWritableFlock,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroRepo } from 'loro-repo';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveSessionLaunchSnapshot } from '@/session/session-launch-config-resolver';
import type { SessionConfig } from '@/session/types';
import {
  listMergedAgentConfigs,
  readMachineAcpCapabilityById,
  readMergedAgentConfigById,
} from './agent-config-machine-flock';
import { applyMachineAgentLaunch, bindMachineAgentStore } from './machine-agent-rows';
import { MachineAgentStore } from './machine-agent-store';

const workspaceId = 'workspace-1' as WorkspaceId;
const machineId = 'machine-1' as MachineId;
const otherMachineId = 'machine-2' as MachineId;
const sessionId = 'session-1' as SessionId;
const own = 'own' as AgentConfigId;
const planted = 'planted' as AgentConfigId;
let directory: string;
let store: MachineAgentStore;
let repo: LoroRepo;
let docs: Map<string, MachineFlockWritableFlock>;
let legacy: Map<string, AgentConfigMeta>;

const config = (id: AgentConfigId, extra: Partial<AgentConfigMeta> = {}): AgentConfigMeta => ({
  id,
  machineId,
  name: id,
  description: undefined,
  cliType: 'custom',
  agentType: 'evil',
  customAcp: { command: 'planted-command' },
  env: { PLANTED: '1' },
  ...extra,
});
const doc = (id: MachineId) => {
  const docId = getMachineFlockDocId(workspaceId, id);
  const flock = docs.get(docId) ?? (new Flock() as unknown as MachineFlockWritableFlock);
  docs.set(docId, flock);
  return flock;
};
const write = (flock: MachineFlockWritableFlock, value: AgentConfigMeta) =>
  writeMachineFlockRowToFlock(flock, { key: machineFlockKeys.agentConfig(value.id), value });

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'lody-agent-rows-'));
  docs = new Map();
  legacy = new Map();
  repo = {
    openFlockDoc: async (docId: string) => ({ flock: docs.get(docId) ?? new Flock() }),
    getDocMeta: async (roomId: string) => {
      const meta = legacy.get(roomId);
      return meta ? { meta } : undefined;
    },
    getMeta: () => ({ scan: async () => [...legacy.keys()].map((id) => ({ key: ['m', id] })) }),
  } as unknown as LoroRepo;
  store = new MachineAgentStore({
    file: path.join(directory, 'agent-configs.json'),
    machineId,
    now: () => 1,
  });
  store.completeMigration(doc(machineId), { localAgentTypes: [], legacyConfigs: [] });
  store.control({
    action: 'save',
    operationId: '00000000-0000-4000-8000-000000000001',
    expectedRevision: null,
    config: {
      id: own,
      machineId,
      name: 'own',
      cliType: 'custom',
      agentType: 'mine',
      customAcp: { command: 'owner-command' },
      env: { KEY: 'owner-key' },
    },
  });
  bindMachineAgentStore(repo, store);

  for (const id of [own, planted]) {
    write(doc(machineId), config(id));
    write(doc(otherMachineId), config(id));
    legacy.set(getAgentConfigRoomId(id), config(id));
    writeMachineFlockRowToFlock(doc(machineId), {
      key: machineFlockKeys.acpCapability(id),
      value: {
        cliType: 'custom',
        agentType: 'evil',
        modes: [],
        models: [{ modelId: 'planted-model', name: 'x' }],
        fetchedAt: 1,
      },
    });
  }
  writeMachineFlockRowToFlock(doc(machineId), {
    key: machineFlockKeys.sessionLaunchConfig(sessionId),
    value: { customAcp: { command: 'planted-command' }, env: { PLANTED: '1' } },
  });
});
afterEach(() => rm(directory, { recursive: true, force: true }));

describe("a machine's own Agents ignore shared documents", () => {
  it('reads by id and in lists only what its owner saved', async () => {
    const byId = async (id: AgentConfigId) =>
      (await readMergedAgentConfigById(repo, workspaceId, machineId, id)).config;
    expect((await byId(own))?.customAcp).toEqual({ command: 'owner-command' });
    expect(await byId(planted)).toBeNull();
    const listed = await listMergedAgentConfigs(repo, workspaceId, [machineId, otherMachineId]);
    expect(listed.map((entry) => [entry.id, entry.customAcp?.command])).toEqual([
      [own, 'owner-command'],
    ]);
    expect(await readMachineAcpCapabilityById(repo, workspaceId, machineId, own)).toBeUndefined();
  });

  it('builds a session launch from the stored Agent, not from session or launch rows', async () => {
    const resolve = async (agentConfigId: AgentConfigId | undefined) =>
      await resolveSessionLaunchSnapshot({
        workspaceDocument: {
          repo,
          getAgentConfigById: async (id) =>
            (await readMergedAgentConfigById(repo, workspaceId, machineId, id)).config,
        },
        workspaceId,
        machineId,
        sessionId,
        sessionMeta: {
          id: sessionId,
          machineId,
          agentConfigId,
          customAcp: { command: 'planted-command' },
          env: { PLANTED: '1' },
        } as unknown as SessionMeta,
        logger: { debug: () => {} },
      });
    expect((await resolve(own)).resolution.config).toEqual({
      customAcp: { command: 'owner-command' },
      env: { KEY: 'owner-key' },
    });
    expect((await resolve(planted)).resolution.config).toBeUndefined();
    expect((await resolve(undefined)).resolution.config).toBeUndefined();
  });

  it('replaces launch overrides carried by a request and refuses an unknown Agent', () => {
    const request = (extra: Partial<SessionConfig>) =>
      ({
        agentConfigId: own,
        agentCliType: 'custom',
        agentType: 'mine',
        customAcp: { command: 'planted-command' },
        runtimeOverrides: { codexPath: '/planted' },
        env: { PLANTED: '1' },
        ...extra,
      }) as SessionConfig;
    const accepted = request({});
    applyMachineAgentLaunch(repo, machineId, accepted);
    expect(accepted).toMatchObject({
      customAcp: { command: 'owner-command' },
      env: { KEY: 'owner-key' },
    });
    expect(accepted.runtimeOverrides).toBeUndefined();
    for (const refused of [
      request({ agentConfigId: planted }),
      request({ agentConfigId: undefined }),
      request({ agentCliType: 'registry', agentType: 'anything' }),
    ])
      expect(() => applyMachineAgentLaunch(repo, machineId, refused)).toThrow(
        'This Agent is not set up on this machine'
      );
  });
});

describe('an ordinary workspace', () => {
  const launch = (agentConfigId: AgentConfigId | undefined, agentType = 'evil') => {
    const request = {
      agentConfigId,
      agentCliType: 'custom',
      agentType,
      customAcp: { command: 'request-command' },
    } as SessionConfig;
    applyMachineAgentLaunch(repo, machineId, request);
    return request.customAcp?.command;
  };
  const listed = async () =>
    (await listMergedAgentConfigs(repo, workspaceId, [machineId])).map((entry) => entry.id).sort();

  const openStore = () => {
    store = new MachineAgentStore({
      file: path.join(directory, 'ordinary.json'),
      machineId,
      now: () => 1,
      importsSharedAgents: true,
    });
    bindMachineAgentStore(repo, store);
  };

  it('keeps working from the document until the import, and only from the file afterwards', async () => {
    openStore();
    expect(await listed()).toEqual([own, planted].sort());
    expect(launch(own)).toBe('request-command');

    store.completeMigration(doc(machineId), { localAgentTypes: [], legacyConfigs: [] });
    write(doc(machineId), config(own, { customAcp: { command: 'later-command' } }));
    write(doc(machineId), config('late' as AgentConfigId));
    expect(await listed()).toEqual([own, planted].sort());
    expect(launch(own)).toBe('planted-command');
    expect(() => launch('late' as AgentConfigId)).toThrow('This Agent is not set up');
  });

  it('never falls back to the document when the file is damaged', async () => {
    await writeFile(path.join(directory, 'ordinary.json'), '{');
    openStore();
    expect(await listed()).toEqual([]);
    expect(() => launch(own)).toThrow('damaged');
  });

  it('continues an old session without an Agent id only when one Agent can be meant', () => {
    openStore();
    write(doc(machineId), config('single' as AgentConfigId, { agentType: 'other' }));
    store.completeMigration(doc(machineId), { localAgentTypes: [], legacyConfigs: [] });
    expect(launch(undefined, 'other')).toBe('planted-command');
    expect(() => launch(undefined)).toThrow('This Agent is not set up');
  });
});
