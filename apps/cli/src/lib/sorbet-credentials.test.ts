import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfigId, MachineId } from '@lody/shared';
import {
  SorbetCredentialsResultSchema,
  SorbetHostSettingsSchema,
  SorbetProvidersResultSchema,
} from '@lody/shared/local-machine-rpc';
import { createSorbetCredentialsHandler } from './sorbet-credentials';

const openSorbetControl = vi.hoisted(() => vi.fn());
vi.mock('@sorbetai/control', () => ({ openSorbetControl }));

const updateLocalSorbetProvider = vi.hoisted(() => vi.fn());
vi.mock('@/agent/sorbet-provider-connection', () => ({ updateLocalSorbetProvider }));
const id = 'provider' as AgentConfigId;
const machine = 'machine' as MachineId;

function control(overrides: Record<string, unknown> = {}) {
  return {
    authentication: { methods: vi.fn(async () => []) },
    credentials: {
      list: vi.fn(async () => []),
      logout: vi.fn(async () => {}),
    },
    providers: {
      listCustom: vi.fn(async () => []),
      createCustom: vi.fn(async (provider) => ({ ...provider, id: 'custom' })),
      updateCustom: vi.fn(async (providerId, provider) => ({ ...provider, id: providerId })),
      deleteCustom: vi.fn(async () => {}),
      refresh: vi.fn(async () => ({ refreshed: [], errors: new Map() })),
      availableModels: vi.fn(async () => []),
      listConfigurable: vi.fn(async () => []),
      setEndpoint: vi.fn(async () => {}),
      resetEndpoint: vi.fn(async () => {}),
      probeLocal: vi.fn(async () => []),
    },
    hostSettings: {
      get: vi.fn(async () => ({})),
      update: vi.fn(async (patch) => patch),
    },
    plugins: {
      scan: vi.fn(async () => ({
        dataDirectory: '/tmp/sorbet',
        config: {},
        sources: [],
        entries: [],
        diagnostics: [],
      })),
      getConfig: vi.fn(async () => ({})),
      updateConfig: vi.fn(async (patch) => patch),
      configureEntry: vi.fn(async () => ({})),
    },
    close: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('daemon Sorbet credentials', () => {
  beforeEach(() => openSorbetControl.mockReset());

  it('discovers actual authentication methods before any config or credentials exist', async () => {
    const document = { getAgentConfigForMachineLaunch: vi.fn(async () => null) };
    const owner = control({
      authentication: {
        methods: async () => [
          {
            providerId: 'new-provider',
            providerName: 'New Provider',
            type: 'oauth',
            name: 'Subscription',
          },
          {
            providerId: 'custom-endpoint',
            providerName: 'Gateway',
            type: 'api_key',
            name: 'API key',
          },
        ],
      },
      providers: { listCustom: async () => [{ id: 'custom-endpoint' }] },
    });
    openSorbetControl.mockResolvedValue(owner);
    const result = await createSorbetCredentialsHandler(document, machine).catalog();
    expect(result.credentials).toEqual([]);
    expect(result.authenticationMethods).toEqual([
      {
        id: 'sorbet:new-provider:oauth',
        providerId: 'new-provider',
        providerName: 'New Provider',
        type: 'oauth',
        name: 'Subscription',
        isCustom: false,
      },
      {
        id: 'sorbet:custom-endpoint:api_key',
        providerId: 'custom-endpoint',
        providerName: 'Gateway',
        type: 'api_key',
        name: 'API key',
        isCustom: true,
      },
    ]);
    expect(document.getAgentConfigForMachineLaunch).not.toHaveBeenCalled();
  });

  it('lists credentials and catalog together in a single Sorbet control session', async () => {
    const config = { id, machineId: machine, cliType: 'builtin', agentType: 'sorbet' };
    const document = { getAgentConfigForMachineLaunch: vi.fn(async () => config as never) };
    const owner = control({
      credentials: {
        list: vi.fn(async () => [{ providerId: 'anthropic', type: 'oauth' }]),
        logout: vi.fn(async () => {}),
      },
      authentication: {
        methods: vi.fn(async () => [
          {
            providerId: 'anthropic',
            providerName: 'Anthropic',
            type: 'oauth',
            name: 'Claude subscription',
          },
          {
            providerId: 'gateway',
            providerName: 'Acme Gateway',
            type: 'api_key',
            name: 'Gateway key',
          },
        ]),
      },
      providers: { listCustom: vi.fn(async () => [{ id: 'gateway' }]) },
    });
    openSorbetControl.mockResolvedValueOnce(owner);

    const result = await createSorbetCredentialsHandler(document, machine).listWithCatalog(id);

    expect(document.getAgentConfigForMachineLaunch).toHaveBeenCalledWith(id, machine);
    expect(openSorbetControl).toHaveBeenCalledOnce();
    expect(owner.close).toHaveBeenCalledOnce();
    expect(result).toEqual({
      credentials: [{ providerId: 'anthropic', type: 'oauth' }],
      authenticationMethods: [
        {
          id: 'sorbet:anthropic:oauth',
          providerId: 'anthropic',
          providerName: 'Anthropic',
          type: 'oauth',
          name: 'Claude subscription',
          isCustom: false,
        },
        {
          id: 'sorbet:gateway:api_key',
          providerId: 'gateway',
          providerName: 'Acme Gateway',
          type: 'api_key',
          name: 'Gateway key',
          isCustom: true,
        },
      ],
    });
  });

  it('uses only the selected local builtin identity and calls Sorbet control directly', async () => {
    const config = {
      id,
      machineId: machine,
      cliType: 'builtin',
      agentType: 'sorbet',
      env: { SECRET: 'private' },
      customAcp: { command: 'untrusted' },
      runtimeOverrides: { command: 'untrusted' },
    };
    const document = { getAgentConfigForMachineLaunch: vi.fn(async () => config as never) };
    const first = control({
      credentials: {
        list: vi.fn(async () => [{ providerId: 'x', type: 'oauth' }]),
        logout: vi.fn(async () => {}),
      },
    });
    const second = control();
    openSorbetControl.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const handler = createSorbetCredentialsHandler(document, machine);

    expect(await handler.list(id)).toEqual([{ providerId: 'x', type: 'oauth' }]);
    await handler.logout(id, 'x');

    expect(document.getAgentConfigForMachineLaunch).toHaveBeenCalledWith(id, machine);
    expect(openSorbetControl).toHaveBeenCalledTimes(2);
    expect(openSorbetControl).toHaveBeenNthCalledWith(1, { signal: undefined });
    expect(first.credentials.list).toHaveBeenCalledWith({ signal: undefined });
    expect(second.credentials.logout).toHaveBeenCalledWith('x', { signal: undefined });
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
  });

  it('lists the persisted custom Providers through Control and strips internal Sorbet metadata', async () => {
    const config = { id, machineId: machine, cliType: 'builtin', agentType: 'sorbet' };
    const document = { getAgentConfigForMachineLaunch: async () => config as never };
    const provider = {
      name: 'Example',
      protocol: 'openai-completions' as const,
      baseUrl: 'https://example.com/v1',
      models: [{ id: 'm-1', name: 'Model 1', reasoning: true, contextWindow: 200_000 }],
      catalogRefs: ['example'],
      modelsSource: 'configured' as const,
    };
    const list = control({
      providers: {
        listCustom: vi.fn(async () => [{ ...provider, id: 'custom' }]),
        createCustom: vi.fn(),
        deleteCustom: vi.fn(),
        refresh: vi.fn(),
        availableModels: vi.fn(),
      },
    });
    openSorbetControl.mockResolvedValueOnce(list);
    const handler = createSorbetCredentialsHandler(document, machine);

    const providers = await handler.listProviders(id);
    expect(SorbetProvidersResultSchema.parse({ type: 'sorbet/providers-list', providers })).toEqual(
      {
        type: 'sorbet/providers-list',
        providers: [
          {
            id: 'custom',
            name: 'Example',
            protocol: 'openai-completions',
            baseUrl: 'https://example.com/v1',
            models: [{ id: 'm-1', name: 'Model 1' }],
          },
        ],
      }
    );
    expect(list.providers.listCustom).toHaveBeenCalledWith({ signal: undefined });
  });

  it('strips unexpected metadata from credentials, auth catalog, models, and host settings', async () => {
    const config = { id, machineId: machine, cliType: 'builtin', agentType: 'sorbet' };
    const document = { getAgentConfigForMachineLaunch: async () => config as never };
    const instance = control({
      credentials: {
        list: vi.fn(async () => [{ providerId: 'anthropic', type: 'oauth', extra: 'ignore' }]),
        logout: vi.fn(async () => {}),
      },
      authentication: {
        methods: vi.fn(async () => [
          {
            providerId: 'anthropic',
            providerName: 'Anthropic',
            type: 'oauth',
            name: 'Claude subscription',
            extraField: true,
          },
        ]),
      },
      providers: {
        listCustom: vi.fn(async () => []),
        availableModels: vi.fn(async () => [
          {
            selector: 'anthropic/claude',
            providerId: 'anthropic',
            modelId: 'claude',
            displayName: 'Claude',
            contextWindow: 200_000,
          },
        ]),
      },
      hostSettings: {
        get: vi.fn(async () => ({
          sandboxMode: 'workspace-write',
          futureSetting: { enabled: true },
        })),
      },
    });
    openSorbetControl.mockResolvedValue(instance);
    const handler = createSorbetCredentialsHandler(document, machine);

    expect(
      SorbetCredentialsResultSchema.parse({
        type: 'sorbet/credentials-list',
        ...(await handler.listWithCatalog(id)),
      })
    ).toEqual({
      type: 'sorbet/credentials-list',
      credentials: [{ providerId: 'anthropic', type: 'oauth' }],
      authenticationMethods: [
        {
          id: 'sorbet:anthropic:oauth',
          providerId: 'anthropic',
          providerName: 'Anthropic',
          type: 'oauth',
          name: 'Claude subscription',
          isCustom: false,
        },
      ],
    });
    expect(
      SorbetProvidersResultSchema.parse({
        type: 'sorbet/models-list',
        models: await handler.listModels(id),
      })
    ).toEqual({
      type: 'sorbet/models-list',
      models: [
        {
          selector: 'anthropic/claude',
          providerId: 'anthropic',
          modelId: 'claude',
          displayName: 'Claude',
        },
      ],
    });
    expect(SorbetHostSettingsSchema.parse(await handler.getHostSettings(false))).toEqual({
      sandboxMode: 'workspace-write',
    });
  });

  it('edits an endpoint over its stored definition, keeping what Sorbet discovered', async () => {
    const config = { id, machineId: machine, cliType: 'builtin', agentType: 'sorbet' };
    const document = { getAgentConfigForMachineLaunch: async () => config as never };
    const stored = {
      id: 'custom',
      name: 'Gateway',
      protocol: 'openai-completions' as const,
      baseUrl: 'https://old.example/v1',
      models: [{ id: 'm-1', name: 'Meridian', reasoning: true, contextWindow: 200_000 }],
      catalogRefs: ['meridian'],
    };
    const instance = control();
    instance.providers.listCustom = vi.fn(async () => [stored]);
    openSorbetControl.mockResolvedValueOnce(instance);
    const handler = createSorbetCredentialsHandler(document, machine);

    updateLocalSorbetProvider.mockImplementation(
      async ({ providerId, name, protocol, baseUrl, models }) => ({
        id: providerId,
        name,
        protocol,
        baseUrl,
        models: models.map(({ id, name }: { id: string; name?: string }) => ({ id, name })),
      })
    );
    const updated = await handler.updateProvider(id, 'custom', {
      name: 'Team gateway',
      protocol: 'openai-responses',
      baseUrl: 'https://new.example/v1',
    });

    expect(updateLocalSorbetProvider).toHaveBeenCalledWith(
      {
        providerId: 'custom',
        name: 'Team gateway',
        protocol: 'openai-responses',
        baseUrl: 'https://new.example/v1',
        models: stored.models,
        catalogRefs: ['meridian'],
      },
      undefined
    );
    expect(
      SorbetProvidersResultSchema.parse({ type: 'sorbet/providers-update', provider: updated })
    ).toEqual({
      type: 'sorbet/providers-update',
      provider: {
        id: 'custom',
        name: 'Team gateway',
        protocol: 'openai-responses',
        baseUrl: 'https://new.example/v1',
        models: [{ id: 'm-1', name: 'Meridian' }],
      },
    });
    expect(instance.close).toHaveBeenCalledOnce();
  });

  it('refuses to edit an endpoint the machine does not store', async () => {
    const config = { id, machineId: machine, cliType: 'builtin', agentType: 'sorbet' };
    const document = { getAgentConfigForMachineLaunch: async () => config as never };
    const instance = control();
    openSorbetControl.mockResolvedValueOnce(instance);
    await expect(
      createSorbetCredentialsHandler(document, machine).updateProvider(id, 'missing', {
        name: 'x',
        protocol: 'openai-completions',
        baseUrl: 'https://example.test',
      })
    ).rejects.toThrow('not found');
    expect(instance.providers.updateCustom).not.toHaveBeenCalled();
    expect(instance.close).toHaveBeenCalledOnce();
  });

  it('reports selected endpoint discovery failure instead of allowing readiness retry as success', async () => {
    const config = { id, machineId: machine, cliType: 'builtin', agentType: 'sorbet' };
    const document = { getAgentConfigForMachineLaunch: async () => config as never };
    openSorbetControl.mockResolvedValue(
      control({
        providers: {
          refresh: async () => ({
            refreshed: [],
            errors: new Map([['custom-endpoint', new Error('private upstream details')]]),
          }),
        },
      })
    );
    await expect(
      createSorbetCredentialsHandler(document, machine).refreshProviders(id, 'custom-endpoint')
    ).rejects.toThrow('Custom provider model discovery failed');
  });

  it('refreshes Providers and reads the control model catalog', async () => {
    const config = { id, machineId: machine, cliType: 'builtin', agentType: 'sorbet' };
    const document = { getAgentConfigForMachineLaunch: async () => config as never };
    const refresh = control();
    const models = control({
      providers: {
        listCustom: vi.fn(),
        createCustom: vi.fn(),
        deleteCustom: vi.fn(),
        refresh: vi.fn(),
        availableModels: vi.fn(async () => [
          {
            selector: 'example/model',
            providerId: 'example',
            modelId: 'model',
            displayName: 'Model',
          },
        ]),
      },
    });
    openSorbetControl.mockResolvedValueOnce(refresh).mockResolvedValueOnce(models);
    const handler = createSorbetCredentialsHandler(document, machine);

    await handler.refreshProviders(id, 'example');
    expect(await handler.listModels(id)).toEqual([
      {
        selector: 'example/model',
        providerId: 'example',
        modelId: 'model',
        displayName: 'Model',
      },
    ]);
    expect(refresh.providers.refresh).toHaveBeenCalledWith({
      providers: ['example'],
      signal: undefined,
    });
    expect(models.providers.availableModels).toHaveBeenCalledWith({
      providerId: undefined,
      signal: undefined,
    });
  });

  it('reports disabled feedback to opted-in clients on an unconfigured Host', async () => {
    openSorbetControl.mockResolvedValue(control());
    const handler = createSorbetCredentialsHandler(
      { getAgentConfigForMachineLaunch: vi.fn() },
      machine
    );
    expect(await handler.getHostSettings(true)).toEqual({
      harnessFeedback: { enabled: false },
    });
    expect(await handler.getHostSettings(false)).toEqual({});
  });

  it('reads and patches Host settings through Sorbet control', async () => {
    const document = { getAgentConfigForMachineLaunch: vi.fn(async () => null) };
    const settings = {
      sandboxMode: 'workspace-write' as const,
      harnessFeedback: { enabled: true },
    };
    const instance = control({
      hostSettings: {
        get: async () => settings,
        update: async (patch: Partial<typeof settings>) => ({ ...settings, ...patch }),
      },
    });
    openSorbetControl.mockResolvedValue(instance);
    const handler = createSorbetCredentialsHandler(document, machine);

    expect(await handler.getHostSettings(false)).toEqual({ sandboxMode: 'workspace-write' });
    expect(await handler.updateHostSettings({})).toEqual({ sandboxMode: 'workspace-write' });
    expect(
      SorbetHostSettingsSchema.parse(
        await handler.getHostSettings({ includeHarnessFeedback: true })
      )
    ).toEqual(settings);
    const patch = SorbetHostSettingsSchema.parse({ harnessFeedback: { enabled: false } });
    expect(SorbetHostSettingsSchema.parse(await handler.updateHostSettings(patch))).toEqual({
      sandboxMode: 'workspace-write',
      harnessFeedback: { enabled: false },
    });
    expect(document.getAgentConfigForMachineLaunch).not.toHaveBeenCalled();
    expect(instance.close).toHaveBeenCalledTimes(4);
  });

  it('translates a null model reference into the deletion control merges', async () => {
    const document = { getAgentConfigForMachineLaunch: vi.fn(async () => null) };
    const stored = {
      defaultChildModel: { providerId: 'gateway', modelId: 'opencode-go/deepseek-v4.1-flash' },
    };
    const patches: Record<string, unknown>[] = [];
    const instance = control({
      hostSettings: {
        get: async () => stored,
        update: async (patch: Record<string, unknown>) => {
          patches.push(patch);
          // Control's merge: an explicit undefined key erases the stored field.
          return { ...stored, ...patch };
        },
      },
    });
    openSorbetControl.mockResolvedValue(instance);
    const handler = createSorbetCredentialsHandler(document, machine);

    const result = await handler.updateHostSettings({ defaultChildModel: null });
    expect(result).toEqual({});
    expect(patches).toHaveLength(1);
    expect('defaultChildModel' in patches[0]).toBe(true);
    expect(patches[0].defaultChildModel).toBeUndefined();
  });

  it('strips locale for legacy clients, returns it when requested, and translates null to clear', async () => {
    const document = { getAgentConfigForMachineLaunch: vi.fn(async () => null) };
    let stored: Record<string, unknown> = { locale: 'zh', sandboxMode: 'workspace-write' };
    const patches: Record<string, unknown>[] = [];
    const instance = control({
      hostSettings: {
        get: async () => ({ ...stored }),
        update: async (patch: Record<string, unknown>) => {
          patches.push(patch);
          const next = { ...stored, ...patch };
          for (const [key, value] of Object.entries(next)) {
            if (value === undefined) delete next[key];
          }
          stored = next;
          return next;
        },
      },
    });
    openSorbetControl.mockResolvedValue(instance);
    const handler = createSorbetCredentialsHandler(document, machine);

    expect(await handler.getHostSettings({ includeHarnessFeedback: true })).toEqual({
      sandboxMode: 'workspace-write',
      harnessFeedback: { enabled: false },
    });
    expect(
      await handler.getHostSettings({ includeHarnessFeedback: true, includeLocale: true })
    ).toEqual({
      locale: 'zh',
      sandboxMode: 'workspace-write',
      harnessFeedback: { enabled: false },
    });

    expect(
      await handler.updateHostSettings({ sandboxMode: 'disabled' }, undefined, {
        includeLocale: true,
      })
    ).toEqual({
      locale: 'zh',
      sandboxMode: 'disabled',
      harnessFeedback: { enabled: false },
    });

    expect(
      await handler.updateHostSettings({ locale: null }, undefined, { includeLocale: true })
    ).toEqual({
      sandboxMode: 'disabled',
      harnessFeedback: { enabled: false },
    });
    expect('locale' in patches[1]).toBe(true);
    expect(patches[1].locale).toBeUndefined();
    expect(instance.close).toHaveBeenCalledTimes(4);
  });

  it('forwards Sorbet plugin scan and plugins.json config operations and always closes control', async () => {
    const document = { getAgentConfigForMachineLaunch: vi.fn(async () => null) };
    const scanResult = {
      dataDirectory: '/tmp/sorbet',
      config: { discovery: { piUser: true, piWorkspace: false } },
      sources: [],
      entries: [],
      diagnostics: [],
    };
    const instance = control({
      plugins: {
        scan: vi.fn(async () => scanResult),
        getConfig: vi.fn(async () => ({ discovery: { piUser: true } })),
        updateConfig: vi.fn(async (patch) => patch),
        configureEntry: vi.fn(async () => ({ entries: { 'pi:user:demo': { enabled: true } } })),
      },
    });
    openSorbetControl.mockResolvedValue(instance);
    const handler = createSorbetCredentialsHandler(document, machine);

    expect(await handler.scanPlugins({ workspace: '/repo', skipPiPreflight: true })).toEqual(
      scanResult
    );
    expect(instance.plugins.scan).toHaveBeenCalledWith({
      workspace: '/repo',
      skipPiPreflight: true,
      signal: undefined,
    });
    expect(await handler.getPluginsConfig()).toEqual({ discovery: { piUser: true } });
    expect(await handler.updatePluginsConfig({ discovery: { piUser: false } })).toEqual({
      discovery: { piUser: false },
    });
    expect(await handler.configurePluginEntry({ entryId: 'pi:user:demo', enabled: true })).toEqual({
      entries: { 'pi:user:demo': { enabled: true } },
    });
    expect(document.getAgentConfigForMachineLaunch).not.toHaveBeenCalled();
    expect(instance.close).toHaveBeenCalledTimes(4);

    const failure = new Error('scan failed');
    const failing = control({
      plugins: {
        scan: vi.fn(async () => {
          throw failure;
        }),
        getConfig: vi.fn(),
        updateConfig: vi.fn(),
        configureEntry: vi.fn(),
      },
    });
    openSorbetControl.mockResolvedValueOnce(failing);
    await expect(handler.scanPlugins()).rejects.toBe(failure);
    expect(failing.close).toHaveBeenCalledOnce();
  });

  it('projects Sorbet 0.1.0-alpha.50 degraded Pi scan entries onto the strict wire schema', async () => {
    const document = { getAgentConfigForMachineLaunch: vi.fn(async () => null) };
    const warning = {
      severity: 'warning' as const,
      code: 'pi_degraded_ui',
      message: 'Pi extension uses TUI surface that degrades in headless ACP mode',
      sourceId: 'pi-user',
      entryId: 'pi:user:tui-ext',
      path: '/home/user/.pi/agent/extensions/tui-ext/index.ts',
    };
    const instance = control({
      plugins: {
        scan: vi.fn(async () => ({
          dataDirectory: '/tmp/sorbet',
          config: { discovery: { piUser: true } },
          sources: [
            {
              id: 'pi-user',
              kind: 'pi-user' as const,
              ecosystem: 'pi' as const,
              entryPrefix: 'pi:user',
              path: '/home/user/.pi/agent/extensions',
              canonicalPath: '/home/user/.pi/agent/extensions',
              enabled: true,
              exists: true,
            },
          ],
          entries: [
            {
              entryId: 'pi:user:tui-ext',
              sourceId: 'pi-user',
              ecosystem: 'pi' as const,
              format: 'pi-bare-directory' as const,
              name: 'tui-ext',
              version: '1.0.0',
              path: '/home/user/.pi/agent/extensions/tui-ext',
              entrypoints: ['index.ts'],
              skillDirectories: [],
              hasLocalNodeModules: false,
              effectiveEnabled: true,
              status: 'degraded' as const,
              compatibility: {
                source: 'static' as const,
                degradedSurfaces: [
                  {
                    namespace: 'ctx.ui',
                    member: 'setWidget',
                    surface: 'ctx.ui.setWidget',
                    code: 'pi_degraded_ui',
                    message: warning.message,
                  },
                ],
                unverifiedReasons: [],
              },
              diagnostics: [warning],
            },
          ],
          diagnostics: [warning],
        })),
        getConfig: vi.fn(),
        updateConfig: vi.fn(),
        configureEntry: vi.fn(),
      },
    });
    openSorbetControl.mockResolvedValue(instance);
    const handler = createSorbetCredentialsHandler(document, machine);

    const projected = await handler.scanPlugins();
    expect(projected.entries).toHaveLength(1);
    expect(projected.entries[0]?.status).toBe('ready');
    expect(projected.entries[0]?.effectiveEnabled).toBe(true);
    expect(projected.entries[0]?.diagnostics).toEqual([warning]);
    expect('compatibility' in (projected.entries[0] ?? {})).toBe(false);

    const projectedV2 = await handler.scanPlugins({ includeCompatibility: true, locale: 'zh_CN' });
    expect(instance.plugins.scan).toHaveBeenLastCalledWith({
      locale: 'zh_CN',
      signal: undefined,
    });
    expect(projectedV2.entries).toHaveLength(1);
    expect(projectedV2.entries[0]?.status).toBe('degraded');
    expect(projectedV2.entries[0]?.compatibility).toEqual({
      source: 'static',
      degradedSurfaces: [
        {
          namespace: 'ctx.ui',
          member: 'setWidget',
          surface: 'ctx.ui.setWidget',
          code: 'pi_degraded_ui',
          message: warning.message,
        },
      ],
      unverifiedReasons: [],
    });
    expect(instance.close).toHaveBeenCalledTimes(2);
  });

  it('closes control after an operation failure', async () => {
    const config = { id, machineId: machine, cliType: 'builtin', agentType: 'sorbet' };
    const document = { getAgentConfigForMachineLaunch: async () => config as never };
    const failure = new Error('failed');
    const instance = control({
      credentials: {
        list: vi.fn(async () => {
          throw failure;
        }),
        logout: vi.fn(),
      },
    });
    openSorbetControl.mockResolvedValueOnce(instance);

    await expect(createSorbetCredentialsHandler(document, machine).list(id)).rejects.toBe(failure);
    expect(instance.close).toHaveBeenCalledOnce();
  });

  it.each([
    null,
    { id, machineId: 'other', cliType: 'builtin', agentType: 'sorbet' },
    { id, machineId: machine, cliType: 'custom', agentType: 'sorbet' },
    { id, machineId: machine, cliType: 'builtin', agentType: 'other' },
    { id: 'other', machineId: machine, cliType: 'builtin', agentType: 'sorbet' },
  ])('rejects an unavailable or untrusted provider before opening control', async (config) => {
    const document = { getAgentConfigForMachineLaunch: async () => config as never };
    const handler = createSorbetCredentialsHandler(document, machine);
    await expect(handler.list(id)).rejects.toThrow('configuration unavailable');
    await expect(handler.listWithCatalog(id)).rejects.toThrow('configuration unavailable');
    await expect(handler.logout(id, 'x')).rejects.toThrow('configuration unavailable');
    await expect(handler.listProviders(id)).rejects.toThrow('configuration unavailable');
    await expect(
      handler.createProvider(id, {
        name: 'test',
        protocol: 'openai-completions',
        baseUrl: 'http://localhost',
        models: [],
      })
    ).rejects.toThrow('configuration unavailable');
    await expect(handler.deleteProvider(id, 'x')).rejects.toThrow('configuration unavailable');
    await expect(handler.refreshProviders(id)).rejects.toThrow('configuration unavailable');
    await expect(handler.listModels(id)).rejects.toThrow('configuration unavailable');
    expect(openSorbetControl).not.toHaveBeenCalled();
  });

  it('lists, overrides, and resets official provider endpoints and delegates local probing to Sorbet control', async () => {
    const config = { id, machineId: machine, cliType: 'builtin', agentType: 'sorbet' };
    const document = { getAgentConfigForMachineLaunch: async () => config as never };
    const listConfigurable = vi.fn(async () => [
      {
        providerId: 'anthropic',
        supported: ['anthropic'],
        required: false,
        current: { apiType: 'anthropic', baseUrl: 'http://127.0.0.1:3425' },
        defaultConfiguration: { apiType: 'anthropic', baseUrl: 'https://api.anthropic.com' },
        overridden: true,
      },
    ]);
    const setEndpoint = vi.fn(async () => {});
    const resetEndpoint = vi.fn(async () => {});
    const probeLocal = vi.fn(async () => [
      {
        presetId: 'magpie',
        name: 'Magpie',
        category: 'gateway' as const,
        defaultProtocol: 'openai-responses' as const,
        defaultBaseUrl: 'http://127.0.0.1:3425/v1',
        protocolOptions: [
          { protocol: 'openai-responses' as const, baseUrl: 'http://127.0.0.1:3425/v1' },
          { protocol: 'anthropic-messages' as const, baseUrl: 'http://127.0.0.1:3425' },
        ],
        defaultAuthMode: 'optional' as const,
        status: 'online' as const,
        discoveredModelCount: 4,
        sampleModels: ['claude-sonnet-4-5'],
      },
    ]);
    const instance = control({
      providers: {
        listConfigurable,
        setEndpoint,
        resetEndpoint,
        probeLocal,
      },
    });
    openSorbetControl.mockResolvedValue(instance);

    const handler = createSorbetCredentialsHandler(document, machine);
    const endpoints = await handler.listProviderEndpoints(id);
    expect(
      SorbetProvidersResultSchema.parse({ type: 'sorbet/provider-endpoints-list', endpoints })
    ).toEqual({
      type: 'sorbet/provider-endpoints-list',
      endpoints: [
        {
          providerId: 'anthropic',
          supported: ['anthropic'],
          required: false,
          current: { apiType: 'anthropic', baseUrl: 'http://127.0.0.1:3425' },
          defaultConfiguration: { apiType: 'anthropic', baseUrl: 'https://api.anthropic.com' },
          overridden: true,
        },
      ],
    });

    await handler.setProviderEndpoint(id, 'anthropic', 'anthropic', 'http://127.0.0.1:3425');
    expect(setEndpoint).toHaveBeenCalledWith(
      'anthropic',
      { apiType: 'anthropic', baseUrl: 'http://127.0.0.1:3425' },
      { signal: undefined }
    );

    await handler.resetProviderEndpoint(id, 'anthropic');
    expect(resetEndpoint).toHaveBeenCalledWith('anthropic', { signal: undefined });

    const probeResults = await handler.probeLocalProviders();
    expect(
      SorbetProvidersResultSchema.parse({
        type: 'sorbet/local-providers-probe',
        results: probeResults,
      })
    ).toEqual({
      type: 'sorbet/local-providers-probe',
      results: [
        expect.objectContaining({
          presetId: 'magpie',
          status: 'online',
          discoveredModelCount: 4,
        }),
      ],
    });
  });

  it('preserves authMode, kind, and presetId across listProviders and updateProvider', async () => {
    const config = { id, machineId: machine, cliType: 'builtin', agentType: 'sorbet' };
    const document = { getAgentConfigForMachineLaunch: async () => config as never };
    const stored = {
      id: 'local-ollama-1',
      name: 'Ollama',
      protocol: 'openai-completions' as const,
      baseUrl: 'http://127.0.0.1:11434/v1',
      authMode: 'none' as const,
      kind: 'local' as const,
      presetId: 'ollama',
      models: [{ id: 'qwen2.5:14b', name: 'Qwen 2.5 14B' }],
    };
    const instance = control();
    instance.providers.listCustom = vi.fn(async () => [stored]);
    openSorbetControl.mockResolvedValue(instance);

    const handler = createSorbetCredentialsHandler(document, machine);
    const listed = await handler.listProviders(id);
    expect(listed).toEqual([stored]);

    updateLocalSorbetProvider.mockImplementationOnce(async (input) => ({
      id: input.providerId,
      name: input.name,
      protocol: input.protocol,
      baseUrl: input.baseUrl,
      authMode: input.authMode,
      kind: input.kind,
      presetId: input.presetId,
      models: input.models,
    }));

    const updated = await handler.updateProvider(id, 'local-ollama-1', {
      name: 'Ollama LAN',
      protocol: 'openai-completions',
      baseUrl: 'http://192.168.1.5:11434/v1',
      authMode: 'none',
    });
    expect(updated).toMatchObject({
      id: 'local-ollama-1',
      name: 'Ollama LAN',
      authMode: 'none',
      kind: 'local',
      presetId: 'ollama',
    });
  });

  it('forwards modelSelection, discoveredModels, and merges curated model metadata on updateProvider', async () => {
    const config = { id, machineId: machine, cliType: 'builtin', agentType: 'sorbet' };
    const document = { getAgentConfigForMachineLaunch: async () => config as never };
    const stored = {
      id: 'local-magpie-1',
      name: 'Magpie',
      protocol: 'openai-responses' as const,
      baseUrl: 'http://127.0.0.1:3425/v1',
      authMode: 'optional' as const,
      kind: 'local' as const,
      presetId: 'magpie',
      modelSelection: 'selected' as const,
      models: [
        {
          id: 'claude-opus-4-6',
          name: 'Claude Opus 4.6',
          contextWindow: 200_000,
        },
      ],
    };
    const instance = control();
    instance.providers.listCustom = vi.fn(async () => [stored as never]);
    (instance.providers as Record<string, unknown>).discoveredModels = vi.fn(async () => [
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', ownedBy: 'anthropic' },
      { id: 'gpt-5.4', ownedBy: 'openai' },
    ]);
    openSorbetControl.mockResolvedValue(instance);

    const handler = createSorbetCredentialsHandler(document, machine);
    const listed = await handler.listProviders(id);
    expect(listed).toEqual([
      {
        id: 'local-magpie-1',
        name: 'Magpie',
        protocol: 'openai-responses',
        baseUrl: 'http://127.0.0.1:3425/v1',
        authMode: 'optional',
        kind: 'local',
        presetId: 'magpie',
        modelSelection: 'selected',
        models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
        discoveredModels: [
          { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', ownedBy: 'anthropic' },
          { id: 'gpt-5.4', ownedBy: 'openai' },
        ],
      },
    ]);

    updateLocalSorbetProvider.mockImplementationOnce(async (input) => ({
      id: input.providerId,
      name: input.name,
      protocol: input.protocol,
      baseUrl: input.baseUrl,
      authMode: input.authMode,
      kind: input.kind,
      presetId: input.presetId,
      modelSelection: (input as { modelSelection?: 'all' | 'selected' }).modelSelection,
      models: input.models,
    }));

    await handler.updateProvider(id, 'local-magpie-1', {
      name: 'Magpie',
      protocol: 'openai-responses',
      baseUrl: 'http://127.0.0.1:3425/v1',
      modelSelection: 'selected',
      models: [{ id: 'claude-opus-4-6' }, { id: 'gpt-5.4', ownedBy: 'openai' }],
    });

    // Preserves Sorbet-owned contextWindow on surviving model while adding gpt-5.4.
    expect(updateLocalSorbetProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerId: 'local-magpie-1',
        modelSelection: 'selected',
        models: [
          { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', contextWindow: 200_000 },
          { id: 'gpt-5.4', ownedBy: 'openai' },
        ],
      }),
      undefined
    );
  });
});
