import { createStore } from 'jotai';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyAgentConfigDraft,
  machineFlockKeys,
  serializeMachineFlockKey,
  toOwnerAgentConfigView,
  type AgentConfigControlOperation,
  type AgentConfigControlResult,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';

import {
  cmdCreateAgentConfigAtom,
  cmdCreateProviderSetupAtom,
  cmdPatchAgentConfigAtom,
  cmdRetryProviderSetupAtom,
  cmdSubmitAgentConfigAtom,
  deleteAgentConfigAtom,
  deleteProviderSetupAtom,
  getAllAgentConfigAtom,
  getAllProviderSetupsAtom,
} from '../src/atoms/agents';
import { setMachineFlockRowsForMachineAtom } from '../src/atoms/machine-flock';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import { loadMachineAgentForEdit } from '../src/lib/machine-agent-control';

const workspaceId = 'workspace-machine-agents' as WorkspaceId;
const machineId = 'machine-1' as MachineId;
const agentId = 'agent-1' as AgentConfigId;
const SECRET = 'SYNTHETIC_AGENT_KEY';

/** Keeps configurations the way an owning machine does, with the shared draft rules. */
function createMachine() {
  const configs = new Map<string, { config: AgentConfigMeta; revision: number }>();
  const pendingReview = new Map<string, { config: AgentConfigMeta; revision: number }>();
  const setups = new Map<string, number>();
  const answered = new Map<string, AgentConfigControlResult>();
  let beforeSave: (() => void) | undefined;
  let loseAnswer = false;
  const control = async (
    operation: AgentConfigControlOperation
  ): Promise<AgentConfigControlResult> => {
    const conflict = { ok: false, code: 'conflict', error: 'changed elsewhere' } as const;
    if (operation.action === 'list')
      return {
        ok: true,
        configs: [...configs.values()].map((entry) =>
          toOwnerAgentConfigView(entry.config, entry.revision)
        ),
        pendingReview: [...pendingReview.values()].map((entry) =>
          toOwnerAgentConfigView(entry.config, entry.revision)
        ),
      };
    const earlier = answered.get(operation.operationId);
    if (earlier) return earlier;
    if (operation.action === 'save') {
      beforeSave?.();
      beforeSave = undefined;
      const { id } = operation.config;
      const current = configs.get(id);
      if ((current?.revision ?? null) !== operation.expectedRevision) return conflict;
      const config = applyAgentConfigDraft(operation.config, current?.config);
      if (!config) return { ok: false, code: 'invalid', error: 'invalid' };
      if (operation.setup) {
        setups.set(id, 1);
        return { ok: true, id };
      }
      const revision = (current?.revision ?? 0) + 1;
      configs.set(id, { config, revision });
      const outcome = { ok: true, id, revision } as const;
      answered.set(operation.operationId, outcome);
      if (!loseAnswer) return outcome;
      loseAnswer = false;
      return { ok: false, code: 'unavailable', error: 'timeout' };
    }
    if (operation.action === 'delete') {
      if (configs.get(operation.id)?.revision !== operation.expectedRevision) return conflict;
      configs.delete(operation.id);
      return { ok: true, id: operation.id };
    }
    if (operation.action === 'review') {
      const entry = pendingReview.get(operation.id);
      if (entry?.revision !== operation.expectedRevision) return conflict;
      pendingReview.delete(operation.id);
      if (operation.decision === 'keep') configs.set(operation.id, entry);
      return { ok: true, id: operation.id };
    }
    const attempt = setups.get(operation.id);
    if (attempt === undefined) return { ok: false, code: 'not-found', error: 'no setup' };
    if (operation.action === 'setup-retry') setups.set(operation.id, attempt + 1);
    else setups.delete(operation.id);
    return { ok: true, id: operation.id };
  };
  return {
    configs,
    pendingReview,
    setups,
    control,
    loseNextAnswer: () => {
      loseAnswer = true;
    },
    changeBeforeNextSave: (change: () => void) => {
      beforeSave = change;
    },
  };
}

const agent = (extra: Partial<AgentConfigMeta> = {}): AgentConfigMeta => ({
  id: agentId,
  machineId,
  name: 'Agent',
  description: undefined,
  cliType: 'custom',
  agentType: 'custom-agent',
  customAcp: { command: 'node', args: ['server.js'] },
  env: { API_KEY: SECRET },
  prompt: '',
  ...extra,
});

describe('Agents kept by their machine', () => {
  let machine: ReturnType<typeof createMachine>;
  let store: ReturnType<typeof createStore>;
  let runtime: WorkspaceRuntime;

  beforeEach(() => {
    machine = createMachine();
    store = createStore();
    const refuse = () => {
      throw new Error('wrote the shared document');
    };
    runtime = {
      workspaceId,
      workspaceSlug: 'machine-agents',
      requestMachineAgentConfig: (_machineId: MachineId, operation: AgentConfigControlOperation) =>
        machine.control(operation),
      repo: { openFlockDoc: refuse, getDocMeta: refuse },
      writer: {
        flockRowPut: refuse,
        flockRowDelete: refuse,
        flockRowUpdate: refuse,
        deleteDoc: refuse,
      },
    } as unknown as WorkspaceRuntime;
    store.set(runtimeAtom, runtime);
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, 'machine-agents');
  });

  const stored = () => machine.configs.get(agentId)?.config;

  it('stores a new Agent on its machine and shows it without its command or keys', async () => {
    await store.set(cmdCreateAgentConfigAtom, agent());
    expect(stored()).toMatchObject({
      customAcp: { command: 'node', args: ['server.js'] },
      env: { API_KEY: SECRET },
    });
    const shown = store.get(getAllAgentConfigAtom);
    expect(shown).toMatchObject([{ id: agentId, name: 'Agent', env: {} }]);
    expect(shown[0]?.customAcp).toBeUndefined();
  });

  it('edits from what the machine holds and keeps the keys that were not replaced', async () => {
    await store.set(
      cmdCreateAgentConfigAtom,
      agent({
        env: {
          API_KEY: SECRET,
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
          OTHER: 'x',
        },
      })
    );
    const [shown] = store.get(getAllAgentConfigAtom);
    const { config, edit } = await loadMachineAgentForEdit(runtime, shown!);
    expect(config.customAcp).toEqual({ command: 'node', args: ['server.js'] });
    expect(config.env).toEqual({});
    expect(edit.keepEnv).toEqual(['API_KEY', 'ANTHROPIC_BASE_URL', 'OTHER']);
    const revision = await store.set(cmdSubmitAgentConfigAtom, {
      config: { ...config, name: 'Renamed', env: { ADDED: 'new' } },
      isNew: false,
      edit: { ...edit, keepEnv: ['API_KEY', 'ANTHROPIC_BASE_URL'] },
    });
    expect(revision).toBe(2);
    expect(stored()).toMatchObject({
      name: 'Renamed',
      env: { API_KEY: SECRET, ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425', ADDED: 'new' },
    });
    expect(Object.keys(stored()!.env).sort()).toEqual(['ADDED', 'ANTHROPIC_BASE_URL', 'API_KEY']);
  });

  it('refuses an edit that another device overtook', async () => {
    await store.set(cmdCreateAgentConfigAtom, agent());
    const { config, edit } = await loadMachineAgentForEdit(runtime, agent());
    await store.set(cmdSubmitAgentConfigAtom, {
      config: { ...config, name: 'Phone' },
      isNew: false,
      edit,
    });
    await expect(
      store.set(cmdSubmitAgentConfigAtom, {
        config: { ...config, name: 'Laptop' },
        isNew: false,
        edit,
      })
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(stored()?.name).toBe('Phone');
  });

  it('changes one default without touching the rest, also when another edit lands between', async () => {
    await store.set(cmdCreateAgentConfigAtom, agent());
    machine.changeBeforeNextSave(() => {
      machine.configs.set(agentId, { config: agent({ name: 'Renamed' }), revision: 2 });
    });
    const [shown] = store.get(getAllAgentConfigAtom);
    await store.set(cmdPatchAgentConfigAtom, {
      config: shown!,
      patch: () => ({ sessionDefaults: { modeId: 'plan', configOptionValues: {} } }),
    });
    expect(stored()).toMatchObject({
      name: 'Renamed',
      customAcp: { command: 'node' },
      env: { API_KEY: SECRET },
      sessionDefaults: { modeId: 'plan' },
    });
    expect(store.get(getAllAgentConfigAtom)[0]?.sessionDefaults?.modeId).toBe('plan');
  });

  it('refuses to save a displayed Agent as if it were the whole configuration', async () => {
    await store.set(cmdCreateAgentConfigAtom, agent());
    const [shown] = store.get(getAllAgentConfigAtom);
    await expect(
      store.set(cmdSubmitAgentConfigAtom, { config: shown!, isNew: false })
    ).rejects.toThrow();
    expect(stored()?.env).toEqual({ API_KEY: SECRET });
  });

  it('queues a builtin for setup on the machine', async () => {
    await store.set(cmdSubmitAgentConfigAtom, {
      config: agent({ cliType: 'builtin', agentType: 'codex', customAcp: undefined }),
      isNew: true,
      setup: true,
    });
    expect(store.get(getAllProviderSetupsAtom)).toMatchObject([
      { id: agentId, status: 'queued', config: { env: {} } },
    ]);
  });

  it('retries and cancels a setup on the machine', async () => {
    await store.set(
      cmdCreateProviderSetupAtom,
      agent({ cliType: 'builtin', agentType: 'codex', customAcp: undefined })
    );
    const key = machineFlockKeys.providerSetup(agentId);
    await store.set(setMachineFlockRowsForMachineAtom, {
      workspaceId,
      machineId,
      rows: {
        [serializeMachineFlockKey(key)]: {
          key,
          value: {
            ...store.get(getAllProviderSetupsAtom)[0]!,
            status: 'failed',
            failureCode: 'verification-failed',
          },
        },
      },
      mode: 'merge',
    });
    await store.set(cmdRetryProviderSetupAtom, agentId);
    expect(machine.setups.get(agentId)).toBe(2);
    const [retried] = store.get(getAllProviderSetupsAtom);
    expect(retried).toMatchObject({ status: 'queued', attempt: 2 });
    expect(retried).not.toHaveProperty('failureCode');

    await store.set(deleteProviderSetupAtom, agentId);
    expect(machine.setups.size).toBe(0);
    expect(store.get(getAllProviderSetupsAtom)).toEqual([]);
  });

  it('deletes through the machine', async () => {
    await store.set(cmdCreateAgentConfigAtom, agent());
    await store.set(deleteAgentConfigAtom, agentId);
    expect(stored()).toBeUndefined();
    expect(store.get(getAllAgentConfigAtom)).toEqual([]);
  });

  it('can save again after the answer to a save was lost', async () => {
    machine.loseNextAnswer();
    const input = { config: agent(), isNew: true };
    await expect(store.set(cmdSubmitAgentConfigAtom, input)).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(await store.set(cmdSubmitAgentConfigAtom, input)).toBe(1);
    expect(machine.configs.size).toBe(1);
  });

  it('removes an Agent that still waits for review', async () => {
    machine.pendingReview.set(agentId, { config: agent(), revision: 4 });
    await store.set(setMachineFlockRowsForMachineAtom, {
      workspaceId,
      machineId,
      rows: {
        [serializeMachineFlockKey(machineFlockKeys.agentConfig(agentId))]: {
          key: machineFlockKeys.agentConfig(agentId),
          value: { ...agent({ env: {} }), needsReview: true },
        },
      },
    });
    await store.set(deleteAgentConfigAtom, agentId);
    expect(machine.pendingReview.size).toBe(0);
    expect(store.get(getAllAgentConfigAtom)).toEqual([]);
  });
});
