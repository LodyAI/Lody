import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACP_CAPABILITY_FETCH_TIME_RENEW_AFTER_MS,
  machineFlockKeys,
  resolveAcpConfigOptionsForModel,
  type AcpConfigOptionSummary,
  type SessionGoalAction,
  getMachineFlockAcpCapabilities,
  getMachineFlockAgentConfigs,
  getMachineFlockRateLimits,
  readMachineFlockRowsFromFlock,
  writeMachineFlockRowToFlock,
  type AgentConfigMeta,
  type AgentConfigId,
  type MachineFlockKey,
  type MachineFlockWritableFlock,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroRepo } from 'loro-repo';
import { Flock } from '@loro-dev/flock-wasm';
import { MachineDocument } from './doc';
import { normalizeAcpSessionCapabilities } from '@/agent/acp-capability-normalization';
import {
  canShowSubscriptionRateLimits,
  getAgentRateLimitEntries,
} from '../../../../../packages/components/src/lib/session-usage';

class FakeMachineFlock implements MachineFlockWritableFlock {
  readonly rows = new Map<string, { key: MachineFlockKey; value: unknown }>();
  commits = 0;

  scan(options?: { prefix?: readonly unknown[] }) {
    return [...this.rows.values()].filter((row) =>
      options?.prefix ? options.prefix.every((part, index) => row.key[index] === part) : true
    );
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

afterEach(() => {
  vi.useRealTimers();
});

describe('MachineDocument ACP capabilities', () => {
  it('publishes no native Flock delta for session selections, but persists real changes and renewal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-18T00:00:00Z'));
    const flock = new Flock();
    const document = new MachineDocument(
      { openFlockDoc: async () => ({ flock }), flush: async () => {} } as unknown as LoroRepo,
      'workspace-1' as WorkspaceId,
      'machine-1' as MachineId,
      () => {}
    );
    const configId = 'provider' as AgentConfigId;
    const selections = (model: string, mode: string, effort: string): AcpConfigOptionSummary[] =>
      [
        { id: 'model', category: 'model', values: ['a', 'b'], currentValue: model },
        { id: 'mode', category: 'mode', values: ['normal', 'plan'], currentValue: mode },
        { id: 'effort', category: 'thought_level', values: ['low', 'high'], currentValue: effort },
      ].map(({ values, ...option }) => ({
        ...option,
        name: option.id,
        type: 'select',
        options: values.map((value) => ({ value, name: value })),
      }));
    const commands = [{ name: 'help', description: 'Synthetic command catalog '.repeat(1000) }];
    const write = async (
      configOptions: AcpConfigOptionSummary[],
      sourceVersion = 'runtime-1',
      goalActions?: SessionGoalAction[]
    ) => {
      const result = await document.updateAcpCapabilities(
        configId,
        'registry',
        'example',
        [],
        [],
        configOptions,
        commands,
        false,
        sourceVersion,
        undefined,
        false,
        goalActions
      );
      if (result.kind !== 'accepted') throw new Error(`unexpected ${result.reason}`);
      return result.entry;
    };
    const defaults = selections('a', 'normal', 'low');
    await write(defaults);
    // Record both model declarations first; new observations are legitimate writes.
    await write(selections('b', 'plan', 'high'));
    const checkpoint = flock.version();
    const initial = await document.getAcpCapabilities(configId);
    for (const options of [selections('a', 'plan', 'high'), selections('b', 'normal', 'low')]) {
      expect(await write(options)).toEqual(initial);
      expect(flock.version()).toEqual(checkpoint);
    }
    expect(initial?.configOptions).toEqual(defaults);
    // Renewal must retain the defaults and complete legacy row for older readers.
    vi.advanceTimersByTime(ACP_CAPABILITY_FETCH_TIME_RENEW_AFTER_MS);
    const renewed = await write(selections('b', 'plan', 'high'));
    expect(renewed.fetchedAt).toBeGreaterThan(initial?.fetchedAt ?? 0);
    expect(renewed.configOptions).toEqual(defaults);
    expect(flock.version()).not.toEqual(checkpoint);
    expect(flock.get(machineFlockKeys.acpCapability(configId))).toEqual(
      JSON.parse(JSON.stringify(renewed))
    );
    const goals = await write(defaults, 'runtime-1', ['pause']);
    expect((await document.getAcpCapabilities(configId))?.goalActions).toEqual(['pause']);
    expect(goals.goalActions).toEqual(['pause']);
    await write(defaults);
    expect((await document.getAcpCapabilities(configId))?.goalActions).toBeUndefined();
    const nextDefaults = selections('b', 'plan', 'high');
    await write(nextDefaults, 'runtime-2');
    expect((await document.getAcpCapabilities(configId))?.configOptions).toEqual(nextDefaults);
    const changed = nextDefaults.map((option) =>
      option.id === 'effort'
        ? { ...option, options: [...option.options, { value: 'max', name: 'Max' }] }
        : option
    );
    await write(changed, 'runtime-2');
    expect((await document.getAcpCapabilities(configId))?.configOptions).toEqual(changed);
    await document.updateAcpAuthMethods(configId, []);
    expect((await document.getAcpCapabilities(configId))?.authMethods).toEqual([]);
    const authenticatedCheckpoint = flock.version();
    await document.updateAcpAuthMethods(configId, []);
    expect(flock.version()).toEqual(authenticatedCheckpoint);
    await document.updateAcpAuthMethods(configId, [{ type: 'agent', id: 'login', name: 'Login' }]);
    expect((await document.getAcpCapabilities(configId))?.authMethods).toEqual([
      { type: 'agent', id: 'login', name: 'Login' },
    ]);
    expect((await document.getAcpCapabilities(configId))?.availableCommands).toEqual(commands);
  });

  it.each([
    { cliType: 'builtin' as const, agentType: 'antigravity' },
    { cliType: 'registry' as const, agentType: 'antigravity-acp' },
  ])(
    'keeps all Antigravity quota windows visible after $cliType session snapshots',
    async (agent) => {
      const flock = new FakeMachineFlock();
      const document = new MachineDocument(
        {
          openFlockDoc: async () => ({ flock, syncOnce: async () => {} }),
          flush: async () => {},
        } as unknown as LoroRepo,
        'workspace-1' as WorkspaceId,
        'machine-1' as MachineId
      );
      const configId = 'quota-provider' as AgentConfigId;
      const windows = ['Gemini Models', 'Claude and GPT models'].flatMap((label) =>
        [604_800, 18_000].map((windowDurationSeconds) => ({
          label,
          windowDurationSeconds,
          usedPercent: 25,
          resetsAtEpochSeconds: null,
        }))
      );
      await document.updateRateLimits(configId, agent.agentType, {
        limitId: agent.agentType,
        scope: { providerId: 'antigravity' },
        windows,
      });
      const write = async (rateLimits?: { version: 1; query?: true }) => {
        await document.updateAcpCapabilities(
          configId,
          agent.cliType,
          agent.agentType,
          [],
          [],
          undefined,
          undefined,
          false,
          'same-runtime',
          undefined,
          false,
          undefined,
          { rateLimits }
        );
        const rows = readMachineFlockRowsFromFlock(flock);
        const capability = getMachineFlockAcpCapabilities(rows)[configId]?.rateLimits;
        expect(capability).toEqual({ version: 1, query: true });
        expect(
          canShowSubscriptionRateLimits({
            ...agent,
            config: { env: { LANG: 'en_US.UTF-8', HTTPS_PROXY: 'http://localhost:8080' } },
            capability,
          })
        ).toBe(true);
        expect(
          getAgentRateLimitEntries(getMachineFlockRateLimits(rows), agent.agentType, configId)[0]
            ?.limits.windows
        ).toEqual(windows);
      };
      await write({ version: 1, query: true });
      for (const modelId of ['model-a', 'model-b']) {
        const session = normalizeAcpSessionCapabilities(
          {
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                currentValue: modelId,
                options: [{ value: modelId, name: modelId }],
              },
            ],
          },
          { agent }
        );
        await write(session.rateLimits);
      }
    }
  );

  it('keeps advertised sign-in methods when the writer did not ask the agent again', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-15T00:00:00.000Z'));
    const flock = new FakeMachineFlock();
    const repo = {
      openFlockDoc: vi.fn(async () => ({ flock, syncOnce: vi.fn(async () => undefined) })),
      flush: vi.fn(async () => undefined),
    } as unknown as LoroRepo;
    const document = new MachineDocument(
      repo,
      'workspace-1' as WorkspaceId,
      'machine-1' as MachineId
    );
    const write = async (authMethods?: { type: 'agent'; id: string; name: string }[]) => {
      const result = await document.updateAcpCapabilities(
        'config-1' as AgentConfigId,
        'registry',
        'opencode',
        [],
        [{ modelId: 'model-a', name: 'Model A' }],
        undefined,
        undefined,
        false,
        'opencode@1.0.0',
        undefined,
        true,
        undefined,
        { authMethods }
      );
      if (result.kind !== 'accepted') throw new Error(`unexpected ${result.reason}`);
      return result.entry;
    };

    await write([{ type: 'agent', id: 'oauth', name: 'OAuth' }]);
    // A session-created capability update never asked the agent again.
    await expect(write()).resolves.toMatchObject({
      authMethods: [{ type: 'agent', id: 'oauth', name: 'OAuth' }],
    });
    // A probe that did ask, and found none, clears the list.
    await expect(write([])).resolves.toMatchObject({ authMethods: [] });
  });

  it('rejects degraded overwrites without touching the persisted row or per-model rows', async () => {
    const flock = new FakeMachineFlock();
    const document = new MachineDocument(
      {
        openFlockDoc: async () => ({ flock, syncOnce: async () => undefined }),
        flush: async () => {},
      } as unknown as LoroRepo,
      'workspace-1' as WorkspaceId,
      'machine-1' as MachineId
    );
    const configId = 'config-1' as AgentConfigId;
    const model = (options: { value: string; name: string }[]) => ({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select' as const,
      currentValue: 'model-a',
      options,
    });
    const healthy = await document.updateAcpCapabilities(
      configId,
      'registry',
      'opencode',
      [],
      [],
      [model([{ value: 'model-a', name: 'Model A' }])],
      undefined,
      false,
      'opencode@1.0.0',
      undefined,
      false,
      undefined
    );
    expect(healthy.kind).toBe('accepted');
    const checkpoint = JSON.stringify([...flock.rows.entries()]);
    const commits = flock.commits;

    const degraded = await document.updateAcpCapabilities(
      configId,
      'registry',
      'opencode',
      [],
      [],
      [model([])],
      undefined,
      false,
      'opencode@1.0.0',
      undefined,
      false,
      undefined,
      {
        modelConfigOptions: {
          'model-b': [{ ...model([]), currentValue: 'model-b' }],
        },
        modelCapabilities: { 'model-b': { effortValues: ['low'] } },
      }
    );
    expect(degraded).toEqual({
      kind: 'rejected',
      reason: 'empty-model-catalog',
      retained: expect.objectContaining({ sourceVersion: 'opencode@1.0.0' }),
    });
    expect(JSON.stringify([...flock.rows.entries()])).toBe(checkpoint);
    expect(flock.commits).toBe(commits);

    const emptyOverwrite = await document.updateAcpCapabilities(
      configId,
      'registry',
      'opencode',
      [],
      [],
      undefined,
      undefined,
      false,
      'opencode@1.0.0',
      undefined,
      false,
      undefined
    );
    expect(emptyOverwrite).toMatchObject({
      kind: 'rejected',
      reason: 'empty-catalog-overwrite',
    });

    const newSource = await document.updateAcpCapabilities(
      configId,
      'registry',
      'opencode',
      [],
      [],
      undefined,
      undefined,
      false,
      'opencode@2.0.0',
      undefined,
      false,
      undefined
    );
    expect(newSource.kind).toBe('accepted');
  });

  it('does not log launch source details when rejecting a degraded write', async () => {
    const flock = new FakeMachineFlock();
    const warn = vi.fn();
    const document = new MachineDocument(
      {
        openFlockDoc: async () => ({ flock, syncOnce: async () => undefined }),
        flush: async () => {},
      } as unknown as LoroRepo,
      'workspace-1' as WorkspaceId,
      'machine-1' as MachineId,
      undefined,
      { warn } as never
    );
    const configId = 'config-1' as AgentConfigId;
    const secret = 'synthetic-secret-launch-token';
    const sourceVersion = `custom:{"command":"agent","args":["--token=${secret}"]}`;
    const healthy = await document.updateAcpCapabilities(
      configId,
      'custom',
      'custom-agent',
      [],
      [{ modelId: 'model-a', name: 'Model A' }],
      undefined,
      undefined,
      false,
      sourceVersion,
      undefined,
      false,
      undefined
    );
    expect(healthy.kind).toBe('accepted');

    const rejected = await document.updateAcpCapabilities(
      configId,
      'custom',
      'custom-agent',
      [],
      [],
      undefined,
      undefined,
      false,
      sourceVersion,
      undefined,
      false,
      undefined
    );
    expect(rejected.kind).toBe('rejected');
    expect(warn).toHaveBeenCalledOnce();
    const logged = JSON.stringify(warn.mock.calls[0]);
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain('sourceVersion');
  });

  it('preserves a model’s prior options when a per-model observation is degraded', async () => {
    const flock = new FakeMachineFlock();
    const document = new MachineDocument(
      {
        openFlockDoc: async () => ({ flock, syncOnce: async () => undefined }),
        flush: async () => {},
      } as unknown as LoroRepo,
      'workspace-1' as WorkspaceId,
      'machine-1' as MachineId
    );
    const configId = 'config-1' as AgentConfigId;
    const model = (currentValue: string, options: { value: string; name: string }[]) => ({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select' as const,
      currentValue,
      options,
    });
    const effort = (options: { value: string; name: string }[]) => ({
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select' as const,
      currentValue: options[0]?.value ?? '',
      options,
    });
    const base = await document.updateAcpCapabilities(
      configId,
      'registry',
      'opencode',
      [],
      [],
      [
        model('model-a', [{ value: 'model-a', name: 'Model A' }]),
        effort([{ value: 'low', name: 'Low' }]),
      ],
      undefined,
      false,
      'opencode@1.0.0',
      undefined,
      false,
      undefined,
      {
        modelConfigOptions: {
          'model-b': [
            model('model-b', [{ value: 'model-b', name: 'Model B' }]),
            effort([{ value: 'high', name: 'High' }]),
          ],
        },
      }
    );
    expect(base.kind).toBe('accepted');
    const before = getMachineFlockAcpCapabilities(readMachineFlockRowsFromFlock(flock))[configId]
      ?.observedModelConfigOptions?.['model-b'];
    expect(before).toEqual([effort([{ value: 'high', name: 'High' }])]);

    const degraded = await document.updateAcpCapabilities(
      configId,
      'registry',
      'opencode',
      [],
      [],
      [model('model-a', [{ value: 'model-a', name: 'Model A' }])],
      undefined,
      false,
      'opencode@1.0.0',
      undefined,
      false,
      undefined,
      {
        modelConfigOptions: {
          'model-b': [
            model('model-b', [{ value: 'model-b', name: 'Model B' }]),
            effort([{ value: 'high', name: 'High' }]),
            {
              id: 'permission_mode',
              name: 'Permissions',
              category: '_permission',
              type: 'select' as const,
              currentValue: 'ask',
              options: [],
            },
          ] as AcpConfigOptionSummary[],
        },
      }
    );
    expect(degraded.kind).toBe('accepted');
    expect(
      getMachineFlockAcpCapabilities(readMachineFlockRowsFromFlock(flock))[configId]
        ?.observedModelConfigOptions?.['model-b']
    ).toEqual(before);
  });
});

describe('MachineDocument per-model option lists', () => {
  const effort = (values: string[], currentValue = values[0] ?? '') => ({
    id: 'thought_level',
    name: 'Thinking',
    category: 'thought_level',
    type: 'select' as const,
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  });
  const model = (currentValue: string) => ({
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select' as const,
    currentValue,
    options: ['mimo', 'deepseek-flash'].map((value) => ({ value, name: value })),
  });

  it('keeps every model’s own answer and writes only when what it offers changes', async () => {
    const flock = new FakeMachineFlock();
    const flush = vi.fn(async () => undefined);
    const repo = {
      openFlockDoc: vi.fn(async () => ({ flock, syncOnce: vi.fn(async () => undefined) })),
      flush,
    } as unknown as LoroRepo;
    const document = new MachineDocument(
      repo,
      'workspace-1' as WorkspaceId,
      'machine-1' as MachineId
    );
    const configId = 'config-1' as AgentConfigId;
    const observed = () =>
      getMachineFlockAcpCapabilities(readMachineFlockRowsFromFlock(flock))[configId]
        ?.observedModelConfigOptions;
    const refresh = (
      sourceVersion: string,
      modelConfigOptions?: Record<string, ReturnType<typeof effort>[]>
    ) =>
      document.updateAcpCapabilities(
        configId,
        'builtin',
        'dimcode',
        [],
        [],
        [model('mimo'), effort(['auto', 'none', 'low'])],
        undefined,
        false,
        sourceVersion,
        undefined,
        false,
        undefined,
        { modelConfigOptions }
      );

    // A refresh that read every model stores each answer; the snapshot is
    // its own model's answer.
    await refresh('dimcode@0.5.25', {
      'deepseek-flash': [model('deepseek-flash'), effort(['auto', 'low', 'max'])],
    });
    expect(observed()).toEqual({
      mimo: [effort(['auto', 'none', 'low'])],
      'deepseek-flash': [effort(['auto', 'low', 'max'])],
    });

    // A later answer that changes only a current value costs no write.
    flush.mockClear();
    await refresh('dimcode@0.5.25', {
      'deepseek-flash': [model('deepseek-flash'), effort(['auto', 'low', 'max'], 'max')],
    });
    expect(flush).not.toHaveBeenCalled();

    // A snapshot-only write (a created session) keeps the other models' answers.
    await refresh('dimcode@0.5.25');
    expect(observed()?.['deepseek-flash']).toEqual([effort(['auto', 'low', 'max'])]);

    // A new ladder, or a new runtime version, replaces the stored answer.
    await refresh('dimcode@0.5.26', {
      'deepseek-flash': [model('deepseek-flash'), effort(['auto', 'low', 'high', 'max'])],
    });
    expect(observed()?.['deepseek-flash']).toEqual([effort(['auto', 'low', 'high', 'max'])]);
  });
});

describe('MachineDocument quota publication', () => {
  it('keeps the persisted quota checkpoint for reset jitter and publishes real quota changes', async () => {
    const flock = new Flock();
    const document = new MachineDocument(
      { openFlockDoc: async () => ({ flock }), flush: async () => {} } as unknown as LoroRepo,
      'workspace-1' as WorkspaceId,
      'machine-1' as MachineId,
      () => {}
    );
    const configId = 'quota-provider' as AgentConfigId;
    const quota = (reset: number, usedPercent = 25) => ({
      limitId: 'account',
      scope: { providerId: 'example' },
      windows: [{ usedPercent, windowDurationSeconds: 3600, resetsAtEpochSeconds: reset }],
    });
    await document.updateRateLimits(configId, 'example', quota(1000));
    const checkpoint = flock.version();
    for (const reset of [1001, 999, 1002]) {
      await document.updateRateLimits(configId, 'example', quota(reset));
      expect(flock.version()).toEqual(checkpoint);
    }
    await document.updateRateLimits(configId, 'example', quota(1003));
    expect(flock.version()).not.toEqual(checkpoint);
    await document.updateRateLimits(configId, 'example', quota(1004, 26));
    expect(Object.values(getMachineFlockRateLimits(readMachineFlockRowsFromFlock(flock)))).toEqual([
      quota(1004, 26),
    ]);
  });

  it('batches multi-limit quota updates in one flush and defers background sync when requested', async () => {
    const flock = new Flock();
    let flushes = 0;
    let dirtyMarks = 0;
    const document = new MachineDocument(
      {
        openFlockDoc: async () => ({ flock }),
        flush: async () => {
          flushes += 1;
        },
      } as unknown as LoroRepo,
      'workspace-1' as WorkspaceId,
      'machine-1' as MachineId,
      () => {
        dirtyMarks += 1;
      }
    );
    const configId = 'quota-provider' as AgentConfigId;
    const batch = [
      {
        limitId: 'primary',
        scope: { providerId: 'example' },
        windows: [{ usedPercent: 10, windowDurationSeconds: 18_000, resetsAtEpochSeconds: 2000 }],
      },
      {
        limitId: 'secondary',
        scope: { providerId: 'example' },
        windows: [{ usedPercent: 40, windowDurationSeconds: 604_800, resetsAtEpochSeconds: 3000 }],
      },
    ];
    await expect(
      document.updateRateLimits(configId, 'example', batch, undefined, undefined, { sync: 'none' })
    ).resolves.toBe(true);
    expect(flushes).toBe(1);
    expect(dirtyMarks).toBe(0);
    expect(
      Object.values(getMachineFlockRateLimits(readMachineFlockRowsFromFlock(flock)))
    ).toHaveLength(2);
    // Identical replay is a no-op.
    await expect(
      document.updateRateLimits(configId, 'example', batch, undefined, undefined, { sync: 'none' })
    ).resolves.toBe(false);
    expect(flushes).toBe(1);
  });

  it('publishes custom quota only while its persisted config and push fence still match', async () => {
    const flock = new FakeMachineFlock();
    const configId = 'quota-provider' as AgentConfigId;
    const config: AgentConfigMeta = {
      id: configId,
      machineId: 'machine-1' as MachineId,
      cliType: 'custom',
      agentType: 'example/agent',
      name: 'Example',
      description: '',
      env: {},
      customAcp: { command: 'example', args: [] },
    };
    flock.set(machineFlockKeys.agentConfig(configId), config);
    const expected = getMachineFlockAgentConfigs(readMachineFlockRowsFromFlock(flock))[configId]!;
    expect(expected).toBeDefined();
    const repo = {
      openFlockDoc: async () => ({ flock, syncOnce: async () => {} }),
      flush: async () => {},
    } as unknown as LoroRepo;
    const document = new MachineDocument(
      repo,
      'workspace-1' as WorkspaceId,
      'machine-1' as MachineId,
      () => {}
    );
    const limit = {
      limitId: 'account',
      scope: { providerId: 'example' },
      windows: [{ usedPercent: 20, windowDurationSeconds: 3600, resetsAtEpochSeconds: null }],
    };
    const quotaKey = machineFlockKeys.rateLimit(configId, config.agentType, 'account');
    await document.updateRateLimits(configId, config.agentType, limit, () => true, expected);
    expect(flock.rows.get(JSON.stringify(quotaKey))?.value).toEqual(limit);
    await document.updateRateLimits(
      configId,
      config.agentType,
      { ...limit, windows: [] },
      () => false,
      expected
    );
    expect(flock.rows.get(JSON.stringify(quotaKey))?.value).toEqual(limit);
    flock.delete(machineFlockKeys.agentConfig(configId));
    await document.updateRateLimits(
      configId,
      config.agentType,
      { ...limit, windows: [] },
      () => true,
      expected
    );
    expect(flock.rows.get(JSON.stringify(quotaKey))?.value).toEqual(limit);
  });

  it('passively records observed per-model configOptions only for matching sourceVersion', async () => {
    const flock = new Flock();
    let dirtyReasons: string[] = [];
    const document = new MachineDocument(
      { openFlockDoc: async () => ({ flock }), flush: async () => {} } as unknown as LoroRepo,
      'workspace-1' as WorkspaceId,
      'machine-1' as MachineId,
      (reason) => dirtyReasons.push(reason)
    );
    const configId = 'antigravity-provider' as AgentConfigId;
    const thinkingModelOptions: AcpConfigOptionSummary[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'claude-thinking',
        options: [
          { value: 'claude-thinking', name: 'Claude Thinking' },
          { value: 'gemini-orchestrator', name: 'Gemini Orchestrator' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'medium',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ];
    await document.updateAcpCapabilities(
      configId,
      'builtin',
      'antigravity',
      [],
      [],
      thinkingModelOptions,
      undefined,
      false,
      'runtime-v1'
    );
    dirtyReasons = [];

    const orchestratorOptions: AcpConfigOptionSummary[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-orchestrator',
        options: [
          { value: 'claude-thinking', name: 'Claude Thinking' },
          { value: 'gemini-orchestrator', name: 'Gemini Orchestrator' },
        ],
      },
    ];
    expect(
      await document.recordObservedAcpModelConfigOptions(
        configId,
        'wrong-runtime',
        orchestratorOptions
      )
    ).toBe(false);
    expect(dirtyReasons).toEqual([]);

    expect(
      await document.recordObservedAcpModelConfigOptions(
        configId,
        'runtime-v1',
        orchestratorOptions
      )
    ).toBe(true);
    expect(dirtyReasons).toEqual(['acp-capability-update']);

    const checkpoint = flock.version();
    expect(
      await document.recordObservedAcpModelConfigOptions(
        configId,
        'runtime-v1',
        orchestratorOptions
      )
    ).toBe(false);
    expect(flock.version()).toEqual(checkpoint);

    const merged = getMachineFlockAcpCapabilities(readMachineFlockRowsFromFlock(flock))[configId];
    expect(merged?.observedModelConfigOptions?.['gemini-orchestrator']).toEqual([]);
    expect(
      resolveAcpConfigOptionsForModel(
        merged?.configOptions,
        merged?.observedModelConfigOptions,
        'gemini-orchestrator'
      )
    ).toEqual({
      source: 'observed',
      configOptions: [thinkingModelOptions[0]],
    });
  });

  it('rejects passive per-model observations once the Provider launch identity changed', async () => {
    const flock = new Flock();
    const document = new MachineDocument(
      { openFlockDoc: async () => ({ flock }), flush: async () => {} } as unknown as LoroRepo,
      'workspace-1' as WorkspaceId,
      'machine-1' as MachineId
    );
    const configId = 'antigravity-provider' as AgentConfigId;
    const providerConfig = (token: string) => ({
      id: configId,
      machineId: 'machine-1',
      name: 'Antigravity',
      cliType: 'builtin' as const,
      agentType: 'antigravity',
      env: { TOKEN: token },
    });
    writeMachineFlockRowToFlock(flock, {
      key: machineFlockKeys.agentConfig(configId),
      value: providerConfig('first'),
    });
    const options = (model: string, thought: 'low' | 'high' = 'low'): AcpConfigOptionSummary[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: model,
        options: [
          { value: 'model-a', name: 'Model A' },
          { value: 'model-b', name: 'Model B' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        currentValue: thought,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ];
    await document.updateAcpCapabilities(
      configId,
      'builtin',
      'antigravity',
      [],
      [],
      options('model-a'),
      undefined,
      false,
      'runtime-v1'
    );
    const expectedLaunchConfig = {
      agentCliType: 'builtin' as const,
      agentType: 'antigravity',
      env: { TOKEN: 'first' },
    };
    expect(
      await document.recordObservedAcpModelConfigOptions(
        configId,
        'runtime-v1',
        options('model-b'),
        { expectedLaunchConfig }
      )
    ).toBe(true);
    const observedBefore = JSON.stringify(
      getMachineFlockAcpCapabilities(readMachineFlockRowsFromFlock(flock))[configId]
        ?.observedModelConfigOptions
    );

    writeMachineFlockRowToFlock(flock, {
      key: machineFlockKeys.agentConfig(configId),
      value: providerConfig('second'),
    });
    expect(
      await document.recordObservedAcpModelConfigOptions(
        configId,
        'runtime-v1',
        options('model-a', 'high'),
        { expectedLaunchConfig }
      )
    ).toBe(false);
    const stored = getMachineFlockAcpCapabilities(readMachineFlockRowsFromFlock(flock))[configId];
    expect(stored?.observedModelConfigOptions?.['model-b']).toBeDefined();
    expect(JSON.stringify(stored?.observedModelConfigOptions)).toBe(observedBefore);
  });
});
