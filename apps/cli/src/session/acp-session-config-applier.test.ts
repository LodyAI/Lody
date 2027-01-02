import { describe, expect, it, vi } from 'vitest';
import type { ACPSessionId, SessionId } from '@lody/shared';
import { AgentClient } from '@/agent/agent-client';
import type { Logger } from '@/utils/logger';
import { applyAcpSessionRunConfig, type AcpSessionRunConfig } from './acp-session-config-applier';

function createLogger(): Logger {
  const logger = {
    debug: vi.fn(),
    trace: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    setLevel: vi.fn(),
    setDebug: vi.fn(),
    child: vi.fn(),
    close: vi.fn(async () => undefined),
  } as unknown as Logger;
  vi.mocked(logger.child).mockReturnValue(logger);
  return logger;
}

describe('applyAcpSessionRunConfig', () => {
  it('captures the live command list without treating startup metadata as agent output', async () => {
    const updates: unknown[] = [];
    const agentClient = new AgentClient({
      sessionId: 'session-commands' as SessionId,
      logger: createLogger(),
      terminalManager: {} as never,
      onUpdateMessage: (notification) => updates.push(notification),
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    Object.assign(agentClient, { transport: { kind: 'v1', lodyCapabilities: {} } });
    agentClient.adoptPreparedSession({
      sessionId: 'acp-commands',
      availableCommands: [{ name: 'review', description: 'Review' }],
    } as Parameters<AgentClient['adoptPreparedSession']>[0]);
    expect(updates).toEqual([]);
    const apply = () =>
      applyAcpSessionRunConfig({
        session: {
          sessionId: 'session-commands' as SessionId,
          acpSessionId: 'acp-commands' as ACPSessionId,
          agentClient,
        },
        config: {},
        logger: createLogger(),
      });
    expect((await apply()).runtimeConfigPatch?.availableCommands).toEqual([
      { name: 'review', description: 'Review' },
    ]);
    await agentClient.sessionUpdate({
      sessionId: 'acp-commands',
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [],
      },
    });
    expect((await apply()).runtimeConfigPatch?.availableCommands).toEqual([]);
  });

  it.each<AcpSessionRunConfig>([
    { configOptionValues: { effort: 'max', model: 'provider/worker', mode: 'worker' } },
    { configOptionValues: { mode: 'worker', effort: 'max', model: 'provider/worker' } },
    { configOptionValues: { model: 'provider/worker', mode: 'worker', effort: 'max' } },
    { modelId: 'provider/worker', configOptionValues: { effort: 'max', mode: 'worker' } },
    { modeId: 'worker', configOptionValues: { effort: 'max', model: 'provider/worker' } },
  ])('keeps model-dependent effort regardless of option order: %j', async (config) => {
    const state = { mode: 'default', model: 'provider/default', effort: 'low' };
    const agentClient = {
      isCreated: () => true,
      getAvailableCommands: () => [],
      getConfigOptions: () => [
        { id: 'mode', category: 'mode', type: 'select', currentValue: state.mode },
        { id: 'model', category: 'model', type: 'select', currentValue: state.model },
        { id: 'effort', category: 'thought_level', type: 'select', currentValue: state.effort },
      ],
      setSessionMode: async (_sessionId: string, value: string) => {
        state.mode = value;
        state.model = 'provider/default';
        state.effort = 'low';
      },
      unstable_setSessionModel: async (_sessionId: string, value: string) => {
        state.model = value;
        state.effort = 'low';
      },
      setSessionConfigOption: async (_sessionId: string, configId: string, value: string) => {
        if (configId !== 'effort') throw new Error('Unexpected option');
        if (state.model !== 'provider/worker') throw new Error('Effort unavailable for this model');
        state.effort = value;
      },
    } as unknown as AgentClient;

    const result = await applyAcpSessionRunConfig({
      session: {
        sessionId: 'session-worker' as SessionId,
        acpSessionId: 'acp-worker' as ACPSessionId,
        agentClient,
      },
      config: { agentType: 'opencode', ...config },
      logger: createLogger(),
    });

    expect(state).toEqual({ mode: 'worker', model: 'provider/worker', effort: 'max' });
    expect(result).toEqual({
      rejectedSelections: [],
      warningSelections: [],
      runtimeConfigPatch: {
        availableCommands: [],
        acpSessionId: 'acp-worker',
        modeId: 'worker',
        modelId: 'provider/worker',
        configOptionValues: state,
      },
    });
  });

  it('does not apply effort after cancellation during a model switch', async () => {
    const controller = new AbortController();
    const cancelled = new Error('Turn cancelled');
    const state = { model: 'provider/default', effort: 'low' };
    const agentClient = {
      isCreated: () => true,
      getAvailableCommands: () => [],
      getConfigOptions: () => [],
      unstable_setSessionModel: async (_sessionId: string, value: string) => {
        state.model = value;
        controller.abort(cancelled);
      },
      setSessionConfigOption: async (_sessionId: string, _configId: string, value: string) => {
        state.effort = value;
      },
    } as unknown as AgentClient;

    await expect(
      applyAcpSessionRunConfig({
        session: {
          sessionId: 'session-cancelled' as SessionId,
          acpSessionId: 'acp-cancelled' as ACPSessionId,
          agentClient,
        },
        config: { configOptionValues: { effort: 'max', model: 'provider/worker' } },
        logger: createLogger(),
        signal: controller.signal,
      })
    ).rejects.toBe(cancelled);
    expect(state).toEqual({ model: 'provider/worker', effort: 'low' });
  });

  it('applies mode, model, and remaining options to an established ACP session', async () => {
    const options = [
      { id: 'permission-mode', category: 'mode', type: 'select', currentValue: 'default' },
      { id: 'engine', category: 'model', type: 'select', currentValue: 'model-b' },
      { id: 'effort', category: 'thought_level', type: 'select', currentValue: 'low' },
    ];
    const select = async (configId: string, value: string) => {
      const option = options.find((candidate) => candidate.id === configId);
      if (!option || value === 'ignored-duplicate') throw new Error('Invalid selection');
      option.currentValue = value;
    };
    const agentClient = {
      isCreated: () => true,
      getAvailableCommands: () => [],
      getConfigOptions: () => options,
      setSessionMode: async (_sessionId: string, value: string) => select('permission-mode', value),
      unstable_setSessionModel: async (_sessionId: string, value: string) =>
        select('engine', value),
      setSessionConfigOption: async (_sessionId: string, configId: string, value: string) =>
        select(configId, value),
    } as unknown as AgentClient;

    await expect(
      applyAcpSessionRunConfig({
        session: {
          sessionId: 'session-1' as SessionId,
          acpSessionId: 'acp-1' as ACPSessionId,
          agentClient,
        },
        config: {
          modeId: 'agent',
          modelId: 'model-a',
          configOptionValues: {
            'permission-mode': 'ignored-duplicate',
            engine: 'ignored-duplicate',
            effort: 'high',
          },
        },
        logger: createLogger(),
      })
    ).resolves.toEqual({
      rejectedSelections: [],
      warningSelections: [],
      runtimeConfigPatch: {
        availableCommands: [],
        acpSessionId: 'acp-1',
        modeId: 'agent',
        modelId: 'model-a',
        configOptionValues: {
          'permission-mode': 'agent',
          engine: 'model-a',
          effort: 'high',
        },
      },
    });
  });

  it('redacts sensitive values in logs and preserves rejected selections', async () => {
    const logger = createLogger();
    const agentClient = {
      isCreated: () => true,
      getAvailableCommands: () => [],
      getConfigOptions: () => [],
      setSessionConfigOption: vi.fn(async () => {
        throw new Error('rejected');
      }),
    } as unknown as AgentClient;

    await expect(
      applyAcpSessionRunConfig({
        session: {
          sessionId: 'session-2' as SessionId,
          acpSessionId: 'acp-2' as ACPSessionId,
          agentClient,
        },
        config: {
          configOptionValues: {
            api_token: 'private-value',
          },
        },
        logger,
      })
    ).resolves.toEqual({
      rejectedSelections: ['api_token=<redacted>'],
      warningSelections: ['api_token=<redacted>'],
      runtimeConfigPatch: { availableCommands: [], acpSessionId: 'acp-2', configOptionValues: {} },
    });

    expect(vi.mocked(logger.debug).mock.calls.flat().join('\n')).not.toContain('private-value');
  });

  it.each(['codex', 'claude', 'sorbet'])(
    'exposes %s model rejection while suppressing effort, Fast, and Plan warnings',
    async (agentType) => {
      const reject = vi.fn(async () => {
        throw new Error('rejected');
      });
      const agentClient = {
        isCreated: () => true,
        getAvailableCommands: () => [],
        getConfigOptions: () => [
          { id: 'effort', category: 'thought_level' },
          { id: 'fast', category: 'fast-mode' },
          { id: 'collaboration_mode', category: 'collaboration_mode' },
          { id: 'custom-option', category: 'custom' },
        ],
        setSessionMode: reject,
        unstable_setSessionModel: reject,
        setSessionConfigOption: reject,
      } as unknown as AgentClient;

      await expect(
        applyAcpSessionRunConfig({
          session: {
            sessionId: 'session-3' as SessionId,
            acpSessionId: 'acp-3' as ACPSessionId,
            agentClient,
          },
          config: {
            cliType: 'builtin',
            agentType,
            modeId: 'plan',
            modelId: 'model-a',
            configOptionValues: {
              effort: 'high',
              fast: false,
              collaboration_mode: 'plan',
              'custom-option': 'enabled',
            },
          },
          logger: createLogger(),
        })
      ).resolves.toEqual({
        rejectedSelections: [
          'mode="plan"',
          'model="model-a"',
          'effort="high"',
          'fast=false',
          'collaboration_mode="plan"',
          'custom-option="enabled"',
        ],
        warningSelections: ['model="model-a"', 'custom-option="enabled"'],
        runtimeConfigPatch: {
          availableCommands: [],
          acpSessionId: 'acp-3',
          configOptionValues: {},
        },
      });
    }
  );

  it.each(
    ['codex', 'claude', 'other-agent'].flatMap((agentType) =>
      ['modelId', 'configOptionValues'].map((source) => ({ agentType, source }))
    )
  )(
    'reports $agentType model rejection from $source and retains the active model',
    async ({ agentType, source }) => {
      const options = [
        { id: 'engine', category: 'model', type: 'select', currentValue: 'active-model' },
      ];
      const agentClient = {
        isCreated: () => true,
        getAvailableCommands: () => [],
        getConfigOptions: () => options,
        unstable_setSessionModel: async () => {
          throw new Error('Requested model is unavailable');
        },
      } as unknown as AgentClient;

      const result = await applyAcpSessionRunConfig({
        session: {
          sessionId: 'session-model-rejection' as SessionId,
          acpSessionId: 'acp-model-rejection' as ACPSessionId,
          agentClient,
        },
        config: {
          agentType,
          ...(source === 'modelId'
            ? { modelId: 'requested-model', configOptionValues: { engine: 'duplicate-model' } }
            : { configOptionValues: { engine: 'requested-model' } }),
        },
        logger: createLogger(),
      });

      expect(result).toEqual({
        rejectedSelections: ['model="requested-model"'],
        warningSelections: ['model="requested-model"'],
        runtimeConfigPatch: {
          availableCommands: [],
          acpSessionId: 'acp-model-rejection',
          modelId: 'active-model',
          configOptionValues: { engine: 'active-model' },
        },
      });
    }
  );

  it('keeps known run-config rejection warnings for other agents', async () => {
    const agentClient = {
      isCreated: () => true,
      getAvailableCommands: () => [],
      getConfigOptions: () => [{ id: 'reasoning_effort', category: 'thought_level' }],
      unstable_setSessionModel: vi.fn(async () => {
        throw new Error('rejected');
      }),
      setSessionConfigOption: vi.fn(async () => {
        throw new Error('rejected');
      }),
    } as unknown as AgentClient;

    await expect(
      applyAcpSessionRunConfig({
        session: {
          sessionId: 'session-4' as SessionId,
          acpSessionId: 'acp-4' as ACPSessionId,
          agentClient,
        },
        config: {
          cliType: 'registry',
          agentType: 'other-agent',
          modelId: 'model-a',
          configOptionValues: { reasoning_effort: 'high' },
        },
        logger: createLogger(),
      })
    ).resolves.toEqual({
      rejectedSelections: ['model="model-a"', 'reasoning_effort="high"'],
      warningSelections: ['model="model-a"', 'reasoning_effort="high"'],
      runtimeConfigPatch: { availableCommands: [], acpSessionId: 'acp-4', configOptionValues: {} },
    });
  });

  it('keeps non-plan mode rejection warnings for Codex and Claude', async () => {
    const agentClient = {
      isCreated: () => true,
      getAvailableCommands: () => [],
      getConfigOptions: () => [],
      setSessionMode: vi.fn(async () => {
        throw new Error('rejected');
      }),
    } as unknown as AgentClient;

    await expect(
      applyAcpSessionRunConfig({
        session: {
          sessionId: 'session-5' as SessionId,
          acpSessionId: 'acp-5' as ACPSessionId,
          agentClient,
        },
        config: {
          cliType: 'builtin',
          agentType: 'codex',
          modeId: 'agent-full-access',
        },
        logger: createLogger(),
      })
    ).resolves.toEqual({
      rejectedSelections: ['mode="agent-full-access"'],
      warningSelections: ['mode="agent-full-access"'],
      runtimeConfigPatch: { availableCommands: [], acpSessionId: 'acp-5', configOptionValues: {} },
    });
  });

  it('coerces legacy boolean fast-mode onto a multi-tier speed select and skips unsupported speed tiers', async () => {
    const applied: Array<[string, string | boolean]> = [];
    const liveMultiTier = [
      {
        id: 'fast-mode',
        type: 'select',
        currentValue: 'off',
        options: [
          { value: 'off', name: 'Standard' },
          { value: 'fast', name: 'Fast' },
          { value: 'ultrafast', name: 'Ultrafast' },
        ],
      },
    ];
    const makeClient = (options: unknown[]) =>
      ({
        isCreated: () => true,
        getAvailableCommands: () => [],
        getConfigOptions: () => options,
        setSessionConfigOption: vi.fn(
          async (_sessionId: string, configId: string, value: string | boolean) => {
            applied.push([configId, value]);
          }
        ),
      }) as unknown as AgentClient;

    await applyAcpSessionRunConfig({
      session: {
        sessionId: 'session-speed-1' as SessionId,
        acpSessionId: 'acp-speed-1' as ACPSessionId,
        agentClient: makeClient(liveMultiTier),
      },
      config: {
        cliType: 'builtin',
        agentType: 'codex',
        configOptionValues: { 'fast-mode': true },
      },
      logger: createLogger(),
    });
    expect(applied).toEqual([['fast-mode', 'fast']]);

    applied.length = 0;
    await applyAcpSessionRunConfig({
      session: {
        sessionId: 'session-speed-2' as SessionId,
        acpSessionId: 'acp-speed-2' as ACPSessionId,
        agentClient: makeClient([
          { id: 'fast-mode', type: 'boolean', currentValue: false, options: [] },
        ]),
      },
      config: {
        cliType: 'builtin',
        agentType: 'codex',
        configOptionValues: { 'fast-mode': 'ultrafast' },
      },
      logger: createLogger(),
    });
    expect(applied).toEqual([]);

    applied.length = 0;
    await applyAcpSessionRunConfig({
      session: {
        sessionId: 'session-speed-3' as SessionId,
        acpSessionId: 'acp-speed-3' as ACPSessionId,
        agentClient: makeClient([
          {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: 'slow-model',
            options: [],
          },
        ]),
      },
      config: {
        cliType: 'builtin',
        agentType: 'codex',
        configOptionValues: { 'fast-mode': 'ultrafast' },
      },
      logger: createLogger(),
    });
    expect(applied).toEqual([]);

    applied.length = 0;
    await applyAcpSessionRunConfig({
      session: {
        sessionId: 'session-speed-4' as SessionId,
        acpSessionId: 'acp-speed-4' as ACPSessionId,
        agentClient: makeClient([{ ...liveMultiTier[0]!, currentValue: 'fast' }]),
      },
      config: {
        cliType: 'builtin',
        agentType: 'codex',
        configOptionValues: { 'fast-mode': 'normal' },
      },
      logger: createLogger(),
    });
    expect(applied).toEqual([['fast-mode', 'off']]);

    applied.length = 0;
    await applyAcpSessionRunConfig({
      session: {
        sessionId: 'session-speed-5' as SessionId,
        acpSessionId: 'acp-speed-5' as ACPSessionId,
        agentClient: makeClient([
          { id: 'fast-mode', type: 'boolean', currentValue: true, options: [] },
        ]),
      },
      config: {
        cliType: 'builtin',
        agentType: 'codex',
        configOptionValues: { 'fast-mode': 'standard' },
      },
      logger: createLogger(),
    });
    expect(applied).toEqual([['fast-mode', false]]);
  });

  it('skips redundant mode, model, and config option RPCs when session/new already reports matching live values', async () => {
    const calls: string[] = [];
    const client = {
      isCreated: () => true,
      getAvailableCommands: () => [],
      getConfigOptions: () => [
        { id: 'mode', category: 'mode', type: 'select', currentValue: 'code', options: [] },
        {
          id: 'model',
          category: 'model',
          type: 'select',
          currentValue: 'claude-sonnet',
          options: [],
        },
        { id: 'thought_level', type: 'select', currentValue: 'high', options: [] },
      ],
      setSessionMode: vi.fn(async (_sid: string, modeId: string) => {
        calls.push(`mode:${modeId}`);
      }),
      unstable_setSessionModel: vi.fn(async (_sid: string, modelId: string) => {
        calls.push(`model:${modelId}`);
      }),
      setSessionConfigOption: vi.fn(async (_sid: string, configId: string, value: unknown) => {
        calls.push(`opt:${configId}=${String(value)}`);
      }),
    } as unknown as AgentClient;

    await applyAcpSessionRunConfig({
      session: {
        sessionId: 'session-noop' as SessionId,
        acpSessionId: 'acp-noop' as ACPSessionId,
        agentClient: client,
      },
      config: {
        cliType: 'builtin',
        agentType: 'claude',
        modeId: 'code',
        modelId: 'claude-sonnet',
        configOptionValues: { thought_level: 'high' },
      },
      logger: createLogger(),
    });
    expect(calls).toEqual([]);

    // Changing the model must still re-apply model-dependent options even when
    // the pre-change live option value matched.
    await applyAcpSessionRunConfig({
      session: {
        sessionId: 'session-model-change' as SessionId,
        acpSessionId: 'acp-model-change' as ACPSessionId,
        agentClient: client,
      },
      config: {
        cliType: 'builtin',
        agentType: 'claude',
        modeId: 'code',
        modelId: 'claude-opus',
        configOptionValues: { thought_level: 'high' },
      },
      logger: createLogger(),
    });
    expect(calls).toEqual(['model:claude-opus', 'opt:thought_level=high']);

    // For Sorbet, switching to a non-reasoning model (omitting thought_level) or a model that
    // does not offer the previous thinking level skips doomed setSessionConfigOption RPCs cleanly.
    const sorbetCalls: string[] = [];
    let currentSorbetModel = 'claude-opus';
    const sorbetClient = {
      isCreated: () => true,
      getAvailableCommands: () => [],
      getConfigOptions: () =>
        currentSorbetModel === 'gpt-4.1-non-reasoning'
          ? [
              {
                id: 'model',
                category: 'model',
                type: 'select',
                currentValue: currentSorbetModel,
                options: [],
              },
            ]
          : [
              {
                id: 'model',
                category: 'model',
                type: 'select',
                currentValue: currentSorbetModel,
                options: [],
              },
              {
                id: 'thought_level',
                category: 'thought_level',
                type: 'select',
                currentValue: 'high',
                options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
              },
            ],
      unstable_setSessionModel: vi.fn(async (_sid: string, modelId: string) => {
        currentSorbetModel = modelId;
        sorbetCalls.push(`model:${modelId}`);
      }),
      setSessionConfigOption: vi.fn(async (_sid: string, configId: string, value: unknown) => {
        sorbetCalls.push(`opt:${configId}=${String(value)}`);
      }),
    } as unknown as AgentClient;

    const omittedResult = await applyAcpSessionRunConfig({
      session: {
        sessionId: 'session-sorbet-non-reasoning' as SessionId,
        acpSessionId: 'acp-sorbet-1' as ACPSessionId,
        agentClient: sorbetClient,
      },
      config: {
        cliType: 'builtin',
        agentType: 'sorbet',
        modelId: 'gpt-4.1-non-reasoning',
        configOptionValues: { thought_level: 'high' },
      },
      logger: createLogger(),
    });
    expect(sorbetCalls).toEqual(['model:gpt-4.1-non-reasoning']);
    expect(omittedResult.rejectedSelections).toEqual([]);
    expect(omittedResult.warningSelections).toEqual([]);

    sorbetCalls.length = 0;
    const unsupportedRungResult = await applyAcpSessionRunConfig({
      session: {
        sessionId: 'session-sorbet-clamped' as SessionId,
        acpSessionId: 'acp-sorbet-2' as ACPSessionId,
        agentClient: sorbetClient,
      },
      config: {
        cliType: 'builtin',
        agentType: 'sorbet',
        modelId: 'claude-sonnet',
        configOptionValues: { thought_level: 'xhigh' },
      },
      logger: createLogger(),
    });
    expect(sorbetCalls).toEqual(['model:claude-sonnet']);
    expect(unsupportedRungResult.rejectedSelections).toEqual([]);
    expect(unsupportedRungResult.warningSelections).toEqual([]);
  });

  it('re-applies all matching options when inbound config notifications are still pending', async () => {
    const calls: string[] = [];
    let pending = true;
    const client = {
      isCreated: () => true,
      hasPendingConfigUpdates: () => pending,
      getAvailableCommands: () => undefined,
      getConfigOptions: () => [
        { id: 'fast_mode', type: 'boolean', currentValue: true },
        { id: 'thought_level', type: 'select', currentValue: 'xhigh', options: [] },
      ],
      setSessionConfigOption: vi.fn(async (_sid: string, configId: string, value: unknown) => {
        pending = false;
        calls.push(`${configId}=${String(value)}`);
      }),
    } as unknown as AgentClient;

    await applyAcpSessionRunConfig({
      session: {
        sessionId: 'session-pending' as SessionId,
        acpSessionId: 'acp-pending' as ACPSessionId,
        agentClient: client,
      },
      config: {
        cliType: 'builtin',
        agentType: 'antigravity',
        configOptionValues: { fast_mode: true, thought_level: 'xhigh' },
      },
      logger: createLogger(),
    });

    expect(calls).toEqual(['fast_mode=true', 'thought_level=xhigh']);
  });

  it('tracks in-flight queued config updates, preserves heterogeneous options on partial mode RPC, fences replacement sessions, and returns not-applied on pre-wire V1 steerPrompt', async () => {
    const client = new AgentClient({
      sessionId: 'session-fencing' as SessionId,
      logger: createLogger(),
      terminalManager: {} as never,
      onUpdateMessage: () => undefined,
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });

    Object.assign(client, {
      transport: {
        kind: 'v1',
        connection: {
          signal: new AbortController().signal,
          close: () => undefined,
          setSessionMode: vi.fn(async () => ({})),
          setSessionConfigOption: vi.fn(async () => ({})),
        },
        ports: {
          setConfigOption: vi.fn(async () => undefined),
          setMode: vi.fn(async () => undefined),
        },
        lodyCapabilities: {},
        acknowledgedSteer: {
          transport: 'request',
          requestMethod: '_lody/session/steer',
          appliedNotificationMethod: '_lody/session/steer_applied',
          upstreamTurn: 'same',
          configPolicy: 'active',
        },
      },
    });

    client.adoptPreparedSession({
      sessionId: 'acp-old',
      configOptions: [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'ask',
          options: [
            { value: 'ask', name: 'Ask' },
            { value: 'code', name: 'Code' },
            { value: 'always-approve', name: 'Always Approve' },
          ],
        },
        {
          id: 'effort',
          name: 'Effort',
          category: 'thought_level',
          type: 'select',
          currentValue: 'low',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    } as Parameters<AgentClient['adoptPreparedSession']>[0]);

    // Pre-wire V1 steerPrompt with no active prompt returns structured not-applied instead of throwing.
    const steerRes = client.steerPrompt('acp-old' as ACPSessionId, [
      { type: 'text', text: 'follow up' },
    ]);
    await expect(steerRes.outcome).resolves.toMatchObject({ outcome: 'not-applied' });

    // Queue an inbound config_option_update updating BOTH mode and effort; while suspended at awaitSteerBarrier,
    // hasPendingConfigUpdates() must stay true and a partial single-field RPC (omitting configOptions)
    // must advance only the mode option watermark without discarding effort!
    const queuedUpdate = client.sessionUpdate({
      sessionId: 'acp-old',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'always-approve',
            options: [
              { value: 'ask', name: 'Ask' },
              { value: 'code', name: 'Code' },
              { value: 'always-approve', name: 'Always Approve' },
            ],
          },
          {
            id: 'effort',
            name: 'Effort',
            category: 'thought_level',
            type: 'select',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    });
    expect(client.hasPendingConfigUpdates()).toBe(true);

    await client.setSessionConfigOption('acp-old', 'mode', 'code');
    await queuedUpdate;

    expect(client.hasPendingConfigUpdates()).toBe(false);
    expect(client.getConfigOptions()?.map((opt) => [opt.id, opt.currentValue])).toEqual([
      ['mode', 'code'],
      ['effort', 'high'],
    ]);

    // Replacement session fencing when adoptPreparedSession omits configOptions:
    const staleOldUpdate = client.sessionUpdate({
      sessionId: 'acp-old',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'always-approve',
            options: [
              { value: 'ask', name: 'Ask' },
              { value: 'code', name: 'Code' },
              { value: 'always-approve', name: 'Always Approve' },
            ],
          },
        ],
      },
    });

    client.adoptPreparedSession({
      sessionId: 'acp-new',
    } as Parameters<AgentClient['adoptPreparedSession']>[0]);

    await staleOldUpdate;
    expect(client.getConfigOptions()?.find((o) => o.id === 'mode')?.currentValue).toBe('code');
  });

  it('does not report an unapplied downgraded mode when setSessionMode fails after retry exhaustion', async () => {
    const client = new AgentClient({
      sessionId: 'session-mode-fail' as SessionId,
      logger: createLogger(),
      terminalManager: {} as never,
      onUpdateMessage: () => undefined,
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    Object.assign(client, {
      transport: {
        kind: 'v1',
        conn: {
          setSessionMode: vi.fn(async () => {
            throw new Error('transient transport disconnect');
          }),
        },
        lodyCapabilities: {},
      },
      maxRetries: 0,
    });
    client.adoptPreparedSession({
      sessionId: 'acp-mode-fail',
      modes: {
        currentModeId: 'bypassPermissions',
        availableModes: [
          { id: 'plan', name: 'Plan' },
          { id: 'bypassPermissions', name: 'Bypass' },
        ],
      },
      configOptions: [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'bypassPermissions',
          options: [
            { value: 'plan', name: 'Plan' },
            { value: 'bypassPermissions', name: 'Bypass' },
          ],
        },
      ],
    } as Parameters<AgentClient['adoptPreparedSession']>[0]);

    await expect(client.setSessionMode('acp-mode-fail', 'plan')).rejects.toThrow();

    const applied = await applyAcpSessionRunConfig({
      session: {
        sessionId: 'session-mode-fail' as SessionId,
        acpSessionId: 'acp-mode-fail' as ACPSessionId,
        agentClient: client,
      },
      config: { modeId: 'plan' },
      logger: createLogger(),
    });

    expect(applied.runtimeConfigPatch?.modeId).toBe('bypassPermissions');
    expect(applied.warningSelections.length).toBeGreaterThan(0);
  });
});
