import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { ManagedProfileExecution } from './managed-profile';
import type { StartLocalAcpAgentOptions } from './acp-runner';

import type { SessionId } from '@lody/shared';
import type { Logger } from '@/utils/logger';

const mocks = vi.hoisted(() => ({
  startLocalAcpAgent: vi.fn(),
  shutdownLocalAcpAgent: vi.fn(async () => {}),
  probeBuiltinAuthentication: vi.fn(),
}));

vi.mock('./acp-runner', () => ({
  startLocalAcpAgent: mocks.startLocalAcpAgent,
  shutdownLocalAcpAgent: mocks.shutdownLocalAcpAgent,
}));

vi.mock('./acp-authentication', () => ({
  probeBuiltinAuthentication: mocks.probeBuiltinAuthentication,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, mkdtemp: vi.fn(actual.mkdtemp), rm: vi.fn(actual.rm) };
});

import {
  ACP_MODEL_OPTIONS_SWITCH_TIMEOUT_MS,
  ACP_PROBE_COMMANDS_WAIT_MS,
  CODEX_MODELS_DISCOVERY_TIMEOUT_MS,
  fetchAcpCapabilities,
  verifyCodexApiKeyEndpoint,
} from './acp-capabilities';
import { AcpAuthenticationRequiredError, AgentClient } from './agent-client';

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  setDebug: () => {},
  child: () => createSilentLogger(),
  close: async () => {},
});

function createSuccessfulStartupResult(
  sessionResponse?: Record<string, unknown>,
  authMethods: readonly Record<string, unknown>[] = []
) {
  return {
    agentProcess: {} as never,
    client: {
      supportsSessionTitleGeneration: () => false,
      getRateLimitsCapability: () => undefined,
      supportsAcknowledgedSteer: () => false,
      getGoalCapability: () => undefined,
      getAuthMethods: () => authMethods,
      waitForAvailableCommands: async () => undefined,
    } as never,
    acpSessionId: 'acp-session-1' as never,
    sessionResponse: sessionResponse ?? {
      sessionId: 'acp-session-1',
      modes: {
        availableModes: [{ id: 'default', name: 'Default' }],
      },
      models: {
        availableModels: [{ modelId: 'claude-sonnet', name: 'Claude Sonnet' }],
        currentModelId: 'claude-sonnet',
      },
      configOptions: [
        {
          id: 'mode',
          name: 'Mode',
          type: 'select' as const,
          currentValue: 'default',
          options: [{ value: 'default', name: 'Default' }],
        },
      ],
      availableCommands: [{ name: '/help', description: 'Help' }],
    },
  };
}

function mockStartupWithSessionResponse(sessionResponse: Record<string, unknown>) {
  mocks.startLocalAcpAgent.mockImplementation(async () =>
    createSuccessfulStartupResult(sessionResponse)
  );
}

describe('fetchAcpCapabilities', () => {
  const probeDirectories = new Set<string>();
  afterEach(() => {
    vi.restoreAllMocks();
    for (const directory of probeDirectories) {
      // A regression may pass cwd instead: never delete it from test teardown.
      if (/^lody-(acp-capabilities|test-profile)-/.test(path.basename(directory))) {
        rmSync(directory, { recursive: true, force: true });
      }
    }
    probeDirectories.clear();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.probeBuiltinAuthentication.mockResolvedValue({ status: 'unknown' });
    mocks.startLocalAcpAgent.mockImplementation(async () => createSuccessfulStartupResult());
  });

  it('projects the official registry Antigravity quota reader without enabling custom namesakes', async () => {
    const official = await fetchAcpCapabilities(
      'registry',
      'antigravity-acp',
      createSilentLogger()
    );
    const builtin = await fetchAcpCapabilities('builtin', 'antigravity', createSilentLogger());
    expect(builtin.rateLimits).toEqual({ version: 1, query: true });
    const custom = await fetchAcpCapabilities('custom', 'antigravity-acp', createSilentLogger());
    const other = await fetchAcpCapabilities('registry', 'another-agent', createSilentLogger());
    expect(official.rateLimits).toEqual({ version: 1, query: true });
    expect(custom.rateLimits).toBeUndefined();
    expect(other.rateLimits).toBeUndefined();
  });

  it('discovers authentication methods only for the Sorbet probe', async () => {
    mocks.startLocalAcpAgent.mockImplementation(async (options: StartLocalAcpAgentOptions) =>
      createSuccessfulStartupResult(
        undefined,
        options.discoverAuthenticationMethods
          ? [{ id: 'sorbet:example:oauth', name: 'Example OAuth' }]
          : []
      )
    );
    const sorbet = await fetchAcpCapabilities('builtin', 'sorbet', createSilentLogger());
    const other = await fetchAcpCapabilities('builtin', 'bub', createSilentLogger());
    expect(sorbet.authMethods).toEqual([{ id: 'sorbet:example:oauth', name: 'Example OAuth' }]);
    expect(other.authMethods).toEqual([]);
  });

  it('advertises the Provider session defaults as the probe session current values', async () => {
    const state = { model: 'a/fast', thought_level: 'low', permission_mode: 'ask' };
    const options = () => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select' as const,
        currentValue: state.model,
        options: [
          { value: 'a/fast', name: 'Fast' },
          { value: 'a/deep', name: 'Deep' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select' as const,
        currentValue: state.thought_level,
        options: (state.model === 'a/deep' ? ['low', 'high'] : ['low']).map((value) => ({
          value,
          name: value,
        })),
      },
      {
        id: 'permission_mode',
        name: 'Permissions',
        type: 'select' as const,
        currentValue: state.permission_mode,
        options: ['ask', 'auto', 'full-access'].map((value) => ({ value, name: value })),
      },
    ];
    mocks.startLocalAcpAgent.mockImplementation(async () => {
      const started = createSuccessfulStartupResult({
        sessionId: 'acp-session-1',
        configOptions: options(),
      });
      Object.assign(started.client as object, {
        setSessionConfigOption: async (_session: string, id: string, value: string) => {
          if (id === 'thought_level' && !options()[1]!.options.some((o) => o.value === value))
            throw new Error('unsupported level for this model');
          (state as Record<string, string>)[id] = value;
          return options();
        },
      });
      return started;
    });

    const probed = await fetchAcpCapabilities(
      'builtin',
      'sorbet',
      createSilentLogger(),
      {},
      undefined,
      undefined,
      {
        sessionDefaults: {
          configOptionValues: {
            // Listed before the model on purpose: `high` exists only once the model is `a/deep`.
            thought_level: 'high',
            model: 'a/deep',
            permission_mode: 'full-access',
            sandbox: 'off',
          },
        },
      }
    );

    const current = Object.fromEntries(
      (probed.configOptions ?? []).map((option) => [option.id, option.currentValue])
    );
    expect(current).toEqual({
      model: 'a/deep',
      thought_level: 'high',
      permission_mode: 'full-access',
    });
  });

  it('reports missing builtin credentials before starting the ACP adapter', async () => {
    const authMethods = [
      {
        id: 'claude-ai-login',
        name: 'Claude subscription',
        type: 'terminal' as const,
        args: ['auth', 'login', '--claudeai'],
      },
    ];
    mocks.probeBuiltinAuthentication.mockResolvedValue({
      status: 'unauthenticated',
      authMethods,
    });

    const result = fetchAcpCapabilities('builtin', 'claude', createSilentLogger());

    await expect(result).rejects.toBeInstanceOf(AcpAuthenticationRequiredError);
    await expect(result).rejects.toMatchObject({ authMethods });
    expect(mocks.startLocalAcpAgent).not.toHaveBeenCalled();
  });

  it.each(['registry', 'custom', 'builtin'] as const)(
    'uses a writable isolated workspace for %s probes even when daemon cwd is root',
    async (cliType) => {
      const inheritedCwd = path.parse(process.cwd()).root;
      vi.spyOn(process, 'cwd').mockReturnValue(inheritedCwd);
      let workdir = '';
      mocks.startLocalAcpAgent.mockImplementation(async (options: StartLocalAcpAgentOptions) => {
        workdir = options.workdir;
        probeDirectories.add(workdir);
        expect(path.isAbsolute(workdir)).toBe(true);
        expect(workdir).not.toBe(inheritedCwd);
        await mkdir(path.join(workdir, '.gemini', 'skills'), { recursive: true });
        await writeFile(path.join(workdir, '.gemini', 'skills', 'probe'), 'workspace ready');
        return createSuccessfulStartupResult();
      });
      mocks.shutdownLocalAcpAgent.mockImplementation(async () => {
        expect(await readFile(path.join(workdir, '.gemini', 'skills', 'probe'), 'utf8')).toBe(
          'workspace ready'
        );
      });

      const result = await fetchAcpCapabilities(cliType, 'probe-agent', createSilentLogger());
      expect(result.models.map((model) => model.modelId)).toEqual(['claude-sonnet']);
      expect(result.availableCommands).toEqual([{ name: '/help', description: 'Help' }]);
      expect(existsSync(workdir)).toBe(false);
    }
  );

  it('keeps concurrent probe directories until each shutdown finishes', async () => {
    let notifyStarted = () => {};
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    let releaseShutdown = () => {};
    const shutdownReleased = new Promise<void>((resolve) => {
      releaseShutdown = resolve;
    });
    const directories: string[] = [];
    mocks.startLocalAcpAgent.mockImplementation(async ({ workdir }: StartLocalAcpAgentOptions) => {
      probeDirectories.add(workdir);
      directories.push(workdir);
      await writeFile(path.join(workdir, 'owner'), workdir);
      return createSuccessfulStartupResult();
    });
    mocks.shutdownLocalAcpAgent.mockImplementation(async () => {
      notifyStarted();
      await shutdownReleased;
    });
    const first = fetchAcpCapabilities('registry', 'probe-agent', createSilentLogger());
    await started;
    try {
      mocks.shutdownLocalAcpAgent.mockImplementation(async () => {});
      await fetchAcpCapabilities('registry', 'probe-agent', createSilentLogger());
      const [firstDir = '', secondDir = ''] = directories;
      expect(firstDir).not.toBe(secondDir);
      expect(await readFile(path.join(firstDir, 'owner'), 'utf8')).toBe(firstDir);
      expect(existsSync(secondDir)).toBe(false);
    } finally {
      releaseShutdown();
      await first;
    }
    expect(directories.every((directory) => !existsSync(directory))).toBe(true);
  });

  it.each(['startup', 'cancelled', 'normalization'] as const)(
    'removes the workspace after %s failure and preserves the original error',
    async (failure) => {
      const controller = new AbortController();
      const error = new Error(failure);
      let workdir = '';
      mocks.startLocalAcpAgent.mockImplementation(async (options: StartLocalAcpAgentOptions) => {
        workdir = options.workdir;
        probeDirectories.add(workdir);
        await mkdir(path.join(workdir, '.gemini', 'skills'), { recursive: true });
        if (failure === 'cancelled') {
          controller.abort(error);
          options.signal?.throwIfAborted();
        }
        if (failure === 'startup') throw error;
        const startup = createSuccessfulStartupResult();
        startup.client = {
          ...(startup.client as object),
          supportsSessionFork: () => {
            throw error;
          },
        } as never;
        return startup;
      });
      await expect(
        fetchAcpCapabilities(
          'registry',
          'probe-agent',
          createSilentLogger(),
          undefined,
          undefined,
          undefined,
          { signal: controller.signal }
        )
      ).rejects.toBe(error);
      expect(workdir).not.toBe('');
      expect(existsSync(workdir)).toBe(false);
    }
  );

  it('cleans a directory allocated while cancellation was arriving without starting an agent', async () => {
    const controller = new AbortController();
    const error = new Error('cancelled during allocation');
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let workdir = '';
    vi.mocked(mkdtemp).mockImplementationOnce(async (prefix) => {
      workdir = await actual.mkdtemp(prefix);
      probeDirectories.add(workdir);
      controller.abort(error);
      return workdir;
    });
    let spawned = false;
    mocks.startLocalAcpAgent.mockImplementation(async () => {
      spawned = true;
      return createSuccessfulStartupResult();
    });
    await expect(
      fetchAcpCapabilities(
        'registry',
        'probe-agent',
        createSilentLogger(),
        undefined,
        undefined,
        undefined,
        { signal: controller.signal }
      )
    ).rejects.toBe(error);
    expect(spawned).toBe(false);
    expect(existsSync(workdir)).toBe(false);
  });

  it('does not fall back to inherited cwd when workspace allocation fails', async () => {
    const error = new Error('temporary directory unavailable');
    vi.mocked(mkdtemp).mockRejectedValueOnce(error);
    let spawned = false;
    mocks.startLocalAcpAgent.mockImplementation(async () => {
      spawned = true;
      return createSuccessfulStartupResult();
    });
    await expect(
      fetchAcpCapabilities('registry', 'probe-agent', createSilentLogger())
    ).rejects.toBe(error);
    expect(spawned).toBe(false);
  });

  it.each([false, true])(
    'preserves the probe outcome when removal fails (startup failure: %s)',
    async (failStartup) => {
      const startupError = new Error('provider authentication required');
      const warnings: string[] = [];
      const logger = createSilentLogger();
      logger.warn = (message) => {
        warnings.push(String(message));
        throw new Error('log sink unavailable');
      };
      const directories: string[] = [];
      mocks.startLocalAcpAgent.mockImplementation(
        async ({ workdir }: StartLocalAcpAgentOptions) => {
          probeDirectories.add(workdir);
          directories.push(workdir);
          if (failStartup) throw startupError;
          return createSuccessfulStartupResult();
        }
      );
      vi.mocked(rm).mockRejectedValueOnce(new Error('workspace busy'));
      const result = fetchAcpCapabilities('registry', 'probe-agent', logger);
      if (failStartup) await expect(result).rejects.toBe(startupError);
      else expect((await result).models.map((model) => model.modelId)).toEqual(['claude-sonnet']);
      expect(warnings).toEqual(['[acp-capabilities] Failed to remove temporary probe workspace']);
      expect(existsSync(directories[0] ?? '')).toBe(true);

      mocks.startLocalAcpAgent.mockImplementation(
        async ({ workdir }: StartLocalAcpAgentOptions) => {
          probeDirectories.add(workdir);
          directories.push(workdir);
          return createSuccessfulStartupResult();
        }
      );
      const retry = await fetchAcpCapabilities('registry', 'probe-agent', logger);
      expect(retry.models.map((model) => model.modelId)).toEqual(['claude-sonnet']);
      expect(directories[1]).not.toBe(directories[0]);
      expect(existsSync(directories[1] ?? '')).toBe(false);
    }
  );

  it('preserves the Codex profile home when credential verification fails', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'lody-test-profile-'));
    probeDirectories.add(home);
    await writeFile(path.join(home, 'auth.json'), 'synthetic credentials');
    const managedProfile = {
      kind: 'codex-api-key',
      profile: {
        workspaceId: 'workspace',
        machineId: 'machine',
        configId: 'config',
        profileDir: path.dirname(home),
        home,
        authStore: 'codex-default',
        shareHostAssets: false,
        profile: {
          mode: 'api-key',
          profileId: '00000000-0000-4000-8000-000000000001',
          baseUrl: 'https://example.invalid/v1',
        },
      },
    } as ManagedProfileExecution;
    let workdir = '';
    mocks.startLocalAcpAgent.mockImplementation(async (options: StartLocalAcpAgentOptions) => {
      workdir = options.workdir;
      probeDirectories.add(workdir);
      expect(options.managedProfile).toBe(managedProfile);
      expect(workdir).not.toBe(home);
      return createSuccessfulStartupResult();
    });
    await expect(
      fetchAcpCapabilities(
        'builtin',
        'codex',
        createSilentLogger(),
        undefined,
        undefined,
        undefined,
        { managedProfile, verifyCodexCredential: true }
      )
    ).rejects.toThrow('Codex credential verification requires a candidate key');
    expect(existsSync(workdir)).toBe(false);
    expect(await readFile(path.join(home, 'auth.json'), 'utf8')).toBe('synthetic credentials');
  });

  it('still attempts workspace cleanup if shutdown unexpectedly rejects', async () => {
    let workdir = '';
    const error = new Error('shutdown failed');
    mocks.startLocalAcpAgent.mockImplementation(async (options: StartLocalAcpAgentOptions) => {
      workdir = options.workdir;
      probeDirectories.add(workdir);
      return createSuccessfulStartupResult();
    });
    mocks.shutdownLocalAcpAgent.mockRejectedValueOnce(error);
    await expect(
      fetchAcpCapabilities('registry', 'probe-agent', createSilentLogger())
    ).rejects.toBe(error);
    expect(existsSync(workdir)).toBe(false);
  });

  describe('slash command preview', () => {
    const startRealClient = (response: Record<string, unknown>) => {
      const client = new AgentClient({
        sessionId: 'probe-session' as SessionId,
        logger: createSilentLogger(),
        terminalManager: {} as never,
        onUpdateMessage: () => {},
        onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      });
      Object.assign(client, { transport: { kind: 'v1', lodyCapabilities: {} } });
      client.adoptPreparedSession({
        sessionId: 'acp-session-1',
        ...response,
      } as Parameters<AgentClient['adoptPreparedSession']>[0]);
      let markStarted = () => {};
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      mocks.startLocalAcpAgent.mockImplementation(async () => {
        markStarted();
        return {
          ...createSuccessfulStartupResult({ sessionId: 'acp-session-1', ...response }),
          client,
        };
      });
      return { client, started };
    };
    const advertise = (client: AgentClient, name: string) =>
      client.sessionUpdate({
        sessionId: 'acp-session-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name, description: name }],
        },
      });

    afterEach(() => vi.useRealTimers());

    it('uses commands returned by session/new without waiting', async () => {
      vi.useFakeTimers();
      startRealClient({ availableCommands: [{ name: 'help', description: 'Help' }] });

      const result = await fetchAcpCapabilities('registry', 'response-agent', createSilentLogger());

      expect(result.availableCommands).toEqual([{ name: 'help', description: 'Help' }]);
    });

    it('reads commands a standard agent advertises after session/new', async () => {
      vi.useFakeTimers();
      const { client, started } = startRealClient({});
      let settled = false;
      const probe = fetchAcpCapabilities('builtin', 'antigravity', createSilentLogger()).finally(
        () => {
          settled = true;
        }
      );
      await started;
      await vi.advanceTimersByTimeAsync(ACP_PROBE_COMMANDS_WAIT_MS - 1);
      expect(settled).toBe(false);
      await advertise(client, 'goal');

      expect((await probe).availableCommands).toEqual([{ name: 'goal', description: 'goal' }]);
      expect(mocks.shutdownLocalAcpAgent).toHaveBeenCalledTimes(1);
    });

    it('finishes with no commands when the agent never advertises any', async () => {
      vi.useFakeTimers();
      const { started } = startRealClient({});
      let settled = false;
      const probe = fetchAcpCapabilities('registry', 'quiet-agent', createSilentLogger()).finally(
        () => {
          settled = true;
        }
      );
      await started;
      await vi.advanceTimersByTimeAsync(ACP_PROBE_COMMANDS_WAIT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect((await probe).availableCommands).toBeUndefined();
    });
  });

  it('probes registry agents even when their agent type matches a builtin name', async () => {
    const result = await fetchAcpCapabilities('registry', 'codex', createSilentLogger());

    expect(mocks.startLocalAcpAgent).toHaveBeenCalledTimes(1);
    expect(mocks.startLocalAcpAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        cliType: 'registry',
        agentType: 'codex',
      })
    );
    expect(result.models.map((model) => model.modelId)).toEqual(['claude-sonnet']);
  });

  it('probes builtin agents when runtime overrides are set', async () => {
    await fetchAcpCapabilities('builtin', 'codex', createSilentLogger(), undefined, undefined, {
      codexPath: '/tmp/lody-test-codex',
    });

    expect(mocks.startLocalAcpAgent).toHaveBeenCalledTimes(1);
    expect(mocks.startLocalAcpAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        cliType: 'builtin',
        agentType: 'codex',
        runtimeOverrides: { codexPath: '/tmp/lody-test-codex' },
      })
    );
  });

  it('falls back to the legacy models field for agents without config options', async () => {
    // Agent predating config-option model selection: only the legacy
    // NewSessionResponse.models field, no `model`-category config option.
    mockStartupWithSessionResponse({
      sessionId: 'acp-session-1',
      modes: { availableModes: [{ id: 'default', name: 'Default' }] },
      models: {
        availableModels: [
          { modelId: 'legacy-a', name: 'Legacy A', description: 'first' },
          { modelId: 'legacy-b', name: 'Legacy B' },
        ],
        currentModelId: 'legacy-a',
      },
    });

    const result = await fetchAcpCapabilities('custom', 'legacy-agent', createSilentLogger());

    expect(result.models).toEqual([
      { modelId: 'legacy-a', name: 'Legacy A', description: 'first' },
      { modelId: 'legacy-b', name: 'Legacy B', description: undefined },
    ]);
  });

  it('prefers config-option models over the legacy models field when both exist', async () => {
    mockStartupWithSessionResponse({
      sessionId: 'acp-session-1',
      models: {
        availableModels: [{ modelId: 'legacy-only', name: 'Legacy Only' }],
      },
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'cfg',
          options: [{ value: 'cfg', name: 'Config Model' }],
        },
      ],
    });

    const result = await fetchAcpCapabilities('registry', 'hybrid-agent', createSilentLogger());

    expect(result.models).toEqual([
      { modelId: 'cfg', name: 'Config Model', description: undefined },
    ]);
  });

  // BC-2026-06-24-ACP-CONFIG-OPTION-AGENT-FILTERED: the current version drops
  // the `agent`-id config option returned by acp-extension-claude.
  it('filters out the `agent` config option while keeping the rest', async () => {
    mockStartupWithSessionResponse({
      sessionId: 'acp-session-1',
      configOptions: [
        {
          id: 'mode',
          name: 'Mode',
          type: 'select',
          currentValue: 'default',
          options: [{ value: 'default', name: 'Default' }],
        },
        {
          id: 'agent',
          name: 'Agent',
          type: 'select',
          currentValue: 'main',
          options: [{ value: 'main', name: 'Main' }],
        },
      ],
    });

    const result = await fetchAcpCapabilities('registry', 'filter-agent', createSilentLogger());

    expect(result.configOptions?.map((opt) => opt.id)).toEqual(['mode']);
  });
});

describe('fetchAcpCapabilities model option read', () => {
  const effort = (values: string[]) => ({
    id: 'thought_level',
    name: 'Thinking',
    category: 'thought_level',
    type: 'select' as const,
    currentValue: values[0] ?? '',
    options: values.map((value) => ({ value, name: value })),
  });
  const model = (currentValue: string) => ({
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select' as const,
    currentValue,
    options: [
      { value: 'mimo', name: 'MiMo' },
      { value: 'deepseek-flash', name: 'DeepSeek Flash' },
      { value: 'broken', name: 'Broken' },
      { value: 'qwen', name: 'Qwen' },
    ],
  });
  const answers: Record<string, unknown> = {
    'deepseek-flash': [model('deepseek-flash'), effort(['auto', 'low', 'max'])],
    qwen: [model('qwen'), effort(['high'])],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.probeBuiltinAuthentication.mockResolvedValue({ status: 'unknown' });
  });
  afterEach(() => vi.useRealTimers());

  const startWith = (setSessionConfigOption: (modelId: string) => Promise<unknown>) => {
    const startup = createSuccessfulStartupResult({
      sessionId: 'acp-session-1',
      configOptions: [model('mimo'), effort(['auto', 'none'])],
    });
    Object.assign(startup.client as object, {
      setSessionConfigOption: (_session: unknown, _configId: string, value: string) =>
        setSessionConfigOption(value),
    });
    mocks.startLocalAcpAgent.mockResolvedValue(startup);
  };

  it('switches to every model, reports each one, and skips a model that fails', async () => {
    startWith(async (modelId) => {
      if (modelId === 'broken') throw new Error('rejected');
      return answers[modelId];
    });
    const progress: string[] = [];

    const result = await fetchAcpCapabilities(
      'builtin',
      'dimcode',
      createSilentLogger(),
      undefined,
      undefined,
      undefined,
      {
        readModelOptions: {
          onProgress: ({ modelName, index, total }) =>
            progress.push(`${index}/${total} ${modelName}`),
        },
      }
    );

    expect(progress).toEqual(['1/4 MiMo', '2/4 DeepSeek Flash', '3/4 Broken', '4/4 Qwen']);
    expect(Object.keys(result.modelConfigOptions ?? {})).toEqual([
      'mimo',
      'deepseek-flash',
      'qwen',
    ]);
    expect(result.modelConfigOptions?.qwen).toEqual([model('qwen'), effort(['high'])]);
  });

  it('stops at a switch the agent never answers and keeps what it read', async () => {
    vi.useFakeTimers();
    startWith((modelId) =>
      modelId === 'broken' ? new Promise(() => {}) : Promise.resolve(answers[modelId])
    );
    const progress: string[] = [];
    const pending = fetchAcpCapabilities(
      'builtin',
      'dimcode',
      createSilentLogger(),
      undefined,
      undefined,
      undefined,
      { readModelOptions: { onProgress: ({ modelId }) => progress.push(modelId) } }
    );
    await vi.waitFor(() => expect(progress).toContain('broken'));
    await vi.advanceTimersByTimeAsync(ACP_MODEL_OPTIONS_SWITCH_TIMEOUT_MS);

    const result = await pending;
    expect(progress).toEqual(['mimo', 'deepseek-flash', 'broken']);
    expect(Object.keys(result.modelConfigOptions ?? {})).toEqual(['mimo', 'deepseek-flash']);
  });

  it('switches nothing unless the refresh asked to read models', async () => {
    const switched: string[] = [];
    startWith(async (modelId) => {
      switched.push(modelId);
      return answers[modelId];
    });

    const result = await fetchAcpCapabilities('builtin', 'dimcode', createSilentLogger());

    expect(switched).toEqual([]);
    expect(result.modelConfigOptions).toBeUndefined();
  });

  it('consumes inline _meta.lody.modelConfigOptions in O(1) without sequential model switches', async () => {
    const switched: string[] = [];
    const startup = createSuccessfulStartupResult({
      sessionId: 'acp-session-1',
      configOptions: [model('mimo'), effort(['low', 'high'])],
      _meta: {
        lody: {
          modelConfigOptions: {
            mimo: [model('mimo'), effort(['low', 'high'])],
            qwen: [model('qwen'), effort(['high'])],
          },
        },
      },
    });
    Object.assign(startup.client, {
      setSessionConfigOption: async (_session: unknown, _configId: string, value: string) => {
        switched.push(value);
        return answers[value];
      },
    });
    mocks.startLocalAcpAgent.mockResolvedValue(startup);

    const result = await fetchAcpCapabilities(
      'builtin',
      'sorbet',
      createSilentLogger(),
      undefined,
      undefined,
      undefined,
      { readModelOptions: {} }
    );

    expect(switched).toEqual([]);
    expect(result.modelConfigOptions).toEqual({
      mimo: [model('mimo'), effort(['low', 'high'])],
      qwen: [model('qwen'), effort(['high'])],
    });
  });
});

describe('verifyCodexApiKeyEndpoint', () => {
  const sseCompleted = (id = 'resp_1') =>
    [
      `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id, object: 'response', status: 'in_progress', output: [] } })}`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'OK' })}`,
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id, object: 'response', status: 'completed', output: [] } })}`,
    ].join('\n\n') + '\n\n';

  it('verifies a strict Codex relay requiring streaming SSE, list input, instructions, Codex headers, and model fallback', async () => {
    const requestedModels: string[] = [];
    await verifyCodexApiKeyEndpoint({
      baseUrl: 'https://relay.example.invalid/v1',
      apiKey: 'sk-synthetic-relay',
      advertisedModels: ['gpt-6.3-astra', 'gpt-5.6-sol', 'gpt-5.5'],
      logger: createSilentLogger(),
      brokerFetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer sk-synthetic-relay');
        expect(headers.get('user-agent')).toMatch(/^codex_cli_rs\//);
        expect(headers.get('originator')).toBe('codex_cli_rs');
        if (String(url).endsWith('/models')) {
          return new Response('not found', { status: 404 });
        }
        const body = JSON.parse(await new Response(init?.body as BodyInit).text()) as Record<
          string,
          unknown
        >;
        expect(body.stream).toBe(true);
        expect(body.store).toBe(false);
        expect(body.tools).toEqual([]);
        expect(typeof body.instructions).toBe('string');
        expect(Array.isArray(body.input)).toBe(true);
        expect(body.max_output_tokens).toBeUndefined();
        requestedModels.push(String(body.model));
        if (body.model !== 'gpt-5.5') {
          return new Response(JSON.stringify({ error: { message: 'unsupported model' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(sseCompleted(), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });
    expect(requestedModels).toEqual(['gpt-6.3-astra', 'gpt-5.5']);
  });

  it('discovers models via GET /models and picks an endpoint-supported model before calling /responses', async () => {
    const requestedModels: string[] = [];
    await verifyCodexApiKeyEndpoint({
      baseUrl: 'https://gateway.example.invalid/v1',
      apiKey: 'sk-synthetic-gateway',
      advertisedModels: ['gpt-6.3-astra[high]', 'gpt-5.5'],
      logger: createSilentLogger(),
      brokerFetch: async (url, init) => {
        if (String(url).endsWith('/models')) {
          return new Response(
            JSON.stringify({
              object: 'list',
              data: [{ id: 'text-embedding-3-small' }, { id: 'whisper-1' }, { id: 'gpt-5.4' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        const body = JSON.parse(await new Response(init?.body as BodyInit).text()) as {
          model: string;
        };
        requestedModels.push(body.model);
        return new Response(
          JSON.stringify({ id: 'resp_json', object: 'response', status: 'completed', output: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    });
    expect(requestedModels).toEqual(['gpt-5.4']);
  });

  it('accepts SSE responses even when the relay omits text/event-stream content-type', async () => {
    await verifyCodexApiKeyEndpoint({
      baseUrl: 'https://relay.example.invalid/v1',
      apiKey: 'sk-synthetic',
      advertisedModels: ['gpt-5.4'],
      logger: createSilentLogger(),
      brokerFetch: async (url) => {
        if (String(url).endsWith('/models')) return new Response('', { status: 404 });
        return new Response(sseCompleted(), {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      },
    });
  });

  it('stops immediately on HTTP 401 without retrying additional models', async () => {
    let responsesCalls = 0;
    await expect(
      verifyCodexApiKeyEndpoint({
        baseUrl: 'https://relay.example.invalid/v1',
        apiKey: 'sk-bad',
        advertisedModels: ['gpt-6.3-astra', 'gpt-5.5'],
        logger: createSilentLogger(),
        brokerFetch: async (url) => {
          if (String(url).endsWith('/models')) return new Response('', { status: 401 });
          responsesCalls++;
          return new Response('{"error":"bad key"}', { status: 401 });
        },
      })
    ).rejects.toThrow('Codex endpoint could not verify this API Key (HTTP 401)');
    expect(responsesCalls).toBe(1);
  });

  it('reports redirect rejections clearly without retrying or leaking locations', async () => {
    let responsesCalls = 0;
    await expect(
      verifyCodexApiKeyEndpoint({
        baseUrl: 'https://relay.example.invalid/v1',
        apiKey: 'sk-secret',
        advertisedModels: ['gpt-6.3-astra', 'gpt-5.5'],
        logger: createSilentLogger(),
        brokerFetch: async (url) => {
          if (String(url).endsWith('/models')) return new Response('', { status: 404 });
          responsesCalls++;
          throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
        },
      })
    ).rejects.toThrow(
      'Codex endpoint could not verify this API Key (endpoint redirected the request; use the final Base URL)'
    );
    expect(responsesCalls).toBe(1);
  });

  it('rejects SSE error events and non-Responses HTML bodies', async () => {
    await expect(
      verifyCodexApiKeyEndpoint({
        baseUrl: 'https://relay.example.invalid/v1',
        apiKey: 'sk-secret',
        advertisedModels: ['gpt-5.4'],
        logger: createSilentLogger(),
        brokerFetch: async (url) => {
          if (String(url).endsWith('/models')) return new Response('', { status: 404 });
          return new Response('<html>login</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        },
      })
    ).rejects.toThrow('Codex endpoint did not return a Responses result');

    await expect(
      verifyCodexApiKeyEndpoint({
        baseUrl: 'https://relay.example.invalid/v1',
        apiKey: 'sk-secret',
        advertisedModels: ['gpt-5.4'],
        logger: createSilentLogger(),
        brokerFetch: async (url) => {
          if (String(url).endsWith('/models')) return new Response('', { status: 404 });
          return new Response(
            `event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed' } })}\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } }
          );
        },
      })
    ).rejects.toThrow('Codex endpoint could not verify this API Key');
  });

  it('never writes untrusted upstream model IDs into debug logs on failure', async () => {
    const logged: string[] = [];
    const logger: Logger = {
      ...createSilentLogger(),
      debug: (...args) => logged.push(args.map(String).join(' ')),
      warn: (...args) => logged.push(args.map(String).join(' ')),
      info: (...args) => logged.push(args.map(String).join(' ')),
      error: (...args) => logged.push(args.map(String).join(' ')),
    };
    const echoedKey = 'sk-synthetic-echoed-secret';
    await expect(
      verifyCodexApiKeyEndpoint({
        baseUrl: 'https://relay.example.invalid/v1',
        apiKey: echoedKey,
        advertisedModels: ['gpt-5.4'],
        logger,
        brokerFetch: async (url) => {
          if (String(url).endsWith('/models')) {
            return new Response(JSON.stringify({ data: [{ id: `gpt-5.4-${echoedKey}` }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response('{"error":"unauthorized"}', { status: 401 });
        },
      })
    ).rejects.toThrow('Codex endpoint could not verify this API Key (HTTP 401)');
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toContain(echoedKey);
  });

  it('rejects failed JSON responses, failed response.done events, and SSE streams that close before completion', async () => {
    // 1. JSON with status: failed + error object + output: []
    await expect(
      verifyCodexApiKeyEndpoint({
        baseUrl: 'https://relay.example.invalid/v1',
        apiKey: 'sk-secret',
        advertisedModels: ['gpt-5.4'],
        logger: createSilentLogger(),
        brokerFetch: async (url) => {
          if (String(url).endsWith('/models')) return new Response('', { status: 404 });
          return new Response(
            JSON.stringify({
              id: 'resp_fail',
              object: 'response',
              status: 'failed',
              error: { code: 'invalid_key', message: 'rejected' },
              output: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        },
      })
    ).rejects.toThrow('Codex endpoint could not verify this API Key');

    // 2. SSE response.done whose nested response is failed
    await expect(
      verifyCodexApiKeyEndpoint({
        baseUrl: 'https://relay.example.invalid/v1',
        apiKey: 'sk-secret',
        advertisedModels: ['gpt-5.4'],
        logger: createSilentLogger(),
        brokerFetch: async (url) => {
          if (String(url).endsWith('/models')) return new Response('', { status: 404 });
          return new Response(
            `event: response.done\ndata: ${JSON.stringify({ type: 'response.done', response: { id: 'resp_done_fail', object: 'response', status: 'failed', output: [] } })}\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } }
          );
        },
      })
    ).rejects.toThrow('Codex endpoint could not verify this API Key');

    // 3. SSE that creates an empty message and closes before response.completed
    await expect(
      verifyCodexApiKeyEndpoint({
        baseUrl: 'https://relay.example.invalid/v1',
        apiKey: 'sk-secret',
        advertisedModels: ['gpt-5.4'],
        logger: createSilentLogger(),
        brokerFetch: async (url) => {
          if (String(url).endsWith('/models')) return new Response('', { status: 404 });
          const truncated =
            [
              `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_trunc', object: 'response', status: 'in_progress', output: [] } })}`,
              `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } })}`,
            ].join('\n\n') + '\n\n';
          return new Response(truncated, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      })
    ).rejects.toThrow('Codex endpoint did not return a Responses result');
  });

  it('accepts minimal response.completed paired with output_item.done and JSON responses with error: null', async () => {
    // 1. Minimal response.completed with only response.id after output_item.done (Codex-compatible)
    await verifyCodexApiKeyEndpoint({
      baseUrl: 'https://relay.example.invalid/v1',
      apiKey: 'sk-secret',
      advertisedModels: ['gpt-5.4'],
      logger: createSilentLogger(),
      brokerFetch: async (url) => {
        if (String(url).endsWith('/models')) return new Response('', { status: 404 });
        const minimalSse =
          [
            `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK' }] } })}`,
            `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_min' } })}`,
          ].join('\n\n') + '\n\n';
        return new Response(minimalSse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });

    // 2. Standard JSON response with explicit error: null
    await verifyCodexApiKeyEndpoint({
      baseUrl: 'https://relay.example.invalid/v1',
      apiKey: 'sk-secret',
      advertisedModels: ['gpt-5.4'],
      logger: createSilentLogger(),
      brokerFetch: async (url) => {
        if (String(url).endsWith('/models')) return new Response('', { status: 404 });
        return new Response(
          JSON.stringify({
            id: 'resp_ok',
            object: 'response',
            status: 'completed',
            error: null,
            output: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    });
  });

  it('bounds stalled GET /models discovery with an independent timeout and proceeds to /responses', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const modelsEntered = Promise.withResolvers<AbortSignal>();
    let responsesCalled = false;
    try {
      const pending = verifyCodexApiKeyEndpoint({
        baseUrl: 'https://relay.example.invalid/v1',
        apiKey: 'sk-secret',
        advertisedModels: ['gpt-5.4'],
        logger: createSilentLogger(),
        brokerFetch: async (url, init) => {
          if (String(url).endsWith('/models')) {
            const signal = init?.signal as AbortSignal;
            modelsEntered.resolve(signal);
            return await new Promise<Response>((_resolve, reject) =>
              signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
            );
          }
          responsesCalled = true;
          return new Response(sseCompleted(), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      });
      const modelsSignal = await modelsEntered.promise;
      expect(modelsSignal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(CODEX_MODELS_DISCOVERY_TIMEOUT_MS);
      await pending;
      expect(modelsSignal.aborted).toBe(true);
      expect(responsesCalled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
