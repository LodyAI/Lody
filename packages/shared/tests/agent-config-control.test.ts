import { describe, expect, it } from 'vitest';
import {
  AgentConfigControlOperationSchema,
  AgentConfigControlResultSchema,
  acceptSharedAgentConfig,
  applyAgentConfigDraft,
  projectMachineAgentRow,
  toOwnerAgentConfigView,
} from '../src/agent-config-control';
import { machineFlockKeys, parseMachineFlockRow } from '../src/machine-flock';
import {
  getBuiltinRuntimeOverrideSourceVersionSuffix,
  getReadableAcpCapabilityCacheEntryForRuntimeOverrides,
} from '../src/ai';
import type { AgentConfigId, AgentConfigMeta, MachineId } from '../src';

const SECRET = 'synthetic-secret-value';
const id = 'config-1' as AgentConfigId;
const profileId = '00000000-0000-4000-8000-000000000001';
const config: AgentConfigMeta = {
  id,
  machineId: 'machine-1' as MachineId,
  name: 'My agent',
  description: 'Shown to everyone',
  cliType: 'custom',
  agentType: 'custom-1',
  customAcp: { command: '/opt/agent', args: ['--token', SECRET] },
  env: { API_KEY: SECRET, ANTHROPIC_BASE_URL: 'https://models.example.test/v1' },
};

describe('published Agent rows', () => {
  it('identifies managed runtimes without publishing the executable or trusting an imported flag', () => {
    for (const [agentType, runtimeOverrides, managed] of [
      ['codex', undefined, true],
      ['claude', { claudeCodeExecutable: '/private/claude' }, undefined],
      ['pi', { piExtensions: ['/private/extension'] }, true],
      ['pi', { piPath: '/private/pi' }, undefined],
      ['antigravity', { antigravitySkipPermissions: true }, true],
      ['deepseek', undefined, undefined],
    ] as const) {
      const row = parseMachineFlockRow(machineFlockKeys.agentConfig(id), {
        ...config,
        cliType: 'builtin',
        agentType,
        customAcp: undefined,
        runtimeOverrides,
        usesManagedRuntime: true,
      });
      if (!row) throw new Error('Missing agent configuration');
      const published = projectMachineAgentRow(row)?.value as AgentConfigMeta;
      expect(published.usesManagedRuntime).toBe(managed);
      expect(JSON.stringify(published)).not.toContain('/private/');
      expect(acceptSharedAgentConfig(published)).toMatchObject({ agentType });
      expect(acceptSharedAgentConfig(published)?.usesManagedRuntime).toBeUndefined();
    }
  });

  it('keeps what a member needs to pick an Agent and nothing that launches it', () => {
    const row = parseMachineFlockRow(machineFlockKeys.agentConfig(id), config);
    const published = row && projectMachineAgentRow(row);
    expect(published?.value).toMatchObject({
      id,
      name: 'My agent',
      description: 'Shown to everyone',
      cliType: 'custom',
      agentType: 'custom-1',
      env: {},
    });
    const text = JSON.stringify(published);
    for (const hidden of [SECRET, '/opt/agent', 'models.example.test', 'API_KEY'])
      expect(text).not.toContain(hidden);
    expect(published && parseMachineFlockRow(published.key, published.value)).toBeDefined();
  });

  it('records the brand an older client would have inferred from the base URL', () => {
    const row = parseMachineFlockRow(machineFlockKeys.agentConfig(id), {
      ...config,
      cliType: 'builtin',
      agentType: 'claude',
      customAcp: undefined,
      env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic' },
    });
    expect(row && projectMachineAgentRow(row)?.value).toMatchObject({ brandId: 'deepseek' });
  });

  it.each([
    [
      'custom-api',
      { codexAuth: { mode: 'api-key', profileId, baseUrl: 'https://models.example.test/v1' } },
    ],
    ['isolated', { codexAuth: { mode: 'chatgpt', profileId } }],
    ['isolated-shared', { codexAuth: { mode: 'chatgpt', profileId }, profileSharedAssets: true }],
    ['gateway', { magpieGatewayUrl: 'http://127.0.0.1:3425' }],
    [undefined, {}],
  ] as const)('says which kind of account an Agent uses (%s), not its details', (kind, fields) => {
    const row = parseMachineFlockRow(machineFlockKeys.agentConfig(id), {
      ...config,
      cliType: 'builtin',
      agentType: 'codex',
      customAcp: undefined,
      env: {},
      ...fields,
    });
    const published = row && projectMachineAgentRow(row);
    expect((published?.value as AgentConfigMeta).accountKind).toBe(kind);
    expect(JSON.stringify(published)).not.toMatch(/models\.example|127\.0\.0\.1|codexAuth/);
  });

  it('hides the launch command and override path inside capability source versions', () => {
    for (const [cliType, agentType, sourceVersion] of [
      ['custom', 'custom-1', `custom:/opt/agent --token ${SECRET}`],
      ['builtin', 'pi', `builtin-pi:1.0.0+override:/home/me/${SECRET}`],
    ] as const) {
      const row = parseMachineFlockRow(machineFlockKeys.acpCapability(id), {
        cliType,
        agentType,
        cacheVersion: 14,
        provenance: 'runtime',
        sourceVersion,
        modes: [],
        models: [{ modelId: 'model-1', name: 'Model 1' }],
        fetchedAt: 1,
      });
      const published = row && projectMachineAgentRow(row);
      expect(JSON.stringify(published)).not.toContain(SECRET);
      const entry = published?.value as Parameters<
        typeof getReadableAcpCapabilityCacheEntryForRuntimeOverrides
      >[0];
      expect(
        getReadableAcpCapabilityCacheEntryForRuntimeOverrides(entry, undefined)?.models
      ).toHaveLength(1);
    }
  });

  it('invalidates projected Pi capability caches when piExtensions change without leaking local paths', () => {
    const extA = { piExtensions: [`/Users/owner/${SECRET}/ext-a.ts`] };
    const extB = { piExtensions: [`/Users/owner/${SECRET}/ext-b.ts`] };
    const sourceVersionA = `builtin-pi:1.0.0${getBuiltinRuntimeOverrideSourceVersionSuffix(extA)}`;
    const capRow = parseMachineFlockRow(machineFlockKeys.acpCapability(id), {
      cliType: 'builtin',
      agentType: 'pi',
      cacheVersion: 14,
      provenance: 'runtime',
      sourceVersion: sourceVersionA,
      modes: [],
      models: [{ modelId: 'ext-a/model', name: 'Ext A Model' }],
      fetchedAt: 1,
    })!;
    const cfgRowA = parseMachineFlockRow(machineFlockKeys.agentConfig(id), {
      ...config,
      cliType: 'builtin',
      agentType: 'pi',
      customAcp: undefined,
      runtimeOverrides: extA,
    })!;
    const cfgRowB = parseMachineFlockRow(machineFlockKeys.agentConfig(id), {
      ...config,
      cliType: 'builtin',
      agentType: 'pi',
      customAcp: undefined,
      runtimeOverrides: extB,
    })!;
    const cfgRowCleared = parseMachineFlockRow(machineFlockKeys.agentConfig(id), {
      ...config,
      cliType: 'builtin',
      agentType: 'pi',
      customAcp: undefined,
    })!;

    const projectedCap = projectMachineAgentRow(capRow)?.value as Parameters<
      typeof getReadableAcpCapabilityCacheEntryForRuntimeOverrides
    >[0];
    const projectedCfgA = projectMachineAgentRow(cfgRowA)?.value as AgentConfigMeta;
    const projectedCfgB = projectMachineAgentRow(cfgRowB)?.value as AgentConfigMeta;
    const projectedCfgCleared = projectMachineAgentRow(cfgRowCleared)?.value as AgentConfigMeta;

    expect(
      JSON.stringify({ projectedCap, projectedCfgA, projectedCfgB, projectedCfgCleared })
    ).not.toContain(SECRET);
    expect(
      getReadableAcpCapabilityCacheEntryForRuntimeOverrides(
        projectedCap,
        projectedCfgA.runtimeOverrides,
        projectedCfgA.runtimeOverridesDigest
      )?.models
    ).toHaveLength(1);
    expect(
      getReadableAcpCapabilityCacheEntryForRuntimeOverrides(
        projectedCap,
        projectedCfgB.runtimeOverrides,
        projectedCfgB.runtimeOverridesDigest
      )
    ).toBeUndefined();
    expect(
      getReadableAcpCapabilityCacheEntryForRuntimeOverrides(
        projectedCap,
        projectedCfgCleared.runtimeOverrides,
        projectedCfgCleared.runtimeOverridesDigest
      )
    ).toBeUndefined();
  });

  it('does not publish private bookkeeping', () => {
    const row = parseMachineFlockRow(machineFlockKeys.builtinAgentOptOut('codex'), {
      v: 1,
      removedAt: 1,
    });
    expect(row && projectMachineAgentRow(row)).toBeUndefined();
  });
});

describe('owner view and edits', () => {
  it('names the variables that are set without returning their values', () => {
    const view = toOwnerAgentConfigView({ ...config, customAcp: { command: 'agent' } }, 3);
    expect(view.revision).toBe(3);
    expect(view.env).toEqual({
      API_KEY: { set: true },
      ANTHROPIC_BASE_URL: { set: true },
    });
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain('models.example.test');
  });

  it('withholds all base URL values and strips legacy value fields when parsing', () => {
    for (const url of [
      'http://127.0.0.1:3425',
      'https://models.example.test/v1',
      `https://user:${SECRET}@x.test`,
      `https://x.test/?key=${SECRET}`,
      SECRET,
    ]) {
      const view = toOwnerAgentConfigView({ ...config, env: { OPENAI_BASE_URL: url } }, 1);
      expect(view.env).toEqual({ OPENAI_BASE_URL: { set: true } });
    }

    const legacy = {
      ok: true as const,
      configs: [
        {
          ...toOwnerAgentConfigView({ ...config, customAcp: { command: 'agent' } }, 3),
          env: {
            API_KEY: { set: true as const },
            ANTHROPIC_BASE_URL: { set: true as const, value: 'http://127.0.0.1:3425' },
          },
        },
      ],
    };
    const parsed = AgentConfigControlResultSchema.parse(legacy);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.configs?.[0]?.env).toEqual({
        API_KEY: { set: true },
        ANTHROPIC_BASE_URL: { set: true },
      });
      expect(JSON.stringify(parsed)).not.toContain('127.0.0.1:3425');
    }
  });

  it('keeps, replaces and removes values by name', () => {
    const { env: _env, ...draft } = config;
    const next = applyAgentConfigDraft({ ...draft, env: { API_KEY: null, ADDED: 'new' } }, config);
    expect(next?.env).toEqual({ API_KEY: SECRET, ADDED: 'new' });
    expect(applyAgentConfigDraft({ ...draft, env: { MISSING: null } }, config)).toBeUndefined();
    expect(applyAgentConfigDraft({ ...draft, env: { API_KEY: null } }, undefined)).toBeUndefined();
  });

  it('refuses a custom Agent without a command and fields it does not know', () => {
    const { env: _env, customAcp: _customAcp, ...draft } = config;
    const save = { action: 'save', operationId: crypto.randomUUID(), expectedRevision: null };
    expect(
      AgentConfigControlOperationSchema.safeParse({ ...save, config: { ...draft, env: {} } })
        .success
    ).toBe(false);
    expect(
      AgentConfigControlOperationSchema.safeParse({
        ...save,
        config: { ...draft, customAcp: { command: 'a' }, env: {}, surprise: 1 },
      }).success
    ).toBe(false);
  });
});
