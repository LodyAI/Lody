import { describe, expect, it, vi } from 'vitest';
import type { LoroRepo } from 'loro-repo';
import {
  deleteAgentConfigFromFlock,
  machineFlockKeys,
  type AgentConfigMeta,
  type MachineFlockKey,
  type MachineFlockWritableFlock,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import {
  findSoleMachineAgentConfig,
  readMachineAgentConfigs,
  readMachineBuiltinAgentOptOuts,
  readPiExtensionSelections,
  unselectPiExtensions,
  upsertMachineAgentConfig,
} from '../src/lib/agent-config-machine-flock';

const workspaceId = 'workspace-1' as WorkspaceId;
const machineId = 'machine-1' as MachineId;

/** Minimal in-memory flock: plain key -> value storage, enough to check row and opt-out writes/deletes. */
class FakeFlock {
  readonly rows = new Map<string, { key: MachineFlockKey; value: unknown }>();

  scan(options?: { prefix?: readonly unknown[] }) {
    return [...this.rows.values()].filter((row) => {
      const prefix = options?.prefix;
      return !prefix || prefix.every((part, index) => row.key[index] === part);
    });
  }

  set(key: MachineFlockKey, value: unknown): void {
    this.rows.set(JSON.stringify(key), { key: [...key] as MachineFlockKey, value });
  }

  delete(key: MachineFlockKey): void {
    this.rows.delete(JSON.stringify(key));
  }

  commit(): void {}
}

function createFakeRepo() {
  const flock = new FakeFlock();
  const repo = {
    openFlockDoc: vi.fn(async () => ({ flock, syncOnce: vi.fn(async () => {}) })),
    getDocMeta: vi.fn(async () => null),
    getMeta: vi.fn(() => undefined),
    deleteDoc: vi.fn(async () => {}),
    flush: vi.fn(async () => {}),
  } as unknown as LoroRepo;
  return { repo, flock };
}

const kimiConfig: AgentConfigMeta = {
  id: 'agent-config-kimi',
  machineId,
  name: 'Kimi Code',
  cliType: 'builtin',
  agentType: 'kimi',
  env: {},
} as AgentConfigMeta;

const customConfig: AgentConfigMeta = {
  id: 'agent-config-custom',
  machineId,
  name: 'My ACP',
  cliType: 'custom',
  agentType: 'custom-acp',
  env: {},
} as AgentConfigMeta;

/** The removal the machine's store applies to its own rows. */
const removeAgent = (flock: unknown, config: AgentConfigMeta) =>
  deleteAgentConfigFromFlock(flock as MachineFlockWritableFlock, config, 1);

describe('machine flock agent config opt-out', () => {
  it('records an opt-out when a managed builtin config is deleted', async () => {
    const { repo, flock } = createFakeRepo();
    await upsertMachineAgentConfig(repo, workspaceId, kimiConfig);
    expect(Object.keys(await readMachineAgentConfigs(repo, workspaceId, machineId))).toHaveLength(
      1
    );

    removeAgent(flock, kimiConfig);

    // Row gone, opt-out kept -- that record is how the next startup auto-registration
    // knows the user removed it.
    expect(await readMachineAgentConfigs(repo, workspaceId, machineId)).toEqual({});
    expect(await readMachineBuiltinAgentOptOuts(repo, workspaceId, machineId)).toEqual(
      new Set(['kimi'])
    );
    const optOutRow = flock.rows.get(JSON.stringify(machineFlockKeys.builtinAgentOptOut('kimi')));
    expect(optOutRow?.value).toEqual({ v: 1, removedAt: expect.any(Number) });
  });

  it('clears the opt-out when the same builtin type is added back', async () => {
    const { repo, flock } = createFakeRepo();
    await upsertMachineAgentConfig(repo, workspaceId, kimiConfig);
    removeAgent(flock, kimiConfig);
    expect(await readMachineBuiltinAgentOptOuts(repo, workspaceId, machineId)).toEqual(
      new Set(['kimi'])
    );

    // Adding it back retracts the removal, so the opt-out has to disappear with it, or
    // the list holds it while startup still treats it as removed.
    await upsertMachineAgentConfig(repo, workspaceId, {
      ...kimiConfig,
      id: 'agent-config-kimi-2',
    } as AgentConfigMeta);

    expect(await readMachineBuiltinAgentOptOuts(repo, workspaceId, machineId)).toEqual(new Set());
    expect(Object.keys(await readMachineAgentConfigs(repo, workspaceId, machineId))).toHaveLength(
      1
    );
  });

  it('does not record an opt-out for non-managed configs', async () => {
    const { repo, flock } = createFakeRepo();
    await upsertMachineAgentConfig(repo, workspaceId, customConfig);
    removeAgent(flock, customConfig);

    // Custom providers are outside startup auto-registration, so no opt-out is needed or wanted.
    expect(await readMachineBuiltinAgentOptOuts(repo, workspaceId, machineId)).toEqual(new Set());
  });

  it('records an opt-out even when the config row is already gone', async () => {
    const { repo, flock } = createFakeRepo();
    // The row never existed, so the delete only writes the opt-out -- that change still has
    // to be persisted and must not be swallowed by the "row unchanged" early return.
    removeAgent(flock, kimiConfig);

    expect(await readMachineBuiltinAgentOptOuts(repo, workspaceId, machineId)).toEqual(
      new Set(['kimi'])
    );
  });
});

describe('findSoleMachineAgentConfig', () => {
  const find = (repo: LoroRepo) =>
    findSoleMachineAgentConfig(repo, workspaceId, machineId, 'builtin', 'kimi');

  it('returns the only provider of a type and none when absent or ambiguous', async () => {
    const { repo } = createFakeRepo();
    expect(await find(repo)).toBeUndefined();

    await upsertMachineAgentConfig(repo, workspaceId, kimiConfig);
    await upsertMachineAgentConfig(repo, workspaceId, customConfig);
    expect((await find(repo))?.id).toBe(kimiConfig.id);

    await upsertMachineAgentConfig(repo, workspaceId, {
      ...kimiConfig,
      id: 'agent-config-kimi-2',
    } as AgentConfigMeta);
    expect(await find(repo)).toBeUndefined();
  });
});

describe('Pi extension selections', () => {
  const pi = (id: string, piExtensions: string[]) =>
    ({
      id,
      machineId,
      name: id,
      cliType: 'builtin',
      agentType: 'pi',
      env: {},
      runtimeOverrides: { piExtensions },
    }) as AgentConfigMeta;

  it('drops only the named paths, from every Pi provider on the machine', async () => {
    const { repo } = createFakeRepo();
    await upsertMachineAgentConfig(repo, workspaceId, pi('pi-a', ['/pc/ext.ts', '/other.ts']));
    await upsertMachineAgentConfig(repo, workspaceId, pi('pi-b', ['/pc/ext.ts']));
    await upsertMachineAgentConfig(repo, workspaceId, kimiConfig);
    expect(await readPiExtensionSelections(repo, workspaceId, machineId)).toEqual([
      '/pc/ext.ts',
      '/other.ts',
    ]);

    await unselectPiExtensions(repo, workspaceId, machineId, ['/pc/ext.ts']);

    const configs = await readMachineAgentConfigs(repo, workspaceId, machineId);
    expect(configs['pi-a' as AgentConfigMeta['id']]?.runtimeOverrides).toEqual({
      piExtensions: ['/other.ts'],
    });
    expect(configs['pi-b' as AgentConfigMeta['id']]?.runtimeOverrides).toBeUndefined();
    expect(configs[kimiConfig.id]).toEqual(kimiConfig);
  });
});
