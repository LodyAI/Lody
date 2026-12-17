// @vitest-environment jsdom
/**
 * A machine publishes the Sorbet store capabilities from its own daemon and the
 * `Remote` pair only from an encrypted workspace. A browser in a plaintext
 * workspace therefore sees a current daemon that serves nobody but itself, which
 * is neither an old daemon nor an empty machine.
 */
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
import { settingsDialogOpenAtom } from '../src/atoms/settings';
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
import { ModelsPanel, PermissionsPanel, ProvidersPanel } from '../src/components/harness/panels';
import {
  SorbetBridge,
  sorbet,
  sorbetStoreAccess,
  supportsSorbetEndpointEdit,
  supportsSorbetHostSettings,
} from '../src/components/harness/sorbet';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { getMachineRoomId } from '@lody/shared';
import { initI18n } from '../src/i18n';
import { getHarness, harness } from '../src/components/harness/store';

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
      return { requestId: 'pending-auth', promise: new Promise(() => {}) };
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

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    harness.reset();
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
    container.remove();
    mounted.rowsByMachineId = {};
    mounted.rowsVersion = 0;
  });

  /** Mount and let the bridge's sequential reads settle; `loading` is the only wait signal. */
  const render = async (node: ReactNode) => {
    root = createRoot(container);
    await act(async () => {
      root?.render(node);
    });
    for (let turn = 0; turn < 20 && getHarness().status === 'loading'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  };

  /** Mount one button that runs a bridge action and wait until that action settles. */
  const renderAction = async (label: string, run: () => Promise<void>) => {
    const finished = { current: false };
    await render(
      <SorbetBridge>
        <button
          type="button"
          onClick={() => {
            void run().finally(() => {
              finished.current = true;
            });
          }}
        >
          {label}
        </button>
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
        <span>surface</span>
      </SorbetBridge>
    );

    expect(getHarness().status).toBe('unreachable');
    expect(mounted.calls).toEqual([]);
    expect(getHarness().credentials).toEqual({});
    expect(getHarness().customs).toEqual([]);
  });

  it('reads the same machine from its own host', async () => {
    getDefaultStore().set(localMachineIdAtom, machineId);
    await render(
      <SorbetBridge>
        <span>surface</span>
      </SorbetBridge>
    );
    expect(getHarness().status).toBe('ready');
    expect(mounted.calls).toContain('sorbet/credentials-list');
    expect(mounted.calls).toContain('sorbet/providers-list');
  });

  it('reads a remote machine once the workspace advertises the remote capabilities', async () => {
    mounted.machine = machine({ protocolCapabilities: ENCRYPTED_DAEMON });
    await render(
      <SorbetBridge>
        <span>surface</span>
      </SorbetBridge>
    );
    expect(getHarness().status).toBe('ready');
    expect(Object.keys(getHarness().credentials)).toEqual(['anthropic']);
    expect(getHarness().customs.map((custom) => custom.name)).toEqual(['Acme Gateway']);
  });

  it('does not claim an endpoint list it could not read', async () => {
    await render(
      <SorbetBridge>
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

  it('drops an explicit profile model pick when the endpoint that served it is removed', async () => {
    getDefaultStore().set(localMachineIdAtom, machineId);
    harness.setProfileDefault('mainModel', 'gateway/meridian');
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

    await renderAction('delete', () => sorbet.deleteEndpoint('gateway'));

    expect(deleted).toEqual(['gateway']);
    expect(getHarness().profile.mainModel).toBe('');
    expect(getHarness().profileKeys ?? []).not.toContain('mainModel');
  });

  it('keeps an explicit profile model pick when the Provider is only disconnected', async () => {
    getDefaultStore().set(localMachineIdAtom, machineId);
    harness.setProfileDefault('mainModel', 'anthropic/claude-sonnet');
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

    await renderAction('disconnect', () => sorbet.disconnect('anthropic'));

    expect(loggedOut).toEqual(['anthropic']);
    expect(getHarness().profile.mainModel).toBe('anthropic/claude-sonnet');
    expect(getHarness().profileKeys).toContain('mainModel');
  });

  it('does not ask for a provider before a model list it could not read', async () => {
    await render(
      <SorbetBridge>
        <ModelsPanel scope="profile" />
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

  it.each([true, false])(
    'opens the configured chat without losing an existing chat address (already on chat: %s)',
    async (alreadyOnChat) => {
      vi.useFakeTimers();
      try {
        mounted.availableModels = [{ id: 'fixture' }];
        mounted.showDevices = true;
        const store = getDefaultStore();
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
        mounted.availableModels = [];
        mounted.showDevices = false;
        vi.useRealTimers();
      }
    }
  );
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
        <ProvidersPanel />
      </SorbetBridge>
    );
    expect(getHarness().status).toBe('ready');
    expect(getHarness().authenticationStatus).toBe('ready');
    expect(container.textContent).toContain('Anthropic');
    const readsAfterMount = mounted.calls.length;

    // Simulate mergeMachineFlockMachineMeta projecting a fresh MachineViewMeta reference
    // on an unrelated Flock write (rate limits, local project, ACP capability).
    mounted.rowsVersion = 1;
    mounted.machine = machine();
    await act(async () => {
      root?.render(
        <SorbetBridge>
          <ProvidersPanel />
        </SorbetBridge>
      );
      await Promise.resolve();
    });

    expect(mounted.calls.length).toBe(readsAfterMount);
    expect(getHarness().status).toBe('ready');
    expect(getHarness().authenticationStatus).toBe('ready');
    expect(getHarness().authenticationMethods.length).toBeGreaterThan(0);
    expect(Object.keys(getHarness().credentials)).toEqual(['anthropic']);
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
    container.remove();
    mounted.rowsByMachineId = {};
  });

  const render = async (node: ReactNode) => {
    root = createRoot(container);
    await act(async () => {
      root?.render(node);
    });
    for (let turn = 0; turn < 20 && getHarness().status === 'loading'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  };

  it('draws the machine\u2019s own list without asking RPC it does not answer', async () => {
    await render(
      <SorbetBridge>
        <ProvidersPanel />
      </SorbetBridge>
    );

    const state = getHarness();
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
        <ProvidersPanel />
      </SorbetBridge>
    );

    expect(getHarness().status).toBe('ready');
    expect(getHarness().mirroredAt).toBeNull();
    expect(mounted.calls).toContain('sorbet/credentials-list');
  });

  it('keeps the old daemon\u2019s answer when no mirror was ever published', async () => {
    mounted.machine = machine({ protocolCapabilities: {} });
    mounted.rowsByMachineId = {};

    await render(
      <SorbetBridge>
        <ProvidersPanel />
      </SorbetBridge>
    );

    expect(getHarness().status).toBe('unsupported');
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
  const setupsAtom = getAllProviderSetupsAtom as PrimitiveAtom<ProviderSetupTask[]>;
  beforeEach(async () => {
    await initI18n('en');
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
        <Provider store={store}>
          <Harness />
        </Provider>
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
    await act(async () => harness.applyAuthentication([], 'loading'));
    await act(async () => harness.applyAuthentication(authenticationMethods, 'ready'));
    expect(mounted.authTargets).toHaveLength(1);
    await act(async () =>
      harness.applyRemote({ credentials: {}, customs: [], models: [], status: 'ready' })
    );
    await act(async () => harness.applyAuthentication([], 'loading'));
    await act(async () => harness.applyAuthentication(authenticationMethods, 'ready'));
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
    expect(container.textContent).toContain('bubblewrap');
    expect(container.textContent?.split('bubblewrap').length).toBe(2);
    expect(container.textContent).toContain('Failure code: runtime-unavailable');
    expect(container.textContent).toContain('Retry after fixing MyMac');
    const remove = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Remove setup'
    );
    expect(remove).toBeDefined();
    await act(async () => remove?.click());
    expect(removed).toEqual([pending.id]);
    expect(container.textContent).not.toContain('bubblewrap');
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
      expect(getHarness().credentials).toEqual({});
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
    expect(getHarness().authenticationStatus).toBe('ready');
    expect(getHarness().credentials).toEqual({});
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
        expect(getHarness().authenticationStatus).toBe('ready');
        expect(container.textContent).not.toContain('Endpoint saved');
      }
      expect(
        Array.from(container.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === 'Add API key'
        )?.disabled
      ).toBe(false);
      expect(getHarness().authenticationMethods).toContainEqual(method);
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

  beforeEach(async () => {
    await initI18n('en');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    harness.reset();
    harness.select(machineId);
    harness.finish();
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
        <Provider store={store}>
          <SorbetBridge>
            <Settings stage="settings" page="support" onPage={() => {}} onPair={() => {}} />
          </SorbetBridge>
        </Provider>
      );
    });

    expect(getHarness().hostSettingsStatus).toBe('loading');
    expect(container.textContent).not.toContain('unavailable on this device');
    expect(container.textContent).not.toContain('Update Lody on MyMac');

    await act(async () => {
      resolveFirst({
        type: 'sorbet/host-settings-get',
        settings: { harnessFeedback: { enabled: false } },
      });
    });
    expect(getHarness().hostSettingsStatus).toBe('ready');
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
        <Provider store={store}>
          <SorbetBridge>
            <Settings stage="settings" page="support" onPage={() => {}} onPair={() => {}} />
          </SorbetBridge>
        </Provider>
      );
    });

    expect(getHarness().hostSettingsStatus).toBe('error');
    expect(container.textContent).toContain('Could not read settings from this device.');
    expect(container.textContent).not.toContain('unavailable on this device');
    const retry = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Retry'
    );
    expect(retry).toBeDefined();

    await act(async () => retry?.click());
    expect(getHarness().hostSettingsStatus).toBe('ready');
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
            settings: { sandboxMode: 'disabled' },
          });
        }
        reads += 1;
        // The read that follows a write is the recovery path. Leaving it
        // unanswered proves the control moved on the write's own answer.
        if (reads > 1) return new Promise(() => {});
        return Promise.resolve({
          type: 'sorbet/host-settings-get',
          settings: { sandboxMode: 'workspace-write' },
        });
      },
    } as never);

    await act(async () => {
      root.render(
        <Provider store={store}>
          <SorbetBridge>
            <PermissionsPanel scope="profile" />
          </SorbetBridge>
        </Provider>
      );
    });
    for (let turn = 0; turn < 10 && getHarness().hostSettingsStatus !== 'ready'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(getHarness().hostSettings?.sandboxMode).toBe('workspace-write');

    const fileAccess = container.querySelector('[role="radiogroup"][aria-label="File access"]');
    expect(fileAccess?.querySelector('[aria-checked="true"]')?.textContent).toBe('Read & write');

    const off = Array.from(fileAccess?.querySelectorAll('[role="radio"]') ?? []).find(
      (button) => button.textContent?.trim() === 'Off'
    );
    await act(async () => off?.click());

    const writes = requests.filter((request) => request.method === 'sorbet/host-settings-update');
    expect(writes).toEqual([
      { method: 'sorbet/host-settings-update', params: { patch: { sandboxMode: 'disabled' } } },
    ]);
    expect(getHarness().hostSettings?.sandboxMode).toBe('disabled');
    expect(fileAccess?.querySelector('[aria-checked="true"]')?.textContent).toBe('Off');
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
        <Provider store={store}>
          <SorbetBridge>
            <ProvidersPanel />
          </SorbetBridge>
        </Provider>
      );

    await act(async () => mountSurface());
    for (let turn = 0; turn < 10 && getHarness().status === 'loading'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(getHarness().status).toBe('ready');
    expect(getHarness().authenticationStatus).toBe('ready');
    expect(container.textContent).toContain('Anthropic');
    expect(container.textContent).toContain('Acme Gateway');

    blockRevalidation = true;
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => mountSurface());

    expect(getHarness().status).toBe('ready');
    expect(getHarness().authenticationStatus).toBe('ready');
    expect(container.textContent).toContain('Anthropic');
    expect(container.textContent).toContain('Acme Gateway');
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();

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
        <Provider store={store}>
          <Harness />
        </Provider>
      );
    });

    expect(container.textContent).not.toContain('Connect a model provider');

    for (let turn = 0; turn < 10 && getHarness().status === 'loading'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(getHarness().status).toBe('ready');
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
        <Provider store={store}>
          <SorbetBridge>
            <ProvidersPanel />
          </SorbetBridge>
        </Provider>
      );
    });
    for (let turn = 0; turn < 10 && getHarness().status === 'loading'; turn += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(getHarness().status).toBe('ready');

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

    expect(getHarness().status).toBe('ready');
    expect(container.contains(gatewayRowBefore!)).toBe(true);
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();

    await act(async () => {
      releaseRefresh();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getHarness().status).toBe('ready');
    expect(container.contains(gatewayRowBefore!)).toBe(true);
    expect(container.textContent).toContain('Qwen 3 Coder');
    expect(mounted.calls).not.toContain('sorbet/host-settings-get');
  });
});
