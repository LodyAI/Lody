import { describe, expect, it } from 'vitest';
import type { RateLimit } from 'acp-extension-core';

import {
  applyMachineFlockRowEvents,
  applyProviderSetupCancellationToFlock,
  deleteAgentConfigFromFlock,
  getMachineFlockAcpCapabilities,
  getMachineFlockAgentConfigs,
  getMachineFlockBuiltinAgentOptOuts,
  getMachineFlockLocalProjects,
  getMachineFlockMcpDefault,
  getMachineFlockMcpReadiness,
  getMachineFlockRateLimits,
  getMachineFlockSorbetStore,
  getSessionLaunchConfigLegacyFields,
  machineFlockKeys,
  readMachineFlockRowsFromFlock,
  serializeMachineFlockKey,
  SORBET_MIRROR_STAMP_RENEWAL_MS,
  writeAcpModelConfigOptionsToFlock,
  writeAgentConfigToFlock,
  writeMachineFlockRowToFlock,
  writeMcpReadinessToFlock,
  writeSorbetStoreMirrorToFlock,
  type AgentConfigMeta,
  type MachineFlockKey,
  type MachineFlockWritableFlock,
  type SorbetStoreMirror,
} from '../src/machine-flock';
import { mcpConnectionFingerprint } from '../src/mcp-readiness';
import {
  getRateLimitEntryKey,
  parseRateLimitEntryKey,
  getAcpCapabilityCacheKey,
  withAgentSessionDefaults,
  type AgentConfigId,
  type LocalProjectId,
  type McpServerId,
  type MachineId,
  type SessionId,
  type SessionLegacyMetaFields,
  type SessionMeta,
} from '../src';
import { normalizePersistedRateLimit } from '../src/acp/lody-rate-limit-migration';
import { isLegacyPiProvider } from '../src/pi-provider-migration';

class FakeMachineFlock implements MachineFlockWritableFlock {
  readonly rows = new Map<string, { key: MachineFlockKey; value: unknown }>();
  readonly scanOptions: Array<{ prefix?: readonly unknown[] } | undefined> = [];
  commits = 0;

  scan(options?: { prefix?: readonly unknown[] }): Iterable<{
    readonly key: readonly unknown[];
    readonly value: unknown;
  }> {
    this.scanOptions.push(options);
    return [...this.rows.values()]
      .filter((row) => {
        const prefix = options?.prefix;
        return !prefix || prefix.every((part, index) => row.key[index] === part);
      })
      .map((row) => ({
        key: row.key,
        value: row.value,
      }));
  }

  set(key: MachineFlockKey, value: unknown): void {
    this.rows.set(JSON.stringify(key), { key: [...key] as MachineFlockKey, value });
  }

  delete(key: MachineFlockKey): void {
    this.rows.delete(JSON.stringify(key));
  }

  commit(): void {
    this.commits += 1;
  }
}

describe('machine Flock helpers', () => {
  it('shares a same-runtime option shape across models with different selections', () => {
    const flock = new FakeMachineFlock();
    const configId = 'provider' as AgentConfigId;
    const option = (currentValue: string) => [
      {
        id: 'effort',
        name: 'Effort',
        type: 'select' as const,
        currentValue,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ];
    writeAcpModelConfigOptionsToFlock(flock, configId, 'runtime-1', {
      a: option('low'),
      b: option('high'),
    });
    const rows = readMachineFlockRowsFromFlock(flock);
    expect(
      Object.values(rows).filter((row) => row.key[0] === 'acpModelConfigOptionsShape')
    ).toHaveLength(1);
    expect(
      getMachineFlockAcpCapabilities({
        ...rows,
        [JSON.stringify(machineFlockKeys.acpCapability(configId))]: {
          key: machineFlockKeys.acpCapability(configId),
          value: {
            cliType: 'registry',
            agentType: 'example',
            cacheVersion: 11,
            provenance: 'runtime',
            sourceVersion: 'runtime-1',
            modes: [],
            models: [],
            fetchedAt: 1000,
          },
        },
      })[configId]?.observedModelConfigOptions
    ).toEqual({ a: option('low'), b: option('low') });
    // An old writer could have created a separate shape for each selection.
    flock.set(machineFlockKeys.acpModelConfigOptionsShape(configId, 'old-high'), {
      version: 1,
      configOptions: option('high'),
    });
    flock.set(machineFlockKeys.acpModelConfigOptions(configId, 'b'), {
      version: 1,
      sourceVersion: 'runtime-1',
      shape: 'old-high',
    });
    expect(
      writeAcpModelConfigOptionsToFlock(flock, configId, 'runtime-1', { b: option('high') })
    ).toBe(true);
    expect(
      Object.values(readMachineFlockRowsFromFlock(flock)).filter(
        (row) => row.key[0] === 'acpModelConfigOptionsShape'
      )
    ).toHaveLength(1);
    const persisted = [...flock.rows.entries()];
    expect(
      writeAcpModelConfigOptionsToFlock(flock, configId, 'runtime-1', {
        a: option('high'),
        b: option('low'),
      })
    ).toBe(false);
    expect([...flock.rows.entries()]).toEqual(persisted);
    expect(
      writeAcpModelConfigOptionsToFlock(flock, configId, 'runtime-2', { b: option('high') })
    ).toBe(true);
    expect(
      Object.values(readMachineFlockRowsFromFlock(flock)).filter(
        (row) => row.key[0] === 'acpModelConfigOptionsShape'
      )
    ).toHaveLength(2);
  });

  it('ignores only reset clock jitter, preserving quota windows, scope, usage and cycle changes', () => {
    const flock = new FakeMachineFlock();
    const configId = 'provider' as AgentConfigId;
    const key = machineFlockKeys.rateLimit(configId, 'example', 'account');
    const baseline: RateLimit = {
      limitId: 'account',
      scope: { providerId: 'example' },
      planName: 'Pro',
      windows: ['A', 'B'].map((label) => ({
        label,
        usedPercent: 25,
        windowDurationSeconds: 3600,
        resetsAtEpochSeconds: 1000,
      })),
    };
    const write = (value: RateLimit) => writeMachineFlockRowToFlock(flock, { key, value });
    expect(write(baseline)).toBe(true);
    for (const reset of [1001, 999, 1002]) {
      expect(
        write({
          ...baseline,
          windows: baseline.windows
            .toReversed()
            .map((window) => ({ ...window, resetsAtEpochSeconds: reset })),
        })
      ).toBe(false);
      expect(
        Object.values(getMachineFlockRateLimits(readMachineFlockRowsFromFlock(flock)))
      ).toEqual([baseline]);
    }
    const variants: RateLimit[] = [
      ...[1003, 4600, null].map((resetsAtEpochSeconds) => ({
        ...baseline,
        windows: baseline.windows.map((window) => ({ ...window, resetsAtEpochSeconds })),
      })),
      {
        ...baseline,
        windows: baseline.windows.map((window) => ({ ...window, usedPercent: 25.01 })),
      },
      { ...baseline, windows: baseline.windows.map((window) => ({ ...window, label: 'C' })) },
      { ...baseline, windows: baseline.windows.slice(1) },
      { ...baseline, scope: { providerId: 'example', accountId: 'other' } },
      { ...baseline, planName: 'Free' },
      {
        ...baseline,
        wallet: {
          balanceCents: 1,
          totalCents: 2,
          currency: 'USD',
          monthlyChargeLimitEnabled: false,
          monthlyChargeLimitCents: 0,
          monthlyUsedCents: 0,
        },
      },
    ];
    for (const variant of variants) {
      flock.set(key, baseline);
      expect(write(variant)).toBe(true);
      expect(
        Object.values(getMachineFlockRateLimits(readMachineFlockRowsFromFlock(flock)))
      ).toEqual([variant]);
    }
    const shortWindow = {
      ...baseline,
      windows: [{ usedPercent: 25, windowDurationSeconds: 2, resetsAtEpochSeconds: 1000 }],
    };
    flock.set(key, shortWindow);
    expect(
      write({
        ...shortWindow,
        windows: [{ usedPercent: 25, windowDurationSeconds: 2, resetsAtEpochSeconds: 1002 }],
      })
    ).toBe(true);
  });

  it('reads legacy launch config fields from old session meta', () => {
    expect(
      getSessionLaunchConfigLegacyFields({
        id: 'session-1' as SessionId,
        machineId: 'machine-1' as MachineId,
        userId: 'user-1',
        createdAt: '2026-04-19T00:00:00.000Z',
        cliType: 'custom',
        agentType: 'custom-agent',
        customAcp: { command: 'node' },
        env: { TOKEN: 'legacy' },
      } as SessionMeta & SessionLegacyMetaFields)
    ).toEqual({
      customAcp: { command: 'node' },
      env: { TOKEN: 'legacy' },
    });
  });

  it('keeps a well-formed GitHub remote on a local project and drops a malformed one', () => {
    const flock = new FakeMachineFlock();
    const value = (id: string, githubRepoFullName: unknown) => ({
      id,
      name: id,
      rootPath: `/Users/developer/Code/${id}`,
      createdAtMs: 1,
      githubRepoFullName,
    });
    flock.set(machineFlockKeys.localProject('a' as LocalProjectId), value('a', 'acme/api'));
    flock.set(machineFlockKeys.localProject('b' as LocalProjectId), value('b', '/Users/x/api'));
    const projects = getMachineFlockLocalProjects(readMachineFlockRowsFromFlock(flock));
    expect(projects['a' as LocalProjectId]?.githubRepoFullName).toBe('acme/api');
    expect(projects['b' as LocalProjectId]).toBeDefined();
    expect(projects['b' as LocalProjectId]?.githubRepoFullName).toBeUndefined();
  });

  it('normalizes lightweight Git summary fields on localProject rows', () => {
    const flock = new FakeMachineFlock();
    flock.set(machineFlockKeys.localProject('git-proj' as LocalProjectId), {
      id: 'git-proj',
      name: 'git-proj',
      rootPath: '/Users/developer/Code/git-proj',
      createdAtMs: 1,
      git: true,
      defaultBranch: 'lody:branch:local:main',
      currentBranch: 'feat/sync',
    });
    flock.set(machineFlockKeys.localProject('empty-git' as LocalProjectId), {
      id: 'empty-git',
      name: 'empty-git',
      rootPath: '/Users/developer/Code/empty-git',
      createdAtMs: 2,
      git: true,
      defaultBranch: null,
      currentBranch: '   ',
    });
    const projects = getMachineFlockLocalProjects(readMachineFlockRowsFromFlock(flock));
    expect(projects['git-proj' as LocalProjectId]).toMatchObject({
      git: true,
      defaultBranch: 'lody:branch:local:main',
      currentBranch: 'feat/sync',
    });
    expect(projects['empty-git' as LocalProjectId]).toMatchObject({
      git: true,
      defaultBranch: null,
    });
    expect(projects['empty-git' as LocalProjectId]?.currentBranch).toBeUndefined();
  });

  it('extracts ACP capability rows independently for configs sharing a provider', () => {
    const configId = 'config-1' as AgentConfigId;
    const secondConfigId = 'config-2' as AgentConfigId;
    const row = {
      key: machineFlockKeys.acpCapability(configId),
      value: {
        cliType: 'custom',
        agentType: 'agent',
        cacheVersion: 2,
        sourceVersion: 'v1',
        modes: [],
        models: [],
        fetchedAt: 1,
      },
    } as const;
    const secondRow = {
      key: machineFlockKeys.acpCapability(secondConfigId),
      value: { ...row.value, fetchedAt: 2 },
    } as const;

    expect(
      getMachineFlockAcpCapabilities({
        [serializeMachineFlockKey(row.key)]: row,
        [serializeMachineFlockKey(secondRow.key)]: secondRow,
      })
    ).toEqual({
      [getAcpCapabilityCacheKey(configId)]: row.value,
      [getAcpCapabilityCacheKey(secondConfigId)]: secondRow.value,
    });
  });

  it('attaches declared per-model controls only for the matching source version', () => {
    const flock = new FakeMachineFlock();
    const configId = 'config-1' as AgentConfigId;
    const capability = {
      cliType: 'builtin',
      agentType: 'codex',
      cacheVersion: 2,
      sourceVersion: 'v1',
      modes: [],
      models: [],
      fetchedAt: 1,
    } as const;
    const models = { 'gpt-6': { effortValues: ['low', 'max'], fastMode: true } };
    writeMachineFlockRowToFlock(flock, {
      key: machineFlockKeys.acpCapability(configId),
      value: capability,
    });
    writeMachineFlockRowToFlock(flock, {
      key: machineFlockKeys.acpModelCapability(configId),
      value: { version: 1, sourceVersion: 'v1', models },
    });
    const key = getAcpCapabilityCacheKey(configId);

    expect(
      getMachineFlockAcpCapabilities(readMachineFlockRowsFromFlock(flock))[key]
        ?.declaredModelControls
    ).toEqual(models);
    // The stored capability row itself never carries the per-model controls.
    expect(
      getMachineFlockAcpCapabilities(
        readMachineFlockRowsFromFlock(flock, { families: ['acpCapability'] })
      )[key]?.declaredModelControls
    ).toBeUndefined();

    writeMachineFlockRowToFlock(flock, {
      key: machineFlockKeys.acpModelCapability(configId),
      value: { version: 1, sourceVersion: 'v0', models },
    });
    expect(
      getMachineFlockAcpCapabilities(readMachineFlockRowsFromFlock(flock))[key]
        ?.declaredModelControls
    ).toBeUndefined();
  });

  describe('per-model option lists', () => {
    const configId = 'config-1' as AgentConfigId;
    const key = getAcpCapabilityCacheKey(configId);
    const effort = (values: string[], currentValue = values[0] ?? '') => ({
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select' as const,
      currentValue,
      options: values.map((value) => ({ value, name: value, description: `${value} effort` })),
    });
    const permission = {
      id: 'mode',
      name: 'Permission',
      category: 'mode',
      type: 'select' as const,
      currentValue: 'ask',
      options: ['ask', 'auto', 'full'].map((value) => ({
        value,
        name: value,
        description: `Runs tools with ${value} approval and a description long enough to matter`,
      })),
    };
    const withCapability = () => {
      const flock = new FakeMachineFlock();
      writeMachineFlockRowToFlock(flock, {
        key: machineFlockKeys.acpCapability(configId),
        value: {
          cliType: 'builtin',
          agentType: 'devin',
          cacheVersion: 2,
          sourceVersion: 'v2',
          modes: [],
          models: [],
          fetchedAt: 1,
        },
      });
      return flock;
    };
    const observed = (flock: FakeMachineFlock) =>
      getMachineFlockAcpCapabilities(readMachineFlockRowsFromFlock(flock))[key]
        ?.observedModelConfigOptions;
    const ladders = [['medium', 'high', 'max'], ['low', 'medium', 'high', 'xhigh', 'max'], []];
    const answers = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => {
        const ladder = ladders[index % ladders.length] ?? [];
        return [`model-${index}`, ladder.length ? [permission, effort(ladder)] : [permission]];
      })
    );

    it('stores identical lists once and resolves every model to its own list', () => {
      const flock = withCapability();
      expect(writeAcpModelConfigOptionsToFlock(flock, configId, 'v2', answers)).toBe(true);

      const shapeRows = [...flock.rows.values()].filter(
        (row) => row.key[0] === 'acpModelConfigOptionsShape'
      );
      const pointerRows = [...flock.rows.values()].filter(
        (row) => row.key[0] === 'acpModelConfigOptions'
      );
      expect(shapeRows).toHaveLength(3);
      expect(pointerRows).toHaveLength(100);
      const storedBytes = JSON.stringify([...shapeRows, ...pointerRows]).length;
      const perModelBytes = JSON.stringify(Object.values(answers)).length;
      // One list per model would store every list in full; sharing stores three.
      expect(storedBytes).toBeLessThan(perModelBytes / 4);
      expect(observed(flock)?.['model-1']).toEqual([
        permission,
        effort(['low', 'medium', 'high', 'xhigh', 'max']),
      ]);
      expect(observed(flock)?.['model-2']).toEqual([permission]);
      // An unchanged read keeps the merged entry's identity for React consumers.
      expect(getMachineFlockAcpCapabilities(readMachineFlockRowsFromFlock(flock))[key]).toBe(
        getMachineFlockAcpCapabilities(readMachineFlockRowsFromFlock(flock))[key]
      );
    });

    it('skips current-value-only changes and removes lists no model uses', () => {
      const flock = withCapability();
      writeAcpModelConfigOptionsToFlock(flock, configId, 'v2', {
        a: [effort(['low', 'max'])],
        b: [effort(['high'])],
      });
      const commits = flock.commits;
      expect(
        writeAcpModelConfigOptionsToFlock(flock, configId, 'v2', {
          a: [effort(['low', 'max'], 'max')],
        })
      ).toBe(false);
      expect(flock.commits).toBe(commits);

      // b now shares a's list, so b's old list has no model left.
      writeAcpModelConfigOptionsToFlock(flock, configId, 'v2', { b: [effort(['low', 'max'])] });
      expect(
        [...flock.rows.values()].filter((row) => row.key[0] === 'acpModelConfigOptionsShape')
      ).toHaveLength(1);
      expect(observed(flock)).toEqual({ a: [effort(['low', 'max'])], b: [effort(['low', 'max'])] });
    });

    it('keeps an older source version’s answer and ignores rows without a capability', () => {
      const flock = withCapability();
      writeAcpModelConfigOptionsToFlock(flock, configId, 'v1', { a: [effort(['low'])] });
      writeAcpModelConfigOptionsToFlock(flock, 'other' as AgentConfigId, 'v2', {
        a: [effort(['high'])],
      });

      const capabilities = getMachineFlockAcpCapabilities(readMachineFlockRowsFromFlock(flock));
      expect(capabilities[key]?.observedModelConfigOptions).toEqual({ a: [effort(['low'])] });
      expect(capabilities[key]?.observedModelConfigOptionSourceVersions).toEqual({ a: 'v1' });
      expect(Object.keys(capabilities)).toEqual([key]);
    });
  });

  it('rejects an agent config whose value id does not match its row key', () => {
    const flock = new FakeMachineFlock();
    flock.set(machineFlockKeys.agentConfig('trusted-config' as AgentConfigId), {
      id: 'different-config',
      machineId: 'machine-1',
      name: 'Mismatched provider',
      cliType: 'custom',
      agentType: 'custom-agent',
      customAcp: { command: '/tmp/untrusted-acp' },
      env: {},
    });

    expect(readMachineFlockRowsFromFlock(flock, { families: ['agentConfig'] })).toEqual({});
  });

  it('keeps the Antigravity skip-permissions launch choice only on Antigravity providers', () => {
    const flock = new FakeMachineFlock();
    const row = (id: string, agentType: string) => ({
      id,
      machineId: 'machine-1',
      name: id,
      cliType: 'builtin',
      agentType,
      env: {},
      runtimeOverrides: { antigravitySkipPermissions: true },
    });
    flock.set(machineFlockKeys.agentConfig('agy' as AgentConfigId), row('agy', 'antigravity'));
    flock.set(machineFlockKeys.agentConfig('kimi' as AgentConfigId), row('kimi', 'kimi'));

    const configs = getMachineFlockAgentConfigs(
      readMachineFlockRowsFromFlock(flock, { families: ['agentConfig'] })
    );
    expect(configs['agy' as AgentConfigId]?.runtimeOverrides).toEqual({
      antigravitySkipPermissions: true,
    });
    expect(
      configs['kimi' as AgentConfigId]?.runtimeOverrides?.antigravitySkipPermissions
    ).toBeUndefined();
  });

  it('keeps a Provider session defaults and drops only malformed values', () => {
    const flock = new FakeMachineFlock();
    flock.set(machineFlockKeys.agentConfig('sorbet' as AgentConfigId), {
      id: 'sorbet',
      machineId: 'machine-1',
      name: 'Lody Agent',
      cliType: 'builtin',
      agentType: 'sorbet',
      env: {},
      sessionDefaults: {
        modelId: 'anthropic/claude-fable-5',
        configOptionValues: { permission_mode: 'auto', fast: true, broken: { nested: 1 } },
        modelConfigOptionValues: {
          'anthropic/claude-fable-5': { thought_level: 'high', 'fast-mode': 'ultrafast' },
          'openai/gpt-6': { thought_level: 'low', secret_api_key: 'sk-drop' },
          empty_model: { broken: { nested: 1 } },
        },
      },
    });
    flock.set(machineFlockKeys.agentConfig('other' as AgentConfigId), {
      id: 'other',
      machineId: 'machine-1',
      name: 'Other',
      cliType: 'builtin',
      agentType: 'sorbet',
      env: {},
      sessionDefaults: 'not an object',
    });
    flock.set(machineFlockKeys.agentConfig('claude' as AgentConfigId), {
      id: 'claude',
      machineId: 'machine-1',
      name: 'Claude',
      cliType: 'builtin',
      agentType: 'claude',
      env: {},
      sessionDefaults: { modeId: 'bypassPermissions', configOptionValues: {} },
    });

    const configs = getMachineFlockAgentConfigs(
      readMachineFlockRowsFromFlock(flock, { families: ['agentConfig'] })
    );
    const savedDefaults = configs['sorbet' as AgentConfigId]?.sessionDefaults;
    expect(savedDefaults).toEqual({
      modelId: 'anthropic/claude-fable-5',
      configOptionValues: { permission_mode: 'auto', fast: true },
      modelConfigOptionValues: {
        'anthropic/claude-fable-5': { thought_level: 'high', 'fast-mode': 'ultrafast' },
        'openai/gpt-6': { thought_level: 'low' },
      },
    });
    expect(withAgentSessionDefaults({ modelId: 'openai/gpt-6' }, savedDefaults)).toEqual({
      modelId: 'openai/gpt-6',
      configOptionValues: {
        permission_mode: 'auto',
        thought_level: 'low',
      },
    });
    expect(withAgentSessionDefaults({ modelId: 'model-without-effort' }, savedDefaults)).toEqual({
      modelId: 'model-without-effort',
      configOptionValues: {
        permission_mode: 'auto',
      },
    });
    expect(configs['other' as AgentConfigId]?.name).toBe('Other');
    expect(configs['other' as AgentConfigId]?.sessionDefaults).toBeUndefined();
    // A mode-based agent's default permission is the only value it stores.
    expect(configs['claude' as AgentConfigId]?.sessionDefaults).toEqual({
      modeId: 'bypassPermissions',
      configOptionValues: {},
    });
  });

  it('round-trips arbitrary ACP provider names through scoped quota rows', () => {
    const flock = new FakeMachineFlock();
    const configId = 'example-provider' as AgentConfigId;
    const agentType = 'example::custom/agent';
    const key = machineFlockKeys.rateLimit(configId, agentType, 'weekly');
    const value = { limitId: 'weekly', scope: { providerId: 'example' }, windows: [] };
    writeMachineFlockRowToFlock(flock, { key, value });
    const limits = getMachineFlockRateLimits(
      readMachineFlockRowsFromFlock(flock, { families: ['rateLimit'] })
    );
    const entryKey = getRateLimitEntryKey(agentType, 'weekly', configId);
    expect(limits[entryKey]).toEqual(value);
    expect(parseRateLimitEntryKey(entryKey)).toEqual({
      agentConfigId: configId,
      cliType: agentType,
      limitId: 'weekly',
    });
  });

  describe('builtin agent opt-out rows', () => {
    const machineId = 'machine-1' as MachineId;

    const kimi = (id: string): AgentConfigMeta =>
      ({
        id: id as AgentConfigId,
        machineId,
        name: 'Kimi',
        cliType: 'builtin',
        agentType: 'kimi',
        env: {},
      }) as AgentConfigMeta;
    const optOuts = (flock: FakeMachineFlock) =>
      getMachineFlockBuiltinAgentOptOuts(
        readMachineFlockRowsFromFlock(flock, { families: ['builtinAgentOptOut'] })
      );

    it('deleting the last config of a type records the opt-out in one commit', () => {
      const flock = new FakeMachineFlock();
      writeAgentConfigToFlock(flock, kimi('a'));
      flock.commits = 0;

      expect(deleteAgentConfigFromFlock(flock, kimi('a'), 1700)).toBe(true);

      expect(flock.commits).toBe(1);
      expect(getMachineFlockAgentConfigs(readMachineFlockRowsFromFlock(flock))).toEqual({});
      expect(optOuts(flock)).toEqual(new Set(['kimi']));
    });

    it('deleting one of several configs of a type does not record an opt-out', () => {
      // One Kimi is left, so the user did not remove Kimi, startup adds nothing back and no
      // opt-out should be recorded.
      const flock = new FakeMachineFlock();
      writeAgentConfigToFlock(flock, kimi('a'));
      writeAgentConfigToFlock(flock, kimi('b'));

      deleteAgentConfigFromFlock(flock, kimi('a'), 1700);

      expect(optOuts(flock)).toEqual(new Set());
    });

    it('deleting a provider removes only its scoped rate limits', () => {
      const flock = new FakeMachineFlock();
      const first = kimi('a');
      const second = kimi('b');
      writeAgentConfigToFlock(flock, first);
      writeAgentConfigToFlock(flock, second);
      writeMachineFlockRowToFlock(flock, {
        key: machineFlockKeys.rateLimit(first.id, 'kimi', 'kimi'),
        value: { limitId: 'kimi', scope: { providerId: 'kimi' }, windows: [] },
      });
      writeMachineFlockRowToFlock(flock, {
        key: machineFlockKeys.rateLimit(second.id, 'kimi', 'kimi'),
        value: { limitId: 'kimi', scope: { providerId: 'kimi' }, windows: [] },
      });

      deleteAgentConfigFromFlock(flock, first, 1700);

      expect(getMachineFlockRateLimits(readMachineFlockRowsFromFlock(flock))).toEqual({
        [getRateLimitEntryKey('kimi', 'kimi', second.id)]: {
          limitId: 'kimi',
          scope: { providerId: 'kimi' },
          windows: [],
        },
      });
    });

    it('writing a config of an opted-out type retracts the opt-out in the same commit', () => {
      const flock = new FakeMachineFlock();
      deleteAgentConfigFromFlock(flock, kimi('a'), 1700);
      flock.commits = 0;

      expect(writeAgentConfigToFlock(flock, kimi('b'))).toBe(true);

      expect(flock.commits).toBe(1);
      expect(optOuts(flock)).toEqual(new Set());
      expect(
        Object.keys(getMachineFlockAgentConfigs(readMachineFlockRowsFromFlock(flock)))
      ).toEqual(['b']);
    });

    it('records and retracts builtinAgentOptOut for sorbet without exposing sorbet as a --cli-types external CLI', async () => {
      const { DEFAULT_BUILTIN_AGENT_TYPES } = await import('../src/ai');
      expect(DEFAULT_BUILTIN_AGENT_TYPES).not.toContain('sorbet');

      const flock = new FakeMachineFlock();
      const sorbetConfig = (id: string): AgentConfigMeta =>
        ({
          id: id as AgentConfigId,
          machineId,
          name: 'Lody Agent',
          cliType: 'builtin',
          agentType: 'sorbet',
          env: {},
        }) as AgentConfigMeta;

      writeAgentConfigToFlock(flock, sorbetConfig('sorbet-1'));
      expect(deleteAgentConfigFromFlock(flock, sorbetConfig('sorbet-1'), 1700)).toBe(true);
      expect(optOuts(flock)).toEqual(new Set(['sorbet']));

      expect(writeAgentConfigToFlock(flock, sorbetConfig('sorbet-2'))).toBe(true);
      expect(optOuts(flock)).toEqual(new Set());
    });

    it('cancelling a published provider setup records the opt-out', () => {
      // Cancelling a published setup is also removing the provider; without the opt-out the CLI
      // adds it back on the next startup.
      const flock = new FakeMachineFlock();
      const config = kimi('setup-1');
      writeAgentConfigToFlock(flock, config);
      writeMachineFlockRowToFlock(flock, {
        key: machineFlockKeys.rateLimit(config.id, 'kimi', 'kimi'),
        value: { limitId: 'kimi', scope: { providerId: 'kimi' }, windows: [] },
      });

      applyProviderSetupCancellationToFlock(flock, {
        v: 1,
        id: 'setup-1' as AgentConfigId,
        machineId,
        cancelledAt: 1700,
      });

      expect(getMachineFlockAgentConfigs(readMachineFlockRowsFromFlock(flock))).toEqual({});
      expect(getMachineFlockRateLimits(readMachineFlockRowsFromFlock(flock))).toEqual({});
      expect(optOuts(flock)).toEqual(new Set(['kimi']));
    });

    it('cancelling an unpublished provider setup records no opt-out', () => {
      // It was never published, so it was never in the list and there is nothing to remove.
      const flock = new FakeMachineFlock();
      applyProviderSetupCancellationToFlock(flock, {
        v: 1,
        id: 'setup-1' as AgentConfigId,
        machineId,
        cancelledAt: 1700,
      });

      expect(optOuts(flock)).toEqual(new Set());
    });

    it('records and retracts the opt-out for DeepSeek Harness configs', () => {
      const flock = new FakeMachineFlock();
      const deepseek = (id: string): AgentConfigMeta =>
        ({
          id: id as AgentConfigId,
          machineId,
          name: 'DeepSeek Harness',
          cliType: 'builtin',
          agentType: 'deepseek',
          env: {},
        }) as AgentConfigMeta;

      writeAgentConfigToFlock(flock, deepseek('dsh-1'));
      expect(deleteAgentConfigFromFlock(flock, deepseek('dsh-1'), 1700)).toBe(true);
      expect(optOuts(flock)).toEqual(new Set(['deepseek']));

      expect(writeAgentConfigToFlock(flock, deepseek('dsh-2'))).toBe(true);
      expect(optOuts(flock)).toEqual(new Set());
    });
  });
});

it('reads, updates and deletes validated memory association rows without mixing machine scope', async () => {
  const { getMachineFlockMemories } = await import('../src/machine-flock');
  const flock = new FakeMachineFlock();
  const entry = {
    providerId: 'nowledge-mem',
    memoryId: 'reviewer',
    machineId: 'a',
    name: 'Reviewer',
    description: 'Lessons',
  };
  const key = machineFlockKeys.memory(entry.providerId, entry.memoryId);
  writeMachineFlockRowToFlock(flock, { key, value: entry });
  flock.set(machineFlockKeys.memory('nowledge-mem', 'wrong-key'), entry);
  flock.set(machineFlockKeys.memory('nowledge-mem', 'secret'), {
    ...entry,
    memoryId: 'secret',
    token: 'not-allowed',
  });
  const rows = readMachineFlockRowsFromFlock(flock, { families: ['memory'] });
  expect(getMachineFlockMemories(rows, 'a' as MachineId)).toEqual([entry]);
  expect(getMachineFlockMemories(rows, 'b' as MachineId)).toEqual([]);
  const updated = applyMachineFlockRowEvents(rows, [{ key, value: { ...entry, name: 'Edited' } }]);
  expect(getMachineFlockMemories(updated, 'a' as MachineId)).toEqual([
    { ...entry, name: 'Edited' },
  ]);
  expect(
    getMachineFlockMemories(applyMachineFlockRowEvents(updated, [{ key }]), 'a' as MachineId)
  ).toEqual([]);
});

describe('rate limit entry keys and legacy persistence migrations', () => {
  it('parses legacy rate limit keys and round-trips provider-scoped keys', () => {
    expect(parseRateLimitEntryKey('codex')).toEqual({
      agentConfigId: null,
      cliType: 'codex',
      limitId: null,
    });
    const agentConfigId = 'work::codex' as AgentConfigId;
    const key = getRateLimitEntryKey('codex', 'codex::weekly', agentConfigId);
    expect(parseRateLimitEntryKey(key)).toEqual({
      agentConfigId,
      cliType: 'codex',
      limitId: 'codex::weekly',
    });
  });

  it('normalizes legacy provider rate limit scales, durations, timestamps, and single-window Codex', () => {
    const normalized = normalizePersistedRateLimit('claude', 'claude', {
      planName: 'Claude Max',
      fiveHour: 0.55,
      sevenDay: 0.8,
      fiveHourResetAt: 1_784_505_071_000,
      sevenDayResetAt: 1_784_505_071,
    });
    expect(normalized).toMatchObject({
      limitId: 'claude',
      scope: { providerId: 'claude' },
      planName: 'Claude Max',
      windows: [
        { windowDurationSeconds: 18_000, resetsAtEpochSeconds: 1_784_505_071 },
        { windowDurationSeconds: 604_800, resetsAtEpochSeconds: 1_784_505_071 },
      ],
    });
    expect(normalized?.windows[0]?.usedPercent).toBeCloseTo(55);
    expect(normalized?.windows[1]?.usedPercent).toBeCloseTo(80);

    expect(
      normalizePersistedRateLimit('grok', 'grok', {
        sevenDay: 0.5,
        sevenDayResetAt: 1_784_505_071,
      })?.windows
    ).toEqual([
      {
        usedPercent: 0.5,
        windowDurationSeconds: 604_800,
        resetsAtEpochSeconds: 1_784_505_071,
      },
    ]);

    expect(
      normalizePersistedRateLimit('codex', 'codex', {
        fiveHour: 29,
        sevenDay: null,
        fiveHourResetAt: 1_784_505_071,
      })?.windows
    ).toEqual([
      {
        usedPercent: 29,
        windowDurationSeconds: 604_800,
        resetsAtEpochSeconds: 1_784_505_071,
      },
    ]);
  });

  it('recognizes only the registry Pi provider as legacy', () => {
    const legacy = {
      id: 'provider',
      machineId: 'machine',
      cliType: 'registry',
      agentType: 'pi-acp',
    };
    expect(isLegacyPiProvider(legacy)).toBe(true);
    for (const value of [
      undefined,
      null,
      { ...legacy, agentType: 'codex-acp' },
      { ...legacy, cliType: 'custom' },
      { ...legacy, cliType: 'builtin', agentType: 'pi' },
    ])
      expect(isLegacyPiProvider(value)).toBe(false);
  });
});

describe('Sorbet store mirror rows', () => {
  const mirror: SorbetStoreMirror = {
    credentials: [{ providerId: 'anthropic', type: 'oauth' }],
    providers: [
      {
        id: 'gateway',
        name: 'Acme Gateway',
        protocol: 'openai-completions',
        baseUrl: 'https://gateway.example.com/v1',
        models: [{ id: 'meridian' }],
      },
    ],
    models: [
      {
        selector: 'gateway/meridian',
        providerId: 'gateway',
        modelId: 'meridian',
        displayName: 'Meridian',
      },
    ],
  };

  it('writes every family in one commit so a reader never sees half a read', () => {
    const flock = new FakeMachineFlock();

    expect(writeSorbetStoreMirrorToFlock(flock, mirror, 1_000)).toBe(true);

    expect(flock.commits).toBe(1);
    const store = getMachineFlockSorbetStore(
      readMachineFlockRowsFromFlock(flock, { families: ['sorbetStore'] })
    );
    expect(store.credentials).toEqual({
      v: 1,
      mirroredAt: 1_000,
      credentials: [{ providerId: 'anthropic', type: 'oauth' }],
    });
    expect(store.providers?.providers.map((provider) => provider.id)).toEqual(['gateway']);
    expect(store.models?.models.map((model) => model.selector)).toEqual(['gateway/meridian']);
  });

  it('drops a provider the machine no longer has instead of leaving its row behind', () => {
    const flock = new FakeMachineFlock();
    writeSorbetStoreMirrorToFlock(flock, mirror, 1_000);

    const withoutGateway: SorbetStoreMirror = {
      ...mirror,
      providers: [],
      models: [],
    };
    expect(writeSorbetStoreMirrorToFlock(flock, withoutGateway, 2_000)).toBe(true);

    const store = getMachineFlockSorbetStore(
      readMachineFlockRowsFromFlock(flock, { families: ['sorbetStore'] })
    );
    expect(store.providers?.providers).toEqual([]);
    expect(store.models?.models).toEqual([]);
    expect(store.providers?.mirroredAt).toBe(2_000);
  });

  it('keeps an unchanged read without a write, then renews its stamp once it is old', () => {
    const flock = new FakeMachineFlock();
    writeSorbetStoreMirrorToFlock(flock, mirror, 1_000);
    flock.commits = 0;

    expect(writeSorbetStoreMirrorToFlock(flock, mirror, 2_000)).toBe(false);
    expect(flock.commits).toBe(0);

    const renewed = 1_000 + SORBET_MIRROR_STAMP_RENEWAL_MS;
    expect(writeSorbetStoreMirrorToFlock(flock, mirror, renewed)).toBe(true);
    const store = getMachineFlockSorbetStore(
      readMachineFlockRowsFromFlock(flock, { families: ['sorbetStore'] })
    );
    expect(store.credentials?.mirroredAt).toBe(renewed);
  });

  it('drops a mirror row it cannot read rather than presenting part of it', () => {
    const flock = new FakeMachineFlock();
    flock.set(machineFlockKeys.sorbetStoreProviders(), {
      v: 1,
      mirroredAt: 1_000,
      providers: [{ id: 'gateway', name: 'Acme Gateway', protocol: 'unknown-wire' }],
    });
    flock.set(machineFlockKeys.sorbetStoreCredentials(), {
      v: 1,
      mirroredAt: 1_000,
      credentials: [{ providerId: 'anthropic', type: 'oauth' }],
    });

    const store = getMachineFlockSorbetStore(readMachineFlockRowsFromFlock(flock));
    expect(store.credentials?.credentials).toEqual([{ providerId: 'anthropic', type: 'oauth' }]);
    expect(store.providers).toBeUndefined();
  });

  it('keeps a credential descriptor to the pair the store publishes, never more', () => {
    const flock = new FakeMachineFlock();
    flock.set(machineFlockKeys.sorbetStoreCredentials(), {
      v: 1,
      mirroredAt: 1_000,
      credentials: [{ providerId: 'anthropic', type: 'oauth', apiKey: 'synthetic-secret' }],
    });

    const store = getMachineFlockSorbetStore(readMachineFlockRowsFromFlock(flock));
    expect(store.credentials?.credentials).toEqual([{ providerId: 'anthropic', type: 'oauth' }]);
    expect(JSON.stringify(store.credentials)).not.toContain('synthetic-secret');
  });
});

describe('MCP readiness rows', () => {
  const id = 'mcp-1' as McpServerId;
  const server = {
    id,
    connection: { transport: 'http' as const, url: 'https://resource.example/mcp' },
  };
  const fingerprint = mcpConnectionFingerprint(server.connection);
  const readiness = (state: 'ready' | 'authorization_required', observedAt: number) => ({
    v: 1 as const,
    fingerprint,
    state,
    ...(state === 'ready' ? { toolCount: 3 } : {}),
    observedAt,
  });

  it('keeps an unchanged observation and records a changed one', () => {
    const flock = new FakeMachineFlock();
    expect(writeMcpReadinessToFlock(flock, id, readiness('ready', 1), 1)).toBe(true);
    expect(writeMcpReadinessToFlock(flock, id, readiness('ready', 2), 2)).toBe(false);
    expect(
      writeMcpReadinessToFlock(flock, id, readiness('ready', 1 + 60 * 60_000), 1 + 60 * 60_000)
    ).toBe(true);
    expect(writeMcpReadinessToFlock(flock, id, readiness('authorization_required', 3), 3)).toBe(
      true
    );
    const rows = readMachineFlockRowsFromFlock(flock, { families: ['mcpReadiness'] });
    expect(getMachineFlockMcpReadiness(rows, server)).toMatchObject({
      state: 'authorization_required',
    });
  });

  it('ignores an observation made with a connection the entry no longer has', () => {
    const flock = new FakeMachineFlock();
    writeMcpReadinessToFlock(flock, id, readiness('ready', 1), 1);
    const rows = readMachineFlockRowsFromFlock(flock);
    expect(getMachineFlockMcpReadiness(rows, server)?.state).toBe('ready');
    const edited = {
      id,
      connection: { transport: 'http' as const, url: 'https://resource.example/mcp?x=1' },
    };
    expect(getMachineFlockMcpReadiness(rows, edited)).toBeUndefined();
  });

  it('keeps a tool listing when a later status read only finds a sign-in', () => {
    const flock = new FakeMachineFlock();
    writeMcpReadinessToFlock(flock, id, readiness('ready', 1), 1);
    expect(
      writeMcpReadinessToFlock(
        flock,
        id,
        { v: 1, fingerprint, state: 'authorized', observedAt: 2 },
        2
      )
    ).toBe(false);
    writeMcpReadinessToFlock(flock, id, readiness('authorization_required', 3), 3);
    expect(
      writeMcpReadinessToFlock(
        flock,
        id,
        { v: 1, fingerprint, state: 'authorized', observedAt: 4 },
        4
      )
    ).toBe(true);
    expect(getMachineFlockMcpReadiness(readMachineFlockRowsFromFlock(flock), server)?.state).toBe(
      'authorized'
    );
  });

  it('drops rows carrying anything beyond the credential-free summary', () => {
    const flock = new FakeMachineFlock();
    flock.set(machineFlockKeys.mcpReadiness(id), {
      ...readiness('ready', 1),
      authorizationUrl: 'https://issuer.example/authorize',
    });
    flock.set(machineFlockKeys.mcpReadiness('mcp-2' as McpServerId), {
      ...readiness('ready', 1),
      state: 'signed_in_as_alice',
    });
    const rows = readMachineFlockRowsFromFlock(flock);
    expect(getMachineFlockMcpReadiness(rows, server)).toBeUndefined();
    expect(
      getMachineFlockMcpReadiness(rows, { ...server, id: 'mcp-2' as McpServerId })
    ).toBeUndefined();
    expect(() =>
      writeMcpReadinessToFlock(flock, id, { ...readiness('ready', 1), token: 'secret' } as never, 1)
    ).toThrow();
  });
});

describe('machine Flock MCP default rows', () => {
  it('reads, deduplicates, preserves empty lists, and drops malformed machine MCP default rows', () => {
    const flock = new FakeMachineFlock();
    expect(getMachineFlockMcpDefault(readMachineFlockRowsFromFlock(flock))).toBeUndefined();

    flock.set(machineFlockKeys.mcpDefault(), { ids: ['mac-mcp', 'mac-mcp'] });
    expect(
      getMachineFlockMcpDefault(readMachineFlockRowsFromFlock(flock, { families: ['mcpDefault'] }))
    ).toEqual({ ids: ['mac-mcp'] });

    flock.set(machineFlockKeys.mcpDefault(), { ids: [] });
    expect(
      getMachineFlockMcpDefault(readMachineFlockRowsFromFlock(flock, { families: ['mcpDefault'] }))
    ).toEqual({ ids: [] });

    flock.set(machineFlockKeys.mcpDefault(), { ids: [''] });
    expect(getMachineFlockMcpDefault(readMachineFlockRowsFromFlock(flock))).toBeUndefined();
  });
});

it('preserves bounded namespaced plugin annotations in the synced project row', async () => {
  const { writePluginAnnotation } = await import('../src/plugins/annotations');
  const flock = new FakeMachineFlock();
  const id = 'example' as LocalProjectId;
  const project = { id, name: 'Example', rootPath: '/repo', createdAtMs: 0 };
  const first = writePluginAnnotation(undefined, 'one', { value: { color: 'red' } });
  const exact = 'é'.repeat(2047);
  const annotations = writePluginAnnotation(first, 'two', { value: exact });
  expect(() => writePluginAnnotation(annotations, 'two', { value: exact + 'x' })).toThrow('4 KiB');
  writeMachineFlockRowToFlock(flock, {
    key: machineFlockKeys.localProject(id),
    value: { ...project, annotations },
  });
  expect(
    getMachineFlockLocalProjects(readMachineFlockRowsFromFlock(flock))[id]?.annotations
  ).toEqual({ one: { color: 'red' }, two: exact });
});
