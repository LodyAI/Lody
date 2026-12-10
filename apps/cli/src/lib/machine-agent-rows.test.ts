import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  type LocalProjectId,
  type MachineFlockWritableFlock,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroRepo } from 'loro-repo';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveSessionLaunchSnapshot } from '@/session/session-launch-config-resolver';
import type { SessionConfig } from '@/session/types';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { resolveSessionWorktreeCleanupConfig } from '@/session/worktree/worktree-config-resolver';
import { readLocalProjectWorktreeSetup } from '@/session/worktree/worktree-setup-config-store';
import type { Logger } from '@/utils/logger';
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
const unsaved = 'unsaved' as AgentConfigId;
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
  agentType: 'shared',
  customAcp: { command: 'shared-command' },
  env: { SHARED: '1' },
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

  for (const id of [own, unsaved]) {
    write(doc(machineId), config(id));
    write(doc(otherMachineId), config(id));
    legacy.set(getAgentConfigRoomId(id), config(id));
    writeMachineFlockRowToFlock(doc(machineId), {
      key: machineFlockKeys.acpCapability(id),
      value: {
        cliType: 'custom',
        agentType: 'shared',
        modes: [],
        models: [{ modelId: 'shared-model', name: 'x' }],
        fetchedAt: 1,
      },
    });
  }
  writeMachineFlockRowToFlock(doc(machineId), {
    key: machineFlockKeys.sessionLaunchConfig(sessionId),
    value: { customAcp: { command: 'shared-command' }, env: { SHARED: '1' } },
  });
});
afterEach(() => rm(directory, { recursive: true, force: true }));

describe("a machine's own Agents ignore shared documents", () => {
  it('reads by id and in lists only what its owner saved', async () => {
    const byId = async (id: AgentConfigId) =>
      (await readMergedAgentConfigById(repo, workspaceId, machineId, id)).config;
    expect((await byId(own))?.customAcp).toEqual({ command: 'owner-command' });
    expect(await byId(unsaved)).toBeNull();
    const listed = await listMergedAgentConfigs(repo, workspaceId, [machineId, otherMachineId]);
    expect(listed.map((entry) => [entry.id, entry.customAcp?.command])).toEqual([
      [own, 'owner-command'],
    ]);
    expect(await readMachineAcpCapabilityById(repo, workspaceId, machineId, own)).toBeUndefined();
  });

  const sessionMeta = (agentConfigId: AgentConfigId | undefined, host: MachineId) =>
    ({
      id: sessionId,
      machineId: host,
      agentConfigId,
      customAcp: { command: 'shared-command' },
      env: { SHARED: '1' },
      worktreeSetup: { scripts: { bash: 'shared-script' } },
      worktreeCleanup: { scripts: { bash: 'shared-script' } },
    }) as unknown as SessionMeta;

  it.each([machineId, otherMachineId])(
    'builds a session launch only from the stored Agent when session data names %s',
    async (host) => {
      const resolve = async (
        agentConfigId: AgentConfigId | undefined,
        getAgentConfigById = async (id: AgentConfigId, on?: MachineId) =>
          (await readMergedAgentConfigById(repo, workspaceId, on ?? machineId, id)).config
      ) =>
        (
          await resolveSessionLaunchSnapshot({
            workspaceDocument: { repo, getAgentConfigById },
            workspaceId,
            machineId,
            sessionId,
            sessionMeta: sessionMeta(agentConfigId, host),
            logger: { debug: () => {} },
          })
        ).resolution.config;
      expect(await resolve(own)).toEqual({
        customAcp: { command: 'owner-command' },
        env: { KEY: 'owner-key' },
      });
      expect(await resolve(unsaved)).toBeUndefined();
      expect(await resolve(undefined)).toBeUndefined();
      expect(
        await resolve(unsaved, async () => {
          throw new Error('unreadable');
        })
      ).toBeUndefined();
    }
  );

  it.each([machineId, otherMachineId])(
    'takes no cleanup script from session data that names %s',
    async (host) => {
      const cleanup = () =>
        resolveSessionWorktreeCleanupConfig({
          token: '',
          workspaceId,
          machineId,
          sessionId,
          sessionMeta: sessionMeta(own, host),
          workspaceDocument: { repo } as unknown as LoroDocumentManager,
          logger: { debug: () => {} } as unknown as Logger,
        });
      expect(await cleanup()).toBeNull();
      repo.openFlockDoc = async () => {
        throw new Error('unreadable');
      };
      expect(await cleanup()).toBeNull();
    }
  );

  it('reads project scripts only from the folder of a registered project', async () => {
    vi.stubEnv('LODY_DATA_DIR', directory);
    const script = { scripts: { bash: 'true' } };
    for (const folder of ['local-project-setup/project', 'elsewhere']) {
      await mkdir(path.join(directory, folder), { recursive: true });
      await writeFile(path.join(directory, folder, 'setup.json'), JSON.stringify(script));
    }
    try {
      expect(await readLocalProjectWorktreeSetup('project' as LocalProjectId)).toEqual(script);
      await expect(readLocalProjectWorktreeSetup('../elsewhere' as LocalProjectId)).rejects.toThrow(
        'Invalid local project'
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('replaces launch overrides carried by a request and refuses an unknown Agent', () => {
    const request = (extra: Partial<SessionConfig>) =>
      ({
        agentConfigId: own,
        agentCliType: 'custom',
        agentType: 'mine',
        customAcp: { command: 'shared-command' },
        runtimeOverrides: { codexPath: '/shared' },
        env: { SHARED: '1' },
        worktreeSetup: { scripts: { bash: 'shared-script' } },
        worktreeCleanup: { scripts: { bash: 'shared-script' } },
        ...extra,
      }) as SessionConfig;
    const accepted = request({});
    applyMachineAgentLaunch(repo, machineId, accepted);
    expect(accepted).toMatchObject({
      customAcp: { command: 'owner-command' },
      env: { KEY: 'owner-key' },
    });
    expect(accepted.runtimeOverrides).toBeUndefined();
    expect(accepted.worktreeSetup).toBeUndefined();
    expect(accepted.worktreeCleanup).toBeUndefined();
    for (const refused of [
      request({ agentConfigId: unsaved }),
      request({ agentConfigId: undefined }),
      request({ agentCliType: 'registry', agentType: 'anything' }),
    ])
      expect(() => applyMachineAgentLaunch(repo, machineId, refused)).toThrow(
        'This Agent is not set up on this machine'
      );
  });

  it('gives an extension Agent no launch settings from the request', () => {
    const request = {
      agentConfigId: 'plugin:example:agent',
      agentCliType: 'builtin',
      agentType: 'codex',
      env: { SHARED: '1' },
      magpieGatewayUrl: 'http://127.0.0.1:1',
      accountProfile: { shared: true },
      codexAuth: { shared: true },
      worktreeSetup: { scripts: { bash: 'shared-script' } },
    } as unknown as SessionConfig;
    applyMachineAgentLaunch(repo, machineId, request);
    expect(JSON.parse(JSON.stringify(request))).toEqual({
      agentConfigId: 'plugin:example:agent',
      agentCliType: 'builtin',
      agentType: 'codex',
      env: {},
    });
  });
});

describe('an ordinary workspace', () => {
  const launch = (agentConfigId: AgentConfigId | undefined, agentType = 'shared') => {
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
    expect(await listed()).toEqual([own, unsaved].sort());
    expect(launch(own)).toBe('request-command');

    store.completeMigration(doc(machineId), { localAgentTypes: [], legacyConfigs: [] });
    write(doc(machineId), config(own, { customAcp: { command: 'later-command' } }));
    write(doc(machineId), config('late' as AgentConfigId));
    expect(await listed()).toEqual([own, unsaved].sort());
    expect(launch(own)).toBe('shared-command');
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
    expect(launch(undefined, 'other')).toBe('shared-command');
    expect(() => launch(undefined)).toThrow('This Agent is not set up');
  });
});
