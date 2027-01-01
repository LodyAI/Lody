// @vitest-environment jsdom
/**
 * A machine publishes the Sorbet store capabilities from its own daemon and the
 * `Remote` pair only from an encrypted workspace. A browser in a plaintext
 * workspace therefore sees a current daemon that serves nobody but itself, which
 * is neither an old daemon nor an empty machine.
 */
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { Provider, createStore } from 'jotai';
import type { MachineAcpAuthenticationArgs } from '../src/hooks/use-machine-acp-authentication';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { WorkspaceHarness } from '../src/components/harness/workspace-harness';
import {
  developerModeEnabledAtom,
  lodyAgentBetaEnabledAtom,
  settingsDialogOpenAtom,
} from '../src/atoms/settings';
import { firstChatIntentAtom } from '../src/atoms/chat-landing-draft';
import { Harness } from '../src/components/harness';
import { getAllProviderSetupsAtom } from '../src/atoms/agents';
import type { PrimitiveAtom } from 'jotai';
import type { ProviderSetupTask } from '@lody/shared';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultStore } from 'jotai';
import type { AgentConfigMeta, AgentConfigId, MachineId, MachineViewMeta } from '@lody/shared';

import { localMachineIdAtom } from '../src/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '../src/atoms/runtime';
import { Setup } from '../src/components/harness/setup';
import { Settings } from '../src/components/harness/settings';
import {
  ModelsPanel,
  PermissionsPanel,
  PluginsPanel,
  ProvidersPanel,
  modelGroups,
} from '../src/components/harness/panels';
import {
  SorbetBridge,
  sorbetStoreAccess,
  supportsSorbetEndpointEdit,
  supportsSorbetHostSettings,
  supportsSorbetHostSettingsLocale,
  supportsSorbetPlugins,
  supportsSorbetProviderAccounts,
  useSorbetActions,
  useSorbetHostSettings,
  useSorbetState,
  type SorbetActions,
  type SorbetHostSettingsState,
  type SorbetState,
} from '../src/components/harness/sorbet';
import {
  connectedProviderNames,
  defaultDerivedAccountName,
  derivedAccountRows,
  providerRows,
  resolveAllowedAccountMethods,
} from '../src/components/harness/catalog';
import { createTestQueryClient } from '../src/lib/query-client';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { getMachineRoomId } from '@lody/shared';
import { initI18n } from '../src/i18n';
import { getHarness, harness } from '../src/components/harness/store';

interface ObservedSorbet {
  state: SorbetState | null;
  host: SorbetHostSettingsState | null;
  actions: SorbetActions | null;
}

function SorbetProbe({ out }: { out: ObservedSorbet }) {
  out.state = useSorbetState();
  out.host = useSorbetHostSettings();
  out.actions = useSorbetActions();
  return null;
}

const machineId = 'e20474f8-cbe8-4541-836c-0dd97332bd46' as MachineId;
const otherMachineId = 'other-machine' as MachineId;

/** Local-only store capabilities: what a current daemon publishes in a plaintext workspace. */
const PLAINTEXT_DAEMON = { sorbetCredentials: 2, sorbetProviders: 3, sorbetHostSettings: 1 };
/** The same daemon in an encrypted workspace. */
const ENCRYPTED_DAEMON = {
  ...PLAINTEXT_DAEMON,
  sorbetCredentialsRemote: 2,
  sorbetProvidersRemote: 3,
  sorbetHostSettingsRemote: 1,
};

function machine(overrides: Partial<MachineViewMeta> = {}): MachineViewMeta {
  return {
    id: machineId,
    name: 'MyMac',
    cliVersion: '0.60.0',
    os: 'darwin',
    sessions: [],
    raceLimits: {},
    protocolCapabilities: PLAINTEXT_DAEMON,
    ...overrides,
  } as MachineViewMeta;
}

const lodyAgent = {
  id: 'sorbet-config' as AgentConfigId,
  machineId,
  name: 'Lody Agent',
  description: undefined,
  cliType: 'builtin',
  agentType: 'sorbet',
  env: {},
} as AgentConfigMeta;

/**
 * The bridge's boundary: the active runtime's Sorbet RPCs, the machine index
 * and the local-machine identity. Everything above them — the store, the status
 * decisions, the panels — is the real code under test. Both atoms stay writable
 * for the whole file: a derived one would cache the first answer here.
 */
const mounted = vi.hoisted(() => ({
  machine: null as unknown,
  emptyRows: {},
  calls: [] as string[],
  configs: [] as unknown[],
  setups: [] as unknown[],
  availableModels: [] as { id: string }[],
  showDevices: false,
  selected: '',
  create: async (_config: unknown) => {},
  retry: async (_id: string) => {},
  removeSetup: async (_id: string) => {},
  probe: async () => ({ success: true }),
  authTargets: [] as MachineAcpAuthenticationArgs[],
  authPromise: null as null | (() => Promise<unknown>),
  /** The rows a machine published into its Machine Flock, keyed by machine id. */
  rowsByMachineId: {} as Record<string, unknown>,
  rowsVersion: 0,
}));

const authenticationMethods = [
  {
    id: 'sorbet:anthropic:oauth',
    providerId: 'anthropic',
    providerName: 'Anthropic',
    type: 'oauth' as const,
    name: 'Claude subscription',
    isCustom: false,
  },
  {
    id: 'sorbet:anthropic:api_key',
    providerId: 'anthropic',
    providerName: 'Anthropic',
    type: 'api_key' as const,
    name: 'API key',
    isCustom: false,
  },
  {
    id: 'sorbet:openai:oauth',
    providerId: 'openai',
    providerName: 'OpenAI',
    type: 'oauth' as const,
    name: 'ChatGPT',
    isCustom: false,
  },
  ...['xiaomi', 'xiaomi-token-plan-cn', 'zai', 'new-provider'].map((providerId) => ({
    id: providerId === 'new-provider' ? 'opaque-key-method' : `sorbet:${providerId}:api_key`,
    providerId,
    providerName: providerId,
    type: 'api_key' as const,
    name: 'API key',
    isCustom: false,
  })),
];

const runtime = {
  requestLocalSorbetCredentials: async (_machineId: string, request: { method: string }) => {
    mounted.calls.push(request.method);
    return {
      type: 'sorbet/credentials-list',
      credentials: [{ providerId: 'anthropic', type: 'oauth' }],
      authenticationMethods,
    };
  },
  requestLocalSorbetProviders: async (_machineId: string, request: { method: string }) => {
    mounted.calls.push(request.method);
    if (request.method === 'sorbet/providers-list') {
      return {
        type: 'sorbet/providers-list',
        providers: [
          {
            id: 'gateway',
            name: 'Acme Gateway',
            protocol: 'openai-completions',
            baseUrl: 'https://gateway.example.com/v1',
            models: [],
          },
        ],
      };
    }
    return { type: 'sorbet/models-list', models: [] };
  },
  requestLocalSorbetHostSettings: async () => {
    mounted.calls.push('sorbet/host-settings-get');
    return { type: 'sorbet/host-settings-get', settings: {} };
  },
};

vi.mock('@/atoms/runtime', async (importOriginal) => {
  const { atom } = await import('jotai');
  return {
    ...(await importOriginal<typeof import('../src/atoms/runtime')>()),
    activeWorkspaceRuntimeAtom: atom(null as unknown),
  };
});

vi.mock('@/atoms/local-probe', async (importOriginal) => {
  const { atom } = await import('jotai');
  return {
    ...(await importOriginal<typeof import('../src/atoms/local-probe')>()),
    localMachineIdAtom: atom(null as string | null),
  };
});

vi.mock('@/components/harness/machines', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/harness/machines')>()),
  useHarnessDevices: () => ({
    devices: mounted.showDevices
      ? [{ id: mounted.selected || machineId, name: 'MyMac', kind: 'laptop', status: 'online' }]
      : [],
    machines: new Map([[mounted.selected || machineId, mounted.machine]]),
    activeDevice: mounted.selected || machineId,
    select: () => {},
    isLoading: false,
  }),
  useActiveDevice: () => ({
    device: { id: machineId, name: 'MyMac', kind: 'laptop', status: 'online' },
    devices: [],
  }),
}));

vi.mock('@/hooks/use-machine-flock-agent-configs', () => ({
  useMachineFlockAgentConfigsForMachineIds: () => {},
}));

/**
 * The bridge's second source: the rows a machine published about its own store.
 * Everything between that read and the drawn panel is the real code under test.
 */
vi.mock('@/hooks/use-machine-flock-rows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/hooks/use-machine-flock-rows')>()),
  useMachineFlockRows: (machineId: string | null | undefined) => {
    // Identity churn matching the real projection: every write rebuilds the whole map.
    void mounted.rowsVersion;
    const rows = (machineId ? mounted.rowsByMachineId[machineId] : undefined) ?? mounted.emptyRows;
    return { ...rows } as never;
  },
}));

/** One stable atom per read: a fresh atom would resubscribe on every render. */
vi.mock('@/atoms/agents', async () => {
  const { atom } = await import('jotai');
  const configs = atom(() => mounted.configs);
  return {
    getAgentConfigsByMachineAtomFamily: () => configs,
    getAllAgentConfigAtom: configs,
    cmdPatchAgentConfigAtom: atom(null),
    getAllProviderSetupsAtom: atom([]),
    cmdCreateProviderSetupAtom: atom(null, (_get, _set, config) => mounted.create(config)),
    cmdRetryProviderSetupAtom: atom(null, (_get, _set, id) => mounted.retry(id)),
    deleteProviderSetupAtom: atom(null, (_get, _set, id: string) => mounted.removeSetup(id)),
  };
});

vi.mock('@/hooks/use-refresh-machine-acp-capabilities', () => ({
  useRefreshMachineAcpCapabilities: () => () => mounted.probe(),
}));

vi.mock('@/components/harness/device-capabilities', () => ({
  useDeviceCapabilities: () => ({
    status: 'ready',
    models: mounted.availableModels,
    capability: undefined,
    modelOption: undefined,
    effortOption: undefined,
  }),
}));

vi.mock('@/hooks/use-workspace-mcp-catalog', () => ({
  useWorkspaceMcpCatalog: () => ({ servers: [], synced: true }),
  useWorkspaceMcpCatalogActions: () => ({ upsert: async () => {}, remove: async () => {} }),
}));

vi.mock('@/hooks/use-machine-acp-authentication', () => ({
  useMachineAcpAuthentication: () => ({
    startAuthentication: (args: MachineAcpAuthenticationArgs) => {
      mounted.authTargets.push(args);
      return {
        requestId: 'pending-auth',
        promise: mounted.authPromise ? mounted.authPromise() : new Promise(() => {}),
      };
    },
    cancelAuthentication: async () => {},
    submitAuthorizationCode: async () => {},
    submitAuthenticationInput: async () => {},
  }),
}));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (!('ResizeObserver' in globalThis)) {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;
}

describe('sorbetStoreAccess', () => {
  it('reads its own machine over the direct capabilities', () => {
    expect(sorbetStoreAccess(machine(), machineId)).toBe('store');
  });

  it('reads a remote machine once the workspace advertises the remote capabilities', () => {
    expect(
      sorbetStoreAccess(machine({ protocolCapabilities: ENCRYPTED_DAEMON }), otherMachineId)
    ).toBe('store');
  });

  it('separates a current daemon behind a plaintext workspace from an old daemon', () => {
    expect(sorbetStoreAccess(machine(), otherMachineId)).toBe('needs-encryption');
    expect(
      sorbetStoreAccess(
        machine({ protocolCapabilities: { sorbetCredentials: 1, sorbetProviders: 1 } }),
        otherMachineId
      )
    ).toBe('outdated');
    expect(sorbetStoreAccess(machine({ protocolCapabilities: {} }), otherMachineId)).toBe(
      'outdated'
    );
  });
});

describe('an unreadable machine store', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let queryClient: QueryClient;
  let observed: ObservedSorbet;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    harness.reset();
    queryClient = createTestQueryClient();
    observed = { state: null, host: null, actions: null };
    mounted.calls.length = 0;
    mounted.machine = machine();
    mounted.configs = [lodyAgent];
    mounted.rowsByMachineId = {};
    mounted.rowsVersion = 0;
    getDefaultStore().set(activeWorkspaceRuntimeAtom, runtime);
    getDefaultStore().set(localMachineIdAtom, null);
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    queryClient.clear();
    container.remove();
    mounted.rowsByMachineId = {};
    mounted.rowsVersion = 0;
  });

  /** Mount and let the bridge's parallel queries settle; `loading` is the only wait signal. */
  const render = async (node: ReactNode) => {
    root = createRoot(container);
    await act(async () => {
      root?.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
    });
    for (let turn = 0; turn < 20 && observed.state?.status === 'loading'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  };

  /** Mount one button that runs a bridge action and wait until that action settles. */
  const renderAction = async (label: string, run: (actions: SorbetActions) => Promise<void>) => {
    const finished = { current: false };
    function ActionButton() {
      const actions = useSorbetActions();
      return (
        <button
          type="button"
          onClick={() => {
            void run(actions).finally(() => {
              finished.current = true;
            });
          }}
        >
          {label}
        </button>
      );
    }
    await render(
      <SorbetBridge>
        <SorbetProbe out={observed} />
        <ActionButton />
      </SorbetBridge>
    );
    await act(async () => {
      container.querySelector('button')?.click();
      for (let turn = 0; turn < 20 && !finished.current; turn += 1) {
        await Promise.resolve();
      }
    });
    expect(finished.current).toBe(true);
  };

  it('reports the workspace before reaching for RPC the machine does not answer', async () => {
    await render(
      <SorbetBridge>
        <SorbetProbe out={observed} />
        <span>surface</span>
      </SorbetBridge>
    );

    expect(observed.state?.status).toBe('unreachable');
    expect(mounted.calls).toEqual([]);
    expect(observed.state?.credentials).toEqual({});
    expect(observed.state?.customs).toEqual([]);
  });

  it('reads the same machine from its own host', async () => {
    getDefaultStore().set(localMachineIdAtom, machineId);
    await render(
      <SorbetBridge>
        <SorbetProbe out={observed} />
        <span>surface</span>
      </SorbetBridge>
    );
    expect(observed.state?.status).toBe('ready');
    expect(mounted.calls).toContain('sorbet/credentials-list');
    expect(mounted.calls).toContain('sorbet/providers-list');
  });

  it('reads a remote machine once the workspace advertises the remote capabilities', async () => {
    mounted.machine = machine({ protocolCapabilities: ENCRYPTED_DAEMON });
    await render(
      <SorbetBridge>
        <SorbetProbe out={observed} />
        <span>surface</span>
      </SorbetBridge>
    );
    expect(observed.state?.status).toBe('ready');
    expect(Object.keys(observed.state?.credentials ?? {})).toEqual(['anthropic']);
    expect(observed.state?.customs.map((custom) => custom.name)).toEqual(['Acme Gateway']);
  });

  it('does not claim an endpoint list it could not read', async () => {
    await render(
      <SorbetBridge>
        <SorbetProbe out={observed} />
        <ProvidersPanel />
      </SorbetBridge>
    );

    const text = container.textContent ?? '';
    expect(text).toContain('Endpoints on this machine cannot be read from this app.');
    expect(text).not.toContain('No endpoints yet');
    const add = [...container.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Add endpoint'
    );
    expect(add?.hasAttribute('disabled')).toBe(true);
  });

  it('deletes a custom endpoint through the machine provider RPC', async () => {
    getDefaultStore().set(localMachineIdAtom, machineId);
    const deleted: string[] = [];
    getDefaultStore().set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      requestLocalSorbetProviders: async (
        id: string,
        request: { method: string; params?: { providerId?: string } }
      ) => {
        if (request.method === 'sorbet/providers-delete') {
          deleted.push(request.params?.providerId ?? '');
          return { type: 'sorbet/providers-delete' };
        }
        return runtime.requestLocalSorbetProviders(id, request);
      },
    } as never);

    await renderAction('delete', (actions) => actions.deleteEndpoint('gateway'));

    expect(deleted).toEqual(['gateway']);
  });

  it('disconnects a provider through the machine credentials RPC', async () => {
    getDefaultStore().set(localMachineIdAtom, machineId);
    const loggedOut: string[] = [];
    getDefaultStore().set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      requestLocalSorbetCredentials: async (
        id: string,
        request: { method: string; params?: { providerId?: string } }
      ) => {
        if (request.method === 'sorbet/credentials-logout') {
          loggedOut.push(request.params?.providerId ?? '');
          return { type: 'sorbet/credentials-logout' };
        }
        return runtime.requestLocalSorbetCredentials(id, request);
      },
    } as never);

    await renderAction('disconnect', (actions) => actions.disconnect('anthropic'));

    expect(loggedOut).toEqual(['anthropic']);
  });

  it('exposes credentialsFetching and modelsFetching while store queries are in flight', async () => {
    getDefaultStore().set(localMachineIdAtom, machineId);
    const credsDeferred = Promise.withResolvers<unknown>();
    const modelsDeferred = Promise.withResolvers<unknown>();
    getDefaultStore().set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      requestLocalSorbetCredentials: async (
        id: string,
        request: { method: string; params?: { configId?: string } }
      ) => {
        if (request.method === 'sorbet/credentials-list' && request.params?.configId) {
          return credsDeferred.promise;
        }
        return runtime.requestLocalSorbetCredentials(id, request);
      },
      requestLocalSorbetProviders: async (id: string, request: { method: string }) => {
        if (request.method === 'sorbet/models-list') {
          return modelsDeferred.promise;
        }
        return runtime.requestLocalSorbetProviders(id, request);
      },
    } as never);

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <SorbetBridge>
            <SorbetProbe out={observed} />
            <span>surface</span>
          </SorbetBridge>
        </QueryClientProvider>
      );
    });
    for (let turn = 0; turn < 10 && !observed.state?.credentialsFetching; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(observed.state?.credentialsFetching).toBe(true);
    expect(observed.state?.modelsFetching).toBe(true);

    await act(async () => {
      credsDeferred.resolve({
        type: 'sorbet/credentials-list',
        credentials: [{ providerId: 'openai-codex', type: 'oauth' }],
      });
      await credsDeferred.promise;
      for (let turn = 0; turn < 10 && observed.state?.credentialsFetching; turn += 1) {
        await Promise.resolve();
      }
    });

    expect(observed.state?.status).toBe('ready');
    expect(observed.state?.credentialsFetching).toBe(false);
    expect(observed.state?.modelsFetching).toBe(true);

    await act(async () => {
      modelsDeferred.resolve({ type: 'sorbet/models-list', models: [] });
      await modelsDeferred.promise;
      for (let turn = 0; turn < 10 && observed.state?.modelsFetching; turn += 1) {
        await Promise.resolve();
      }
    });

    expect(observed.state?.modelsFetching).toBe(false);
  });

  it('keeps disconnect pending until the post-logout store re-read settles on success and failure', async () => {
    getDefaultStore().set(localMachineIdAtom, machineId);
    let logoutAttempt = 0;
    let credentialsRereadDeferred: ReturnType<typeof Promise.withResolvers<unknown>> | null = null;
    getDefaultStore().set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      requestLocalSorbetCredentials: async (
        id: string,
        request: { method: string; params?: { configId?: string; providerId?: string } }
      ) => {
        if (request.method === 'sorbet/credentials-logout') {
          logoutAttempt += 1;
          credentialsRereadDeferred = Promise.withResolvers<unknown>();
          if (logoutAttempt === 2) {
            throw new Error('logout boom');
          }
          return { type: 'sorbet/credentials-logout' };
        }
        if (
          request.method === 'sorbet/credentials-list' &&
          request.params?.configId &&
          credentialsRereadDeferred
        ) {
          return credentialsRereadDeferred.promise;
        }
        return runtime.requestLocalSorbetCredentials(id, request);
      },
    } as never);

    await render(
      <SorbetBridge>
        <SorbetProbe out={observed} />
        <span>surface</span>
      </SorbetBridge>
    );

    // Success case: stays pending until the post-logout credentials re-read finishes.
    let settled = false;
    let successPromise!: Promise<void>;
    await act(async () => {
      successPromise = observed.actions!.disconnect('anthropic').finally(() => {
        settled = true;
      });
      for (let turn = 0; turn < 10; turn += 1) {
        await Promise.resolve();
      }
    });
    expect(settled).toBe(false);
    await act(async () => {
      credentialsRereadDeferred?.resolve({ type: 'sorbet/credentials-list', credentials: [] });
      await successPromise;
    });
    expect(settled).toBe(true);

    // Failure case: waits for reconciliation re-read, then rethrows the original logout error.
    let caught: unknown = null;
    let failureSettled = false;
    let failurePromise!: Promise<void>;
    await act(async () => {
      failurePromise = observed
        .actions!.disconnect('anthropic')
        .catch((error: unknown) => {
          caught = error;
        })
        .finally(() => {
          failureSettled = true;
        });
      for (let turn = 0; turn < 10; turn += 1) {
        await Promise.resolve();
      }
    });
    expect(failureSettled).toBe(false);
    await act(async () => {
      credentialsRereadDeferred?.resolve({ type: 'sorbet/credentials-list', credentials: [] });
      await failurePromise;
    });
    expect(failureSettled).toBe(true);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('logout boom');
  });

  it('does not ask for a provider before a model list it could not read', async () => {
    await render(
      <SorbetBridge>
        <ModelsPanel />
      </SorbetBridge>
    );

    const text = container.textContent ?? '';
    expect(text).toContain('Models on this machine cannot be read from this app.');
    expect(text).not.toContain('Connect a provider first');
  });

  it('blocks setup when provider readiness cannot be read', async () => {
    await render(
      <SorbetBridge>
        <Setup />
      </SorbetBridge>
    );

    expect(container.textContent).toContain('This app cannot read this machine’s connections');
    const next = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.trim().startsWith('Continue')
    );
    expect(next?.hasAttribute('disabled')).toBe(true);
  });

  it('keeps review blocked after the presentation timer when required readiness is unreadable', async () => {
    vi.useFakeTimers();
    try {
      harness.step(4);
      await render(
        <SorbetBridge>
          <Setup />
        </SorbetBridge>
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      const finish = [...container.querySelectorAll('button')].find((button) =>
        button.textContent?.includes('Open chat')
      );
      expect(finish?.disabled).toBe(true);
      expect(container.textContent).toContain('Workspace MCP servers read');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { alreadyOnChat: true, step: 4 },
    { alreadyOnChat: false, step: 4 },
    // One connected provider is enough: the remaining steps only tune defaults.
    { alreadyOnChat: true, step: 0 },
    { alreadyOnChat: false, step: 0 },
  ])(
    'opens the configured chat without losing an existing chat address (already on chat: $alreadyOnChat, from step $step)',
    async ({ alreadyOnChat, step }) => {
      vi.useFakeTimers();
      try {
        mounted.availableModels = [{ id: 'fixture' }];
        mounted.showDevices = true;
        const store = getDefaultStore();
        store.set(developerModeEnabledAtom, true);
        store.set(lodyAgentBetaEnabledAtom, true);
        store.set(activeWorkspaceRuntimeAtom, {
          ...runtime,
          workspaceSlug: 'acme',
          workspaceId: 'workspace',
        } as never);
        store.set(localMachineIdAtom, machineId);
        store.set(settingsDialogOpenAtom, true);
        store.set(firstChatIntentAtom, null);
        harness.step(4);
        const rootRoute = createRootRoute({ component: WorkspaceHarness });
        const chat = createRoute({ getParentRoute: () => rootRoute, path: '/$workspaceName/chat' });
        const settings = createRoute({
          getParentRoute: () => rootRoute,
          path: '/$workspaceName/settings/lody-agent',
        });
        const initial = alreadyOnChat
          ? '/acme/chat?context=local&machine=machine-a&project=my-project&pinSection=section-a'
          : '/acme/settings/lody-agent';
        const history = createMemoryHistory({ initialEntries: [initial] });
        const router = createRouter({
          history,
          routeTree: rootRoute.addChildren([chat, settings]),
        });
        await router.load();
        await render(<RouterProvider router={router} />);
        // The wizard stays open once started, back on the providers step too.
        await act(async () => harness.step(step));
        for (let i = 0; i < 5; i++)
          await act(async () => {
            await vi.advanceTimersByTimeAsync(300);
          });
        const button = [...container.querySelectorAll('button')].find(
          (el) => el.textContent?.trim() === 'Open chat'
        )!;
        if (!alreadyOnChat) {
          vi.spyOn(router, 'navigate').mockRejectedValueOnce(Error('navigation failed'));
          await act(async () => button.click());
          expect(container.querySelector('[role="alert"]')?.textContent).toContain(
            'Could not open chat'
          );
          expect(getHarness().setupDone).toBe(false);
          expect(store.get(firstChatIntentAtom)).toBeNull();
          expect(store.get(settingsDialogOpenAtom)).toBe(true);
        }
        await act(async () => button.click());
        expect(history.location.href).toBe(alreadyOnChat ? initial : '/acme/chat');
        expect(store.get(firstChatIntentAtom)).toEqual({
          workspaceId: 'workspace',
          machineId,
          agentId: lodyAgent.id,
        });
        expect(getHarness().setupDone).toBe(true);
        expect(store.get(settingsDialogOpenAtom)).toBe(false);
      } finally {
        const store = getDefaultStore();
        store.set(developerModeEnabledAtom, false);
        store.set(lodyAgentBetaEnabledAtom, false);
        mounted.availableModels = [];
        mounted.showDevices = false;
        vi.useRealTimers();
      }
    }
  );

  it('does not render WorkspaceHarness when Lody Agent is disabled', async () => {
    const store = getDefaultStore();
    store.set(developerModeEnabledAtom, false);
    store.set(lodyAgentBetaEnabledAtom, false);
    const rootRoute = createRootRoute({ component: WorkspaceHarness });
    const history = createMemoryHistory({ initialEntries: ['/'] });
    const router = createRouter({ history, routeTree: rootRoute });
    await router.load();
    await render(<RouterProvider router={router} />);
    expect(container.textContent).toBe('');
  });
  it('recovers an invalid persisted wizard step', async () => {
    harness.step(-3);
    await render(
      <SorbetBridge>
        <Setup />
      </SorbetBridge>
    );
    expect(container.textContent).toContain('Connect a model provider');
  });

  it('does not blank and re-read the store when an unrelated Flock row changes', async () => {
    getDefaultStore().set(localMachineIdAtom, machineId);
    await render(
      <SorbetBridge>
        <SorbetProbe out={observed} />
        <ProvidersPanel />
      </SorbetBridge>
    );
    expect(observed.state?.status).toBe('ready');
    expect(observed.state?.authenticationStatus).toBe('ready');
    expect(container.textContent).toContain('Anthropic');
    const readsAfterMount = mounted.calls.length;

    // Simulate mergeMachineFlockMachineMeta projecting a fresh MachineViewMeta reference
    // on an unrelated Flock write (rate limits, local project, ACP capability).
    mounted.rowsVersion = 1;
    mounted.machine = machine();
    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <SorbetBridge>
            <SorbetProbe out={observed} />
            <ProvidersPanel />
          </SorbetBridge>
        </QueryClientProvider>
      );
      await Promise.resolve();
    });

    expect(mounted.calls.length).toBe(readsAfterMount);
    expect(observed.state?.status).toBe('ready');
    expect(observed.state?.authenticationStatus).toBe('ready');
    expect(observed.state?.authenticationMethods.length).toBeGreaterThan(0);
    expect(Object.keys(observed.state?.credentials ?? {})).toEqual(['anthropic']);
    expect(container.textContent).toContain('Anthropic');
  });

  it('reviews the provider row as unreadable rather than as none', async () => {
    harness.step(4);
    await render(
      <SorbetBridge>
        <Setup />
      </SorbetBridge>
    );

    const text = container.textContent ?? '';
    expect(text).toContain('Not readable from this app');
    expect(text).not.toContain('None connected');
  });
});

/**
 * A machine publishes what it read from its Sorbet store into its Machine Flock.
 * A plaintext workspace can read those rows even though it cannot ask the
 * machine, so the page shows the machine's own list — old and unchangeable, not
 * empty and not unknowable.
 */
describe('a machine that mirrors its Sorbet store', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let queryClient: QueryClient;
  let observed: ObservedSorbet;

  const mirroredAt = 1_700_000_000_000;

  /** One machine's published read: credentials, endpoints and the catalog. */
  function publishedStore(stamp: number) {
    const row = (key: unknown[], value: unknown) => ({ key, value });
    return {
      [JSON.stringify(['sorbetStore', 'credentials'])]: row(['sorbetStore', 'credentials'], {
        v: 1,
        mirroredAt: stamp,
        credentials: [
          { providerId: 'anthropic', type: 'oauth' },
          { providerId: 'gateway', type: 'api-key' },
        ],
      }),
      [JSON.stringify(['sorbetStore', 'providers'])]: row(['sorbetStore', 'providers'], {
        v: 1,
        mirroredAt: stamp,
        providers: [
          {
            id: 'gateway',
            name: 'Acme Gateway',
            protocol: 'openai-completions',
            baseUrl: 'https://gateway.example.com/v1',
            models: [{ id: 'meridian', name: 'Meridian' }],
          },
        ],
      }),
      [JSON.stringify(['sorbetStore', 'models'])]: row(['sorbetStore', 'models'], {
        v: 1,
        mirroredAt: stamp,
        models: [
          {
            selector: 'gateway/meridian',
            providerId: 'gateway',
            modelId: 'meridian',
            displayName: 'Meridian',
          },
        ],
      }),
    };
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    harness.reset();
    queryClient = createTestQueryClient();
    observed = { state: null, host: null, actions: null };
    mounted.calls.length = 0;
    mounted.machine = machine();
    mounted.configs = [lodyAgent];
    mounted.rowsByMachineId = { [machineId]: publishedStore(mirroredAt) };
    getDefaultStore().set(activeWorkspaceRuntimeAtom, runtime);
    getDefaultStore().set(localMachineIdAtom, null);
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    queryClient.clear();
    container.remove();
    mounted.rowsByMachineId = {};
  });

  const render = async (node: ReactNode) => {
    root = createRoot(container);
    await act(async () => {
      root?.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
    });
    for (let turn = 0; turn < 20 && observed.state?.status === 'loading'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  };

  it('draws the machine\u2019s own list without asking RPC it does not answer', async () => {
    await render(
      <SorbetBridge>
        <SorbetProbe out={observed} />
        <ProvidersPanel />
      </SorbetBridge>
    );

    const state = observed.state!;
    expect(state.status).toBe('mirrored');
    expect(state.mirroredAt).toBe(mirroredAt);
    expect(Object.keys(state.credentials)).toEqual(['anthropic', 'gateway']);
    expect(state.customs.map((custom) => custom.name)).toEqual(['Acme Gateway']);
    expect(state.models.map((model) => model.selector)).toEqual(['gateway/meridian']);
    expect(mounted.calls).toEqual([]);

    const text = container.textContent ?? '';
    expect(text).toContain('anthropic');
    expect(text).toContain('Acme Gateway');
    const labels = Array.from(container.querySelectorAll('*')).filter(
      (node) => node.childElementCount === 0
    );
    expect(text.split('Acme Gateway')).toHaveLength(2);
    expect(labels.some((node) => node.textContent === 'gateway')).toBe(false);
    expect(text).toContain('Meridian');
    expect(text).not.toContain('cannot be read from this app');
  });

  it('disables every write and says why, instead of offering a control that fails', async () => {
    await render(
      <SorbetBridge>
        <ProvidersPanel />
      </SorbetBridge>
    );

    const buttons = [...container.querySelectorAll('button')];
    const add = buttons.find((button) => button.textContent?.trim() === 'Add endpoint');
    const signIn = buttons.filter((button) => button.textContent?.trim() === 'Sign in');
    const refresh = buttons.find((button) =>
      button.getAttribute('aria-label')?.startsWith('Refresh models for')
    );
    const remove = buttons.find((button) =>
      button.getAttribute('aria-label')?.startsWith('Remove')
    );

    expect(add?.hasAttribute('disabled')).toBe(true);
    // A mirrored store has no live authentication inventory; it cannot invent sign-in choices.
    expect(signIn).toHaveLength(0);
    expect(refresh?.hasAttribute('disabled')).toBe(true);
    expect(remove?.hasAttribute('disabled')).toBe(true);
    expect(add?.getAttribute('title')).toContain('change it on the machine');
  });

  it('says how old the machine\u2019s read is rather than presenting it as live', async () => {
    const threeMinutesAgo = Date.now() - 3 * 60_000;
    mounted.rowsByMachineId = { [machineId]: publishedStore(threeMinutesAgo) };

    await render(
      <SorbetBridge>
        <ProvidersPanel />
      </SorbetBridge>
    );

    expect(container.textContent).toContain('Read-only · synced from MyMac 3 min ago');
  });

  it('counts a mirrored provider as connected for setup, but not as signable-in', async () => {
    await render(
      <SorbetBridge>
        <Setup />
      </SorbetBridge>
    );

    const footer = [...container.querySelectorAll('span')].map((span) => span.textContent ?? '');
    expect(footer).toContain('2 connected');
  });

  it('still asks the machine itself when this client can reach its store', async () => {
    getDefaultStore().set(localMachineIdAtom, machineId);

    await render(
      <SorbetBridge>
        <SorbetProbe out={observed} />
        <ProvidersPanel />
      </SorbetBridge>
    );

    expect(observed.state?.status).toBe('ready');
    expect(observed.state?.mirroredAt).toBeNull();
    expect(mounted.calls).toContain('sorbet/credentials-list');
  });

  it('keeps the old daemon\u2019s answer when no mirror was ever published', async () => {
    mounted.machine = machine({ protocolCapabilities: {} });
    mounted.rowsByMachineId = {};

    await render(
      <SorbetBridge>
        <SorbetProbe out={observed} />
        <ProvidersPanel />
      </SorbetBridge>
    );

    expect(observed.state?.status).toBe('unsupported');
    expect(container.textContent).toContain(
      'Endpoints on this machine cannot be read from this app.'
    );
  });
});

it('admits remote endpoint edits and host settings only at their operation versions', () => {
  const encrypted = machine({ protocolCapabilities: ENCRYPTED_DAEMON });
  expect(supportsSorbetEndpointEdit(encrypted, null)).toBe(true);
  expect(supportsSorbetHostSettings(encrypted, null)).toBe(true);
  const ordinary = machine({ protocolCapabilities: { ...PLAINTEXT_DAEMON, sorbetRemoteRpc: 1 } });
  expect(supportsSorbetEndpointEdit(ordinary, null)).toBe(true);
  expect(supportsSorbetHostSettings(ordinary, null)).toBe(true);
  const outdated = machine({ protocolCapabilities: { sorbetRemoteRpc: 1, sorbetProviders: 1 } });
  expect(supportsSorbetEndpointEdit(outdated, null)).toBe(false);
  expect(supportsSorbetHostSettings(outdated, null)).toBe(false);
});

describe('original provider onboarding', () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: ReturnType<typeof createStore>;
  let queryClient: QueryClient;
  const setupsAtom = getAllProviderSetupsAtom as PrimitiveAtom<ProviderSetupTask[]>;
  beforeEach(async () => {
    await initI18n('en');
    queryClient = createTestQueryClient();
    mounted.showDevices = true;
    mounted.selected = machineId;
    mounted.machine = machine({
      protocolCapabilities: {
        ...PLAINTEXT_DAEMON,
        providerSetup: 1,
        acpAuthenticationInteractions: 2,
        acpAuthenticationMethodSelection: 1,
      },
    });
    mounted.configs = [];
    mounted.authTargets = [];
    mounted.create = async () => {};
    mounted.retry = async () => {};
    mounted.removeSetup = async () => {};
    mounted.probe = async () => ({ success: true });
    harness.reset();
    harness.select(machineId);
    harness.finish();
    store = createStore();
    store.set(activeWorkspaceRuntimeAtom, runtime as never);
    store.set(localMachineIdAtom, machineId);
    store.set(machineMetaCacheAtom, { [getMachineRoomId(machineId)]: mounted.machine } as never);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    container.remove();
    mounted.showDevices = false;
    mounted.selected = '';
    vi.restoreAllMocks();
  });
  it('keeps the wizard and continues its original sign-in click on the pending config', async () => {
    let created: AgentConfigMeta | undefined;
    let resolveCreate!: () => void;
    mounted.create = async (config) => {
      created = config as AgentConfigMeta;
      await new Promise<void>((resolve) => {
        resolveCreate = resolve;
      });
    };
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <Harness />
          </Provider>
        </QueryClientProvider>
      )
    );
    expect(container.textContent).toContain('API key');
    const signIn = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Sign in'
    );
    expect(
      signIn?.disabled,
      Array.from(container.querySelectorAll('button'))
        .map((b) => b.textContent)
        .join('|')
    ).toBe(false);
    await act(async () => signIn?.click());
    expect(created?.machineId).toBe(machineId);
    expect(mounted.authTargets).toEqual([]);
    await act(async () => {
      store.set(setupsAtom, [
        {
          v: 1,
          id: created!.id,
          machineId,
          config: created!,
          status: 'awaiting-auth',
          attempt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ]);
      resolveCreate();
    });
    expect(mounted.authTargets.map(({ machineId, configId }) => ({ machineId, configId }))).toEqual(
      [{ machineId, configId: created!.id }]
    );
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    expect(mounted.authTargets).toHaveLength(1);
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    expect(mounted.authTargets).toHaveLength(1);
  });
  it('keeps a failed retry on the original row and retries the same pending config', async () => {
    const pending: ProviderSetupTask = {
      v: 1,
      id: lodyAgent.id,
      machineId,
      config: lodyAgent,
      status: 'failed',
      attempt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    store.set(setupsAtom, [pending]);
    mounted.create = async () => {
      throw new Error('Unexpected new config');
    };
    const retried: string[] = [];
    mounted.retry = async (id) => {
      retried.push(id);
      throw new Error('Synthetic retry failure');
    };
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Harness />
        </Provider>
      )
    );
    const signIn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Sign in'
      );
    await act(async () => signIn()?.click());
    expect(container.textContent).toContain('MyMac');
    expect(container.textContent).toContain('try again');
    expect(signIn()?.disabled).toBe(false);
    mounted.retry = async (id) => {
      retried.push(id);
      store.set(setupsAtom, [{ ...pending, status: 'awaiting-auth', attempt: 2 }]);
    };
    await act(async () => signIn()?.click());
    expect(retried).toEqual([pending.id, pending.id]);
    expect(mounted.authTargets.map(({ configId }) => configId)).toEqual([pending.id]);
  });

  it('explains a runtime-unavailable failure on its machine and removes setup here', async () => {
    const pending: ProviderSetupTask = {
      v: 1,
      id: lodyAgent.id,
      machineId,
      config: lodyAgent,
      status: 'failed',
      attempt: 1,
      createdAt: 1,
      updatedAt: 1,
      failureCode: 'runtime-unavailable',
    };
    store.set(setupsAtom, [pending]);
    const removed: string[] = [];
    mounted.removeSetup = async (id) => {
      removed.push(id);
      store.set(setupsAtom, []);
    };
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Harness />
        </Provider>
      )
    );
    expect(container.textContent).toContain('Lody Agent on MyMac');
    expect(container.textContent).toContain('Update Lody on MyMac');
    expect(container.textContent?.split('Update Lody on MyMac').length).toBe(2);
    expect(container.textContent).toContain('Failure code: runtime-unavailable');
    expect(container.textContent).toContain('Retry after fixing MyMac');
    const remove = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Remove setup'
    );
    expect(remove).toBeDefined();
    await act(async () => remove?.click());
    expect(removed).toEqual([pending.id]);
    expect(container.textContent).not.toContain('Update Lody on MyMac');
  });

  it('pins failed setup notice, shows failureDetail, keeps setup warning visible in AddEndpointForm, and surfaces createEndpoint errors', async () => {
    const pending: ProviderSetupTask = {
      v: 1,
      id: lodyAgent.id,
      machineId,
      config: lodyAgent,
      status: 'failed',
      attempt: 1,
      createdAt: 1,
      updatedAt: 1,
      failureCode: 'verification-failed',
      failureDetail: 'ACP handshake timed out after 30s',
    };
    store.set(setupsAtom, [pending]);
    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'local-endpoint-error-visibility',
      requestLocalSorbetProviders: async (
        _id: string,
        request: { method: string; params?: Record<string, unknown> }
      ) => {
        if (request.method === 'sorbet/providers-create') {
          throw new Error('Sorbet custom provider management unavailable');
        }
        return { type: 'sorbet/providers-list', providers: [] };
      },
    } as never);
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Harness />
        </Provider>
      )
    );
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.getAttribute('data-sticky')).toBe('true');
    expect(alert?.textContent).toContain('ACP handshake timed out after 30s');

    const add = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Add endpoint'
    );
    await act(async () => add?.click());
    const form = container.querySelector('form')!;
    // Even though pendingSetup.config makes managementTarget non-null, the form
    // still shows the failed setup warning and detail right where the user is.
    expect(form.textContent).toContain('ACP handshake timed out after 30s');
    expect(form.textContent).toContain('Lody Agent setup on this machine needs attention');

    const inputs = form.querySelectorAll('input:not([type=hidden])');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(inputs[0], 'Magpie');
      inputs[0]!.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(inputs[inputs.length - 1], 'https://magpie.example.test/v1');
      inputs[inputs.length - 1]!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => form.requestSubmit());
    expect(form.textContent).toContain('Could not confirm whether the endpoint was added');
    expect(form.textContent).toContain('Sorbet custom provider management unavailable');
    expect(form.querySelector<HTMLButtonElement>('button[type=submit]')?.disabled).toBe(true);
  });

  it('lets rows retarget while setup is queued instead of spinning every row', async () => {
    const pending: ProviderSetupTask = {
      v: 1,
      id: lodyAgent.id,
      machineId,
      config: lodyAgent,
      status: 'queued',
      attempt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    store.set(setupsAtom, [pending]);
    let created = 0;
    mounted.create = async () => {
      created += 1;
    };
    mounted.retry = async () => {
      throw new Error('must not retry a running setup');
    };
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Harness />
        </Provider>
      )
    );
    expect(container.textContent).toContain('Lody Agent on MyMac');
    expect(container.textContent).toContain('Waiting for the target machine');
    const signIn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Sign in'
      );
    expect(signIn()?.disabled).toBe(false);
    await act(async () => signIn()?.click());
    expect(created).toBe(0);
    await act(async () =>
      store.set(setupsAtom, [{ ...pending, status: 'awaiting-auth', attempt: 2 }])
    );
    expect(mounted.authTargets.map(({ configId }) => configId)).toEqual([pending.id]);
  });
  it('does not continue the old sign-in when preparation settles after a machine switch', async () => {
    let created: AgentConfigMeta | undefined;
    let finish!: () => void;
    mounted.create = async (config) => {
      created = config as AgentConfigMeta;
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    };
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Harness />
        </Provider>
      )
    );
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === 'Sign in')
        ?.click()
    );
    expect(created?.machineId).toBe(machineId);
    mounted.selected = otherMachineId;
    mounted.machine = machine({
      id: otherMachineId,
      protocolCapabilities: { ...ENCRYPTED_DAEMON, providerSetup: 1 },
    });
    await act(async () => {
      harness.select(otherMachineId);
      root.render(
        <Provider store={store}>
          <Harness />
        </Provider>
      );
    });
    await act(async () => {
      store.set(setupsAtom, [
        {
          v: 1,
          id: created!.id,
          machineId,
          config: created!,
          status: 'awaiting-auth',
          attempt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ]);
      finish();
    });
    expect(mounted.authTargets).toEqual([]);
    expect(
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Sign in'
      )?.disabled
    ).toBe(false);
  });
  it.each([false, true])(
    'joins preparation across remount and recovers rejection=%s on the current row',
    async (rejectFirst) => {
      store.set(activeWorkspaceRuntimeAtom, { ...runtime } as never);
      const created: AgentConfigMeta[] = [];
      let finish!: () => void;
      let reject!: () => void;
      mounted.create = async (config) => {
        created.push(config as AgentConfigMeta);
        await new Promise<void>((resolve, rejectPromise) => {
          finish = resolve;
          reject = () => rejectPromise(new Error('Synthetic preparation failure'));
        });
      };
      const mount = () =>
        root.render(
          <Provider store={store}>
            <Harness />
          </Provider>
        );
      const signIn = () =>
        Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Sign in'
        );
      await act(async () => mount());
      await act(async () => signIn()?.click());
      await act(async () => root.unmount());
      root = createRoot(container);
      await act(async () => mount());
      await act(async () => signIn()?.click());
      expect(created).toHaveLength(1);
      if (rejectFirst) {
        await act(async () => reject());
        expect(container.textContent).toContain('Try again');
        expect(signIn()?.disabled).toBe(false);
        expect(mounted.authTargets).toEqual([]);
        await act(async () => signIn()?.click());
        expect(created).toHaveLength(2);
      }
      await act(async () => finish());
      const accepted = created.at(-1)!;
      await act(async () =>
        store.set(setupsAtom, [
          {
            v: 1,
            id: accepted.id,
            machineId,
            config: accepted,
            status: 'awaiting-auth',
            attempt: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        ])
      );
      expect(mounted.authTargets.map(({ configId }) => configId)).toEqual([accepted.id]);
    }
  );
  it.each(['xiaomi', 'xiaomi-token-plan-cn', 'zai', 'new-provider'])(
    'lists %s without credentials and authenticates its exact runtime method',
    async (providerId) => {
      const reads: Array<{ method: string; params?: { configId?: string } }> = [];
      const unauthenticatedRuntime = {
        ...runtime,
        requestLocalSorbetCredentials: async (
          _machineId: string,
          request: { method: string; params?: { configId?: string } }
        ) => {
          reads.push(request);
          return { type: 'sorbet/credentials-list', credentials: [], authenticationMethods };
        },
      };
      store.set(activeWorkspaceRuntimeAtom, unauthenticatedRuntime as never);
      store.set(setupsAtom, [
        {
          v: 1,
          id: lodyAgent.id,
          machineId,
          config: lodyAgent,
          status: 'awaiting-auth',
          attempt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ]);
      harness.rerunSetup();
      await act(async () =>
        root.render(
          <Provider store={store}>
            <Harness />
          </Provider>
        )
      );
      expect(container.textContent).toContain('Connect a model provider');
      expect(container.textContent).not.toContain('DeepSeek');
      expect(reads.some((request) => !request.params?.configId)).toBe(true);
      const label = Array.from(container.querySelectorAll('*')).find(
        (node) => node.childElementCount === 0 && node.textContent === providerId
      );
      expect(label).toBeDefined();
      let row = label?.parentElement;
      while (row && !row.querySelector('button')) row = row.parentElement;
      const button = row?.querySelector('button');
      expect(button?.textContent).toContain('Add API key');
      if (providerId === 'new-provider') {
        expect(
          Array.from(row?.querySelectorAll('span') ?? []).some((mark) => mark.textContent === 'N')
        ).toBe(true);
      }
      await act(async () => button?.click());
      expect(mounted.authTargets.at(-1)?.methodId).toBe(
        providerId === 'new-provider' ? 'opaque-key-method' : `sorbet:${providerId}:api_key`
      );
      expect(document.body.textContent).toContain(providerId);
      expect(container.textContent).toContain('Connect a model provider');
    }
  );
  it('retries a failed credential-free catalog read without publishing a config', async () => {
    let unavailable = true;
    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      requestLocalSorbetCredentials: async () => {
        if (unavailable) throw new Error('Synthetic transport unavailable');
        return { type: 'sorbet/credentials-list', credentials: [], authenticationMethods };
      },
    } as never);
    harness.rerunSetup();
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Harness />
        </Provider>
      )
    );
    expect(container.textContent).toContain('Connect a model provider');
    expect(container.textContent).not.toContain('xiaomi-token-plan-cn');
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Retry'
    );
    expect(retry).toBeDefined();
    unavailable = false;
    await act(async () => retry?.click());
    expect(container.textContent).toContain('xiaomi-token-plan-cn');
    expect(mounted.configs).toEqual([]);
  });
  it.each([
    'ready',
    'catalog-unavailable',
    'catalog-stale',
    'create-unacknowledged',
    'create-not-applied',
  ])(
    'creates a custom endpoint on the pending identity without builtin auth (recovery=%s)',
    async (scenario) => {
      let catalogStale = scenario === 'catalog-stale';
      let listUnavailable = scenario === 'create-not-applied';
      let catalogUnavailable = scenario === 'catalog-unavailable';
      const createdTasks: AgentConfigMeta[] = [];
      const saved: Array<{ machineId: string; configId: string }> = [];
      let endpoint:
        | { id: string; name: string; protocol: string; baseUrl: string; models: [] }
        | undefined;
      const method = {
        id: 'custom-gateway-key',
        providerId: 'gateway-first-run',
        providerName: 'First Gateway',
        type: 'api_key' as const,
        name: 'Gateway key',
        isCustom: true,
      };
      store.set(activeWorkspaceRuntimeAtom, {
        ...runtime,
        requestLocalSorbetCredentials: async (
          _machine: string,
          request: { params: { configId?: string } }
        ) => {
          if (endpoint && !request.params.configId && catalogUnavailable)
            throw new Error('Directory unavailable');
          return {
            type: 'sorbet/credentials-list',
            credentials: [],
            authenticationMethods: endpoint
              ? [catalogStale ? { ...method, providerId: 'another-gateway' } : method]
              : [],
          };
        },
        requestLocalSorbetProviders: async (
          target: string,
          request: {
            method: string;
            params: {
              configId: string;
              provider?: { name: string; protocol: string; baseUrl: string };
            };
          }
        ) => {
          if (request.method === 'sorbet/providers-create') {
            saved.push({ machineId: target, configId: request.params.configId });
            if (scenario === 'create-not-applied' && saved.length === 1)
              throw new Error('Reply lost');
            endpoint = { id: method.providerId, ...request.params.provider!, models: [] };
            if (scenario === 'create-unacknowledged') {
              throw new Error('Reply lost');
            }
            return { type: request.method, provider: endpoint };
          }
          if (request.method === 'sorbet/providers-list') {
            if (saved.length && listUnavailable) throw new Error('List unavailable');
            return { type: request.method, providers: endpoint ? [endpoint] : [] };
          }
          return { type: 'sorbet/models-list', models: [] };
        },
      } as never);
      mounted.create = async (value) => {
        const config = value as AgentConfigMeta;
        createdTasks.push(config);
        store.set(setupsAtom, [
          {
            v: 1,
            id: config.id,
            machineId,
            config,
            status: 'awaiting-auth',
            attempt: 1,
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
      };
      harness.rerunSetup();
      await act(async () =>
        root.render(
          <Provider store={store}>
            <Harness />
          </Provider>
        )
      );
      const add = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Add endpoint'
      );
      expect(add?.disabled).toBe(false);
      await act(async () => add?.click());
      expect(createdTasks).toHaveLength(1);
      const form = container.querySelector('form')!;
      const inputs = form.querySelectorAll('input:not([type=hidden])');
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        for (const [input, value] of [
          [inputs[0], 'First Gateway'],
          [inputs[inputs.length - 1], '  https://gateway.example.test/v1/  '],
        ] as const) {
          setter.call(input, value);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
      await act(async () => form.requestSubmit());
      expect(saved, container.textContent ?? '').toEqual([
        { machineId, configId: createdTasks[0]!.id },
      ]);
      if (scenario === 'create-not-applied') {
        const check = () =>
          act(async () =>
            Array.from(form.querySelectorAll('button'))
              .find((b) => b.textContent === 'Check connection list')!
              .click()
          );
        await check();
        expect(form.textContent).toContain('Could not read connections');
        expect(form.querySelector<HTMLButtonElement>('button[type=submit]')?.disabled).toBe(true);
        listUnavailable = false;
        await check();
        expect(form.textContent).toContain('No matching endpoint');
        expect(saved).toHaveLength(1);
        expect((inputs[0] as HTMLInputElement).value).toBe('First Gateway');
        await act(async () => form.requestSubmit());
      }
      if (scenario === 'create-unacknowledged') {
        expect(form.querySelector<HTMLButtonElement>('button[type=submit]')?.disabled).toBe(true);
        await act(async () =>
          Array.from(form.querySelectorAll('button'))
            .find((b) => b.textContent === 'Check connection list')!
            .click()
        );
        expect(container.querySelector('form')).toBeNull();
      }
      expect(container.textContent).toContain('First Gateway');
      expect(mounted.configs).toEqual([]);
      expect(mounted.authTargets).toEqual([]);
      if (catalogUnavailable || catalogStale) {
        expect(container.textContent).toContain('Endpoint saved');
        expect(container.querySelector('form')).toBeNull();
        catalogUnavailable = false;
        catalogStale = false;
        const retry = Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Reload sign-in methods'
        );
        await act(async () => retry!.click());
        expect(container.textContent).not.toContain('Endpoint saved');
      }
      expect(
        Array.from(container.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === 'Add API key'
        )?.disabled
      ).toBe(false);
      expect(saved).toHaveLength(scenario === 'create-not-applied' ? 2 : 1);
      await act(async () =>
        store.set(
          setupsAtom,
          store.get(setupsAtom).map((setup) => ({ ...setup, status: 'failed' as const }))
        )
      );
      expect(container.textContent).toContain('First Gateway');
      const edit = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Edit First Gateway"]'
      );
      expect(edit?.disabled).toBe(false);
      await act(async () => edit?.click());
      expect(
        container.querySelector<HTMLInputElement>('input[placeholder="Company gateway"]')?.value
      ).toBe('First Gateway');
      await act(async () =>
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent?.trim() === 'Cancel')
          ?.click()
      );
      const retries: string[] = [];
      mounted.retry = async (id) => {
        retries.push(id);
        store.set(
          setupsAtom,
          store.get(setupsAtom).map((setup) => ({ ...setup, status: 'awaiting-auth' as const }))
        );
      };
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('button[aria-label="Refresh models for First Gateway"]')
          ?.click()
      );
      expect(retries).toEqual([createdTasks[0]!.id]);
      expect(createdTasks).toHaveLength(1);
      const key = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Add API key'
      );
      expect(key).toBeDefined();
      await act(async () => key?.click());
      expect(mounted.authTargets.at(-1)).toMatchObject({
        machineId,
        configId: createdTasks[0]!.id,
        methodId: method.id,
      });
      await act(async () => harness.step(4));
      const finish = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Open chat'
      );
      expect(finish?.disabled).toBe(true);
    }
  );
  it('does not probe queued/verifying configs and discards an endpoint draft on machine switch', async () => {
    const reads: string[] = [];
    const writes: string[] = [];
    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      requestLocalSorbetProviders: async (target: string, request: { method: string }) => {
        if (request.method === 'sorbet/providers-create') writes.push(target);
        else reads.push(request.method);
        return { type: request.method, providers: [], models: [] };
      },
    } as never);
    const pending: ProviderSetupTask = {
      v: 1,
      id: lodyAgent.id,
      machineId,
      config: lodyAgent,
      status: 'queued',
      attempt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    store.set(setupsAtom, [pending]);
    harness.rerunSetup();
    await act(async () =>
      root.render(
        <Provider store={store}>
          <Harness />
        </Provider>
      )
    );
    const add = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Add endpoint'
    );
    await act(async () => add?.click());
    expect(container.querySelector('form')).not.toBeNull();
    await act(async () => store.set(setupsAtom, [{ ...pending, status: 'verifying' }]));
    expect(reads).toEqual([]);
    await act(async () => {
      mounted.selected = otherMachineId;
      mounted.machine = machine({
        id: otherMachineId,
        protocolCapabilities: { ...PLAINTEXT_DAEMON, providerSetup: 1 },
      });
      store.set(localMachineIdAtom, otherMachineId);
      root.render(
        <Provider store={store}>
          <Harness />
        </Provider>
      );
    });
    expect(container.querySelector('form')).toBeNull();
    expect(writes).toEqual([]);
  });
});

describe('remote host settings and stale-while-revalidate remounts', () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: ReturnType<typeof createStore>;
  let queryClient: QueryClient;
  let observed: ObservedSorbet;

  beforeEach(async () => {
    await initI18n('en');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    harness.reset();
    harness.select(machineId);
    harness.finish();
    queryClient = createTestQueryClient();
    observed = { state: null, host: null, actions: null };
    mounted.showDevices = true;
    mounted.selected = machineId;
    mounted.configs = [lodyAgent];
    mounted.machine = machine({
      protocolCapabilities: {
        sorbetRemoteRpc: 1,
        sorbetCredentials: 2,
        sorbetProviders: 3,
        sorbetHostSettings: 2,
      },
    });
    store = createStore();
    store.set(localMachineIdAtom, null);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    container.remove();
    mounted.showDevices = false;
    mounted.selected = '';
  });

  it('does not show false unavailable copy while remote host settings are in flight, and retries on read failure', async () => {
    let resolveFirst!: (value: {
      type: 'sorbet/host-settings-get';
      settings: { harnessFeedback: { enabled: boolean } };
    }) => void;
    let attempt = 0;
    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'remote-ws',
      requestLocalSorbetHostSettings: () => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        if (attempt === 2) {
          return Promise.reject(new Error('Remote stream timeout'));
        }
        return Promise.resolve({
          type: 'sorbet/host-settings-get',
          settings: { harnessFeedback: { enabled: true } },
        });
      },
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
              <Settings stage="settings" page="support" onPage={() => {}} onPair={() => {}} />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );
    });

    expect(observed.host?.status).toBe('loading');
    expect(container.textContent).not.toContain('unavailable on this device');
    expect(container.textContent).not.toContain('Update Lody on MyMac');

    await act(async () => {
      resolveFirst({
        type: 'sorbet/host-settings-get',
        settings: { harnessFeedback: { enabled: false } },
      });
    });
    expect(observed.host?.status).toBe('ready');
    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(toggle?.disabled).toBe(false);
    expect(toggle?.getAttribute('aria-checked')).toBe('false');

    const secondMachineId = 'remote-machine-b' as MachineId;
    mounted.selected = secondMachineId;
    mounted.configs = [
      { ...lodyAgent, id: 'sorbet-b' as AgentConfigId, machineId: secondMachineId },
    ];
    mounted.machine = machine({
      id: secondMachineId,
      name: 'StudioMac',
      protocolCapabilities: {
        sorbetRemoteRpc: 1,
        sorbetCredentials: 2,
        sorbetProviders: 3,
        sorbetHostSettings: 2,
      },
    });
    await act(async () => {
      harness.select(secondMachineId);
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
              <Settings stage="settings" page="support" onPage={() => {}} onPair={() => {}} />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );
    });

    expect(observed.host?.status).toBe('error');
    expect(container.textContent).toContain('Could not read settings from this device.');
    expect(container.textContent).not.toContain('unavailable on this device');
    const retry = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Retry'
    );
    expect(retry).toBeDefined();

    await act(async () => retry?.click());
    expect(observed.host?.status).toBe('ready');
    expect(
      container.querySelector<HTMLButtonElement>('[role="switch"]')?.getAttribute('aria-checked')
    ).toBe('true');
  });

  it('draws the settings a host-settings write answered with, not the re-read after it', async () => {
    const requests: Array<{ method: string; params?: unknown }> = [];
    let reads = 0;
    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'remote-ws-host-write',
      requestLocalSorbetHostSettings: (
        _id: string,
        request: { method: string; params?: unknown }
      ) => {
        requests.push(request);
        if (request.method === 'sorbet/host-settings-update') {
          return Promise.resolve({
            type: 'sorbet/host-settings-update',
            settings: {
              sandboxMode: 'workspace-write',
              network: { mode: 'allowlist', allowLocalBinding: true },
            },
          });
        }
        reads += 1;
        if (reads > 1) return new Promise(() => {});
        return Promise.resolve({
          type: 'sorbet/host-settings-get',
          settings: { sandboxMode: 'workspace-write', network: { mode: 'open' } },
        });
      },
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
              <PermissionsPanel />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );
    });
    for (let turn = 0; turn < 10 && observed.host?.status !== 'ready'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(observed.host?.settings?.network?.mode).toBe('open');
    expect(container.querySelector('[role="radiogroup"][aria-label="File access"]')).toBeNull();

    const network = container.querySelector('[role="radiogroup"][aria-label="Network"]');
    expect(network?.querySelector('[aria-checked="true"]')?.textContent).toBe('Open');

    const allowlist = Array.from(network?.querySelectorAll('[role="radio"]') ?? []).find(
      (button) => button.textContent?.trim() === 'Allowlist'
    );
    await act(async () => allowlist?.click());

    const writes = requests.filter((request) => request.method === 'sorbet/host-settings-update');
    expect(writes).toEqual([
      {
        method: 'sorbet/host-settings-update',
        params: { patch: { network: { mode: 'allowlist', allowLocalBinding: true } } },
      },
    ]);
    expect(observed.host?.settings?.network?.mode).toBe('allowlist');
    expect(network?.querySelector('[aria-checked="true"]')?.textContent).toBe('Allowlist');
  });

  it('keeps painted providers visible across SorbetBridge remounts while revalidating', async () => {
    let blockRevalidation = false;
    let releaseCatalog!: () => void;
    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'remote-ws',
      requestLocalSorbetCredentials: async (_id: string, req: { method: string }) => {
        if (blockRevalidation) {
          await new Promise<void>((resolve) => {
            releaseCatalog = resolve;
          });
        }
        return runtime.requestLocalSorbetCredentials(_id, req);
      },
    } as never);

    const mountSurface = () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
              <ProvidersPanel />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );

    await act(async () => mountSurface());
    for (let turn = 0; turn < 10 && observed.state?.status === 'loading'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(observed.state?.status).toBe('ready');
    expect(observed.state?.authenticationStatus).toBe('ready');
    expect(container.textContent).toContain('Anthropic');
    expect(container.textContent).toContain('Acme Gateway');

    blockRevalidation = true;
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => mountSurface());

    expect(observed.state?.status).toBe('ready');
    expect(observed.state?.authenticationStatus).toBe('ready');
    expect(container.textContent).toContain('Anthropic');
    expect(container.textContent).toContain('Acme Gateway');
    expect(container.querySelector('[role="status"][aria-busy="true"]')).toBeNull();

    releaseCatalog?.();
  });

  it('opens Settings directly on a fresh browser when the remote machine already has a configured Lody Agent and credentials', async () => {
    window.localStorage.clear();
    harness.reset();
    harness.select(machineId);
    expect(getHarness().setupDone).toBe(false);

    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'remote-ws-fresh-browser',
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <Harness />
          </Provider>
        </QueryClientProvider>
      );
    });

    expect(container.textContent).not.toContain('Connect a model provider');

    for (let turn = 0; turn < 10 && !getHarness().setupDone; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(getHarness().setupDone).toBe(true);
    expect(container.textContent).not.toContain('Connect a model provider');
    expect(container.textContent).toContain('Anthropic');
    expect(container.querySelector('nav[aria-label="Lody Agent"]')).not.toBeNull();
  });

  it('offers re-authentication and API-key updates on connected rows, and refreshes a custom endpoint in place without remounting rows', async () => {
    mounted.authTargets = [];
    mounted.machine = machine({
      protocolCapabilities: {
        sorbetRemoteRpc: 1,
        sorbetCredentials: 2,
        sorbetProviders: 3,
        sorbetHostSettings: 2,
        acpAuthenticationInteractions: 2,
        acpAuthenticationMethodSelection: 1,
      },
    });
    store.set(machineMetaCacheAtom, { [getMachineRoomId(machineId)]: mounted.machine } as never);
    const gatewayMethod = {
      id: 'sorbet:gateway:api_key',
      providerId: 'gateway',
      providerName: 'Acme Gateway',
      type: 'api_key' as const,
      name: 'API key',
      isCustom: true,
    };
    let refreshed = false;
    let releaseRefresh!: () => void;

    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'remote-ws-reauth-and-refresh',
      requestLocalSorbetCredentials: async () => {
        mounted.calls.push('sorbet/credentials-list');
        return {
          type: 'sorbet/credentials-list',
          credentials: [
            { providerId: 'anthropic', type: 'oauth' },
            { providerId: 'zai', type: 'api-key' },
            { providerId: 'gateway', type: 'api-key' },
          ],
          authenticationMethods: [...authenticationMethods, gatewayMethod],
        };
      },
      requestLocalSorbetProviders: async (_id: string, request: { method: string }) => {
        mounted.calls.push(request.method);
        if (request.method === 'sorbet/providers-refresh') {
          await new Promise<void>((resolve) => {
            releaseRefresh = resolve;
          });
          refreshed = true;
          return { type: 'sorbet/providers-refresh' };
        }
        if (request.method === 'sorbet/models-list') {
          return {
            type: 'sorbet/models-list',
            models: refreshed
              ? [
                  {
                    selector: 'gateway/qwen-3-coder',
                    providerId: 'gateway',
                    modelId: 'qwen-3-coder',
                    displayName: 'Qwen 3 Coder',
                  },
                ]
              : [],
          };
        }
        return runtime.requestLocalSorbetProviders(_id, request);
      },
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
              <ProvidersPanel />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );
    });
    for (let turn = 0; turn < 10 && observed.state?.status === 'loading'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(observed.state?.status).toBe('ready');

    const buttons = () => Array.from(container.querySelectorAll('button'));
    const signInAgain = buttons().find((button) => button.textContent?.trim() === 'Sign in again');
    const updateKeyButtons = buttons().filter(
      (button) => button.textContent?.trim() === 'Update API key'
    );
    expect(signInAgain).toBeDefined();
    expect(updateKeyButtons).toHaveLength(2);

    await act(async () => signInAgain?.click());
    expect(mounted.authTargets.at(-1)).toMatchObject({
      machineId,
      configId: lodyAgent.id,
      methodId: 'sorbet:anthropic:oauth',
    });

    await act(async () => updateKeyButtons[1]?.click());
    expect(mounted.authTargets.at(-1)).toMatchObject({
      machineId,
      configId: lodyAgent.id,
      methodId: 'sorbet:gateway:api_key',
    });

    const refreshButtonBefore = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh models for Acme Gateway"]'
    );
    const gatewayRowBefore = refreshButtonBefore?.closest('div');
    expect(gatewayRowBefore).not.toBeNull();
    mounted.calls.length = 0;

    await act(async () => {
      refreshButtonBefore?.click();
      await Promise.resolve();
    });

    expect(observed.state?.status).toBe('ready');
    expect(container.contains(gatewayRowBefore!)).toBe(true);
    expect(container.querySelector('[role="status"][aria-busy="true"]')).toBeNull();

    await act(async () => {
      releaseRefresh();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(observed.state?.status).toBe('ready');
    expect(container.contains(gatewayRowBefore!)).toBe(true);
    expect(container.textContent).toContain('Qwen 3 Coder');
    expect(mounted.calls).not.toContain('sorbet/host-settings-get');
  });

  it('optimistically updates Host settings on frame 0, serializes rapid clicks in FIFO order, and never triggers unrelated store RPCs', async () => {
    const wireWrites: Array<{
      patch: Record<string, unknown>;
      resolve: (settings: Record<string, unknown>) => void;
    }> = [];
    const storeCalls: string[] = [];

    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'remote-ws-optimistic-fifo',
      requestLocalSorbetCredentials: async (_id: string, req: { method: string }) => {
        storeCalls.push(req.method);
        return runtime.requestLocalSorbetCredentials(_id, req);
      },
      requestLocalSorbetProviders: async (_id: string, req: { method: string }) => {
        storeCalls.push(req.method);
        return runtime.requestLocalSorbetProviders(_id, req);
      },
      requestLocalSorbetHostSettings: (
        _id: string,
        request: { method: string; params?: { patch?: Record<string, unknown> } }
      ) => {
        if (request.method === 'sorbet/host-settings-get') {
          return Promise.resolve({
            type: 'sorbet/host-settings-get',
            settings: { sandboxMode: 'workspace-write', network: { mode: 'open' } },
          });
        }
        return new Promise((resolve) => {
          wireWrites.push({
            patch: request.params?.patch ?? {},
            resolve: (settings) => resolve({ type: 'sorbet/host-settings-update', settings }),
          });
        });
      },
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
              <PermissionsPanel />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );
    });
    for (let turn = 0; turn < 10 && observed.host?.status !== 'ready'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    storeCalls.length = 0;

    const network = container.querySelector('[role="radiogroup"][aria-label="Network"]')!;
    const radio = (group: Element, label: string) =>
      Array.from(group.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
        (btn) => btn.textContent?.trim() === label
      )!;

    // Click 1: Allowlist — updates UI immediately before the RPC resolves.
    await act(async () => {
      radio(network, 'Allowlist').click();
    });
    expect(network.querySelector('[aria-checked="true"]')?.textContent).toBe('Allowlist');
    expect(wireWrites).toHaveLength(1);
    expect(wireWrites[0]?.patch).toEqual({
      network: { mode: 'allowlist', allowLocalBinding: true },
    });

    // Click 2 while Click 1 is still in flight: Open — NOT dropped, reflects
    // immediately on UI, and waits in the FIFO scope queue before hitting the wire.
    await act(async () => {
      radio(network, 'Open').click();
    });
    expect(network.querySelector('[aria-checked="true"]')?.textContent).toBe('Open');
    expect(wireWrites).toHaveLength(1);

    // Click 1 resolves — UI must NOT flicker Network back to 'Allowlist' while Click 2 is queued.
    await act(async () => {
      wireWrites[0]?.resolve({
        sandboxMode: 'workspace-write',
        network: { mode: 'allowlist', allowLocalBinding: true },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(network.querySelector('[aria-checked="true"]')?.textContent).toBe('Open');
    expect(wireWrites).toHaveLength(2);
    expect(wireWrites[1]?.patch).toEqual({
      network: { mode: 'open', allowLocalBinding: true },
    });

    // Click 2 resolves — settled truth matches the latest change, zero store RPC storms.
    await act(async () => {
      wireWrites[1]?.resolve({
        sandboxMode: 'workspace-write',
        network: { mode: 'open', allowLocalBinding: true },
      });
      await Promise.resolve();
    });
    expect(network.querySelector('[aria-checked="true"]')?.textContent).toBe('Open');
    expect(storeCalls).toEqual([]);
  });

  it('reverts only a failed optimistic Host settings write and revalidates host settings alone', async () => {
    let hostReads = 0;
    let rejectWrite!: (error: Error) => void;
    const storeCalls: string[] = [];

    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'remote-ws-rollback',
      requestLocalSorbetCredentials: async (_id: string, req: { method: string }) => {
        storeCalls.push(req.method);
        return runtime.requestLocalSorbetCredentials(_id, req);
      },
      requestLocalSorbetProviders: async (_id: string, req: { method: string }) => {
        storeCalls.push(req.method);
        return runtime.requestLocalSorbetProviders(_id, req);
      },
      requestLocalSorbetHostSettings: (_id: string, request: { method: string }) => {
        if (request.method === 'sorbet/host-settings-get') {
          hostReads += 1;
          return Promise.resolve({
            type: 'sorbet/host-settings-get',
            settings: { sandboxMode: 'workspace-write', network: { mode: 'open' } },
          });
        }
        return new Promise((_resolve, reject) => {
          rejectWrite = reject;
        });
      },
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
              <PermissionsPanel />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );
    });
    for (let turn = 0; turn < 10 && observed.host?.status !== 'ready'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    storeCalls.length = 0;
    expect(hostReads).toBe(1);

    const network = container.querySelector('[role="radiogroup"][aria-label="Network"]')!;
    const allowlist = Array.from(
      network.querySelectorAll<HTMLButtonElement>('[role="radio"]')
    ).find((btn) => btn.textContent?.trim() === 'Allowlist')!;

    await act(async () => {
      allowlist.click();
    });
    expect(network.querySelector('[aria-checked="true"]')?.textContent).toBe('Allowlist');

    await act(async () => {
      rejectWrite(new Error('Daemon busy'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(network.querySelector('[aria-checked="true"]')?.textContent).toBe('Open');
    expect(container.textContent).toContain('Could not save this setting.');
    expect(hostReads).toBe(2);
    expect(storeCalls).toEqual([]);
  });

  it('caches per-machine Host settings independently so switching A -> B -> A serves A immediately without leaking B', async () => {
    const machineB = 'remote-machine-cache-b' as MachineId;
    const hostGets: string[] = [];
    let resolveB!: (value: {
      type: 'sorbet/host-settings-get';
      settings: { sandboxMode: 'disabled' };
    }) => void;
    const cachedClient = createTestQueryClient({ staleTime: 30_000 });

    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'remote-ws-multi-machine',
      requestLocalSorbetHostSettings: (targetMachine: string) => {
        hostGets.push(targetMachine);
        if (targetMachine === machineId) {
          return Promise.resolve({
            type: 'sorbet/host-settings-get',
            settings: { sandboxMode: 'workspace-read' },
          });
        }
        return new Promise((resolve) => {
          resolveB = resolve;
        });
      },
    } as never);

    const renderSurface = () =>
      root.render(
        <QueryClientProvider client={cachedClient}>
          <Provider store={store}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
              <PermissionsPanel />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );

    await act(async () => renderSurface());
    for (let turn = 0; turn < 10 && observed.host?.status !== 'ready'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(observed.host?.settings?.sandboxMode).toBe('workspace-read');

    // Switch to machine B while B's read hangs in flight.
    mounted.selected = machineB;
    mounted.machine = machine({
      id: machineB,
      name: 'MachineB',
      protocolCapabilities: { sorbetRemoteRpc: 1, sorbetHostSettings: 2 },
    });
    await act(async () => {
      harness.select(machineB);
      renderSurface();
    });
    expect(observed.host?.status).toBe('loading');
    expect(observed.host?.settings).toBeNull();

    // Switch back to machine A before B answers: A paints from cache immediately with no new GET.
    mounted.selected = machineId;
    mounted.machine = machine({
      id: machineId,
      name: 'MyMac',
      protocolCapabilities: { sorbetRemoteRpc: 1, sorbetHostSettings: 2 },
    });
    await act(async () => {
      harness.select(machineId);
      renderSurface();
    });
    expect(observed.host?.status).toBe('ready');
    expect(observed.host?.settings?.sandboxMode).toBe('workspace-read');
    expect(hostGets).toEqual([machineId, machineB]);

    // Late answer from B lands in B's cache key and never overwrites A's displayed value.
    await act(async () => {
      resolveB({ type: 'sorbet/host-settings-get', settings: { sandboxMode: 'disabled' } });
      await Promise.resolve();
    });
    expect(observed.host?.settings?.sandboxMode).toBe('workspace-read');
    cachedClient.clear();
  });

  it('evaluates supportsSorbetHostSettingsLocale and supportsSorbetPlugins across local, sealed remote, E2EE, and legacy daemons', () => {
    const localId = 'local-m' as MachineId;
    const remoteId = 'remote-m' as MachineId;
    const oldLocal = machine({ id: localId, protocolCapabilities: { sorbetHostSettings: 3 } });
    const newLocal = machine({
      id: localId,
      protocolCapabilities: { sorbetHostSettings: 4, sorbetPlugins: 1 },
    });
    const sealedRemote = machine({
      id: remoteId,
      protocolCapabilities: { sorbetRemoteRpc: 1, sorbetHostSettings: 4, sorbetPlugins: 1 },
    });
    const e2eeRemote = machine({
      id: remoteId,
      protocolCapabilities: { sorbetHostSettingsRemote: 4, sorbetPluginsRemote: 1 },
    });
    const e2eeLegacy = machine({
      id: remoteId,
      protocolCapabilities: { sorbetHostSettingsRemote: 3 },
    });

    expect(supportsSorbetHostSettingsLocale(oldLocal, localId)).toBe(false);
    expect(supportsSorbetPlugins(oldLocal, localId)).toBe(false);
    expect(supportsSorbetHostSettingsLocale(newLocal, localId)).toBe(true);
    expect(supportsSorbetPlugins(newLocal, localId)).toBe(true);
    expect(supportsSorbetHostSettingsLocale(sealedRemote, localId)).toBe(true);
    expect(supportsSorbetPlugins(sealedRemote, localId)).toBe(true);
    expect(supportsSorbetHostSettingsLocale(e2eeRemote, localId)).toBe(true);
    expect(supportsSorbetPlugins(e2eeRemote, localId)).toBe(true);
    expect(supportsSorbetHostSettingsLocale(e2eeLegacy, localId)).toBe(false);
    expect(supportsSorbetPlugins(e2eeLegacy, localId)).toBe(false);
  });

  it('controls Agent language in SupportPanel on v4 daemons and disables it cleanly on older daemons', async () => {
    const writes: Array<unknown> = [];
    mounted.machine = machine({
      id: machineId,
      name: 'MyMac',
      protocolCapabilities: {
        sorbetRemoteRpc: 1,
        sorbetCredentials: 2,
        sorbetProviders: 3,
        sorbetHostSettings: 4,
      },
    });
    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'remote-ws-locale',
      requestLocalSorbetHostSettings: (
        _id: string,
        request: { method: string; params: { patch?: Record<string, unknown> } }
      ) => {
        if (request.method === 'sorbet/host-settings-update') {
          writes.push(request.params.patch);
          const nextLocale = request.params.patch?.locale;
          // Simulate an older v2-v5 daemon omitting harnessFeedback on a non-feedback write.
          return Promise.resolve({
            type: 'sorbet/host-settings-update',
            settings: {
              ...(typeof nextLocale === 'string' ? { locale: nextLocale } : {}),
            },
          });
        }
        return Promise.resolve({
          type: 'sorbet/host-settings-get',
          settings: { harnessFeedback: { enabled: true }, locale: 'zh-CN' },
        });
      },
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
              <Settings stage="settings" page="support" onPage={() => {}} onPair={() => {}} />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );
    });
    for (let turn = 0; turn < 10 && observed.host?.status !== 'ready'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    const langGroup = container.querySelector('[role="radiogroup"][aria-label="Agent language"]');
    expect(langGroup?.querySelector('[aria-checked="true"]')?.textContent).toBe('中文');

    const systemBtn = Array.from(langGroup?.querySelectorAll('[role="radio"]') ?? []).find(
      (btn) => btn.textContent?.trim() === 'System'
    );
    await act(async () => systemBtn?.click());
    expect(writes).toEqual([{ locale: null }]);
    expect(langGroup?.querySelector('[aria-checked="true"]')?.textContent).toBe('System');

    const englishBtn = Array.from(langGroup?.querySelectorAll('[role="radio"]') ?? []).find(
      (btn) => btn.textContent?.trim() === 'English'
    );
    await act(async () => englishBtn?.click());
    expect(writes).toEqual([{ locale: null }, { locale: 'en' }]);
    expect(langGroup?.querySelector('[aria-checked="true"]')?.textContent).toBe('English');
    // Preserves previously read harnessFeedback so Support does not falsely claim an outdated daemon.
    expect(observed.host?.settings?.harnessFeedback).toEqual({ enabled: true });
    expect(
      container.querySelector<HTMLButtonElement>('[role="switch"]')?.getAttribute('aria-checked')
    ).toBe('true');
    expect(container.textContent).not.toContain('Update Lody on MyMac');

    // Older v3 daemon disables language control cleanly.
    mounted.machine = machine({
      id: machineId,
      name: 'MyMac',
      protocolCapabilities: {
        sorbetRemoteRpc: 1,
        sorbetHostSettings: 3,
      },
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
              <Settings stage="settings" page="support" onPage={() => {}} onPair={() => {}} />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );
    });
    const disabledGroup = container.querySelector(
      '[role="radiogroup"][aria-label="Agent language"]'
    );
    expect(disabledGroup?.getAttribute('aria-disabled')).toBe('true');
  });

  it('renders External & Pi plugins in PluginsPanel with diagnostics, toggles, discovery settings, and legacy fallback', async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    let piUserDiscovery = true;
    let helperEnabled = false;
    mounted.machine = machine({
      id: machineId,
      name: 'MyMac',
      protocolCapabilities: {
        sorbetRemoteRpc: 1,
        sorbetCredentials: 2,
        sorbetProviders: 3,
        sorbetHostSettings: 4,
        sorbetPlugins: 1,
      },
    });
    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'remote-ws-plugins',
      requestLocalSorbetPlugins: (
        _id: string,
        request: { method: string; params: Record<string, unknown> }
      ) => {
        calls.push(request);
        if (request.method === 'sorbet/plugins-config-update') {
          const patch = request.params.patch as { discovery?: { piUser?: boolean } };
          if (patch.discovery?.piUser !== undefined) piUserDiscovery = patch.discovery.piUser;
          return Promise.resolve({
            type: 'sorbet/plugins-config-update',
            config: { discovery: { piUser: piUserDiscovery, piWorkspace: true } },
          });
        }
        if (request.method === 'sorbet/plugins-entry-configure') {
          if (request.params.entryId === 'pi:user:helper') {
            helperEnabled = request.params.enabled === true;
          }
          return Promise.resolve({
            type: 'sorbet/plugins-entry-configure',
            config: {
              discovery: { piUser: piUserDiscovery, piWorkspace: true },
              entries: { 'pi:user:helper': { enabled: helperEnabled } },
            },
          });
        }
        return Promise.resolve({
          type: 'sorbet/plugins-scan',
          scan: {
            dataDirectory: '/home/user/.lody/sorbet',
            config: {
              discovery: { piUser: piUserDiscovery, piWorkspace: true },
              entries: { 'pi:user:helper': { enabled: helperEnabled } },
            },
            sources: [
              {
                id: 'primary',
                kind: 'primary',
                ecosystem: 'sorbet',
                entryPrefix: 'directory:',
                path: '/home/user/.lody/sorbet/plugins',
                canonicalPath: '/home/user/.lody/sorbet/plugins',
                enabled: true,
                exists: true,
              },
              {
                id: 'pi-user',
                kind: 'pi-user',
                ecosystem: 'pi',
                entryPrefix: 'pi:user:',
                path: '/home/user/.pi/agent/extensions',
                canonicalPath: '/home/user/.pi/agent/extensions',
                enabled: piUserDiscovery,
                exists: true,
              },
            ],
            entries: [
              {
                entryId: 'pi:user:helper',
                sourceId: 'pi-user',
                ecosystem: 'pi',
                format: 'pi-package',
                name: 'helper-ext',
                version: '1.2.0',
                description: 'Helpful Pi extension',
                path: '/home/user/.pi/agent/extensions/helper-ext',
                entrypoints: ['index.ts'],
                skillDirectories: [],
                hasLocalNodeModules: false,
                configuredEnabled: helperEnabled,
                effectiveEnabled: piUserDiscovery && helperEnabled,
                status: 'ready',
                diagnostics: [
                  {
                    severity: 'warning',
                    code: 'dynamic_import',
                    message: 'Uses dynamic import',
                    sourceId: 'pi-user',
                    entryId: 'pi:user:helper',
                  },
                ],
              },
              {
                entryId: 'pi:user:broken',
                sourceId: 'pi-user',
                ecosystem: 'pi',
                format: 'pi-single-file',
                name: 'broken.ts',
                version: '0.0.0',
                path: '/home/user/.pi/agent/extensions/broken.ts',
                entrypoints: ['broken.ts'],
                skillDirectories: [],
                hasLocalNodeModules: false,
                effectiveEnabled: false,
                status: 'invalid',
                diagnostics: [
                  {
                    severity: 'error',
                    code: 'unsupported_import',
                    message: 'Imports unsupported module node:cluster',
                    sourceId: 'pi-user',
                    entryId: 'pi:user:broken',
                  },
                ],
              },
            ],
            diagnostics: [],
          },
        });
      },
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <SorbetBridge>
              <PluginsPanel />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );
    });
    for (let turn = 0; turn < 10 && !container.textContent?.includes('helper-ext'); turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    // Keeps MCP + Built-in sections intact alongside External & Pi plugins.
    expect(container.textContent).toContain('MCP servers');
    expect(container.textContent).toContain('Built into Lody Agent');
    expect(container.textContent).toContain('External & Pi plugins');
    expect(container.textContent).toContain('helper-ext');
    expect(container.textContent).toContain('Uses dynamic import');
    expect(container.textContent).toContain('broken.ts');
    expect(container.textContent).toContain('Imports unsupported module node:cluster');
    expect(container.textContent).toContain('Blocked');
    expect(container.textContent).toContain(
      'Plugin changes take effect when starting or reloading a conversation.'
    );

    const brokenSwitch = container.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="Enable broken.ts"]'
    );
    expect(brokenSwitch?.disabled).toBe(true);

    const helperSwitch = container.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="Enable helper-ext"]'
    );
    expect(helperSwitch?.disabled).toBe(false);
    await act(async () => helperSwitch?.click());
    expect(calls).toContainEqual({
      method: 'sorbet/plugins-entry-configure',
      params: { entryId: 'pi:user:helper', enabled: true },
    });

    const piUserSwitch = container.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="Discover Pi user extensions"]'
    );
    await act(async () => piUserSwitch?.click());
    expect(calls).toContainEqual({
      method: 'sorbet/plugins-config-update',
      params: { patch: { discovery: { piUser: false, piWorkspace: true } } },
    });

    // Older daemon lacking sorbetPlugins shows update guidance cleanly.
    mounted.machine = machine({
      id: machineId,
      name: 'MyMac',
      protocolCapabilities: { sorbetRemoteRpc: 1, sorbetHostSettings: 3 },
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <SorbetBridge>
              <PluginsPanel />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );
    });
    expect(container.textContent).toContain(
      'Update Lody on MyMac to scan and configure external Lody Agent and Pi plugins.'
    );
  });

  it('commits confirmed plugin toggles without snap-back flicker, serializes rapid clicks, and rolls back failed writes', async () => {
    let piUserDiscovery = true;
    let helperEnabled = false;
    let scanCalls = 0;
    const pendingScans: Array<() => void> = [];
    const pendingWrites: Array<{
      method: 'sorbet/plugins-config-update' | 'sorbet/plugins-entry-configure';
      params: Record<string, unknown>;
      resolve: (config: Record<string, unknown>) => void;
      reject: (error: Error) => void;
    }> = [];

    const buildScan = () => ({
      type: 'sorbet/plugins-scan' as const,
      scan: {
        dataDirectory: '/home/user/.lody/sorbet',
        config: {
          discovery: { piUser: piUserDiscovery, piWorkspace: true },
          entries: { 'pi:user:helper': { enabled: helperEnabled } },
        },
        sources: [
          {
            id: 'primary',
            kind: 'primary' as const,
            ecosystem: 'sorbet' as const,
            entryPrefix: 'directory:',
            path: '/home/user/.lody/sorbet/plugins',
            canonicalPath: '/home/user/.lody/sorbet/plugins',
            enabled: true,
            exists: true,
          },
          {
            id: 'pi-user',
            kind: 'pi-user' as const,
            ecosystem: 'pi' as const,
            entryPrefix: 'pi:user:',
            path: '/home/user/.pi/agent/extensions',
            canonicalPath: '/home/user/.pi/agent/extensions',
            enabled: piUserDiscovery,
            exists: true,
          },
        ],
        entries: [
          {
            entryId: 'pi:user:helper',
            sourceId: 'pi-user',
            ecosystem: 'pi' as const,
            format: 'pi-single-file' as const,
            name: 'smx-agent-status.js',
            version: '0.0.0',
            path: '/home/user/.pi/agent/extensions/smx-agent-status.js',
            entrypoints: ['smx-agent-status.js'],
            skillDirectories: [],
            hasLocalNodeModules: false,
            configuredEnabled: helperEnabled,
            effectiveEnabled: piUserDiscovery && helperEnabled,
            status: 'ready' as const,
            diagnostics: [],
          },
        ],
        diagnostics: [],
      },
    });

    mounted.machine = machine({
      id: machineId,
      name: 'MyMac',
      protocolCapabilities: {
        sorbetRemoteRpc: 1,
        sorbetCredentials: 2,
        sorbetProviders: 3,
        sorbetHostSettings: 4,
        sorbetPlugins: 1,
      },
    });
    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'remote-ws-plugins-no-flicker',
      requestLocalSorbetPlugins: (
        _id: string,
        request: { method: string; params: Record<string, unknown> }
      ) => {
        if (request.method === 'sorbet/plugins-scan') {
          scanCalls += 1;
          if (scanCalls === 1) {
            return Promise.resolve(buildScan());
          }
          return new Promise((resolve) => {
            pendingScans.push(() => resolve(buildScan()));
          });
        }
        return new Promise((resolve, reject) => {
          pendingWrites.push({
            method: request.method as
              | 'sorbet/plugins-config-update'
              | 'sorbet/plugins-entry-configure',
            params: request.params,
            resolve: (config) => resolve({ type: request.method, config }),
            reject,
          });
        });
      },
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <SorbetBridge>
              <PluginsPanel />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );
    });
    for (
      let turn = 0;
      turn < 10 && !container.textContent?.includes('smx-agent-status.js');
      turn += 1
    ) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    const getEntrySwitch = () =>
      container.querySelector<HTMLButtonElement>(
        '[role="switch"][aria-label="Enable smx-agent-status.js"]'
      )!;
    const getPiUserSwitch = () =>
      container.querySelector<HTMLButtonElement>(
        '[role="switch"][aria-label="Discover Pi user extensions"]'
      )!;

    expect(getEntrySwitch().getAttribute('aria-checked')).toBe('false');
    expect(scanCalls).toBe(1);

    // 1. Toggle plugin entry ON: flips on frame 0 and stays ON after write resolves
    // without snapping back to OFF or triggering a redundant full rescan.
    await act(async () => {
      getEntrySwitch().click();
    });
    expect(getEntrySwitch().getAttribute('aria-checked')).toBe('true');
    expect(getEntrySwitch().disabled).toBe(false);
    expect(pendingWrites).toHaveLength(1);

    await act(async () => {
      helperEnabled = true;
      pendingWrites[0]?.resolve({
        discovery: { piUser: piUserDiscovery, piWorkspace: true },
        entries: { 'pi:user:helper': { enabled: true } },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getEntrySwitch().getAttribute('aria-checked')).toBe('true');
    expect(scanCalls).toBe(1);

    // 2. Rapid consecutive toggles (OFF then ON) serialize FIFO without dropping clicks or flickering.
    await act(async () => {
      getEntrySwitch().click();
    });
    expect(getEntrySwitch().getAttribute('aria-checked')).toBe('false');
    expect(pendingWrites).toHaveLength(2);

    await act(async () => {
      getEntrySwitch().click();
    });
    expect(getEntrySwitch().getAttribute('aria-checked')).toBe('true');
    // Second write waits behind the first in the FIFO scope queue.
    expect(pendingWrites).toHaveLength(2);

    // First write resolves (enabled: false) — UI must stay ON while second write runs.
    await act(async () => {
      helperEnabled = false;
      pendingWrites[1]?.resolve({
        discovery: { piUser: piUserDiscovery, piWorkspace: true },
        entries: { 'pi:user:helper': { enabled: false } },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getEntrySwitch().getAttribute('aria-checked')).toBe('true');
    expect(pendingWrites).toHaveLength(3);

    await act(async () => {
      helperEnabled = true;
      pendingWrites[2]?.resolve({
        discovery: { piUser: piUserDiscovery, piWorkspace: true },
        entries: { 'pi:user:helper': { enabled: true } },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getEntrySwitch().getAttribute('aria-checked')).toBe('true');

    // 3. Toggle discovery setting OFF: stays OFF after config-update resolves even while
    // the background rescan is still in flight (no snap-back flicker).
    await act(async () => {
      getPiUserSwitch().click();
    });
    expect(getPiUserSwitch().getAttribute('aria-checked')).toBe('false');
    expect(pendingWrites).toHaveLength(4);

    await act(async () => {
      piUserDiscovery = false;
      pendingWrites[3]?.resolve({
        discovery: { piUser: false, piWorkspace: true },
        entries: { 'pi:user:helper': { enabled: true } },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    // Background rescan is still pending, yet the switch MUST NOT snap back to true.
    expect(pendingScans).toHaveLength(1);
    expect(getPiUserSwitch().getAttribute('aria-checked')).toBe('false');

    await act(async () => {
      pendingScans.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getPiUserSwitch().getAttribute('aria-checked')).toBe('false');

    // 4. Failed write reverts cleanly and triggers a single revalidation scan.
    const scansBeforeError = scanCalls;
    await act(async () => {
      getEntrySwitch().click();
    });
    expect(getEntrySwitch().getAttribute('aria-checked')).toBe('false');
    expect(pendingWrites).toHaveLength(5);

    await act(async () => {
      pendingWrites[4]?.reject(new Error('Disk busy'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getEntrySwitch().getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).toContain('Could not update smx-agent-status.js.');
    expect(scanCalls).toBe(scansBeforeError + 1);
  });

  it('requests v2 plugin compatibility metadata and renders degraded Pi surfaces without Sorbet codename leaks', async () => {
    const scanParams: Array<Record<string, unknown>> = [];
    mounted.machine = machine({
      id: machineId,
      name: 'MyMac',
      protocolCapabilities: {
        sorbetRemoteRpc: 1,
        sorbetPlugins: 2,
      },
    });
    store.set(localMachineIdAtom, machineId);
    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'external-plugins-v2-compat',
      requestLocalSorbetPlugins: (
        _id: string,
        request: { method: string; params: Record<string, unknown> }
      ) => {
        if (request.method === 'sorbet/plugins-scan') {
          scanParams.push(request.params);
          return Promise.resolve({
            type: 'sorbet/plugins-scan',
            scan: {
              dataDirectory: '/tmp/sorbet',
              config: { discovery: { piUser: true, piWorkspace: true } },
              sources: [
                {
                  id: 'primary',
                  kind: 'primary',
                  ecosystem: 'sorbet',
                  entryPrefix: 'sorbet:',
                  path: '/tmp/sorbet/plugins',
                  canonicalPath: '/tmp/sorbet/plugins',
                  enabled: true,
                  exists: true,
                },
                {
                  id: 'pi-user',
                  kind: 'pi-user',
                  ecosystem: 'pi',
                  entryPrefix: 'pi:user:',
                  path: '/home/user/.pi/agent/extensions',
                  canonicalPath: '/home/user/.pi/agent/extensions',
                  enabled: true,
                  exists: true,
                },
              ],
              entries: [
                {
                  entryId: 'sorbet:repo-lint',
                  sourceId: 'primary',
                  ecosystem: 'sorbet',
                  format: 'sorbet-directory',
                  name: 'repo-lint',
                  version: '0.4.0',
                  path: '/tmp/sorbet/plugins/repo-lint',
                  entrypoints: ['index.js'],
                  skillDirectories: [],
                  hasLocalNodeModules: false,
                  effectiveEnabled: true,
                  status: 'ready',
                  diagnostics: [],
                },
                {
                  entryId: 'pi:user:status-bar',
                  sourceId: 'pi-user',
                  ecosystem: 'pi',
                  format: 'pi-package',
                  name: 'status-bar',
                  version: '1.2.0',
                  description: 'Shows custom TUI widgets during turns.',
                  path: '/home/user/.pi/agent/extensions/status-bar',
                  entrypoints: ['index.ts'],
                  skillDirectories: [],
                  hasLocalNodeModules: false,
                  effectiveEnabled: true,
                  status: 'degraded',
                  compatibility: {
                    source: 'observed',
                    degradedSurfaces: [
                      {
                        namespace: 'ctx.ui',
                        member: 'setWidget',
                        surface: 'ctx.ui.setWidget',
                        code: 'pi_degraded_ui',
                        message: 'Custom TUI widgets are ignored in headless sessions.',
                        filePath: '/home/user/.pi/agent/extensions/status-bar/index.ts',
                      },
                    ],
                    unverifiedReasons: ['Dynamic member access could not be checked statically.'],
                  },
                  diagnostics: [
                    {
                      severity: 'warning',
                      code: 'pi_degraded_ui',
                      message: 'Custom TUI widgets are ignored in headless sessions.',
                      sourceId: 'pi-user',
                      entryId: 'pi:user:status-bar',
                    },
                  ],
                },
              ],
              diagnostics: [],
            },
          });
        }
        return Promise.resolve({ type: 'sorbet/plugins-config-get', config: {} });
      },
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <SorbetBridge>
              <PluginsPanel />
            </SorbetBridge>
          </Provider>
        </QueryClientProvider>
      );
    });
    for (let turn = 0; turn < 10 && !container.textContent?.includes('status-bar'); turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(scanParams).toEqual([{ includeCompatibility: true, locale: 'en' }]);
    // Keeps the plugin card compact by default and reveals compatibility details
    // inside the Degraded badge popover without toggling the plugin entry.
    expect(container.textContent).toContain('Degraded');
    expect(container.textContent).not.toContain('ctx.ui.setWidget');
    expect(container.textContent).toContain('Lody Agent dir');
    expect(container.textContent).toContain('Lody Agent directory plugin');
    expect(container.textContent).not.toMatch(/\bSorbet\b/);

    const degradedTrigger = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Degraded'
    );
    expect(degradedTrigger).toBeDefined();
    await act(async () => {
      degradedTrigger?.click();
      await Promise.resolve();
    });

    const pageText = document.body.textContent ?? '';
    expect(pageText).toContain('Observed at runtime');
    expect(pageText).toContain('ctx.ui.setWidget');
    expect(pageText).toContain('Custom TUI widgets are ignored in headless sessions.');
    expect(pageText).toContain('Dynamic member access could not be checked statically.');
    // Duplicate warning diagnostic matching the degraded surface should not render twice.
    const matches = pageText.match(/Custom TUI widgets are ignored in headless sessions\./g) ?? [];
    expect(matches).toHaveLength(1);
  });

  it('re-reads local store queries after provider sign-in without triggering unfiltered network refresh or a duplicate capability probe', async () => {
    mounted.machine = machine({
      protocolCapabilities: {
        ...PLAINTEXT_DAEMON,
        acpAuthenticationInteractions: 2,
        acpAuthenticationMethodSelection: 1,
      },
    });
    store.set(machineMetaCacheAtom, { [getMachineRoomId(machineId)]: mounted.machine } as never);
    let probeCalls = 0;
    const prevProbe = mounted.probe;
    mounted.probe = async () => {
      probeCalls += 1;
      return { success: true };
    };
    let resolveAuth!: (response: Record<string, unknown>) => void;
    mounted.authPromise = () =>
      new Promise((resolve) => {
        resolveAuth = resolve;
      });
    const refreshParams: Array<Record<string, unknown> | undefined> = [];
    const deepseekMethod = {
      id: 'sorbet:deepseek:api_key',
      providerId: 'deepseek',
      providerName: 'DeepSeek',
      type: 'api_key' as const,
      name: 'API key',
      isCustom: false,
    };
    store.set(localMachineIdAtom, machineId);
    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'local-post-auth-sync-store',
      requestLocalSorbetCredentials: async (_id: string, request: { method: string }) => {
        mounted.calls.push(request.method);
        return {
          type: 'sorbet/credentials-list',
          credentials: [],
          authenticationMethods: [deepseekMethod],
        };
      },
      requestLocalSorbetProviders: async (
        _id: string,
        request: { method: string; params?: Record<string, unknown> }
      ) => {
        mounted.calls.push(request.method);
        if (request.method === 'sorbet/providers-refresh') {
          refreshParams.push(request.params);
          return { type: 'sorbet/providers-refresh' };
        }
        return runtime.requestLocalSorbetProviders(_id, request);
      },
    } as never);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <Provider store={store}>
              <SorbetBridge>
                <SorbetProbe out={observed} />
                <ProvidersPanel />
              </SorbetBridge>
            </Provider>
          </QueryClientProvider>
        );
      });
      for (let turn = 0; turn < 10 && observed.state?.status === 'loading'; turn += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(observed.state?.status).toBe('ready');

      const addKeyButton = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Add API key'
      );
      expect(addKeyButton).toBeDefined();
      mounted.calls.length = 0;
      probeCalls = 0;

      // Verified sign-in: invalidates store & catalog without unfiltered network refresh or reprobe.
      await act(async () => addKeyButton?.click());
      await act(async () => {
        resolveAuth({
          type: 'machine/acp-authenticate_response',
          machineId,
          requestId: 'pending-auth',
          agentType: 'sorbet',
          success: true,
          disposition: 'authenticated',
          capabilitiesRefreshed: true,
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mounted.calls).toContain('sorbet/credentials-list');
      expect(mounted.calls).not.toContain('sorbet/providers-refresh');
      expect(probeCalls).toBe(0);

      // Sign-in where capability verification failed: refresh is scoped strictly to deepseek.
      mounted.calls.length = 0;
      refreshParams.length = 0;
      const retryButton = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Add API key'
      );
      await act(async () => retryButton?.click());
      await act(async () => {
        resolveAuth({
          type: 'machine/acp-authenticate_response',
          machineId,
          requestId: 'pending-auth',
          agentType: 'sorbet',
          success: true,
          disposition: 'authenticated',
          capabilitiesRefreshed: false,
          error: 'Capability refresh failed',
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(refreshParams).toEqual([{ configId: lodyAgent.id, providerId: 'deepseek' }]);
    } finally {
      mounted.authPromise = null;
      mounted.probe = prevProbe;
    }
  });

  it('stays in Settings instead of opening Setup when an already-configured machine fails a cold store read', async () => {
    harness.reset();
    mounted.machine = machine({
      id: machineId,
      name: 'MyMac',
      protocolCapabilities: PLAINTEXT_DAEMON,
    });
    mounted.configs = [lodyAgent];
    store.set(localMachineIdAtom, machineId);
    store.set(activeWorkspaceRuntimeAtom, {
      ...runtime,
      workspaceId: 'cold-error-configured-machine',
      requestLocalSorbetCredentials: async () => {
        throw new Error('Daemon store RPC timed out');
      },
      requestLocalSorbetProviders: async () => {
        throw new Error('Daemon store RPC timed out');
      },
    } as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Provider store={store}>
            <Harness />
          </Provider>
        </QueryClientProvider>
      );
    });
    for (let turn = 0; turn < 12; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(container.querySelector('nav[aria-label="Lody Agent"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Connect a model provider');
  });

  it('excludes optional unsynced MCP checks from Review "N to fix" failures', async () => {
    vi.useFakeTimers();
    try {
      harness.reset();
      harness.step(4, machineId);
      mounted.machine = machine({
        id: machineId,
        name: 'MyMac',
        protocolCapabilities: PLAINTEXT_DAEMON,
      });
      mounted.configs = [lodyAgent];
      store.set(localMachineIdAtom, machineId);
      store.set(activeWorkspaceRuntimeAtom, {
        ...runtime,
        workspaceId: 'review-optional-mcp',
        requestLocalSorbetCredentials: async () => ({
          type: 'sorbet/credentials-list',
          credentials: [{ providerId: 'anthropic', type: 'oauth' }],
          authenticationMethods: [],
        }),
        requestLocalSorbetProviders: async (_id: string, req: { method: string }) =>
          req.method === 'sorbet/models-list'
            ? {
                type: 'sorbet/models-list',
                models: [
                  {
                    selector: 'anthropic/claude-opus-4-6',
                    providerId: 'anthropic',
                    modelId: 'claude-opus-4-6',
                    displayName: 'Claude Opus 4.6',
                  },
                ],
              }
            : { type: 'sorbet/providers-list', providers: [] },
      } as never);

      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <Provider store={store}>
              <Harness />
            </Provider>
          </QueryClientProvider>
        );
      });
      for (let turn = 0; turn < 8; turn += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      await act(async () => {
        vi.advanceTimersByTime(5_000);
        await Promise.resolve();
      });

      expect(container.textContent).not.toMatch(/\d+ to fix on/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Sorbet multi-account catalog helpers and bridge integration', () => {
  const derivedCodexId = 'openai-codex--00000000-0000-4000-8000-000000000001';
  const derivedKimiId = 'kimi-coding--00000000-0000-4000-8000-000000000002';

  it('groups derived accounts under their parent official provider without duplicating top-level rows', () => {
    const methods = [
      {
        id: 'sorbet:openai-codex:oauth',
        providerId: 'openai-codex',
        providerName: 'OpenAI Codex',
        type: 'oauth' as const,
        name: 'ChatGPT',
        isCustom: false,
      },
      {
        id: `sorbet:${derivedCodexId}:oauth`,
        providerId: derivedCodexId,
        providerName: 'OpenAI Codex · Work',
        type: 'oauth' as const,
        name: 'ChatGPT',
        isCustom: false,
      },
    ];
    const accounts = [
      {
        id: derivedCodexId,
        baseProviderId: 'openai-codex',
        name: 'OpenAI Codex · Work',
      },
    ];

    const topRows = providerRows(methods, ['openai-codex', derivedCodexId], [], [], accounts);
    expect(topRows.map((row) => row.id)).toEqual(['openai-codex']);

    const codexParent = topRows[0]!;
    const subRows = derivedAccountRows(
      codexParent,
      accounts,
      methods,
      ['openai-codex', derivedCodexId],
      []
    );
    expect(subRows).toHaveLength(1);
    expect(subRows[0]?.id).toBe(derivedCodexId);
    expect(subRows[0]?.name).toBe('OpenAI Codex · Work');
    expect(subRows[0]?.methods.map((method) => method.id)).toEqual([
      `sorbet:${derivedCodexId}:oauth`,
    ]);
    expect(defaultDerivedAccountName(codexParent, subRows)).toBe('OpenAI Codex · 3');
  });

  it('enforces kimi-coding single-OAuth ToS limit while keeping API key derivation open', () => {
    const kimiMethods = [
      {
        id: 'sorbet:kimi-coding:api_key',
        providerId: 'kimi-coding',
        providerName: 'Kimi For Coding',
        type: 'api_key' as const,
        name: 'Kimi API key',
        isCustom: false,
      },
      {
        id: 'sorbet:kimi-coding:oauth',
        providerId: 'kimi-coding',
        providerName: 'Kimi For Coding',
        type: 'oauth' as const,
        name: 'Kimi Code (subscription)',
        isCustom: false,
      },
    ];
    const credentials = {
      'kimi-coding': {
        provider: 'kimi-coding',
        method: 'oauth' as const,
        account: 'Signed in',
        addedAt: 1,
      },
    };
    const accounts = [
      {
        id: derivedKimiId,
        baseProviderId: 'kimi-coding',
        name: 'Kimi · API',
      },
    ];

    // Adding a new Kimi account when base slot already holds an OAuth subscription:
    const forNewAccount = resolveAllowedAccountMethods({
      baseProviderId: 'kimi-coding',
      methods: kimiMethods,
      credentials,
      accounts,
    });
    expect(forNewAccount.kimiOauthBlocked).toBe(true);
    expect(forNewAccount.allowedMethods.map((method) => method.type)).toEqual(['api_key']);

    // Re-authenticating the base slot itself still keeps its OAuth method allowed:
    const forExistingOauthHolder = resolveAllowedAccountMethods({
      baseProviderId: 'kimi-coding',
      methods: kimiMethods,
      credentials,
      accounts,
      targetProviderId: 'kimi-coding',
    });
    expect(forExistingOauthHolder.kimiOauthBlocked).toBe(false);
    expect(forExistingOauthHolder.allowedMethods.map((method) => method.type)).toEqual([
      'api_key',
      'oauth',
    ]);

    // Non-Kimi providers allow multiple OAuth subscriptions without blocking:
    const anthropicCheck = resolveAllowedAccountMethods({
      baseProviderId: 'anthropic',
      methods: [
        {
          id: 'sorbet:anthropic:oauth',
          providerId: 'anthropic',
          providerName: 'Anthropic',
          type: 'oauth',
          name: 'Claude Pro/Max',
          isCustom: false,
        },
      ],
      credentials: {
        anthropic: {
          provider: 'anthropic',
          method: 'oauth',
          account: 'Signed in',
          addedAt: 1,
        },
      },
      accounts: [],
    });
    expect(anthropicCheck.kimiOauthBlocked).toBe(false);
    expect(anthropicCheck.allowedMethods.map((method) => method.type)).toEqual(['oauth']);
  });

  it('gates sorbetProviderAccounts capability across local, remote E2EE, and sealed RemoteRpc planes', () => {
    expect(supportsSorbetProviderAccounts(machine(), machineId)).toBe(false);
    expect(
      supportsSorbetProviderAccounts(
        machine({ protocolCapabilities: { ...PLAINTEXT_DAEMON, sorbetProviderAccounts: 1 } }),
        machineId
      )
    ).toBe(true);
    expect(
      supportsSorbetProviderAccounts(
        machine({ protocolCapabilities: { ...PLAINTEXT_DAEMON, sorbetProviderAccounts: 1 } }),
        otherMachineId
      )
    ).toBe(false);
    expect(
      supportsSorbetProviderAccounts(
        machine({
          protocolCapabilities: {
            ...ENCRYPTED_DAEMON,
            sorbetProviderAccountsRemote: 1,
          },
        }),
        otherMachineId
      )
    ).toBe(true);
    expect(
      supportsSorbetProviderAccounts(
        machine({
          protocolCapabilities: {
            ...PLAINTEXT_DAEMON,
            sorbetRemoteRpc: 1,
            sorbetProviderAccounts: 1,
          },
        }),
        otherMachineId
      )
    ).toBe(true);
  });

  it('queries, mutates, and mirrors derived provider accounts when supported while degrading cleanly on older daemons', async () => {
    const queryClient = createTestQueryClient();
    const observed: ObservedSorbet = { state: null, host: null, actions: null };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const accountMutations: Array<{ method: string; params: unknown }> = [];

    try {
      mounted.calls.length = 0;
      mounted.configs = [lodyAgent];
      // 1. Older daemon without sorbetProviderAccounts does NOT call sorbet/provider-accounts-list
      mounted.machine = machine({ protocolCapabilities: PLAINTEXT_DAEMON });
      getDefaultStore().set(localMachineIdAtom, machineId);
      getDefaultStore().set(activeWorkspaceRuntimeAtom, runtime);

      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
            </SorbetBridge>
          </QueryClientProvider>
        );
      });
      for (let turn = 0; turn < 15 && observed.state?.status === 'loading'; turn += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(observed.state?.status).toBe('ready');
      expect(observed.state?.accounts).toEqual([]);
      expect(mounted.calls).not.toContain('sorbet/provider-accounts-list');

      // 2. Capable daemon queries sorbet/provider-accounts-list and executes create/update/delete
      mounted.calls.length = 0;
      mounted.machine = machine({
        protocolCapabilities: { ...PLAINTEXT_DAEMON, sorbetProviderAccounts: 1 },
      });
      getDefaultStore().set(activeWorkspaceRuntimeAtom, {
        ...runtime,
        requestLocalSorbetProviders: async (
          id: string,
          req: { method: string; params?: unknown }
        ) => {
          if (req.method === 'sorbet/provider-accounts-list') {
            mounted.calls.push(req.method);
            return {
              type: 'sorbet/provider-accounts-list',
              accounts: [
                {
                  id: derivedCodexId,
                  baseProviderId: 'openai-codex',
                  name: 'OpenAI Codex · Work',
                },
              ],
            };
          }
          if (
            req.method === 'sorbet/provider-accounts-create' ||
            req.method === 'sorbet/provider-accounts-update' ||
            req.method === 'sorbet/provider-accounts-delete'
          ) {
            accountMutations.push({ method: req.method, params: req.params });
            if (req.method === 'sorbet/provider-accounts-delete') {
              return { type: 'sorbet/provider-accounts-delete' };
            }
            return {
              type: req.method,
              account: {
                id: derivedCodexId,
                baseProviderId: 'openai-codex',
                name: 'OpenAI Codex · Renamed',
              },
            };
          }
          return runtime.requestLocalSorbetProviders(id, req);
        },
      } as never);

      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
            </SorbetBridge>
          </QueryClientProvider>
        );
      });
      for (let turn = 0; turn < 15 && observed.state?.accounts.length === 0; turn += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(mounted.calls).toContain('sorbet/provider-accounts-list');
      expect(observed.state?.accounts).toEqual([
        {
          id: derivedCodexId,
          baseProviderId: 'openai-codex',
          name: 'OpenAI Codex · Work',
        },
      ]);

      await act(async () => {
        await observed.actions?.createAccount({
          baseProviderId: 'openai-codex',
          name: 'OpenAI Codex · Work',
        });
        await observed.actions?.updateAccount(derivedCodexId, {
          name: 'OpenAI Codex · Renamed',
        });
        await observed.actions?.deleteAccount(derivedCodexId);
      });
      expect(accountMutations.map((item) => item.method)).toEqual([
        'sorbet/provider-accounts-create',
        'sorbet/provider-accounts-update',
        'sorbet/provider-accounts-delete',
      ]);

      // 3. Unreachable remote machine reads sorbetStore.accounts from Machine Flock mirror
      getDefaultStore().set(localMachineIdAtom, otherMachineId);
      const row = (key: unknown[], value: unknown) => ({ key, value });
      mounted.rowsByMachineId[machineId] = {
        [JSON.stringify(['sorbetStore', 'credentials'])]: row(['sorbetStore', 'credentials'], {
          v: 1,
          mirroredAt: 1_760_000_000_000,
          credentials: [{ providerId: derivedCodexId, type: 'oauth' }],
        }),
        [JSON.stringify(['sorbetStore', 'accounts'])]: row(['sorbetStore', 'accounts'], {
          v: 1,
          mirroredAt: 1_760_000_000_000,
          accounts: [
            {
              id: derivedCodexId,
              baseProviderId: 'openai-codex',
              name: 'OpenAI Codex · Mirrored',
            },
          ],
        }),
      };
      mounted.rowsVersion += 1;
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
            </SorbetBridge>
          </QueryClientProvider>
        );
      });
      expect(observed.state?.status).toBe('mirrored');
      expect(observed.state?.accounts).toEqual([
        {
          id: derivedCodexId,
          baseProviderId: 'openai-codex',
          name: 'OpenAI Codex · Mirrored',
        },
      ]);
    } finally {
      await act(async () => root.unmount());
      queryClient.clear();
      container.remove();
      mounted.rowsByMachineId = {};
    }
  });

  it('drives inline account creation with Kimi single-OAuth ToS filtering, rename, delete, and paused OAuth auto-open', async () => {
    await initI18n();
    const queryClient = createTestQueryClient();
    const observed: ObservedSorbet = { state: null, host: null, actions: null };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const storedAccounts: Array<{ id: string; baseProviderId: string; name: string }> = [
      {
        id: derivedCodexId,
        baseProviderId: 'openai-codex',
        name: 'OpenAI Codex · Work',
      },
    ];
    const methodsWithKimiAndCodex = [
      ...authenticationMethods,
      {
        id: 'sorbet:openai-codex:oauth',
        providerId: 'openai-codex',
        providerName: 'OpenAI Codex',
        type: 'oauth' as const,
        name: 'ChatGPT',
        isCustom: false,
      },
      {
        id: `sorbet:${derivedCodexId}:oauth`,
        providerId: derivedCodexId,
        providerName: 'OpenAI Codex · Work',
        type: 'oauth' as const,
        name: 'ChatGPT',
        isCustom: false,
      },
      {
        id: 'sorbet:kimi-coding:api_key',
        providerId: 'kimi-coding',
        providerName: 'Kimi For Coding',
        type: 'api_key' as const,
        name: 'Kimi API key',
        isCustom: false,
      },
      {
        id: 'sorbet:kimi-coding:oauth',
        providerId: 'kimi-coding',
        providerName: 'Kimi For Coding',
        type: 'oauth' as const,
        name: 'Kimi Code (subscription)',
        isCustom: false,
      },
    ];

    try {
      mounted.authTargets.length = 0;
      mounted.configs = [lodyAgent];
      mounted.machine = machine({
        protocolCapabilities: {
          ...PLAINTEXT_DAEMON,
          sorbetProviderAccounts: 1,
          acpAuthenticationInteractions: 2,
          acpAuthenticationMethodSelection: 1,
        },
      });
      getDefaultStore().set(localMachineIdAtom, machineId);
      getDefaultStore().set(machineMetaCacheAtom, {
        [getMachineRoomId(machineId)]: mounted.machine,
      } as never);
      getDefaultStore().set(activeWorkspaceRuntimeAtom, {
        ...runtime,
        requestLocalSorbetCredentials: async () => ({
          type: 'sorbet/credentials-list',
          credentials: [
            { providerId: 'openai-codex', type: 'oauth' },
            { providerId: 'kimi-coding', type: 'oauth' },
          ],
          authenticationMethods: [
            ...methodsWithKimiAndCodex,
            ...storedAccounts
              .filter((acc) => acc.id !== derivedCodexId)
              .map((acc) => ({
                id: `sorbet:${acc.id}:api_key`,
                providerId: acc.id,
                providerName: acc.name,
                type: 'api_key' as const,
                name: 'Kimi API key',
                isCustom: false,
              })),
          ],
        }),
        requestLocalSorbetProviders: async (
          id: string,
          req: {
            method: string;
            params?: {
              providerId?: string;
              account?: { baseProviderId?: string; name: string };
            };
          }
        ) => {
          if (req.method === 'sorbet/provider-accounts-list') {
            return {
              type: 'sorbet/provider-accounts-list',
              accounts: [...storedAccounts],
            };
          }
          if (req.method === 'sorbet/provider-accounts-create') {
            const created = {
              id: derivedKimiId,
              baseProviderId: req.params?.account?.baseProviderId ?? 'kimi-coding',
              name: req.params?.account?.name ?? 'Kimi · 2',
            };
            storedAccounts.push(created);
            return { type: 'sorbet/provider-accounts-create', account: created };
          }
          if (req.method === 'sorbet/provider-accounts-update') {
            const target = storedAccounts.find((item) => item.id === req.params?.providerId);
            if (target && req.params?.account?.name) {
              target.name = req.params.account.name;
            }
            return {
              type: 'sorbet/provider-accounts-update',
              account: target ?? {
                id: req.params?.providerId ?? derivedCodexId,
                baseProviderId: 'openai-codex',
                name: req.params?.account?.name ?? '',
              },
            };
          }
          if (req.method === 'sorbet/provider-accounts-delete') {
            const idx = storedAccounts.findIndex((item) => item.id === req.params?.providerId);
            if (idx >= 0) storedAccounts.splice(idx, 1);
            return { type: 'sorbet/provider-accounts-delete' };
          }
          return runtime.requestLocalSorbetProviders(id, req);
        },
      } as never);

      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
              <ProvidersPanel />
            </SorbetBridge>
          </QueryClientProvider>
        );
      });
      for (let turn = 0; turn < 20 && observed.state?.status === 'loading'; turn += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      // 1. Add-account draft card renders after existing derived rows, starts with an empty input,
      //    states that existing accounts above are untouched, and uses explicit creation verbs.
      const buttonsBefore = [...container.querySelectorAll('button')];
      const renameCodexBefore = buttonsBefore.find(
        (btn) => btn.getAttribute('aria-label') === 'Rename OpenAI Codex · Work'
      );
      expect(renameCodexBefore).toBeDefined();
      const derivedRowEl = renameCodexBefore?.closest('div')?.parentElement;
      expect(derivedRowEl).toBeDefined();

      const addCodexBtn = buttonsBefore.find(
        (btn) => btn.getAttribute('aria-label') === 'Add OpenAI Codex account'
      );
      expect(addCodexBtn).toBeDefined();
      await act(async () => {
        addCodexBtn?.click();
      });
      const codexFormEl = container.querySelector('form');
      expect(codexFormEl).not.toBeNull();
      expect(
        Boolean(
          derivedRowEl &&
            codexFormEl &&
            (derivedRowEl.compareDocumentPosition(codexFormEl) &
              Node.DOCUMENT_POSITION_FOLLOWING) !==
              0 &&
            (derivedRowEl.compareDocumentPosition(codexFormEl) &
              Node.DOCUMENT_POSITION_CONTAINED_BY) ===
              0
        )
      ).toBe(true);
      const codexNameInput = codexFormEl?.querySelector('input');
      expect(codexNameInput?.value).toBe('');
      expect(codexFormEl?.textContent).toContain('Add another OpenAI Codex account');
      expect(codexFormEl?.textContent).toContain('without changing existing');
      await act(async () => {
        addCodexBtn?.click();
      });

      const addKimiBtn = buttonsBefore.find(
        (btn) => btn.getAttribute('aria-label') === 'Add Kimi For Coding account'
      );
      expect(addKimiBtn).toBeDefined();

      await act(async () => {
        addKimiBtn?.click();
      });

      // Kimi draft card explains single-OAuth ToS limit and only offers API key creation
      expect(container.textContent).toContain('allows one subscription sign-in per device');
      const formEl = container.querySelector('form');
      expect(formEl).not.toBeNull();
      const kimiNameInput = formEl?.querySelector('input');
      expect(kimiNameInput?.value).toBe('');
      const formButtons = [...(formEl?.querySelectorAll('button') ?? [])];
      expect(formButtons.map((b) => b.textContent?.trim())).toEqual([
        'Cancel',
        'Add & enter API key',
      ]);

      await act(async () => {
        formButtons[1]?.click();
        for (let turn = 0; turn < 15; turn += 1) {
          await Promise.resolve();
        }
      });
      expect(storedAccounts.find((acc) => acc.id === derivedKimiId)?.name).toBe(
        'Kimi For Coding · 2'
      );
      // One-step inline creation immediately auto-starts authentication for the chosen method:
      expect(mounted.authTargets.at(-1)?.methodId).toBe(`sorbet:${derivedKimiId}:api_key`);

      // 2. Trigger OAuth sign-in on derived Codex account and verify auto-open browser is suppressed
      mounted.authTargets.length = 0;
      const renameCodexBtn = [...container.querySelectorAll('button')].find(
        (btn) => btn.getAttribute('aria-label') === 'Rename OpenAI Codex · Work'
      );
      expect(renameCodexBtn).toBeDefined();
      const codexSubRow = renameCodexBtn?.closest('div')?.parentElement;
      const codexSignInBtn = [...(codexSubRow?.querySelectorAll('button') ?? [])].find(
        (btn) => btn.textContent?.trim() === 'Sign in'
      );
      expect(codexSignInBtn).toBeDefined();

      await act(async () => {
        codexSignInBtn?.click();
        await Promise.resolve();
      });
      expect(mounted.authTargets).toHaveLength(1);
      expect(mounted.authTargets[0]?.methodId).toBe(`sorbet:${derivedCodexId}:oauth`);
      await act(async () => {
        mounted.authTargets[0]?.onProgress?.({
          type: 'machine/acp-authenticate-progress',
          machineId,
          authenticationRequestId: 'pending-auth',
          status: 'authorization',
          authorizationUrl: 'https://auth.openai.com/authorize?client_id=derived',
        } as never);
        await Promise.resolve();
      });
      expect(openSpy).not.toHaveBeenCalled();

      // 3. Delete derived Codex account via two-step confirmation
      const deleteCodexBtn = [...container.querySelectorAll('button')].find(
        (btn) => btn.getAttribute('aria-label') === 'Delete OpenAI Codex · Work'
      );
      expect(deleteCodexBtn).toBeDefined();
      await act(async () => {
        deleteCodexBtn?.click();
      });
      const confirmDeleteBtn = [...container.querySelectorAll('button')].find(
        (btn) => btn.textContent?.trim() === 'Delete account'
      );
      expect(confirmDeleteBtn).toBeDefined();
      await act(async () => {
        confirmDeleteBtn?.click();
        for (let turn = 0; turn < 15; turn += 1) {
          await Promise.resolve();
        }
      });
      expect(storedAccounts.some((acc) => acc.id === derivedCodexId)).toBe(false);
    } finally {
      openSpy.mockRestore();
      await act(async () => root.unmount());
      queryClient.clear();
      container.remove();
      mounted.authTargets.length = 0;
      getDefaultStore().set(machineMetaCacheAtom, {} as never);
    }
  });

  it('groups derived account models under their custom account name & brand mark in model pickers and includes derived accounts in connected summaries', () => {
    const accounts = [
      {
        id: derivedCodexId,
        baseProviderId: 'openai-codex',
        name: 'OpenAI Codex · Work',
      },
    ];
    const methods = [
      {
        id: 'sorbet:openai-codex:oauth',
        providerId: 'openai-codex',
        providerName: 'OpenAI Codex',
        type: 'oauth' as const,
        name: 'ChatGPT',
        isCustom: false,
      },
      {
        id: `sorbet:${derivedCodexId}:oauth`,
        providerId: derivedCodexId,
        providerName: 'OpenAI Codex · Work',
        type: 'oauth' as const,
        name: 'ChatGPT',
        isCustom: false,
      },
    ];

    const groups = modelGroups(
      [
        {
          id: 'openai-codex/gpt-5-codex',
          providerId: 'openai-codex',
          modelId: 'gpt-5-codex',
          name: 'GPT-5 Codex',
        },
        {
          id: `${derivedCodexId}/gpt-5-codex`,
          providerId: derivedCodexId,
          modelId: 'gpt-5-codex',
          name: 'GPT-5 Codex',
        },
      ],
      'Models',
      methods,
      [],
      accounts
    );
    expect(
      groups.map((group) => ({
        key: group.key,
        label: group.label,
        providerId: group.provider?.id,
      }))
    ).toEqual([
      { key: 'openai-codex', label: 'OpenAI Codex', providerId: 'openai-codex' },
      { key: derivedCodexId, label: 'OpenAI Codex · Work', providerId: derivedCodexId },
    ]);

    // When only the derived account is connected, Setup Review still lists its custom name:
    const summaryNames = connectedProviderNames({
      authenticationMethods: methods,
      credentials: {
        [derivedCodexId]: {
          provider: derivedCodexId,
          method: 'oauth',
          account: 'Signed in',
          addedAt: 1,
        },
      },
      customs: [],
      accounts,
      unnamedProviderLabel: 'Unnamed provider',
      unnamedEndpointLabel: 'Unnamed endpoint',
    });
    expect(summaryNames).toEqual(['OpenAI Codex · Work']);
  });

  it('invalidates cached hostSettings when deleting a derived account that was set as defaultModel on the daemon', async () => {
    const queryClient = createTestQueryClient();
    const observed: ObservedSorbet = { state: null, host: null, actions: null };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let daemonDefaultModel: { providerId: string; modelId: string } | undefined = {
      providerId: derivedCodexId,
      modelId: 'gpt-5-codex',
    };

    try {
      mounted.configs = [lodyAgent];
      mounted.machine = machine({
        protocolCapabilities: {
          ...PLAINTEXT_DAEMON,
          sorbetProviderAccounts: 1,
          sorbetHostSettings: 4,
        },
      });
      getDefaultStore().set(localMachineIdAtom, machineId);
      getDefaultStore().set(activeWorkspaceRuntimeAtom, {
        ...runtime,
        requestLocalSorbetHostSettings: async () => ({
          type: 'sorbet/host-settings-get',
          settings: daemonDefaultModel ? { defaultModel: daemonDefaultModel } : {},
        }),
        requestLocalSorbetProviders: async (id: string, req: { method: string }) => {
          if (req.method === 'sorbet/provider-accounts-list') {
            return {
              type: 'sorbet/provider-accounts-list',
              accounts: [
                {
                  id: derivedCodexId,
                  baseProviderId: 'openai-codex',
                  name: 'OpenAI Codex · Work',
                },
              ],
            };
          }
          if (req.method === 'sorbet/provider-accounts-delete') {
            // Daemon's deleteAccount clears host-settings.json defaultModel server-side:
            daemonDefaultModel = undefined;
            return { type: 'sorbet/provider-accounts-delete' };
          }
          return runtime.requestLocalSorbetProviders(id, req);
        },
      } as never);

      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <SorbetBridge>
              <SorbetProbe out={observed} />
            </SorbetBridge>
          </QueryClientProvider>
        );
      });
      for (let turn = 0; turn < 15 && observed.host?.status !== 'ready'; turn += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(observed.host?.settings?.defaultModel).toEqual({
        providerId: derivedCodexId,
        modelId: 'gpt-5-codex',
      });

      await act(async () => {
        await observed.actions?.deleteAccount(derivedCodexId);
        for (let turn = 0; turn < 15; turn += 1) {
          await Promise.resolve();
        }
      });
      expect(observed.host?.settings?.defaultModel).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      queryClient.clear();
      container.remove();
    }
  });
});
