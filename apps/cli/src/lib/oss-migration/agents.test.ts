import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MachineId } from '@lody/shared';
import { MachineAgentStore } from '../machine-agent-store';
import { createMigratedAgents, takeMachineAgents } from './agents';
import { manifestSchema, type Manifest } from './model';

const agent = {
  id: 'agent-1',
  machineId: 'cloud-machine',
  name: 'Own endpoint',
  cliType: 'custom',
  agentType: 'custom',
  customAcp: { command: '/opt/agent', args: ['--acp'] },
  env: { EXAMPLE_API_KEY: 'synthetic-key' },
};
const project = { key: ['localProject', 'project'], value: { rootPath: '/synthetic/project' } };

const snapshot = (targetContentMode: Manifest['targetContentMode']): Manifest =>
  manifestSchema.parse({
    version: 2,
    sourcePath: '/synthetic',
    sourceWorkspaceId: 'source',
    sourceMachineId: 'local-machine',
    sourceUserId: 'local:owner',
    sourceName: 'OSS',
    targetWorkspaceId: 'cloud',
    targetContentMode,
    targetGenesisHash: 'a'.repeat(64),
    targetMachineId: 'cloud-machine',
    targetUserId: 'cloud-owner',
    deployment: 'https://test.invalid',
    migrationId: 'b'.repeat(32),
    documents: [],
    flocks: [
      {
        id: 'cloud:mf:cloud-machine',
        rows: [
          project,
          { key: ['agentConfig', agent.id], value: agent },
          { key: ['agentConfigIndex', agent.id], value: true },
          { key: ['sessionLaunchConfig', 'session'], value: { env: agent.env } },
        ],
      },
    ],
    machineMeta: {},
    createdAt: '2026-12-10T00:00:00.000Z',
  });

describe('Agents of a migrated OSS snapshot', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-migrated-agents-'));
  });
  afterEach(() => fs.rm(directory, { recursive: true, force: true }));

  const openStore = () => {
    const store = new MachineAgentStore({
      file: path.join(directory, 'agents.json'),
      machineId: 'cloud-machine' as MachineId,
      now: () => 1,
    });
    return store;
  };

  it.each(['protected', 'plaintext'] as const)(
    'keeps commands and keys out of the rows uploaded to a %s workspace',
    (mode) => {
      const { manifest, agents } = takeMachineAgents(snapshot(mode));
      expect(manifest.flocks).toEqual([{ id: 'cloud:mf:cloud-machine', rows: [project] }]);
      expect(agents).toEqual([agent]);
    }
  );

  it('adds them to the machine once and does not bring a deleted one back', async () => {
    const { agents } = takeMachineAgents(snapshot('protected'));
    const store = openStore();
    const request = async (operation: Parameters<typeof store.control>[0]) =>
      store.control(operation);

    expect(await createMigratedAgents(agents, request)).toEqual([]);
    const listed = store.control({ action: 'list' });
    expect(listed).toMatchObject({
      ok: true,
      configs: [{ id: agent.id, customAcp: agent.customAcp, env: { EXAMPLE_API_KEY: {} } }],
    });
    expect(JSON.stringify(listed)).not.toContain('synthetic-key');
    expect([...store.flock.scan({ prefix: ['agentConfig'] })]).toMatchObject([
      { value: { env: agent.env } },
    ]);

    store.control({
      action: 'delete',
      operationId: '11111111-1111-4111-8111-111111111111',
      id: agent.id,
      expectedRevision: 1,
    });
    expect(await createMigratedAgents(agents, request)).toEqual([]);
    expect(store.control({ action: 'list' })).toMatchObject({ configs: [] });
  });

  it('names every Agent that the machine did not take', async () => {
    const { agents } = takeMachineAgents(snapshot('protected'));
    expect(
      await createMigratedAgents(agents, async () => {
        throw new Error('daemon is not running');
      })
    ).toEqual([{ name: 'Own endpoint', reason: 'daemon is not running' }]);
    expect(
      await createMigratedAgents([{ ...agents[0]!, machineId: 'other' as MachineId }], async (op) =>
        openStore().control(op)
      )
    ).toEqual([{ name: 'Own endpoint', reason: 'This configuration belongs to another machine.' }]);
  });
});
