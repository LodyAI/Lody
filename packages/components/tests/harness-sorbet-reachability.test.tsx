// @vitest-environment jsdom
/**
 * A machine publishes the Sorbet store capabilities from its own daemon and the
 * `Remote` pair only from an encrypted workspace. A browser in a plaintext
 * workspace therefore sees a current daemon that serves nobody but itself, which
 * is neither an old daemon nor an empty machine.
 */
import { Provider, createStore } from 'jotai';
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
import { ModelsPanel, ProvidersPanel } from '../src/components/harness/panels';
import {
  SorbetBridge,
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
const PLAINTEXT_DAEMON = { sorbetCredentials: 1, sorbetProviders: 3, sorbetHostSettings: 1 };
/** The same daemon in an encrypted workspace. */
const ENCRYPTED_DAEMON = {
  ...PLAINTEXT_DAEMON,
  sorbetCredentialsRemote: 1,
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
  showDevices: false,
  selected: '',
  create: async (_config: unknown) => {},
  retry: async (_id: string) => {},
  authTargets: [] as Array<{ machineId: string; configId: string }>,
  /** The rows a machine published into its Machine Flock, keyed by machine id. */
  rowsByMachineId: {} as Record<string, unknown>,
}));

const runtime = {
  requestLocalSorbetCredentials: async (_machineId: string, request: { method: string }) => {
    mounted.calls.push(request.method);
    return {
      type: 'sorbet/credentials-list',
      credentials: [{ providerId: 'anthropic', type: 'oauth' }],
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
  useMachineFlockRows: (machineId: string | null | undefined) =>
    (machineId ? mounted.rowsByMachineId[machineId] : undefined) ?? mounted.emptyRows,
}));

/** One stable atom per read: a fresh atom would resubscribe on every render. */
vi.mock('@/atoms/agents', async () => {
  const { atom } = await import('jotai');
  const configs = atom(() => mounted.configs);
  return {
    getAgentConfigsByMachineAtomFamily: () => configs,
    getAllAgentConfigAtom: configs,
    cmdUpdateAgentConfigAtom: atom(null),
    getAllProviderSetupsAtom: atom([]),
    cmdCreateProviderSetupAtom: atom(null, (_get, _set, config) => mounted.create(config)),
    cmdRetryProviderSetupAtom: atom(null, (_get, _set, id) => mounted.retry(id)),
    deleteProviderSetupAtom: atom(null),
  };
});

vi.mock('@/hooks/use-refresh-machine-acp-capabilities', () => ({
  useRefreshMachineAcpCapabilities: () => async () => ({ success: true }),
}));

vi.mock('@/components/harness/device-capabilities', () => ({
  useDeviceCapabilities: () => ({
    status: 'ready',
    models: [],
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
    startAuthentication: (args: { machineId: string; configId: string }) => {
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
    getDefaultStore().set(activeWorkspaceRuntimeAtom, runtime);
    getDefaultStore().set(localMachineIdAtom, null);
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    container.remove();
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
        button.textContent?.includes('Start building')
      );
      expect(finish?.disabled).toBe(true);
      expect(container.textContent).toContain('Workspace MCP servers read');
    } finally {
      vi.useRealTimers();
    }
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
        credentials: [{ providerId: 'anthropic', type: 'oauth' }],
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
    expect(Object.keys(state.credentials)).toEqual(['anthropic']);
    expect(state.customs.map((custom) => custom.name)).toEqual(['Acme Gateway']);
    expect(state.models.map((model) => model.selector)).toEqual(['gateway/meridian']);
    expect(mounted.calls).toEqual([]);

    const text = container.textContent ?? '';
    expect(text).toContain('Acme Gateway');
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
    expect(signIn.length).toBeGreaterThan(0);
    expect(signIn.every((button) => button.hasAttribute('disabled'))).toBe(true);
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
    expect(footer).toContain('1 connected');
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
    expect(container.textContent).toContain('Try again');
    expect(signIn()?.disabled).toBe(false);
    mounted.retry = async (id) => {
      retried.push(id);
      store.set(setupsAtom, [{ ...pending, status: 'awaiting-auth', attempt: 2 }]);
    };
    await act(async () => signIn()?.click());
    expect(retried).toEqual([pending.id, pending.id]);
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
});
