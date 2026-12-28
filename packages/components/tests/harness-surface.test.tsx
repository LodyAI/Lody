// @vitest-environment jsdom
import { initI18n } from '../src/i18n';
import { MotionConfig } from 'framer-motion';
import { act, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultStore } from 'jotai';
import type {
  AcpCapabilityCacheEntry,
  AgentConfigMeta,
  AgentConfigId,
  ProviderSetupTask,
  WorkspaceMcpServerMeta,
} from '@lody/shared';
import type { SorbetHostSettings, SorbetHostSettingsUpdate } from '@lody/shared/local-machine-rpc';

import { __agentConfigs } from '../src/atoms/agents';
import { LodyAgentSpotlightDialog } from '../src/components/feature-spotlight';
import { Harness } from '../src/components/harness';
import { firstGrapheme } from '../src/components/harness/catalog';
import { machineToDevice } from '../src/components/harness/machines';
import {
  formatLocalizedMirrorAge,
  ModelsPanel,
  PermissionsPanel,
  PluginsPanel,
  ProvidersPanel,
} from '../src/components/harness/panels';
import { ProviderMark } from '../src/components/harness/primitives';
import { Settings } from '../src/components/harness/settings';
import {
  harness,
  type CustomProvider,
  type HostSettingsStatus,
} from '../src/components/harness/store';
import type { SorbetHostSettingsState, SorbetState } from '../src/components/harness/sorbet';
import { HarnessToastHost, harnessToastManager } from '../src/components/harness/toast';
import type { DeviceCapabilities } from '../src/components/harness/device-capabilities';

// The machine bridge is mocked at the boundary the panel reads: the resolved
// Sorbet target plus the ACP capability fold. The full <Harness/> surface —
// machine index, pairing sheet, settings chrome — is exercised by the shell's
// own consumers; this suite asserts the Models page's real-data mapping.
const capabilities = vi.hoisted(() => ({
  current: { status: 'ready', models: [] } as DeviceCapabilities,
}));
vi.mock('../src/components/harness/device-capabilities', () => ({
  useDeviceCapabilities: () => capabilities.current,
}));

/** Machines whose Agent store refuses a patch, and how; empty means every write lands. */
const agentStore = vi.hoisted(() => ({
  refused: new Map<string, 'conflict' | 'not-found' | 'invalid' | 'unavailable'>(),
  pendingGate: null as null | (() => Promise<void>),
}));
const machine = vi.hoisted(() => ({
  supportsEdit: true,
  supportsAuthMode: true,
  supportsEndpoints: true,
  supportsLocalProviders: true,
  discovered: [] as Array<{
    selector: string;
    providerId: string;
    modelId: string;
    displayName: string;
  }>,
  hostPatches: [] as Array<Record<string, unknown>>,
  createdEndpoints: [] as Array<Record<string, unknown>>,
  endpointOverrides: [] as Array<{
    providerId: string;
    apiType?: string;
    baseUrl?: string;
    action: 'set' | 'reset';
  }>,
  localScans: 0,
  disconnectGate: null as null | (() => Promise<void>),
}));
const mockSorbet = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const initialSorbet = (): SorbetState => ({
    status: 'ready',
    mirroredAt: null,
    credentials: {},
    customs: [],
    models: [],
    authenticationMethods: [],
    authenticationStatus: 'ready',
    configurableEndpoints: [],
    localProbeResults: [],
    localProbeScanning: false,
    credentialsFetching: false,
    modelsFetching: false,
  });
  const initialHost = (): Omit<SorbetHostSettingsState, 'update' | 'retry'> => ({
    settings: null,
    supported: false,
    status: 'unsupported',
    feedbackSupported: false,
    clearSupported: false,
    localeSupported: false,
    saving: false,
  });
  let sorbetState: SorbetState = initialSorbet();
  let hostState = initialHost();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState: () => sorbetState,
    getHostState: () => hostState,
    reset: () => {
      sorbetState = initialSorbet();
      hostState = initialHost();
      notify();
    },
    applyRemote: (patch: Partial<SorbetState>) => {
      sorbetState = { ...sorbetState, ...patch };
      notify();
    },
    applyAuthentication: (
      authenticationMethods: SorbetState['authenticationMethods'],
      authenticationStatus: SorbetState['authenticationStatus']
    ) => {
      sorbetState = { ...sorbetState, authenticationMethods, authenticationStatus };
      notify();
    },
    applyHostSettings: (
      settings: SorbetHostSettings | null,
      supported: boolean,
      options?: {
        status?: HostSettingsStatus;
        feedbackSupported?: boolean;
        clearSupported?: boolean;
        localeSupported?: boolean;
      }
    ) => {
      hostState = {
        settings,
        supported,
        status: options?.status ?? (supported ? 'ready' : 'unsupported'),
        feedbackSupported:
          options?.feedbackSupported ?? (supported && settings?.harnessFeedback !== undefined),
        clearSupported: options?.clearSupported ?? false,
        localeSupported: options?.localeSupported ?? false,
        saving: false,
      };
      notify();
    },
  };
});

vi.mock('../src/components/harness/sorbet', () => {
  const actions = {
    disconnect: async () => {
      if (machine.disconnectGate) await machine.disconnectGate();
    },
    createEndpoint: async (endpoint: Record<string, unknown>) => {
      machine.createdEndpoints.push(endpoint);
      return 'created-endpoint-1';
    },
    checkEndpoint: async () => undefined,
    reloadMethods: async () => {},
    deleteEndpoint: async () => {},
    setProviderEndpoint: async (providerId: string, apiType: string, baseUrl: string) => {
      machine.endpointOverrides.push({ providerId, apiType, baseUrl, action: 'set' });
    },
    resetProviderEndpoint: async (providerId: string) => {
      machine.endpointOverrides.push({ providerId, action: 'reset' });
    },
    scanLocalProviders: async () => {
      machine.localScans += 1;
    },
    refresh: async (providerId?: string) => {
      const state = mockSorbet.getState();
      mockSorbet.applyRemote({
        credentials: state.credentials,
        customs: state.customs,
        status: 'ready',
        models: machine.discovered.filter(
          (model) => !providerId || model.providerId === providerId
        ),
      });
    },
    syncStore: async () => {},
    updateEndpoint: async (
      providerId: string,
      endpoint: Pick<CustomProvider, 'name' | 'protocol' | 'baseUrl'>
    ) => {
      const state = mockSorbet.getState();
      mockSorbet.applyRemote({
        credentials: state.credentials,
        models: state.models,
        status: 'ready',
        customs: state.customs.map((custom) =>
          custom.id === providerId ? { ...custom, ...endpoint } : custom
        ),
      });
    },
    updateHostSettings: async (patch: SorbetHostSettingsUpdate) => {
      machine.hostPatches.push(patch as Record<string, unknown>);
    },
  };
  return {
    SorbetBridge: ({ children }: { children: React.ReactNode }) => children,
    useSorbetTarget: () => null,
    useSorbetManagementTarget: () => ({
      machineId: 'machine-a',
      configId: 'cfg-sorbet',
      config: { id: 'cfg-sorbet', cliType: 'builtin', agentType: 'sorbet' },
    }),
    useHarnessMachine: () => ({ machine: { id: 'machine-a' } }),
    supportsSorbetEndpointEdit: () => machine.supportsEdit,
    supportsSorbetProviderAuthMode: () => machine.supportsAuthMode,
    supportsSorbetProviderEndpoints: () => machine.supportsEndpoints,
    supportsSorbetLocalProviders: () => machine.supportsLocalProviders,
    useSorbetState: () =>
      useSyncExternalStore(mockSorbet.subscribe, mockSorbet.getState, mockSorbet.getState),
    useSorbetHostSettings: () => {
      const state = useSyncExternalStore(
        mockSorbet.subscribe,
        mockSorbet.getHostState,
        mockSorbet.getHostState
      );
      return {
        ...state,
        update: actions.updateHostSettings,
        retry: () => {},
      };
    },
    useSorbetActions: () => actions,
    useSorbetPlugins: () => ({
      scan: null,
      supported: false,
      status: 'unsupported' as const,
      saving: false,
      rescanning: false,
      rescan: () => {},
      updateConfig: async () => {},
      configureEntry: async () => {},
    }),
  };
});

type AgentConfigPatchInput = {
  config: AgentConfigMeta;
  patch: (current: AgentConfigMeta) => Partial<AgentConfigMeta>;
};
vi.mock('../src/atoms/agents', async () => {
  const { atom } = await import('jotai');
  const __agentConfigs = atom<AgentConfigMeta[]>([]);
  const setups = atom<ProviderSetupTask[]>([]);
  return {
    __agentConfigs,
    getAllProviderSetupsAtom: setups,
    cmdCreateProviderSetupAtom: atom(null, (get, set, config: AgentConfigMeta) => {
      set(setups, [
        ...get(setups),
        {
          v: 1,
          id: config.id,
          machineId: config.machineId,
          config,
          status: 'queued',
          attempt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ]);
      return Promise.resolve(config.id);
    }),
    cmdRetryProviderSetupAtom: atom(null, (get, set, id: AgentConfigId) => {
      set(
        setups,
        get(setups).map((setup) =>
          setup.id === id ? { ...setup, status: 'queued', attempt: setup.attempt + 1 } : setup
        )
      );
      return Promise.resolve();
    }),
    deleteProviderSetupAtom: atom(null, (get, set, id: AgentConfigId) => {
      set(
        setups,
        get(setups).filter((setup) => setup.id !== id)
      );
      return Promise.resolve();
    }),
    getAllAgentConfigAtom: atom((get) => get(__agentConfigs)),
    cmdPatchAgentConfigAtom: atom(null, async (get, set, input: AgentConfigPatchInput) => {
      if (agentStore.pendingGate) {
        await agentStore.pendingGate();
      }
      const refused = agentStore.refused.get(input.config.machineId);
      if (refused) {
        const { MachineAgentError } = await import('../src/lib/machine-agent-control');
        throw new MachineAgentError(refused, 'The machine did not answer.');
      }
      const config = { ...input.config, ...input.patch(input.config) } as AgentConfigMeta;
      set(
        __agentConfigs,
        get(__agentConfigs).map((row) => (row.id === config.id ? config : row))
      );
    }),
  };
});
const reprobed = vi.hoisted(() => [] as string[]);
vi.mock('../src/hooks/use-refresh-machine-acp-capabilities', () => ({
  useRefreshMachineAcpCapabilities: () => async (args: { machineId: string }) => {
    reprobed.push(args.machineId);
    return { success: true };
  },
}));
/** The device rows the pages read; a case can add a second machine with its own name. */
const deviceRows = vi.hoisted(() => ({
  rows: [
    {
      id: 'machine-a',
      name: 'MyMac',
      kind: 'laptop',
      status: 'online',
      os: 'macOS',
      host: 'MyMac.local',
      version: '0.76.0',
    },
  ],
}));
vi.mock('../src/components/harness/machines', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/harness/machines')>()),
  useActiveDevice: () => ({ device: deviceRows.rows[0], devices: deviceRows.rows }),
  useHarnessDevices: () => ({
    devices: deviceRows.rows,
    machines: new Map(),
    activeDevice: deviceRows.rows[0].id,
    select: () => {},
    isLoading: false,
  }),
}));
const mcp = vi.hoisted(() => ({
  servers: [] as WorkspaceMcpServerMeta[],
  machineDefaults: new Map<string, Set<string>>(),
  lastMachineId: null as string | null,
}));
vi.mock('../src/hooks/use-workspace-mcp-catalog', () => ({
  useWorkspaceMcpCatalog: () => ({ servers: mcp.servers, synced: true }),
  useWorkspaceMcpCatalogActions: () => ({
    upsert: async (entry: WorkspaceMcpServerMeta) => {
      mcp.servers = mcp.servers.map((server) => (server.id === entry.id ? entry : server));
    },
    remove: async () => {},
  }),
}));
vi.mock('../src/hooks/use-scoped-mcp-defaults', () => ({
  useScopedMcpDefaults: (servers: readonly WorkspaceMcpServerMeta[], machineId: string | null) => {
    mcp.lastMachineId = machineId;
    const key = machineId ?? '__workspace__';
    const current = mcp.machineDefaults.get(key);
    const effective =
      current !== undefined
        ? [...current]
        : servers.filter((server) => server.enabledByDefault === true).map((server) => server.id);
    const effectiveSet = new Set(effective);
    return {
      machine: machineId ? deviceRows.rows.find((row) => row.id === machineId) : undefined,
      status: 'ready' as const,
      management: { kind: 'manage' as const },
      canManage: true,
      saving: false,
      effectiveDefaultIds: effective,
      isDefaultEnabled: (id: string) => effectiveSet.has(id),
      setServerDefault: async (server: WorkspaceMcpServerMeta, enabled: boolean) => {
        const next = new Set(effectiveSet);
        if (enabled) next.add(server.id);
        else next.delete(server.id);
        mcp.machineDefaults.set(key, next);
      },
      syncMachineDefaultForServer: async () => {},
    };
  },
}));

const lodyAgent = (machineId: string): AgentConfigMeta =>
  ({
    id: `sorbet-${machineId}`,
    machineId,
    name: 'Lody Agent',
    description: undefined,
    cliType: 'builtin',
    agentType: 'sorbet',
    env: {},
  }) as AgentConfigMeta;
const configs = () => getDefaultStore().get(__agentConfigs);
const defaultsOn = (machineId: string) =>
  configs().find((config) => config.machineId === machineId)?.sessionDefaults;

const sorbetEntry = (overrides: Partial<AcpCapabilityCacheEntry>): AcpCapabilityCacheEntry => ({
  cliType: 'builtin',
  agentType: 'sorbet',
  modes: [],
  models: [],
  fetchedAt: 0,
  ...overrides,
});

const withCapabilities = (current: DeviceCapabilities) => {
  capabilities.current = current;
};

/**
 * The Models page draws what the agent's capability probe advertised — the
 * model pool, its group names and the effort ladder — never the drawn
 * catalogue. A page that fell back to `MODELS`, or drew a three-rung ladder
 * the agent does not offer, is what these cases exist to catch.
 */
// jsdom has no layout, and the surface measures the group its selection pill
// travels in. The observer only has to exist here; nothing is laid out.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

if (!('ResizeObserver' in globalThis)) {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;
}

describe('harness models page', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await initI18n('en');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    harness.reset();
    mockSorbet.reset();
    getDefaultStore().set(__agentConfigs, [lodyAgent('machine-a'), lodyAgent('machine-b')]);
    reprobed.length = 0;
    capabilities.current = { status: 'ready', models: [] };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    agentStore.pendingGate = null;
    agentStore.refused.clear();
    harnessToastManager.close();
    vi.useRealTimers();
    act(() => root.unmount());
    container.remove();
  });

  const render = () =>
    act(async () => {
      root.render(<ModelsPanel />);
    });

  it('draws the Models page from the probe, not the catalogue', async () => {
    withCapabilities({
      status: 'ready',
      capability: sorbetEntry({}),
      models: [
        { id: 'anthropic/claude-fable-5', name: 'Claude Fable 5', meta: '200K' },
        { id: 'gateway/meridian-2', name: 'Meridian 2', group: 'Gateway' },
      ],
      modelOption: undefined,
      effortOption: {
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'minimal', name: 'Minimal' },
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra high' },
        ],
      },
    });
    await render();

    // Both model selects read the capability fold — and the effort Segmented
    // shows the agent's own ladder with its current rung selected, not the
    // catalogue's Low/Medium/High. The list stays closed, so the names ride
    // in the hidden listbox markup; the trigger's value text resolves them.
    const combobox = container.querySelector('[role="combobox"]') as HTMLElement;
    expect(combobox).toBeTruthy();
    await act(async () => {
      combobox.click();
    });
    const names = [...document.querySelectorAll('[role="listbox"] [role="option"]')].map(
      (el) => el.textContent
    );
    expect(names.join('\n')).toContain('Claude Fable 5');
    expect(names).toContain('Meridian 2');
    // Group labels come from the option's own `group`, not a provider guess.
    expect(document.body.textContent).toContain('Gateway');
    const effort = [...container.querySelectorAll('[role="radio"]')].map((el) => el.textContent);
    expect(effort).toEqual(['Minimal', 'Low', 'High', 'Extra high']);
    expect(
      [...container.querySelectorAll('[role="radio"]')]
        .find((el) => el.textContent === 'High')
        ?.getAttribute('aria-checked')
    ).toBe('true');
    expect(container.textContent).not.toContain('DeepSeek Reasoner');
  });

  it('searches a long model catalogue by name or provider, keeping its provider groups', async () => {
    withCapabilities({
      status: 'ready',
      capability: sorbetEntry({}),
      models: [
        { id: 'anthropic/claude-fable-5', name: 'Claude Fable 5', group: 'Anthropic' },
        { id: 'anthropic/claude-sonnet-5', name: 'Claude Sonnet 5', group: 'Anthropic' },
        { id: 'openai/gpt-5.5', name: 'GPT-5.5', group: 'OpenAI' },
        { id: 'openai/gpt-5.5-codex', name: 'GPT-5.5 Codex', group: 'OpenAI' },
        { id: 'gateway/meridian-2', name: 'Meridian 2', group: 'Gateway' },
        { id: 'gateway/kimi-k2', name: 'Kimi K2', group: 'Gateway' },
      ],
      modelOption: {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'anthropic/claude-fable-5',
        options: [],
      },
      effortOption: undefined,
    });
    await render();

    await act(async () => {
      (container.querySelector('[aria-label="Main model"]') as HTMLElement).click();
    });
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Search models"]');
    expect(search).not.toBeNull();
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setValue?.call(search, 'gateway');
      search!.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'gateway' })
      );
    });
    const rows = () =>
      [...document.querySelectorAll('[role="option"]')].map((el) => el.textContent?.trim());
    expect(rows()).toEqual(['Meridian 2', 'Kimi K2']);
    expect(document.body.textContent).toContain('Gateway');
    expect(document.body.textContent).not.toContain('Anthropic');

    await act(async () => {
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
        el.textContent?.includes('Kimi K2')
      )!;
      option.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      option.click();
    });
    expect(defaultsOn('machine-a')?.configOptionValues).toEqual({ model: 'gateway/kimi-k2' });
  });

  it('makes the picked model and effort what new conversations start with on the selected device only', async () => {
    withCapabilities({
      status: 'ready',
      capability: sorbetEntry({}),
      models: [
        { id: 'anthropic/claude-fable-5', name: 'Claude Fable 5' },
        { id: 'gateway/meridian-2', name: 'Meridian 2' },
      ],
      modelOption: {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'anthropic/claude-fable-5',
        options: [],
      },
      effortOption: {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        currentValue: 'low',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    });
    await render();

    expect(
      [...container.querySelectorAll('[role="radio"]')]
        .find((el) => el.textContent === 'Low')
        ?.getAttribute('aria-checked')
    ).toBe('true');

    await act(async () => {
      (container.querySelector('[role="combobox"]') as HTMLElement).click();
    });
    await act(async () => {
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
        el.textContent?.includes('Meridian 2')
      )!;
      option.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      option.click();
    });
    await act(async () => {
      (
        [...container.querySelectorAll('[role="radio"]')].find(
          (el) => el.textContent === 'High'
        ) as HTMLElement
      ).click();
    });

    expect(defaultsOn('machine-a')).toEqual({
      configOptionValues: { model: 'gateway/meridian-2' },
      modelConfigOptionValues: {
        'gateway/meridian-2': { thought_level: 'high' },
      },
    });
    expect(defaultsOn('machine-b')).toBeUndefined();
    expect(reprobed).toEqual(['machine-a', 'machine-a']);
  });

  it('disables the subagent model picker on machines without host settings', async () => {
    withCapabilities({
      status: 'ready',
      capability: sorbetEntry({}),
      models: [{ id: 'anthropic/claude-fable-5', name: 'Claude Fable 5' }],
      modelOption: undefined,
      effortOption: undefined,
    });
    await render();
    const picker = container.querySelector<HTMLButtonElement>('[aria-label="Subagent model"]');
    expect(picker?.disabled).toBe(true);
    expect(container.textContent).toContain('Not supported by Lody Agent yet');
  });

  it('disables the effort ladder when the agent advertises none', async () => {
    withCapabilities({
      status: 'ready',
      capability: sorbetEntry({}),
      models: [{ id: 'anthropic/claude-fable-5', name: 'Claude Fable 5' }],
      modelOption: undefined,
      effortOption: undefined,
    });
    await render();

    const group = container.querySelector('[role="radiogroup"]');
    expect(group?.getAttribute('aria-disabled')).toBe('true');
    expect(container.textContent).toContain('Not advertised by this agent');
    for (const button of container.querySelectorAll('[role="radio"]')) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it('groups a multi-vendor endpoint by vendor under the endpoint, not by the id prefix', async () => {
    // The selector's first segment is a vendor prefix (`opencode-go/…`), never
    // the provider: the endpoint is the provider, and its several vendors each
    // earn a sub-group so one gateway's catalogue stays navigable.
    mockSorbet.applyRemote({
      credentials: {},
      customs: [
        {
          id: 'endpoint-uuid',
          name: 'Magpie Gateway',
          protocol: 'openai-responses',
          baseUrl: 'http://127.0.0.1:3425/v1',
          models: [],
        },
      ],
      models: [],
      status: 'ready',
    });
    withCapabilities({
      status: 'ready',
      capability: sorbetEntry({}),
      models: [
        {
          id: 'endpoint-uuid/opencode-go%2Fdeepseek-v4-pro',
          name: 'DeepSeek V4 Pro',
          providerId: 'endpoint-uuid',
          modelId: 'opencode-go/deepseek-v4-pro',
        },
        {
          id: 'endpoint-uuid/opencode-go%2Fglm-5.3',
          name: 'GLM-5.3',
          providerId: 'endpoint-uuid',
          modelId: 'opencode-go/glm-5.3',
        },
        {
          id: 'endpoint-uuid/codex%2Fgpt-6-sol',
          name: 'GPT-6-Sol',
          providerId: 'endpoint-uuid',
          modelId: 'codex/gpt-6-sol',
        },
      ],
      modelOption: undefined,
      effortOption: undefined,
    });
    await render();
    await act(async () => {
      (container.querySelector('[aria-label="Main model"]') as HTMLElement).click();
    });
    expect(document.body.textContent).toContain('Magpie Gateway · opencode-go');
    expect(document.body.textContent).toContain('Magpie Gateway · codex');
    expect(document.body.textContent).not.toContain('Models\nopencode-go');
  });

  it('keeps a single-vendor endpoint as one group under its own name', async () => {
    mockSorbet.applyRemote({
      credentials: {},
      customs: [
        {
          id: 'endpoint-uuid',
          name: 'Magpie Gateway',
          protocol: 'openai-responses',
          baseUrl: 'http://127.0.0.1:3425/v1',
          models: [],
        },
      ],
      models: [],
      status: 'ready',
    });
    withCapabilities({
      status: 'ready',
      capability: sorbetEntry({}),
      models: [
        {
          id: 'endpoint-uuid/opencode-go%2Fdeepseek-v4-pro',
          name: 'DeepSeek V4 Pro',
          providerId: 'endpoint-uuid',
          modelId: 'opencode-go/deepseek-v4-pro',
        },
      ],
      modelOption: undefined,
      effortOption: undefined,
    });
    await render();
    await act(async () => {
      (container.querySelector('[aria-label="Main model"]') as HTMLElement).click();
    });
    expect(document.body.textContent).toContain('Magpie Gateway');
    expect(document.body.textContent).not.toContain('Magpie Gateway · opencode-go');
  });

  it('writes the stored child model by its real provider pair and clears back to the main model', async () => {
    mockSorbet.applyHostSettings(
      {
        defaultChildModel: {
          providerId: 'endpoint-uuid',
          modelId: 'opencode-go/deepseek-v4.1-flash',
        },
      },
      true,
      { status: 'ready', clearSupported: true }
    );
    withCapabilities({
      status: 'ready',
      capability: sorbetEntry({}),
      models: [
        {
          id: 'endpoint-uuid/opencode-go%2Fdeepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          providerId: 'endpoint-uuid',
          modelId: 'opencode-go/deepseek-v4.1-flash',
        },
      ],
      modelOption: undefined,
      effortOption: undefined,
    });
    machine.hostPatches.length = 0;
    await render();

    // The stored reference resolves through the pool: the row names the model,
    // not the encoded selector.
    const picker = container.querySelector<HTMLButtonElement>('[aria-label="Subagent model"]');
    expect(picker?.disabled).toBe(false);
    expect(picker?.textContent).toContain('DeepSeek V4.1 Flash');

    await act(async () => {
      picker!.click();
    });
    const clearRow = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes('Same as the main model')
    );
    expect(clearRow).toBeTruthy();
    await act(async () => {
      clearRow!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      clearRow!.click();
    });
    expect(machine.hostPatches).toEqual([{ defaultChildModel: null }]);
  });

  it('writes a picked child model by its real provider pair, not the split selector', async () => {
    mockSorbet.applyHostSettings({}, true, { status: 'ready', clearSupported: true });
    withCapabilities({
      status: 'ready',
      capability: sorbetEntry({}),
      models: [
        {
          id: 'endpoint-uuid/opencode-go%2Fdeepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          providerId: 'endpoint-uuid',
          modelId: 'opencode-go/deepseek-v4.1-flash',
        },
      ],
      modelOption: undefined,
      effortOption: undefined,
    });
    machine.hostPatches.length = 0;
    await render();

    await act(async () => {
      (container.querySelector('[aria-label="Subagent model"]') as HTMLElement).click();
    });
    // A fresh pick offers no way back before anything is stored.
    expect(
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].some((el) =>
        el.textContent?.includes('Same as the main model')
      )
    ).toBe(false);
    await act(async () => {
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
        el.textContent?.includes('DeepSeek V4.1 Flash')
      )!;
      option.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      option.click();
    });
    expect(machine.hostPatches).toEqual([
      {
        defaultChildModel: {
          providerId: 'endpoint-uuid',
          modelId: 'opencode-go/deepseek-v4.1-flash',
        },
      },
    ]);
  });
  it('says what it can when the agent advertises no models', async () => {
    withCapabilities({
      status: 'ready',
      capability: sorbetEntry({}),
      models: [],
      modelOption: undefined,
      effortOption: undefined,
    });
    await render();

    expect(container.textContent).toContain('Connect a provider first');
  });

  it('reports transient saves in the bottom-right harness toast instead of shifting the panel inline', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    agentStore.pendingGate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    withCapabilities({
      status: 'ready',
      capability: sorbetEntry({}),
      models: [{ id: 'anthropic/claude-fable-5', name: 'Claude Fable 5' }],
      modelOption: {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'anthropic/claude-fable-5',
        options: [],
      },
      effortOption: {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    });
    await act(async () => {
      root.render(
        <HarnessToastHost>
          <ModelsPanel />
        </HarnessToastHost>
      );
    });

    await act(async () => {
      (
        [...container.querySelectorAll('[role="radio"]')].find(
          (el) => el.textContent === 'Low'
        ) as HTMLElement
      ).click();
    });

    // Never insert an inline "Saving…" banner inside the settings panel.
    expect(container.textContent).not.toContain('Saving');
    const loadingToast = document.body.querySelector('[data-type="loading"]');
    expect(loadingToast).not.toBeNull();
    expect(loadingToast?.textContent).toContain('Saving…');

    // A loading toast stays visible until the write settles.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(document.body.querySelector('[data-type="loading"]')).not.toBeNull();

    // Settling morphs the same toast in place to "Saved", then auto-dismisses.
    await act(async () => {
      release();
      await Promise.resolve();
    });
    const savedToast = document.body.querySelector('[data-type="success"]');
    expect(savedToast).not.toBeNull();
    expect(savedToast?.textContent).toContain('Saved');
    expect(document.body.querySelector('[data-type="loading"]')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(document.body.querySelector('[data-type="success"]')).toBeNull();
  });

  it('closes the saving toast instead of showing Saved when a write fails', async () => {
    let release!: () => void;
    agentStore.pendingGate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    agentStore.refused.set('machine-a', 'unavailable');
    withCapabilities({
      status: 'ready',
      capability: sorbetEntry({}),
      models: [{ id: 'anthropic/claude-fable-5', name: 'Claude Fable 5' }],
      modelOption: {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'anthropic/claude-fable-5',
        options: [],
      },
      effortOption: {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    });
    await act(async () => {
      root.render(
        <HarnessToastHost>
          <ModelsPanel />
        </HarnessToastHost>
      );
    });

    await act(async () => {
      (
        [...container.querySelectorAll('[role="radio"]')].find(
          (el) => el.textContent === 'Low'
        ) as HTMLElement
      ).click();
    });
    expect(document.body.querySelector('[data-type="loading"]')?.textContent).toContain('Saving…');

    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(document.body.querySelector('[data-type="loading"]')).toBeNull();
    expect(document.body.querySelector('[data-type="success"]')).toBeNull();
    expect(container.textContent).toContain('Could not save this setting on MyMac.');
  });
});

describe('harness providers page: custom endpoints', () => {
  let container: HTMLDivElement;
  let root: Root;

  const gateway = {
    id: 'gateway',
    name: 'Magpie Gateway',
    protocol: 'openai-responses' as const,
    baseUrl: 'http://127.0.0.1:3425',
    models: [],
  };

  beforeEach(async () => {
    await initI18n('en');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    harness.reset();
    mockSorbet.reset();
    machine.supportsEdit = true;
    machine.discovered = [
      { selector: 'gateway/m-1', providerId: 'gateway', modelId: 'm-1', displayName: 'Meridian 1' },
      { selector: 'other/x', providerId: 'other', modelId: 'x', displayName: 'Other X' },
    ];
    mockSorbet.applyRemote({
      credentials: {
        gateway: { provider: 'gateway', method: 'key', account: 'API key', addedAt: 0 },
      },
      customs: [gateway],
      models: [],
      status: 'ready',
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    agentStore.pendingGate = null;
    agentStore.refused.clear();
    harnessToastManager.close();
    vi.useRealTimers();
    act(() => root.unmount());
    container.remove();
  });

  const render = () =>
    act(async () => {
      root.render(<ProvidersPanel />);
    });
  const button = (label: string) =>
    container.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;

  it('lists the models Sorbet discovered for the endpoint after a refresh', async () => {
    await render();
    expect(container.textContent).toContain('No models discovered yet');

    await act(async () => {
      button('Refresh models for Magpie Gateway')!.click();
    });

    expect(container.textContent).toContain('Meridian 1');
    expect(container.textContent).not.toContain('Other X');
  });

  it('edits the endpoint in place in Chinese', async () => {
    await initI18n('zh_CN');
    await render();
    await act(async () => {
      button('编辑Magpie Gateway')!.click();
    });
    const name = container.querySelector('input[placeholder="公司网关"]') as HTMLInputElement;
    expect(name.value).toBe('Magpie Gateway');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(name, 'Team Gateway');
      name.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      (container.querySelector('form') as HTMLFormElement).requestSubmit();
    });

    expect(mockSorbet.getState().customs[0]?.name).toBe('Team Gateway');
    expect(container.textContent).toContain('Team Gateway');
    expect(container.querySelector('form')).toBeNull();
  });

  it('names the backend on the two OpenAI rows instead of their auth methods', async () => {
    act(() =>
      mockSorbet.applyAuthentication(
        [
          {
            id: 'sorbet:openai:api_key',
            providerId: 'openai',
            providerName: 'OpenAI',
            type: 'api_key',
            name: 'OpenAI API key',
            isCustom: false,
          },
          {
            id: 'sorbet:openai:oauth',
            providerId: 'openai',
            providerName: 'OpenAI',
            type: 'oauth',
            name: 'OpenAI (ChatGPT subscription)',
            isCustom: false,
          },
          {
            id: 'sorbet:openai-codex:oauth',
            providerId: 'openai-codex',
            providerName: 'OpenAI Codex',
            type: 'oauth',
            name: 'OpenAI (ChatGPT Plus/Pro)',
            isCustom: false,
          },
          {
            id: 'sorbet:anthropic:oauth',
            providerId: 'anthropic',
            providerName: 'Anthropic',
            type: 'oauth',
            name: 'Anthropic (Claude Pro/Max)',
            isCustom: false,
          },
        ],
        'ready'
      )
    );
    await render();

    expect(container.textContent).toContain('Lists every OpenAI model');
    expect(container.textContent).toContain('Subscription only, Codex backend');
    expect(container.textContent).not.toContain('OpenAI (ChatGPT subscription)');
    // Rows with one obvious method keep saying what it is.
    expect(container.textContent).toContain('Anthropic (Claude Pro/Max)');
  });

  it('shows a small row spinner while credentials or signed-in models are syncing, without duplicating the disconnect button spinner', async () => {
    await initI18n('en');
    const disconnectDeferred = Promise.withResolvers<void>();
    machine.disconnectGate = () => disconnectDeferred.promise;
    try {
      act(() =>
        mockSorbet.applyRemote({
          status: 'ready',
          authenticationStatus: 'ready',
          credentialsFetching: false,
          modelsFetching: false,
          authenticationMethods: [
            {
              id: 'sorbet:openai-codex:oauth',
              providerId: 'openai-codex',
              providerName: 'OpenAI Codex',
              type: 'oauth',
              name: 'OpenAI (ChatGPT Plus/Pro)',
              isCustom: false,
            },
            {
              id: 'sorbet:anthropic:oauth',
              providerId: 'anthropic',
              providerName: 'Anthropic',
              type: 'oauth',
              name: 'Anthropic (Claude Pro/Max)',
              isCustom: false,
            },
          ],
          credentials: {
            'openai-codex': {
              provider: 'openai-codex',
              method: 'oauth',
              account: 'Signed in',
              addedAt: 1,
            },
          },
          models: [],
        })
      );
      await render();

      const rowFor = (name: string) =>
        [...container.querySelectorAll<HTMLElement>('[aria-busy], div')].find(
          (el) =>
            el.querySelector(':scope > div > div > div')?.textContent?.includes(name) &&
            el.querySelectorAll('button').length > 0 &&
            !el.parentElement
              ?.querySelector(':scope > div > div > div')
              ?.textContent?.includes(name)
        );
      const codexRow = () =>
        [...container.querySelectorAll<HTMLElement>('div')].find(
          (el) => el.hasAttribute('aria-busy') && el.textContent?.includes('OpenAI Codex')
        ) ?? rowFor('OpenAI Codex');
      const anthropicRow = () =>
        [...container.querySelectorAll<HTMLElement>('div')].find(
          (el) => el.hasAttribute('aria-busy') && el.textContent?.includes('Anthropic')
        ) ?? rowFor('Anthropic');

      expect(container.querySelectorAll('[data-slot="spinner"]')).toHaveLength(0);

      // Credentials syncing: every provider row shows a spinner and marks itself busy.
      act(() => mockSorbet.applyRemote({ credentialsFetching: true }));
      expect(container.querySelectorAll('[aria-busy="true"]').length).toBeGreaterThanOrEqual(2);
      expect(container.querySelectorAll('[data-slot="spinner"]').length).toBeGreaterThanOrEqual(2);

      // Only models syncing: signed-in OpenAI Codex shows a spinner; unconnected Anthropic does not.
      act(() => mockSorbet.applyRemote({ credentialsFetching: false, modelsFetching: true }));
      expect(codexRow()?.getAttribute('aria-busy')).toBe('true');
      expect(codexRow()?.querySelectorAll('[data-slot="spinner"]')).toHaveLength(1);
      expect(anthropicRow()?.getAttribute('aria-busy')).toBeNull();
      expect(container.querySelectorAll('[data-slot="spinner"]')).toHaveLength(1);

      // During disconnect confirmation, keep only the Disconnect button spinner rather than doubling up.
      await act(async () => {
        button('Disconnect OpenAI Codex')?.click();
      });
      await act(async () => {
        button('Disconnect')?.click();
      });
      expect(codexRow()?.getAttribute('aria-busy')).toBe('true');
      expect(codexRow()?.querySelectorAll('[data-slot="spinner"]')).toHaveLength(1);
      expect(button('Disconnect')?.querySelector('[data-slot="spinner"]')).not.toBeNull();

      await act(async () => {
        disconnectDeferred.resolve();
        await disconnectDeferred.promise;
      });
      act(() => mockSorbet.applyRemote({ credentialsFetching: false, modelsFetching: false }));
      expect(container.querySelectorAll('[aria-busy="true"]')).toHaveLength(0);
      expect(container.querySelectorAll('[data-slot="spinner"]')).toHaveLength(0);
    } finally {
      machine.disconnectGate = null;
      disconnectDeferred.resolve();
    }
  });

  it('offers no edit on a daemon without endpoint updates', async () => {
    machine.supportsEdit = false;
    await render();
    expect(button('Edit Magpie Gateway')).toBeNull();
    expect(button('Refresh models for Magpie Gateway')).not.toBeNull();
  });

  it('extracts full emoji grapheme marks, handles empty endpoint/model names, localizes protocol badges, and guards NaN mirror timestamps', async () => {
    expect(firstGrapheme('🚀', 'E')).toBe('🚀');
    expect(firstGrapheme('🤖 Local vLLM', 'E')).toBe('🤖');
    expect(firstGrapheme('👨‍👩‍👧‍👦 Family Cluster', 'E')).toBe('👨‍👩‍👧‍👦');
    expect(firstGrapheme('   ', 'E')).toBe('E');

    await initI18n('zh_CN');
    expect(formatLocalizedMirrorAge(Number.NaN, (key, fallback) => String(fallback ?? key))).toBe(
      ''
    );

    mockSorbet.applyRemote({
      status: 'mirrored',
      mirroredAt: Number.NaN,
      credentials: {},
      customs: [
        {
          id: 'emoji-gw',
          name: '🚀 生产网关',
          protocol: 'openai-completions',
          baseUrl: 'http://127.0.0.1:8000/v1',
          models: [
            { id: 'qwen-coder', name: '' },
            { id: '', name: '   ' },
          ],
        },
        {
          id: 'unnamed-gw',
          name: '   ',
          protocol: 'openai-responses',
          baseUrl: 'http://127.0.0.1:9000/v1',
          models: [],
        },
      ],
      models: [],
    });
    await render();

    const text = container.textContent ?? '';
    expect(text).not.toContain('NaN');
    expect(text).not.toContain('\uFFFD');
    expect(text).toContain('🚀');
    expect(text).toContain('未命名端点');
    expect(text).toContain('OpenAI Chat');
    expect(text).not.toContain('OpenAI · Completions');
    expect(text).toContain('qwen-coder');
    // The completely empty model ({ id: '', name: '   ' }) is skipped rather than rendering a blank chip.
    const chips = [...container.querySelectorAll('span[title]')].filter(
      (el) => el.getAttribute('title') === 'qwen-coder'
    );
    expect(chips).toHaveLength(1);
  });
});

describe('harness permissions and plugins pages', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await initI18n('en');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    harness.reset();
    mockSorbet.reset();
    getDefaultStore().set(__agentConfigs, [lodyAgent('machine-a'), lodyAgent('machine-b')]);
    reprobed.length = 0;
    agentStore.refused.clear();
    mcp.machineDefaults.clear();
    mcp.lastMachineId = null;
    deviceRows.rows = [
      {
        id: 'machine-a',
        name: 'MyMac',
        kind: 'laptop',
        status: 'online',
        os: 'macOS',
        host: 'MyMac.local',
        version: '0.76.0',
      },
    ];
    capabilities.current = {
      status: 'ready',
      models: [],
      modelOption: undefined,
      effortOption: undefined,
      capability: sorbetEntry({
        configOptions: [
          {
            id: 'permission_mode',
            name: 'Permissions',
            type: 'select',
            currentValue: 'ask',
            // The adapter advertises the warning-mode id, not the runtime's
            // internal `full-access` name (Sorbet #445).
            options: [
              { value: 'ask', name: 'Ask' },
              { value: 'auto', name: 'Automatic review' },
              { value: 'agent-full-access', name: 'Full access' },
            ],
          },
        ],
      }),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    agentStore.pendingGate = null;
    agentStore.refused.clear();
    harnessToastManager.close();
    vi.useRealTimers();
    act(() => root.unmount());
    container.remove();
  });

  const card = (title: string) =>
    [...container.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes(title)
    ) as HTMLButtonElement;

  it('sets the selected device to full access without touching the others', async () => {
    await act(async () => {
      root.render(<PermissionsPanel />);
    });
    expect(card('Ask first').getAttribute('aria-checked')).toBe('true');
    expect(card('Full access').disabled).toBe(false);

    await act(async () => {
      card('Full access').click();
    });

    expect(defaultsOn('machine-a')).toEqual({
      configOptionValues: { permission_mode: 'agent-full-access' },
    });
    expect(defaultsOn('machine-b')).toBeUndefined();
    expect(reprobed).toEqual(['machine-a']);
    expect(card('Full access').getAttribute('aria-checked')).toBe('true');
    for (const chip of container.querySelectorAll('[aria-pressed]'))
      expect((chip as HTMLButtonElement).disabled).toBe(true);
  });

  it('optimistically selects Autonomy on frame 0 while the device write is in flight, and reverts if refused', async () => {
    let releasePatch!: () => void;
    agentStore.pendingGate = () =>
      new Promise<void>((resolve) => {
        releasePatch = resolve;
      });
    agentStore.refused.set('machine-a', 'unavailable');
    try {
      await act(async () => {
        root.render(<PermissionsPanel />);
      });
      expect(card('Ask first').getAttribute('aria-checked')).toBe('true');

      await act(async () => {
        card('Full access').click();
      });
      // Immediately reflects clicked card before the RPC completes.
      expect(card('Full access').getAttribute('aria-checked')).toBe('true');
      expect(card('Ask first').getAttribute('aria-checked')).toBe('false');

      await act(async () => {
        releasePatch();
        await Promise.resolve();
      });
      // Reverts to the persisted value once the machine refuses the write.
      expect(card('Ask first').getAttribute('aria-checked')).toBe('true');
      expect(card('Full access').getAttribute('aria-checked')).toBe('false');
    } finally {
      agentStore.pendingGate = null;
    }
  });

  it('names the selected device and the reason when a write fails and retries it', async () => {
    agentStore.refused.set('machine-a', 'unavailable');
    await act(async () => {
      root.render(<PermissionsPanel />);
    });

    await act(async () => {
      card('Full access').click();
    });

    expect(defaultsOn('machine-a')).toBeUndefined();
    expect(defaultsOn('machine-b')).toBeUndefined();
    expect(container.textContent).toContain('Could not save this setting on MyMac.');
    expect(container.textContent).toContain('The machine did not answer.');
    expect(reprobed).toEqual([]);

    agentStore.refused.clear();
    const retry = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Retry'
    ) as HTMLButtonElement;
    await act(async () => {
      retry.click();
    });
    expect(defaultsOn('machine-a')).toEqual({
      configOptionValues: { permission_mode: 'agent-full-access' },
    });
    expect(defaultsOn('machine-b')).toBeUndefined();
    expect(reprobed).toEqual(['machine-a']);
    expect(container.textContent).not.toContain('Could not save this setting on MyMac.');
  });

  it('still reads the internal full-access name runtimes before the rename stored', async () => {
    const [first] = configs();
    getDefaultStore().set(__agentConfigs, [
      {
        ...first!,
        sessionDefaults: { configOptionValues: { permission_mode: 'full-access' } },
      },
      ...configs().slice(1),
    ]);
    await act(async () => {
      root.render(<PermissionsPanel />);
    });
    expect(card('Full access').getAttribute('aria-checked')).toBe('true');
  });

  it('disables a card the runtime does not advertise', async () => {
    capabilities.current = {
      ...capabilities.current,
      capability: sorbetEntry({
        configOptions: [
          {
            id: 'permission_mode',
            name: 'Permissions',
            type: 'select',
            currentValue: 'ask',
            options: [
              { value: 'ask', name: 'Ask' },
              { value: 'agent-full-access', name: 'Full access' },
            ],
          },
        ],
      }),
    };
    await act(async () => {
      root.render(<PermissionsPanel />);
    });
    expect(card('Automatic review').disabled).toBe(true);
    expect(card('Full access').disabled).toBe(false);
    expect(container.textContent).toContain('Sandbox unavailable on machine-a');
    expect(container.textContent).toContain('sessions run without sandboxing');
    expect(container.textContent).toContain('Requires OS sandboxing on this device.');
  });

  it('does not show the sandbox-unavailable notice when all modes are offered or under an ask-only ceiling', async () => {
    await act(async () => {
      root.render(<PermissionsPanel />);
    });
    expect(container.textContent).not.toContain('Sandbox unavailable');

    capabilities.current = {
      ...capabilities.current,
      capability: sorbetEntry({
        configOptions: [
          {
            id: 'permission_mode',
            name: 'Permissions',
            type: 'select',
            currentValue: 'ask',
            options: [{ value: 'ask', name: 'Ask' }],
          },
        ],
      }),
    };
    await act(async () => {
      root.render(<PermissionsPanel />);
    });
    expect(card('Automatic review').disabled).toBe(true);
    expect(card('Full access').disabled).toBe(true);
    expect(container.textContent).not.toContain('Sandbox unavailable');
    expect(container.textContent).toContain('Not offered by this device’s agent.');
  });

  it('attaches a workspace MCP server to new conversations on the selected device', async () => {
    mcp.servers = [
      {
        id: 'github' as WorkspaceMcpServerMeta['id'],
        name: 'GitHub',
        transport: 'http',
        description: 'Issues and pull requests',
        enabledByDefault: false,
        createdAt: 0,
        updatedAt: 0,
      },
    ];
    await act(async () => {
      root.render(<PluginsPanel />);
    });
    expect(mcp.lastMachineId).toBe('machine-a');
    expect(container.textContent).toContain('Attached to new conversations · MyMac');
    expect(container.textContent).toContain('Issues and pull requests');
    expect(container.textContent).not.toContain('Repo map');

    await act(async () => {
      (container.querySelector('[aria-label="Attach GitHub by default"]') as HTMLElement).click();
    });
    expect(mcp.machineDefaults.get('machine-a')?.has('github')).toBe(true);
    expect(mcp.servers[0]?.enabledByDefault).toBe(false);
  });

  it('does not render an All devices scope switcher on models, plugins, or permissions tabs', async () => {
    for (const page of ['models', 'plugins', 'permissions'] as const) {
      await act(async () => {
        root.render(<Settings stage="settings" page={page} onPage={() => {}} />);
      });
      expect(container.textContent).not.toContain('All devices');
      expect(container.querySelector('[aria-label="Editing scope"]')).toBeNull();
    }
  });

  it('localizes the Settings navigation and Providers surface in Chinese without leaking Sorbet codenames', async () => {
    await initI18n('zh_CN');
    mockSorbet.applyAuthentication(
      [
        {
          id: 'sorbet:anthropic:oauth',
          providerId: 'anthropic',
          providerName: 'Anthropic',
          type: 'oauth',
          name: 'Claude subscription',
          isCustom: false,
        },
      ],
      'ready'
    );
    mockSorbet.applyRemote({
      credentials: {},
      customs: [],
      models: [],
      status: 'ready',
    });

    await act(async () => {
      root.render(<Settings stage="settings" page="providers" onPage={() => {}} />);
    });

    const text = container.textContent ?? '';
    for (const tab of ['提供方', '模型', '插件', '权限', '设备', '支持']) {
      expect(text).toContain(tab);
    }
    expect(text).not.toContain('工具');
    expect(text).toContain('订阅账号');
    expect(text).toContain('自定义网关');
    expect(text).toContain('凭据仅保存在所选设备的 Lody Agent 本地存储中');
    expect(text).not.toContain('Sorbet');
  });

  it('renders the Lody Agent spotlight stage interactively without mutating persisted harness storage', async () => {
    await initI18n('zh_CN');
    window.localStorage.removeItem('lody-harness-v1');
    let opened = true;
    let configured = 0;

    await act(async () => {
      root.render(
        <MotionConfig reducedMotion="always">
          <LodyAgentSpotlightDialog
            open={opened}
            onOpenChange={(next) => {
              opened = next;
            }}
            onConfigure={() => {
              configured += 1;
            }}
          />
        </MotionConfig>
      );
    });

    const dialog = document.body.querySelector('[data-lody-dialog-content]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('认识 Lody Agent');
    expect(dialog?.textContent).not.toContain('·');

    const modelsTab = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === '模型'
    );
    await act(async () => {
      modelsTab?.click();
    });
    expect(dialog?.textContent).toContain('主模型');
    expect(dialog?.textContent).not.toContain('所有设备');
    expect(dialog?.textContent).not.toContain('作用范围');
    expect(window.localStorage.getItem('lody-harness-v1')).toBeNull();

    const configureButton = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === '开始配置'
    );
    await act(async () => {
      configureButton?.click();
    });
    expect(configured).toBe(1);
    expect(opened).toBe(false);
  });

  it('hides File access, keeps Network on ask/smart, hides Network on Full access, and edits allowedDomains and approvalReviewer', async () => {
    await initI18n('en');
    machine.hostPatches.length = 0;
    capabilities.current = {
      status: 'ready',
      models: [
        {
          id: 'anthropic/claude-haiku-4-5',
          name: 'Claude Haiku 4.5',
          providerId: 'anthropic',
          modelId: 'claude-haiku-4-5',
        },
      ],
    };
    harness.select('machine-a');
    mockSorbet.applyHostSettings(
      {
        approvalReviewer: { providerId: 'anthropic', modelId: 'claude-haiku-4-5' },
      },
      true
    );

    await act(async () => {
      root.render(<PermissionsPanel />);
    });

    const text = container.textContent ?? '';
    expect(text).not.toContain('File access');
    expect(text).not.toContain('Read & write');
    expect(text).toContain('Open');
    expect(text).toContain('Reviewer model');
    expect(text).toContain('Claude Haiku 4.5');

    const allowlistButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Allowlist'
    );
    expect(allowlistButton).toBeDefined();
    await act(async () => {
      allowlistButton?.click();
    });
    expect(machine.hostPatches.at(-1)).toEqual({
      network: { mode: 'allowlist', allowLocalBinding: true },
    });

    await act(async () => {
      mockSorbet.applyHostSettings(
        {
          sandboxMode: 'workspace-write',
          network: {
            mode: 'allowlist',
            allowedDomains: ['api.github.com'],
            allowLocalBinding: true,
          },
        },
        true
      );
    });
    expect(container.textContent).toContain('Allowed domains');
    expect(container.textContent).toContain('api.github.com');

    // Full access disables sandboxing, so Network and Allowed domains are hidden
    // without clearing the machine's saved network settings.
    await act(async () => {
      card('Full access').click();
    });
    expect(container.querySelector('[role="radiogroup"][aria-label="Network"]')).toBeNull();
    expect(container.textContent).not.toContain('Allowed domains');
    expect(container.textContent).not.toContain('api.github.com');

    await act(async () => {
      card('Automatic review').click();
    });
    expect(container.querySelector('[role="radiogroup"][aria-label="Network"]')).not.toBeNull();
    expect(container.textContent).toContain('Allowed domains');
    expect(container.textContent).toContain('api.github.com');

    const openAddDomainButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Add domain')
    );
    expect(openAddDomainButton).toBeDefined();
    await act(async () => {
      openAddDomainButton?.click();
    });

    const domainInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="api.example.com"]'
    );
    expect(domainInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      setter?.call(domainInput, 'https://Registry.npmjs.org/packages');
      domainInput?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      domainInput?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      );
    });
    expect(machine.hostPatches.at(-1)).toEqual({
      network: {
        mode: 'allowlist',
        allowLocalBinding: true,
        allowedDomains: ['api.github.com', 'registry.npmjs.org'],
      },
    });
  });

  it('does not render an empty settings card in Full access when no reviewer model is saved', async () => {
    await initI18n('en');
    capabilities.current = { status: 'ready', models: [] };
    harness.select('machine-a');
    mockSorbet.applyHostSettings({ network: { mode: 'open' } }, true);

    await act(async () => {
      root.render(<PermissionsPanel />);
    });
    expect(container.querySelector('[role="radiogroup"][aria-label="Network"]')).not.toBeNull();

    await act(async () => {
      card('Full access').click();
    });
    expect(container.querySelector('[role="radiogroup"][aria-label="Network"]')).toBeNull();
    expect(container.querySelector('[role="radiogroup"][aria-label="File access"]')).toBeNull();
    // Only the autonomy radiogroup remains — no empty rows card underneath.
    expect(container.querySelectorAll('[role="radiogroup"]')).toHaveLength(1);
    const panelChildren = container.firstElementChild?.children ?? [];
    expect(panelChildren).toHaveLength(2);
  });

  it('renders local runtimes & gateways separately from custom endpoints and connects detected loopback gateways', async () => {
    await initI18n('en');
    machine.createdEndpoints.length = 0;
    machine.localScans = 0;
    harness.select('machine-a');
    mockSorbet.applyRemote({
      customs: [
        {
          id: 'local-ollama-1',
          name: 'Ollama',
          protocol: 'openai-completions',
          baseUrl: 'http://127.0.0.1:11434/v1',
          authMode: 'none',
          kind: 'local',
          presetId: 'ollama',
          models: [{ id: 'qwen2.5:14b' }],
        },
        {
          id: 'remote-gw-1',
          name: 'Remote Relay',
          protocol: 'anthropic-messages',
          baseUrl: 'https://relay.example.com',
          authMode: 'api_key',
          kind: 'custom',
          models: [],
        },
      ],
      localProbeResults: [
        {
          presetId: 'magpie',
          name: 'Magpie',
          category: 'gateway',
          defaultProtocol: 'openai-responses',
          defaultBaseUrl: 'http://127.0.0.1:3425/v1',
          protocolOptions: [
            { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:3425/v1' },
            { protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:3425' },
          ],
          defaultAuthMode: 'optional',
          status: 'online',
          discoveredModelCount: 3,
        },
        {
          presetId: 'litellm',
          name: 'LiteLLM Proxy',
          category: 'gateway',
          defaultProtocol: 'openai-completions',
          defaultBaseUrl: 'http://127.0.0.1:4000/v1',
          protocolOptions: [
            { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:4000/v1' },
          ],
          defaultAuthMode: 'optional',
          status: 'requires_auth',
        },
      ],
    });

    await act(async () => {
      root.render(<ProvidersPanel />);
    });

    const text = container.textContent ?? '';
    expect(text).toContain('Local runtimes & gateways');
    expect(text).toContain('No key needed');
    expect(text).toContain('Running · 3 models');
    expect(text).toContain('Running · API key required');
    // Ollama must appear once (only under Local, never duplicated under Custom).
    expect(text.match(/http:\/\/127\.0\.0\.1:11434\/v1/g)).toHaveLength(1);

    const connectButtons = Array.from(container.querySelectorAll('button')).filter(
      (button) => button.textContent?.trim() === 'Connect'
    );
    expect(connectButtons.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      connectButtons[0]?.click();
    });
    expect(machine.createdEndpoints[0]).toMatchObject({
      name: 'Magpie',
      protocol: 'openai-responses',
      baseUrl: 'http://127.0.0.1:3425/v1',
      authMode: 'optional',
      kind: 'local',
      presetId: 'magpie',
    });

    // LiteLLM detected with requires_auth should connect with authMode: 'api_key'.
    await act(async () => {
      connectButtons[1]?.click();
    });
    expect(machine.createdEndpoints[1]).toMatchObject({
      name: 'LiteLLM Proxy',
      authMode: 'api_key',
      kind: 'local',
      presetId: 'litellm',
    });

    // Once any protocol option is saved, the detected service is owned by its
    // custom row: no second "Connect" row appears for the same Magpie.
    mockSorbet.applyRemote({
      customs: [
        ...mockSorbet.getState().customs,
        {
          id: 'local-magpie-openai',
          name: 'Magpie',
          protocol: 'openai-responses',
          baseUrl: 'http://127.0.0.1:3425/v1',
          authMode: 'optional',
          kind: 'local',
          presetId: 'magpie',
          models: [],
        },
      ],
    });
    await act(async () => {
      root.render(<ProvidersPanel />);
    });
    expect(container.textContent).toContain('http://127.0.0.1:3425/v1');
    expect(container.textContent).not.toContain('Running · 3 models');
    expect(container.textContent).toContain('Running · API key required');
  });

  it('uses brand glyphs for local runtime presets and keeps the letter fallback for unknown ones', async () => {
    await act(async () => {
      root.render(
        <>
          <ProviderMark
            provider={{ id: 'lm-studio', name: 'LM Studio', mark: 'L', tint: '#64748b' }}
          />
          <ProviderMark provider={{ id: 'magpie', name: 'Magpie', mark: 'M', tint: '#64748b' }} />
          <ProviderMark
            provider={{ id: 'custom-gateway', name: 'Gateway', mark: 'G', tint: '#64748b' }}
          />
        </>
      );
    });
    const marks = [...container.children].map((mark) => mark.textContent);
    expect(marks).toEqual(['', '', 'G']);
    expect(container.querySelectorAll('svg')).toHaveLength(2);
  });

  it('keeps overridden OAuth-only official providers visible and allows restoring even when overridden flag is omitted', async () => {
    await initI18n('en');
    machine.endpointOverrides.length = 0;
    harness.select('machine-a');
    mockSorbet.applyRemote({
      authenticationMethods: [],
      configurableEndpoints: [
        {
          providerId: 'openai-codex',
          supported: ['openai'],
          required: false,
          current: { apiType: 'openai', baseUrl: 'http://127.0.0.1:8317/v1' },
          overridden: true,
        },
      ],
    });

    await act(async () => {
      root.render(<ProvidersPanel />);
    });

    expect(container.textContent).toContain('openai-codex');
    expect(container.textContent).toContain('http://127.0.0.1:8317/v1');
    const overrideBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Custom gateway URL for openai-codex"]'
    );
    expect(overrideBtn).not.toBeNull();
  });

  it('supports inline official provider endpoint override and restore', async () => {
    await initI18n('en');
    machine.endpointOverrides.length = 0;
    harness.select('machine-a');
    mockSorbet.applyRemote({
      authenticationMethods: [
        {
          id: 'sorbet:anthropic:oauth',
          providerId: 'anthropic',
          providerName: 'Anthropic',
          type: 'oauth',
          name: 'Claude Pro/Max',
          isCustom: false,
        },
      ],
      configurableEndpoints: [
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

    await act(async () => {
      root.render(<ProvidersPanel />);
    });

    expect(container.textContent).toContain('Custom gateway');
    expect(container.textContent).toContain('http://127.0.0.1:3425');

    const overrideBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Custom gateway URL for Anthropic"]'
    );
    expect(overrideBtn).not.toBeNull();
    await act(async () => {
      overrideBtn?.click();
    });

    const resetBtn = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Restore official URL'
    );
    expect(resetBtn).toBeDefined();
    await act(async () => {
      resetBtn?.click();
    });
    expect(machine.endpointOverrides.at(-1)).toEqual({
      providerId: 'anthropic',
      action: 'reset',
    });
  });

  it('supports ARIA APG roving tabIndex and arrow-key navigation on Autonomy and Segmented radiogroups', async () => {
    await initI18n('en');
    mockSorbet.applyHostSettings({ sandboxMode: 'workspace-write' }, true);
    await act(async () => {
      root.render(<PermissionsPanel />);
    });

    const autonomyGroup = container.querySelector('[role="radiogroup"][aria-label="Autonomy"]')!;
    const autonomyRadios = [...autonomyGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(autonomyRadios.map((r) => r.tabIndex)).toEqual([0, -1, -1]);

    await act(async () => {
      autonomyRadios[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
      );
    });
    expect(autonomyRadios[1]!.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(autonomyRadios[1]);

    const networkGroup = container.querySelector('[role="radiogroup"][aria-label="Network"]')!;
    const networkRadios = [...networkGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    // 'open' (index 1) is active, so it owns tabIndex=0
    expect(networkRadios.map((r) => r.tabIndex)).toEqual([-1, 0]);
    await act(async () => {
      networkRadios[1]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true })
      );
    });
    expect(machine.hostPatches.at(-1)).toEqual({
      network: { mode: 'allowlist', allowLocalBinding: true },
    });
    expect(document.activeElement).toBe(networkRadios[0]);
  });

  it('exposes WCAG 2.2 Pause/Play control, tablist semantics, device aria-pressed, and keyboard OpenAI toggle in Spotlight', async () => {
    await initI18n('en');
    await act(async () => {
      root.render(
        <LodyAgentSpotlightDialog open={true} onOpenChange={() => {}} onConfigure={() => {}} />
      );
    });

    const dialog = document.body.querySelector('[data-lody-dialog-content]')!;
    const pauseBtn = dialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Pause preview"], button[aria-label="Play preview"]'
    );
    expect(pauseBtn).not.toBeNull();
    const initialPressed = pauseBtn!.getAttribute('aria-pressed');
    await act(async () => {
      pauseBtn!.click();
    });
    expect(pauseBtn!.getAttribute('aria-pressed')).not.toBe(initialPressed);

    // Keyboard sign-in AND disconnect on OpenAI row
    const signInBtn = [...dialog.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Sign in'
    )!;
    await act(async () => {
      signInBtn.click();
    });
    const disconnectBtn = [...dialog.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Disconnect'
    );
    expect(disconnectBtn).toBeDefined();
    await act(async () => {
      disconnectBtn!.click();
    });
    expect(
      [...dialog.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Sign in')
    ).toBe(true);

    // Tablist ARIA roles & arrow key navigation
    const tablist = dialog.querySelector('[role="tablist"][aria-label="Lody Agent"]');
    expect(tablist).not.toBeNull();
    const tabs = [...tablist!.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    await act(async () => {
      tabs[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })
      );
    });
    // End selects Devices tab
    expect(tabs.at(-1)?.getAttribute('aria-selected')).toBe('true');
    const deviceButtons = [...dialog.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')];
    // Pause button + 2 device buttons
    expect(deviceButtons.length).toBeGreaterThanOrEqual(3);
  });

  it('marks Harness with data-native-tab-scope, formats unnamed devices, and supports DeviceSwitcher keyboard menu navigation', async () => {
    await initI18n('en');
    const unnamedProjected = machineToDevice(
      {
        id: 'raw-machine-uuid-123' as Parameters<typeof machineToDevice>[0]['id'],
        name: '   ',
        os: 'linux',
        cliVersion: '0.80.0',
      } as Parameters<typeof machineToDevice>[0],
      'online'
    );
    expect(unnamedProjected.unnamed).toBe(true);

    deviceRows.rows = [
      unnamedProjected,
      {
        id: 'machine-b',
        name: 'Studio Server',
        kind: 'server',
        status: 'online',
        os: 'Linux',
        host: 'studio.local',
        version: '0.80.0',
      },
    ];
    harness.finish(unnamedProjected.id);

    await act(async () => {
      root.render(
        <MotionConfig reducedMotion="always">
          <Harness />
        </MotionConfig>
      );
    });

    expect(container.querySelector('[data-native-tab-scope]')).not.toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    expect(trigger.textContent).toContain('Unnamed device');
    expect(trigger.textContent).not.toContain('raw-machine-uuid-123');

    trigger.focus();
    await act(async () => {
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
      );
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
    });

    const menu = container.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu).not.toBeNull();
    const menuItems = [...menu.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')];
    expect(menuItems).toHaveLength(3);
    expect(document.activeElement).toBe(menuItems[0]);

    await act(async () => {
      menu.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement).toBe(menuItems[1]);

    await act(async () => {
      menu.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement).toBe(menuItems[2]);

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement).toBe(trigger);
  });
});
