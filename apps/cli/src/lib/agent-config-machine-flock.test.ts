import { describe, expect, it, vi } from 'vitest';
import { type AgentConfigMeta } from '@lody/shared';
import type { LoroRepo } from 'loro-repo';
import { listLoroRepoMetaAgentConfigs, mergeAgentConfigs } from './agent-config-machine-flock';

const createAgentConfig = (overrides: Partial<AgentConfigMeta> = {}): AgentConfigMeta => ({
  id: 'agent-config-id',
  machineId: 'machine-id',
  name: 'Codex Default',
  description: undefined,
  cliType: 'builtin',
  agentType: 'codex',
  env: {},
  ...overrides,
});

describe('agent-config machine flock helpers', () => {
  it('merges loro-repo meta configs with machine flock configs and prefers machine flock', () => {
    const legacyConfig = createAgentConfig({
      id: 'shared',
      name: 'Legacy',
      env: { SOURCE: 'legacy' },
    });
    const machineFlockConfig = createAgentConfig({
      id: 'shared',
      name: 'Machine Flock',
      env: { SOURCE: 'machine-flock' },
    });
    const otherLegacyConfig = createAgentConfig({
      id: 'legacy-only',
      name: 'Legacy Only',
    });

    expect(mergeAgentConfigs([legacyConfig, otherLegacyConfig], [machineFlockConfig])).toEqual([
      machineFlockConfig,
      otherLegacyConfig,
    ]);
  });

  it('scans the bounded e/ existence index instead of the full m/ table for legacy agent configs', async () => {
    const scan = vi.fn(() => [
      { key: ['e', 'agent-active'], value: true },
      { key: ['e', 'agent-deleted'], value: false },
      { key: ['e', 'session-ignored'], value: true },
    ]);
    const activeConfig = createAgentConfig({ id: 'active' });
    const getDocMeta = vi.fn(async (docId: string) =>
      docId === 'agent-active' ? { meta: activeConfig, deleted: false } : undefined
    );
    const repo = {
      metadataMode: 'flock',
      getMeta: () => ({ scan }),
      getDocMeta,
    } as unknown as LoroRepo;

    const result = await listLoroRepoMetaAgentConfigs(repo);

    expect(scan).toHaveBeenCalledWith({
      prefix: ['e'],
      start: { kind: 'inclusive', key: ['e', 'agent-'] },
      end: { kind: 'exclusive', key: ['e', 'agent.'] },
      includeRaw: false,
    });
    expect(getDocMeta).toHaveBeenCalledWith('agent-active');
    expect(getDocMeta).not.toHaveBeenCalledWith('agent-deleted');
    expect(getDocMeta).not.toHaveBeenCalledWith('session-ignored');
    expect(result).toEqual([activeConfig]);
  });
});
