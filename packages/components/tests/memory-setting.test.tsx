// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest';
import {
  CLOUD_PLATFORM_CAPABILITIES,
  createStore as createPlatformStore,
  type CloudMemoryStoragePort,
  type PlatformProvider,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import {
  AGENT_ROLE_VERSION,
  LODY_MEMORY_PROVIDER_ID,
  MEMORY_REPOS_PROTOCOL_VERSION,
  MEMORY_REPO_VERSION,
  type AgentConfigId,
  type AgentRoleId,
  type BotId,
  type MachineId,
  type MachineMemoryRepoRequest,
  type MachineMemoryRepoResponse,
  type MachineViewMeta,
  type MemoryAssociation,
  type MemoryProviderResponse,
  type MemoryRepoDoc,
  type SessionId,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { localProbeResultAtom } from '../src/atoms/local-probe';
import { agentConfigMetaCacheAtom } from '../src/atoms/doc-meta';
import {
  botModeBetaEnabledAtom,
  developerModeEnabledAtom,
  navigateDesktopSettingsAtom,
  userAtom,
} from '../src/atoms';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import {
  EMPTY_WORKSPACE_CATALOG,
  type WorkspaceCatalogSnapshot,
} from '../src/lib/workspace-catalog-room';
import {
  resolveCloudMemoryAdmissionStatus,
  resolveMemoryRepoTargetMachineId,
} from '../src/hooks/use-memory-catalog';
import { MemorySetting, RoleMemoryPicker } from '../src/components/settings/memory-setting';
import { MemoryRepoBrowser } from '../src/components/memory/memory-repo-browser';
import { createTestQueryClient } from '../src/lib/query-client';
import { MemoryAgentConnectList } from '../src/components/settings/memory-agent-connect';
import { MemoryInstallCard } from '../src/components/settings/memory-install';
import { initI18n } from '../src/i18n';
import { toastManager } from '../src/lib/toast';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let toastSpy: MockInstance<typeof toastManager.add>;
beforeEach(() => {
  toastSpy = vi.spyOn(toastManager, 'add');
});
afterEach(() => toastSpy.mockRestore());

const mocks = vi.hoisted(() => ({
  entries: [] as MemoryAssociation[],
  failSave: false,
  beforeLink: async (_entry: MemoryAssociation) => {},
  remote: true,
  cloudMemory: false,
  inPane: false,
  catalog: null as WorkspaceCatalogSnapshot | null,
  requestMemoryRepo: vi.fn(
    async (
      _machineId: MachineId,
      _request: MachineMemoryRepoRequest
    ): Promise<MachineMemoryRepoResponse> => ({
      type: 'machine/memory-repo',
      ok: true,
      cloudStatus: { available: false, provisioned: false },
    })
  ),
  online: 'online' as 'online' | 'offline' | 'unknown',
  machines: new Map<MachineId, MachineViewMeta>(),
  accessByMachineId: new Map<
    MachineId,
    { machineId: string; ownerUserId: string; sharedWithTeam: boolean; updatedAt: number }
  >(),
  onlineIds: new Set<MachineId>(),
  provider: {
    result: {
      type: 'machine/memory',
      status: 'not_installed',
      memories: [],
    } as MemoryProviderResponse,
    busy: false,
    signIn: vi.fn(async () => undefined as MemoryProviderResponse | undefined),
    signInPoll: vi.fn(async () => undefined as MemoryProviderResponse | undefined),
    update: vi.fn(async () => undefined as MemoryProviderResponse | undefined),
    create: vi.fn(async () => undefined as MemoryProviderResponse | undefined),
  },
  /** Per-provider hook state; providers absent here share `provider`. */
  byProvider: {} as Record<string, unknown>,
  openExternalUrl: vi.fn(async () => true),
}));

vi.mock('../src/hooks/use-open-settings', () => ({
  useOpenSettings: () => ({ openSettings: vi.fn() }),
}));
vi.mock('../src/hooks/use-workspace-agent-roles', () => ({
  useWorkspaceAgentRoles: () => ({ roles: [], synced: true }),
}));
vi.mock('../src/lib/app-platform', () => ({
  useAppCapability: (capability: string) =>
    capability === 'cloudMemory' ? mocks.cloudMemory : mocks.remote,
}));
vi.mock('../src/hooks/use-workspace-catalog', () => ({
  useWorkspaceCatalog: () => mocks.catalog ?? EMPTY_WORKSPACE_CATALOG,
  useWorkspaceCatalogSelector: <T,>(selector: (snapshot: typeof EMPTY_WORKSPACE_CATALOG) => T) =>
    selector(mocks.catalog ?? EMPTY_WORKSPACE_CATALOG),
}));
vi.mock('../src/hooks/use-machine-flock-agent-configs', () => ({
  useMachineFlockAgentConfigsForMachineIds: () => {},
}));
vi.mock('../src/hooks/use-visible-machine-metas', () => ({
  useVisibleMachineMetas: () => ({
    machines: mocks.machines,
    accessByMachineId: mocks.accessByMachineId,
  }),
}));
vi.mock('../src/hooks/use-machine-online-status', () => ({
  useMachineOnlineStatus: () => mocks.online,
  useOnlineMachineIds: () => mocks.onlineIds,
}));
vi.mock('../src/hooks/use-memory-provider', () => ({
  useMemoryProvider: (_machineId: string, providerId: string) =>
    mocks.byProvider[providerId] ?? mocks.provider,
}));
vi.mock('../src/hooks/use-memory-associations', () => ({
  useMemoryAssociations: (machineId: string) => ({
    entries: mocks.entries.filter((entry) => entry.machineId === machineId),
    link: async (entry: MemoryAssociation) => {
      await mocks.beforeLink(entry);
      if (mocks.failSave) throw new Error('storage unavailable');
      mocks.entries = [...mocks.entries, entry];
    },
    edit: async (entry: MemoryAssociation) => {
      mocks.entries = mocks.entries.map((value) =>
        value.machineId === entry.machineId && value.memoryId === entry.memoryId ? entry : value
      );
    },
    remove: async (entry: MemoryAssociation) => {
      mocks.entries = mocks.entries.filter((value) => value !== entry);
    },
  }),
}));

vi.mock('../src/lib/native-browser', () => ({
  openExternalUrl: (url: string) => mocks.openExternalUrl(url),
}));
vi.mock('../src/components/settings/settings-page-header', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/components/settings/settings-page-header')>();
  return {
    ...actual,
    useInSettingsPane: () => mocks.inPane,
    useSettingsPane: () => null,
  };
});

const localId = 'local' as MachineId;
const remoteId = 'remote' as MachineId;

function machine(id: MachineId, name: string, supported = true): MachineViewMeta {
  return {
    id,
    name,
    cliVersion: '0.80.0',
    os: 'macOS',
    sessions: [],
    raceLimits: {},
    protocolCapabilities: supported ? { memoryProviders: 2 } : {},
  };
}

function stubResizeObserver() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  await initI18n('en');
  mocks.entries = [];
  mocks.failSave = false;
  mocks.beforeLink = async () => {};
  mocks.remote = true;
  mocks.cloudMemory = false;
  mocks.inPane = false;
  mocks.catalog = { ...EMPTY_WORKSPACE_CATALOG, memoryRepos: [], bots: [], roles: [] };
  mocks.requestMemoryRepo.mockReset();
  mocks.requestMemoryRepo.mockResolvedValue({
    type: 'machine/memory-repo',
    ok: true,
    cloudStatus: { available: false, provisioned: false },
  });
  mocks.online = 'online';
  mocks.machines = new Map([
    [localId, machine(localId, 'This Mac')],
    [remoteId, machine(remoteId, 'Build box')],
  ]);
  mocks.accessByMachineId = new Map();
  mocks.onlineIds = new Set([localId]);
  mocks.provider.result = {
    type: 'machine/memory',
    status: 'not_installed',
    memories: [],
  };
  mocks.provider.busy = false;
  mocks.byProvider = {};
  mocks.provider.create.mockReset();
  mocks.provider.signIn.mockReset();
  mocks.provider.signInPoll.mockReset();
  mocks.openExternalUrl.mockClear();
  stubResizeObserver();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function renderSetting(configureStore?: (store: ReturnType<typeof createStore>) => void) {
  const store = createStore();
  store.set(localProbeResultAtom, { ok: true, machineId: localId });
  configureStore?.(store);
  await act(async () =>
    root.render(
      <Provider store={store}>
        <MemorySetting />
      </Provider>
    )
  );
}

function button(label: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (node) => node.textContent?.trim() === label || node.getAttribute('aria-label') === label
  );
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}
async function click(label: string) {
  await act(async () => button(label).click());
}
async function fill(label: string, value: string) {
  const node = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    `[aria-label="${label}"]`
  );
  if (!node) throw new Error(`Missing field ${label}`);
  await act(async () => {
    const prototype =
      node.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
/** Answers the action of the newest toast, as a click on it would. */
async function answerToast(label: string) {
  const { actionProps } = toastSpy.mock.lastCall![0];
  expect(actionProps?.children).toBe(label);
  await act(async () => actionProps?.onClick?.({} as never));
}
async function submit() {
  await act(async () =>
    document
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  );
}
function ready() {
  mocks.provider.result = {
    type: 'machine/memory',
    status: 'ready',
    memories: [
      { id: 'reviewer', name: 'Reviewer', description: 'Review lessons' },
      { id: 'designer', name: 'Designer', description: 'Design lessons' },
    ],
  };
}
const saved = {
  machineId: 'local',
  providerId: 'nowledge-mem',
  memoryId: 'reviewer',
  name: 'Reviewer',
  description: 'Review lessons',
};

async function selectRailProvider(name: string) {
  const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((node) =>
    node.textContent?.includes(name)
  );
  if (!option) throw new Error(`Missing provider option ${name}`);
  await act(async () => option.click());
}

it('shows an empty state with supported provider brands and opens the two-column Add Memory dialog', async () => {
  await renderSetting();
  expect(container.textContent).toContain('No memories added yet');
  expect(container.textContent).toContain('Nowledge Mem');
  expect(container.textContent).toContain('EverMe');
  expect(container.textContent).toContain('PowerContext');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  const pageButtons = [...container.querySelectorAll('button')].map((node) => node.textContent);
  expect(pageButtons).not.toContain('Get Nowledge Mem');
  expect(pageButtons).not.toContain('One-click download');
  expect(pageButtons).not.toContain('Get PowerContext');

  await click('Add memory');
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog?.textContent).toContain('Nowledge Mem');
  expect(dialog?.textContent).toContain('Per role');
  expect(dialog?.textContent).toContain('EverMe');
  expect(dialog?.textContent).toContain('PowerContext');
  expect(dialog?.textContent).toContain('Global');
  expect(dialog?.textContent).toContain('Get Nowledge Mem');

  await selectRailProvider('EverMe');
  expect(dialog?.textContent).toContain('One-click download');
  expect(dialog?.textContent).toContain('Install manually');

  await selectRailProvider('PowerContext');
  expect(dialog?.textContent).toContain('Get PowerContext');
});

it('opens the dialog preselected when clicking a supported provider chip in the empty state', async () => {
  await renderSetting();
  await click('EverMe');
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog?.textContent).toContain('One-click download');
});

it('shows global providers as one Global item with connected Agent Provider logos and role-scoped items alongside it', async () => {
  mocks.entries = [saved];
  mocks.byProvider['nowledge-mem'] = {
    ...mocks.provider,
    result: {
      type: 'machine/memory',
      status: 'ready',
      memories: [{ id: 'reviewer', name: 'Reviewer', description: 'Review lessons' }],
    },
  };
  mocks.byProvider.everme = {
    ...mocks.provider,
    result: {
      type: 'machine/memory',
      status: 'ready',
      memories: [],
      account: 'person@example.com',
      agents: [
        {
          id: 'codex',
          displayName: 'Codex',
          integration: 'hook',
          supported: true,
          connectable: true,
          connected: true,
        },
        {
          id: 'claude',
          displayName: 'Claude Code',
          integration: 'hook',
          supported: true,
          connectable: true,
          connected: true,
        },
        {
          id: 'kimi',
          displayName: 'Kimi Code',
          integration: 'mcp',
          supported: true,
          connectable: true,
          connected: false,
        },
      ],
    },
  };
  mocks.byProvider.powercontext = {
    ...mocks.provider,
    result: { type: 'machine/memory', status: 'not_installed', memories: [] },
  };
  await renderSetting((store) => {
    store.set(agentConfigMetaCacheAtom, {
      'cfg-codex': {
        id: 'cfg-codex' as never,
        machineId: localId,
        name: 'Codex',
        cliType: 'builtin',
        agentType: 'codex',
        env: {},
      },
      'cfg-claude': {
        id: 'cfg-claude' as never,
        machineId: localId,
        name: 'Claude Code',
        cliType: 'builtin',
        agentType: 'claude',
        env: {},
      },
    });
  });
  expect(container.textContent).toContain('EverMe');
  expect(container.textContent).toContain('Global');
  expect(container.textContent).toContain('person@example.com');
  expect(container.textContent).toContain('Connected agents: 2');
  expect(container.textContent).toContain('Reviewer');
  expect(container.textContent).toContain('Review lessons');
  expect(container.textContent).not.toContain('PowerContext');

  const connectedLabels = [
    ...container.querySelectorAll<HTMLButtonElement>('[aria-label="Connected agents"] button'),
  ].map((node) => node.getAttribute('aria-label'));
  expect(connectedLabels).toEqual(['Codex · Hook', 'Claude Code · Hook']);

  await click('Manage EverMe');
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog?.textContent).toContain('Codex');
  expect(dialog?.textContent).toContain('Disconnect');
});

it('enforces local-only restrictions for global providers when viewing a remote machine', async () => {
  mocks.onlineIds = new Set([localId, remoteId]);
  await renderSetting((store) => {
    store.set(navigateDesktopSettingsAtom, { tab: 'memory', machineId: remoteId });
  });
  expect(container.textContent).toContain('EverMe and PowerContext');
  expect(container.textContent).toContain('continue working normally');

  await click('Add memory');
  await selectRailProvider('EverMe');
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain('holds one person’s memory');
  expect(dialog?.textContent).not.toContain('One-click download');
  expect(dialog?.textContent).not.toContain('Sign in to EverMe');

  await selectRailProvider('PowerContext');
  expect(dialog?.textContent).toContain('PowerContext can only be viewed and managed locally');
  expect(dialog?.textContent).toContain('continue working normally');
  expect(dialog?.textContent).not.toContain('signed in');
  expect(dialog?.textContent).not.toContain('Get PowerContext');

  // Local machines and offline remote machines must not stack the remote local-only notice.
  await renderSetting((store) => {
    store.set(navigateDesktopSettingsAtom, { tab: 'memory', machineId: localId });
  });
  expect(container.textContent).not.toContain('viewed and managed locally');

  mocks.online = 'offline';
  await renderSetting((store) => {
    store.set(navigateDesktopSettingsAtom, { tab: 'memory', machineId: remoteId });
  });
  expect(container.textContent).not.toContain('viewed and managed locally');
});

it('shows saved memories immediately while another provider is still probing', async () => {
  mocks.entries = [saved];
  mocks.byProvider['nowledge-mem'] = {
    ...mocks.provider,
    result: {
      type: 'machine/memory',
      status: 'ready',
      memories: [{ id: 'reviewer', name: 'Reviewer', description: 'Review lessons' }],
    },
  };
  mocks.byProvider.everme = { ...mocks.provider, result: undefined };
  await renderSetting();
  expect(container.textContent).toContain('Review lessons');
  expect(container.textContent).not.toContain('EverMe');
});

it('waits for the install receipt before asking after the job', async () => {
  // A first reply slower than one poll interval used to be overtaken by the
  // poll and read as a failed install while the machine was still installing.
  vi.useFakeTimers();
  let answerInstall!: (value: MemoryProviderResponse) => void;
  let landed = false;
  let installed = false;
  const reply = (overrides: Partial<MemoryProviderResponse>): MemoryProviderResponse => ({
    type: 'machine/memory',
    status: 'not_installed',
    memories: [],
    ...overrides,
  });
  const state = {
    ...mocks.provider,
    install: () =>
      new Promise<MemoryProviderResponse>((resolve) => {
        answerInstall = resolve;
      }),
    installPoll: async () =>
      landed
        ? reply({ status: 'not_running', install: { status: 'done' } })
        : // A poll before the receipt finds no job yet.
          reply({ install: { status: 'failed' } }),
  } as unknown as Parameters<typeof MemoryInstallCard>[0]['state'];
  await act(async () =>
    root.render(
      <MemoryInstallCard
        name="EverMe"
        providerKey="everme"
        installUrl="https://evermind.ai/everme"
        reason="missing"
        onInstalled={() => {
          installed = true;
        }}
        state={state}
      />
    )
  );
  await click('One-click download');
  await act(async () => vi.advanceTimersByTime(12_000));
  expect(container.textContent).not.toContain('could not install');
  expect(button('One-click download').disabled).toBe(true);
  await act(async () => answerInstall(reply({ install: { status: 'running', step: 'provider' } })));
  landed = true;
  await act(async () => vi.advanceTimersByTime(5_000));
  expect(installed).toBe(true);
  expect(button('One-click download').disabled).toBe(false);
});

it('keeps a connect pending until the job on the machine reports back', async () => {
  vi.useFakeTimers();
  const agent = (id: string, displayName: string, connected: boolean) => ({
    id,
    displayName,
    integration: 'hook' as const,
    supported: true,
    connectable: true,
    connected,
  });
  const before = [agent('claude', 'Claude Code', true), agent('codex', 'Codex', false)];
  const after = [agent('claude', 'Claude Code', true), agent('codex', 'Codex', true)];
  let job: 'running' | 'done' = 'running';
  const state = {
    ...mocks.provider,
    result: {
      type: 'machine/memory' as const,
      status: 'ready' as const,
      memories: [],
      agents: before,
    },
    connect: vi.fn(async () => ({
      type: 'machine/memory' as const,
      status: 'ready' as const,
      memories: [],
      agentsJob: { status: 'running' as const },
    })),
    connectPoll: async () => ({
      type: 'machine/memory' as const,
      status: 'ready' as const,
      memories: [],
      agentsJob: { status: job },
      ...(job === 'done' ? { agents: after } : {}),
    }),
  } as unknown as Parameters<typeof MemoryAgentConnectList>[0]['state'];
  await act(async () =>
    root.render(
      <MemoryAgentConnectList
        name="EverMe"
        providerKey="everme"
        configs={[
          { agentType: 'claude', name: 'Claude Code' },
          { agentType: 'codex', name: 'Codex' },
        ]}
        agents={before}
        state={state}
        disabled={false}
      />
    )
  );
  await click('Connect Codex');
  const codex = () => button('Connect Codex');
  expect(codex().getAttribute('aria-busy')).toBe('true');
  // The request came back long ago; the machine is still running the job.
  await act(async () => vi.advanceTimersByTime(2_000));
  expect(codex().getAttribute('aria-busy')).toBe('true');
  job = 'done';
  await act(async () => vi.advanceTimersByTime(2_000));
  expect(codex().getAttribute('aria-busy')).toBe('false');
});

it('words a PowerContext connection in its own terms, including the first-connection notice', async () => {
  const claude = {
    id: 'claude',
    displayName: 'Claude Code',
    integration: 'hook' as const,
    supported: true,
    connectable: true,
    connected: false,
    notice: 'connect_failed' as const,
  };
  const state = {
    ...mocks.provider,
    result: { type: 'machine/memory', status: 'ready', memories: [], agents: [claude] },
    connect: vi.fn(async () => undefined),
  } as unknown as Parameters<typeof MemoryAgentConnectList>[0]['state'];
  await act(async () =>
    root.render(
      <MemoryAgentConnectList
        name="PowerContext"
        providerKey="powercontext"
        configs={[
          { agentType: 'claude', name: 'Claude Code' },
          { agentType: 'deepseek', name: 'DeepSeek Harness' },
        ]}
        agents={[claude]}
        state={state}
        disabled={false}
      />
    )
  );
  expect(container.textContent).toContain('Not available through PowerContext yet');
  expect(container.querySelector('[title]')?.getAttribute('title')).toContain(
    'powercontext doctor'
  );
  await click('Connect Claude Code');
  const dialog = document.querySelector('[role="alertdialog"], [role="dialog"]');
  expect(dialog?.textContent).toContain('prompt capture is on by default');
  expect(dialog?.textContent).toContain('outside Lody');
  expect(dialog?.textContent).toContain('every participant’s prompts');
  expect(`${container.textContent}${dialog?.textContent}`).not.toContain('EverMe');
});

it.each([
  ['PowerContext', 'powercontext', true],
  ['EverMe', 'everme', false],
])(
  'asks before a %s disconnect only when it removes more than Lody added',
  async (name, key, asks) => {
    const claude = {
      id: 'claude',
      displayName: 'Claude Code',
      integration: 'hook' as const,
      supported: true,
      connectable: true,
      connected: true,
    };
    const disconnect = vi.fn(async () => undefined);
    const state = {
      ...mocks.provider,
      result: { type: 'machine/memory', status: 'ready', memories: [], agents: [claude] },
      disconnect,
    } as unknown as Parameters<typeof MemoryAgentConnectList>[0]['state'];
    await act(async () =>
      root.render(
        <MemoryAgentConnectList
          name={name}
          providerKey={key}
          configs={[{ agentType: 'claude', name: 'Claude Code' }]}
          agents={[claude]}
          state={state}
          disabled={false}
        />
      )
    );
    await click('Disconnect Claude Code');
    const dialog = document.querySelector('[role="alertdialog"], [role="dialog"]');
    if (!asks) {
      expect(dialog).toBeNull();
      expect(disconnect).toHaveBeenCalledWith(['claude']);
      return;
    }
    expect(disconnect).not.toHaveBeenCalled();
    expect(dialog?.textContent).toContain('outside Lody');
    expect(dialog?.textContent).toContain('deletes the credential');
    expect(dialog?.textContent).toContain('login shell');
    const confirm = [...(dialog?.querySelectorAll('button') ?? [])].find(
      (node) => node.textContent?.trim() === 'Disconnect'
    );
    await act(async () => confirm?.click());
    expect(disconnect).toHaveBeenCalledWith(['claude']);
  }
);

it.each([
  ['PowerContext', 'powercontext', true],
  ['EverMe', 'everme', false],
])('asks before a %s connect while another agent is connected: %s', async (name, key, asks) => {
  const agent = (id: string, displayName: string, connected: boolean) => ({
    ...{ id, displayName, integration: 'hook' as const },
    ...{ supported: true, connectable: true, connected },
  });
  const agents = [agent('claude', 'Claude Code', true), agent('codex', 'Codex', false)];
  const connect = vi.fn(async () => undefined);
  const state = {
    ...mocks.provider,
    result: { type: 'machine/memory', status: 'ready', memories: [], agents },
    connect,
  } as unknown as Parameters<typeof MemoryAgentConnectList>[0]['state'];
  await act(async () =>
    root.render(
      <MemoryAgentConnectList
        name={name}
        providerKey={key}
        configs={[
          { agentType: 'claude', name: 'Claude Code' },
          { agentType: 'codex', name: 'Codex' },
        ]}
        agents={agents}
        state={state}
        disabled={false}
      />
    )
  );
  await click('Connect Codex');
  const dialog = document.querySelector('[role="alertdialog"], [role="dialog"]');
  if (asks) {
    expect(dialog?.textContent).toContain('every participant’s prompts');
    expect(connect).not.toHaveBeenCalled();
  } else {
    expect(dialog).toBeNull();
    expect(connect).toHaveBeenCalledWith(['codex']);
  }
});

it('shows a reminder in the plain style and a failed check as a warning', async () => {
  const agent = (id: string, displayName: string, notice: 'check_failed' | 'select_extension') => ({
    ...{ id, displayName, integration: 'hook' as const, supported: true },
    ...{ connectable: true, connected: true, notice },
  });
  const agents = [
    agent('pi', 'Pi', 'select_extension'),
    agent('kimi', 'Kimi Code', 'check_failed'),
  ];
  const state = {
    ...mocks.provider,
    result: { type: 'machine/memory', status: 'ready', memories: [], agents },
  } as unknown as Parameters<typeof MemoryAgentConnectList>[0]['state'];
  await act(async () =>
    root.render(
      <MemoryAgentConnectList
        name="PowerContext"
        providerKey="powercontext"
        configs={[
          { agentType: 'pi', name: 'Pi' },
          { agentType: 'kimi', name: 'Kimi Code' },
        ]}
        agents={agents}
        state={state}
        disabled={false}
      />
    )
  );
  const noticeClass = (short: string) =>
    [...container.querySelectorAll('span[title]')].find((node) => node.textContent?.includes(short))
      ?.className;
  const reminder = noticeClass('select it in Pi settings');
  const warning = noticeClass('check failed');
  expect(reminder).toBeDefined();
  expect(warning).toBeTruthy();
  expect(reminder).not.toBe(warning);
});

it('uninstalls an installed EverMe after confirming, keeps a failure retryable, then offers the install again', async () => {
  vi.useFakeTimers();
  mocks.machines.set(localId, {
    ...machine(localId, 'This Mac'),
    protocolCapabilities: { memoryProviders: 3 },
  });
  const reply = (overrides: Partial<MemoryProviderResponse>): MemoryProviderResponse => ({
    type: 'machine/memory',
    status: 'ready',
    memories: [],
    agents: [],
    ...overrides,
  });
  let outcome: 'permission' | 'done' = 'permission';
  const everme = {
    ...mocks.provider,
    result: reply({}),
    connectPoll: vi.fn(async () => undefined),
    uninstall: vi.fn(async () => reply({ uninstall: { status: 'running' } })),
    uninstallPoll: vi.fn(async () =>
      outcome === 'done'
        ? reply({ status: 'not_installed', agents: undefined, uninstall: { status: 'done' } })
        : reply({ uninstall: { status: 'failed', failure: 'permission' } })
    ),
    refresh: vi.fn(async () => {
      everme.result = reply({ status: 'not_installed', agents: undefined });
      return everme.result;
    }),
  };
  mocks.byProvider.everme = everme;
  await renderSetting();
  await click('EverMe');
  const trigger = () => button('Uninstall');
  const confirm = async () => {
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('npm uninstall -g @everme/cli');
    expect(dialog?.textContent).toContain('memories');
    const action = [...(dialog?.querySelectorAll('button') ?? [])].find(
      (node) => node.textContent?.trim() === 'Uninstall'
    );
    await act(async () => action?.click());
  };

  await act(async () => trigger().click());
  expect(everme.uninstall).not.toHaveBeenCalled();
  await confirm();
  expect(everme.uninstall).toHaveBeenCalledTimes(1);
  expect(trigger().disabled).toBe(true);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Uninstalling EverMe');
  await act(async () => vi.advanceTimersByTime(3_000));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    'EverMe is still installed'
  );
  expect(trigger().disabled).toBe(false);

  outcome = 'done';
  await act(async () => trigger().click());
  await confirm();
  await act(async () => vi.advanceTimersByTime(3_000));
  expect(everme.refresh).toHaveBeenCalled();
  await renderSetting();
  const labels = [...document.querySelectorAll('[role="dialog"] button')].map(
    (node) => node.textContent
  );
  expect(labels).toContain('One-click download');
  expect(labels).not.toContain('Uninstall');
});

it('offers no uninstall on a machine whose Lody cannot run it', async () => {
  mocks.byProvider.everme = {
    ...mocks.provider,
    result: { type: 'machine/memory', status: 'ready', memories: [], agents: [] },
  };
  await renderSetting();
  await click('EverMe');
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain('EverMe');
  const labels = [...(dialog?.querySelectorAll('button') ?? [])].map((node) => node.textContent);
  expect(labels).not.toContain('Uninstall');
});

it('explains how to start a stopped provider inside the Add Memory dialog and disables submission', async () => {
  mocks.provider.result = { type: 'machine/memory', status: 'not_running', memories: [] };
  await renderSetting();
  await click('Add memory');
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain('Start Nowledge Mem on this machine');
  expect(button('Create and import').disabled).toBe(true);
  expect(mocks.entries).toEqual([]);
});

it('shows only saved associations and links exactly one external identity using its name and description', async () => {
  ready();
  await renderSetting();
  expect(container.textContent).not.toContain('Review lessons');
  await click('Add memory');
  await click('Import');
  expect(document.querySelector('[role="dialog"] dl')).toBeNull();
  await act(async () =>
    document.querySelector<HTMLButtonElement>('[role="checkbox"][aria-label="Designer"]')!.click()
  );
  expect(document.querySelector('[role="dialog"] dl')).toBeNull();
  expect(document.querySelector('[role="dialog"] dl input')).toBeNull();
  await submit();
  expect(mocks.entries).toEqual([
    { ...saved, memoryId: 'designer', name: 'Designer', description: 'Design lessons' },
  ]);
  await renderSetting();
  expect(container.textContent).toContain('Design lessons');
  expect(container.textContent).not.toContain('Review lessons');
  await click('Add memory');
  await click('Import');
  const linked = document.querySelector<HTMLButtonElement>(
    '[role="checkbox"][aria-label="Designer"]'
  )!;
  expect(linked.disabled).toBe(true);
  // Already imported is a fact beside the name, not part of what it is called.
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Designer');
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Imported');
});

function checkbox(name: string) {
  return document.querySelector<HTMLButtonElement>(`[role="checkbox"][aria-label="${name}"]`)!;
}
function importButton() {
  return document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
}

it('retains successful imports and retries only the remaining selections after a failure', async () => {
  ready();
  mocks.beforeLink = async (entry) => {
    if (entry.memoryId === 'designer') throw new Error('storage unavailable');
  };
  await renderSetting();
  await click('Add memory');
  await click('Import');
  await click('Reviewer');
  await click('Designer');
  await submit();
  expect(mocks.entries).toEqual([saved]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await renderSetting();
  await answerToast('Edit');
  expect(checkbox('Reviewer').disabled).toBe(true);
  expect(checkbox('Reviewer').getAttribute('aria-checked')).toBe('false');
  expect(checkbox('Designer').getAttribute('aria-checked')).toBe('true');
  mocks.beforeLink = async () => {};
  await submit();
  expect(mocks.entries.map((entry) => entry.memoryId)).toEqual(['reviewer', 'designer']);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('closes at once and leaves the page usable while the batch is still saving', async () => {
  ready();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  mocks.beforeLink = async () => pending;
  await renderSetting();
  await click('Add memory');
  await click('Import');
  await click('Reviewer');
  await click('Designer');
  await submit();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(mocks.entries).toEqual([]);
  await click('Add memory');
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () => release());
  expect(mocks.entries.map((entry) => entry.memoryId)).toEqual(['reviewer', 'designer']);
  // The form opened meanwhile belongs to the person, not to the finished save.
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
});

it('creates in nmem then retries only the Lody association if saving fails', async () => {
  ready();
  mocks.failSave = true;
  let enrolled = false;
  mocks.provider.create.mockImplementation(async (input) => {
    if (enrolled) throw new Error('duplicate enrollment');
    enrolled = true;
    return {
      type: 'machine/memory',
      status: 'ready',
      memories: [{ id: input.id, name: input.name, description: input.description }],
    };
  });
  await renderSetting();
  await click('Add memory');
  const nameInput = document.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
  expect(nameInput.required).toBe(true);
  expect(nameInput.checkValidity()).toBe(false);
  await fill('Name', 'Writer');
  expect(document.querySelector<HTMLInputElement>('input[aria-label="Agent ID"]')?.value).toBe(
    'writer'
  );
  expect(document.querySelector('[aria-label="Default Space (optional)"]')).toBeNull();
  await fill('Agent ID', 'custom');
  await fill('Name', 'Writer Updated');
  expect(document.querySelector<HTMLInputElement>('input[aria-label="Agent ID"]')?.value).toBe(
    'custom'
  );
  await fill('Agent ID', 'writer');
  await fill('Name', 'Writer');
  await fill('Description (optional)', 'Writing lessons');
  await submit();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await answerToast('Edit');
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    'Created in the provider'
  );
  expect(mocks.entries).toEqual([]);
  mocks.failSave = false;
  await submit();
  expect(mocks.entries).toEqual([
    { ...saved, memoryId: 'writer', name: 'Writer', description: 'Writing lessons' },
  ]);
  await renderSetting();
  expect(container.textContent).toContain('Writing lessons');
});

it('updates the provider profile and Lody metadata, then removes only the import', async () => {
  ready();
  mocks.entries = [saved];
  await renderSetting();
  mocks.provider.update.mockImplementation(async (input) => {
    mocks.provider.result = { type: 'machine/memory', status: 'ready', memories: [{ ...input }] };
    return mocks.provider.result;
  });
  await click('Edit Reviewer');
  await fill('Name', 'My reviewer');
  await fill('Description (optional)', 'Local description');
  await submit();
  expect(mocks.entries).toEqual([
    { ...saved, name: 'My reviewer', description: 'Local description' },
  ]);
  expect(mocks.provider.result.memories[0]?.name).toBe('My reviewer');
  await click('Remove My reviewer from Lody');
  await renderSetting();
  // Emptied, the block offers the step rather than describing the absence —
  // the same full-width control the other provider offers in its own empty
  // state, so the two read as one page.
  expect(button('Add memory')).toBeTruthy();
  expect(mocks.provider.result.memories.map((value) => value.id)).toContain('reviewer');
});

it('warns after a successful missing-identity probe but not after a transport failure', async () => {
  ready();
  mocks.entries = [saved];
  await renderSetting();
  expect(container.textContent).not.toContain('no longer exists');
  mocks.provider.result = { type: 'machine/memory', status: 'ready', memories: [] };
  await renderSetting();
  expect(container.textContent).toContain('no longer exists');
  mocks.provider.result = { type: 'machine/memory', status: 'error', memories: [] };
  await renderSetting();
  expect(container.textContent).not.toContain('no longer exists');
  expect(container.textContent).toContain('Review lessons');
});

it('keeps saved memories listed after their provider is removed from the machine', async () => {
  mocks.entries = [saved];
  await renderSetting();
  expect(container.textContent).toContain('Review lessons');
  expect(button(`Remove ${saved.name} from Lody`)).toBeTruthy();
  await click('Add memory');
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain('Nowledge Mem is not installed on this machine');
  expect(button('Get Nowledge Mem')).toBeTruthy();
});

it('uses only associated identities in the Role picker and prevents selecting a deleted provider identity', async () => {
  ready();
  mocks.entries = [saved];
  mocks.provider.result.memories = [];
  const store = createStore();
  await act(async () =>
    root.render(
      <Provider store={store}>
        <RoleMemoryPicker
          machineId={localId}
          onChange={() => {
            throw new Error('Cannot select missing identity');
          }}
        />
      </Provider>
    )
  );
  expect(container.textContent).toContain('Review lessons');
  expect(button('Link').disabled).toBe(true);
});

it.each(['approved', 'expired'] as const)(
  'keeps polling through transient errors until sign-in is %s',
  async (outcome) => {
    mocks.provider.result = { type: 'machine/memory', status: 'not_running', memories: [] };
    mocks.provider.signIn.mockResolvedValue({
      type: 'machine/memory',
      status: 'not_running',
      memories: [],
      signIn: {
        status: 'pending',
        verificationUrl: 'https://example.com/approve',
        expiresInSec: 60,
      },
    });
    mocks.provider.signInPoll.mockImplementation(async () => {
      const result: MemoryProviderResponse = {
        type: 'machine/memory',
        status: outcome === 'approved' ? 'ready' : 'not_running',
        memories: [],
        signIn: { status: outcome },
        agents: [],
      };
      mocks.provider.result = result;
      return result;
    });
    await renderSetting();
    await click('EverMe');
    vi.useFakeTimers();
    await click('Sign in to EverMe');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Waiting for your browser'
    );
    for (let i = 0; i < 3; i++) {
      mocks.provider.result = { type: 'machine/memory', status: 'error', memories: [] };
      await renderSetting();
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'Waiting for your browser'
      );
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    await renderSetting();
    expect(mocks.provider.result.signIn?.status).toBe(outcome);
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain(
      'Waiting for your browser'
    );
    if (outcome === 'expired')
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
        'This sign-in expired'
      );
  }
);

it('shows the provider’s current name and description after the identity is edited in nmem', async () => {
  ready();
  mocks.entries = [saved];
  mocks.provider.result.memories = [
    { id: 'reviewer', name: 'Gate reviewer', description: 'Read-only review of diffs' },
  ];
  await renderSetting();
  expect(container.textContent).toContain('Gate reviewer');
  expect(container.textContent).toContain('Read-only review of diffs');
  expect(container.textContent).not.toContain('Review lessons');
  mocks.provider.result = { type: 'machine/memory', status: 'error', memories: [] };
  await renderSetting();
  expect(container.textContent).toContain('Review lessons');
});

async function renderPicker(initial?: { providerId: string; memoryId: string }) {
  let value = initial;
  const changes: unknown[] = [];
  const draw = () =>
    root.render(
      <Provider store={createStore()}>
        <RoleMemoryPicker
          machineId={localId}
          value={value}
          onChange={(next) => {
            changes.push(next);
            value = next;
            draw();
          }}
        />
      </Provider>
    );
  await act(async () => draw());
  return { changes, current: () => value };
}
function rowNames() {
  return [...container.querySelectorAll('[aria-pressed]')]
    .filter((node) => node.tagName === 'BUTTON' && !node.textContent?.match(/^(Link|Linked)$/))
    .map((node) => node.textContent);
}
function manyMemories(count: number) {
  const memories = Array.from({ length: count }, (_, index) => ({
    id: `role-${index}`,
    name: `Role ${index}`,
    description: index === 3 ? 'Finds root causes' : undefined,
  }));
  mocks.provider.result = { type: 'machine/memory', status: 'ready', memories };
  mocks.entries = memories.map((memory) => ({
    ...saved,
    memoryId: memory.id,
    name: memory.name,
    description: memory.description,
  }));
}

it('unlinks a Role memory by pressing its Linked button again', async () => {
  ready();
  mocks.entries = [saved];
  const picker = await renderPicker({ providerId: 'nowledge-mem', memoryId: 'reviewer' });
  await click('Linked');
  expect(picker.current()).toBeUndefined();
  await click('Link');
  expect(picker.current()).toEqual({ providerId: 'nowledge-mem', memoryId: 'reviewer' });
});

it('lets a Role unlink a memory whose provider identity was deleted', async () => {
  ready();
  mocks.entries = [saved];
  mocks.provider.result.memories = [];
  const picker = await renderPicker({ providerId: 'nowledge-mem', memoryId: 'reviewer' });
  await click('Linked');
  expect(picker.current()).toBeUndefined();
  expect(button('Link').disabled).toBe(true);
});

it('filters a long Role memory list by name or description and lists the linked memory first', async () => {
  manyMemories(10);
  const picker = await renderPicker({ providerId: 'nowledge-mem', memoryId: 'role-8' });
  expect(rowNames()[0]).toContain('Role 8');
  await fill('Search memories', 'root cause');
  expect(rowNames()).toHaveLength(1);
  expect(rowNames()[0]).toContain('Role 3');
  await click('Link');
  expect(picker.current()).toEqual({ providerId: 'nowledge-mem', memoryId: 'role-3' });
  await fill('Search memories', 'nothing like this');
  expect(container.textContent).toContain('No memories match');
});

it('omits search for a short Role memory list', async () => {
  ready();
  mocks.entries = [saved];
  await renderPicker();
  expect(document.querySelector('[aria-label="Search memories"]')).toBeNull();
});

it('adds search to the Memory page only above seven imported memories on the machine', async () => {
  manyMemories(7);
  await renderSetting();
  expect(document.querySelector('[aria-label="Search memories"]')).toBeNull();
  manyMemories(8);
  await renderSetting();
  await fill('Search memories', 'ROOT CAUSE');
  expect(container.textContent).toContain('Role 3');
  expect(container.textContent).not.toContain('Role 7');
  await fill('Search memories', 'role-7');
  expect(container.textContent).toContain('Role 7');
  expect(container.textContent).not.toContain('Role 3');
  await fill('Search memories', 'nothing like this');
  expect(container.textContent).toContain('No memories match');
  await click('Clear');
  expect(container.textContent).toContain('Role 0');
  expect(container.textContent).toContain('Role 7');
});

it('shows a calm loading card instead of the empty state while probing an online machine with no memories yet', async () => {
  mocks.byProvider.everme = { ...mocks.provider, result: undefined };
  await renderSetting();

  const status = container.querySelector('[role="status"]');
  expect(status?.textContent).toContain('Checking');
  expect(container.textContent).not.toContain('No memories added yet');
  expect(container.textContent).not.toContain('Add memory');
  expect(container.querySelector('[aria-label="Supported memory providers"]')).toBeNull();
});

it('shows a quiet empty list without disabled provider chips or CTA when the machine is offline or unsupported', async () => {
  mocks.online = 'offline';
  await renderSetting();

  expect(container.textContent).toContain('Connect this machine to manage its memories.');
  expect(container.textContent).toContain('No memories added yet');
  expect(container.querySelector('[aria-label="Supported memory providers"]')).toBeNull();
  const buttons = [...container.querySelectorAll('button')].map((node) => node.textContent?.trim());
  expect(buttons).not.toContain('Add memory');
  expect(buttons).not.toContain('EverMe');

  mocks.online = 'online';
  mocks.machines.set(localId, machine(localId, 'This Mac', false));
  await renderSetting();

  expect(container.textContent).toContain('Update this machine’s Lody agent');
  expect(container.querySelector('[aria-label="Supported memory providers"]')).toBeNull();
  const unsupportedButtons = [...container.querySelectorAll('button')].map((node) =>
    node.textContent?.trim()
  );
  expect(unsupportedButtons).not.toContain('Add memory');
});

function makeMemoryRepo(
  overrides: Partial<MemoryRepoDoc> & { id: string; name: string }
): MemoryRepoDoc {
  return {
    v: MEMORY_REPO_VERSION,
    ownerUserId: 'user-1',
    visibility: 'private',
    storage: { kind: 'local', machineId: localId },
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    ...overrides,
  };
}

function makeFakeRuntime(overrides?: {
  contentMode?: 'ordinary' | 'e2ee';
  accountId?: string;
}): WorkspaceRuntime {
  return {
    workspaceId: 'ws-1' as WorkspaceId,
    workspaceSlug: 'ws',
    contentMode: overrides?.contentMode ?? 'ordinary',
    accountId: overrides?.accountId ?? 'user-1',
    requestMemoryRepo: (machineId: MachineId, request: MachineMemoryRepoRequest) =>
      mocks.requestMemoryRepo(machineId, request),
  } as unknown as WorkspaceRuntime;
}

it('renders Lody Memory repos with bound Bot/Role usage and gates Move to cloud on cloudMemory and encryption', async () => {
  const repo = makeMemoryRepo({
    id: 'team-notes',
    name: 'Team notes',
    description: 'Shared engineering notes',
    visibility: 'workspace',
    storage: { kind: 'local', machineId: localId },
  });
  const bot: WorkspaceBot = {
    v: 1,
    id: 'bot:primary:ws-1:user-1' as BotId,
    kind: 'primary',
    ownerUserId: 'user-1',
    visibility: 'private',
    name: 'Helper Bot',
    activeSessionId: 'session-1' as SessionId,
    machineId: localId,
    memory: { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: repo.id },
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
  };
  const role = {
    v: AGENT_ROLE_VERSION,
    id: 'role-reviewer' as AgentRoleId,
    ownerUserId: 'user-1',
    visibility: 'private' as const,
    name: 'Reviewer',
    emoji: '🔍',
    machineId: localId,
    agentConfigId: 'cfg-1' as AgentConfigId,
    runConfig: { memory: { providerId: LODY_MEMORY_PROVIDER_ID, memoryId: repo.id } },
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
  };
  mocks.machines.set(localId, {
    ...machine(localId, 'This Mac'),
    protocolCapabilities: { memoryProviders: MEMORY_REPOS_PROTOCOL_VERSION },
  });
  mocks.catalog = {
    ...EMPTY_WORKSPACE_CATALOG,
    memoryRepos: [repo],
    bots: [bot],
    roles: [role],
    loaded: true,
  };
  const recorded: Array<{ machineId: MachineId; request: MachineMemoryRepoRequest }> = [];
  mocks.requestMemoryRepo.mockImplementation(async (machineId, request) => {
    recorded.push({ machineId, request });
    if (request.action === 'cloudStatus') {
      return {
        type: 'machine/memory-repo',
        ok: true,
        cloudStatus: { available: true, provisioned: true },
      };
    }
    return { type: 'machine/memory-repo', ok: true, migratedFiles: 2 };
  });

  const configureOrdinary = (store: ReturnType<typeof createStore>) => {
    store.set(developerModeEnabledAtom, true);
    store.set(botModeBetaEnabledAtom, true);
    store.set(userAtom, { id: 'user-1' } as never);
    store.set(currentWorkspaceIdAtom, 'ws-1' as WorkspaceId);
    store.set(currentWorkspaceSlugAtom, 'ws');
    store.set(runtimeAtom, makeFakeRuntime({ contentMode: 'ordinary' }));
    store.set(workspaceContentModeAtom, {
      accountId: 'user-1',
      workspaceSlug: 'ws',
      workspaceId: 'ws-1',
      descriptor: {
        workspaceId: 'ws-1',
        contentMode: 'plaintext',
        contentModeVersion: 1,
      } as never,
    });
  };

  // Hidden when Bot developer beta is off.
  mocks.cloudMemory = false;
  mocks.remote = true;
  await renderSetting((store) => {
    store.set(userAtom, { id: 'user-1' } as never);
    store.set(currentWorkspaceIdAtom, 'ws-1' as WorkspaceId);
    store.set(runtimeAtom, makeFakeRuntime({ contentMode: 'ordinary' }));
    store.set(workspaceContentModeAtom, null);
  });
  expect(container.querySelector('[data-lody-memory-row="team-notes"]')).toBeNull();
  expect(container.textContent).not.toContain('Lody Memory');

  await renderSetting(configureOrdinary);
  const row = container.querySelector<HTMLElement>('[data-lody-memory-row="team-notes"]');
  expect(row).not.toBeNull();
  expect(row?.textContent).toContain('Team notes');
  expect(row?.textContent).toContain('This Mac');
  expect(row?.textContent).not.toContain('Local · This Mac');
  expect(row?.textContent).toContain('Shared');
  expect(row?.textContent).toContain('Helper Bot');
  expect(row?.textContent).not.toContain('Reviewer');
  expect(container.querySelector('[data-lody-memory-migrate="team-notes"]')).toBeNull();
  expect(recorded).toEqual([]);

  mocks.remote = false;
  await renderSetting(configureOrdinary);
  const localOnlyRow = container.querySelector<HTMLElement>('[data-lody-memory-row="team-notes"]');
  expect(localOnlyRow?.textContent).not.toContain('This Mac');
  expect(localOnlyRow?.textContent).not.toContain('Local');
  mocks.remote = true;

  mocks.cloudMemory = true;
  await renderSetting((store) => {
    store.set(developerModeEnabledAtom, true);
    store.set(botModeBetaEnabledAtom, true);
    store.set(userAtom, { id: 'user-1' } as never);
    store.set(currentWorkspaceIdAtom, 'ws-1' as WorkspaceId);
    store.set(runtimeAtom, makeFakeRuntime({ contentMode: 'e2ee' }));
    store.set(workspaceContentModeAtom, {
      accountId: 'user-1',
      workspaceSlug: 'ws',
      workspaceId: 'ws-1',
      descriptor: { workspaceId: 'ws-1', contentMode: 'e2ee' } as never,
    });
  });
  const encryptedRow = container.querySelector<HTMLElement>('[data-lody-memory-row="team-notes"]');
  expect(encryptedRow?.textContent).toContain('Local · This Mac');
  const encryptedMigrate = container.querySelector<HTMLButtonElement>(
    '[data-lody-memory-migrate="team-notes"]'
  );
  expect(encryptedMigrate).not.toBeNull();
  expect(encryptedMigrate?.disabled).toBe(true);
  expect(encryptedMigrate?.textContent).toContain('Move to cloud');
  expect(container.textContent).toContain('end-to-end encrypted');
  expect(recorded).toEqual([]);

  // Unknown/unverified workspace admission (`descriptor: null`) also fails closed:
  // no cloudStatus probe is issued and Move to cloud stays unavailable.
  await renderSetting((store) => {
    store.set(developerModeEnabledAtom, true);
    store.set(botModeBetaEnabledAtom, true);
    store.set(userAtom, { id: 'user-1' } as never);
    store.set(currentWorkspaceIdAtom, 'ws-1' as WorkspaceId);
    store.set(currentWorkspaceSlugAtom, 'ws');
    store.set(runtimeAtom, makeFakeRuntime({ contentMode: 'ordinary' }));
    store.set(workspaceContentModeAtom, {
      accountId: 'user-1',
      workspaceSlug: 'ws',
      workspaceId: 'ws-1',
      descriptor: null,
    });
  });
  expect(container.querySelector('[data-lody-memory-migrate="team-notes"]')).toBeNull();
  expect(recorded).toEqual([]);

  await renderSetting(configureOrdinary);
  const enabledMigrate = container.querySelector<HTMLButtonElement>(
    '[data-lody-memory-migrate="team-notes"]'
  );
  expect(enabledMigrate).not.toBeNull();
  expect(enabledMigrate?.disabled).toBe(false);
  await act(async () => enabledMigrate!.click());
  expect(recorded).toContainEqual({
    machineId: localId,
    request: {
      action: 'migrateStorage',
      workspaceId: 'ws-1',
      memoryId: 'team-notes',
      targetKind: 'cloud',
    },
  });
});

it('excludes Lody Memory repos from RoleMemoryPicker', async () => {
  mocks.catalog = {
    ...EMPTY_WORKSPACE_CATALOG,
    memoryRepos: [
      makeMemoryRepo({
        id: 'local-here',
        name: 'Local notebook',
        storage: { kind: 'local', machineId: localId },
      }),
      makeMemoryRepo({
        id: 'cloud-shared',
        name: 'Cloud handbook',
        storage: { kind: 'cloud' },
      }),
    ],
    bots: [],
    roles: [],
    loaded: true,
  };
  const store = createStore();
  store.set(userAtom, { id: 'user-1' } as never);
  await act(async () =>
    root.render(
      <Provider store={store}>
        <RoleMemoryPicker machineId={localId} onChange={() => {}} />
      </Provider>
    )
  );

  expect(container.querySelector('[data-lody-memory-option]')).toBeNull();
  expect(container.textContent).not.toContain('Local notebook');
  expect(container.textContent).not.toContain('Cloud handbook');
  expect(container.textContent).toContain('Create or import a memory');
});

it('expands archived Lody Memory repos to restore or permanently delete with local files', async () => {
  const archivedA = makeMemoryRepo({
    id: 'archived-a',
    name: 'Old notes',
    description: 'Retired scratchpad',
    isArchived: true,
    storage: { kind: 'local', machineId: localId },
  });
  const archivedB = makeMemoryRepo({
    id: 'archived-b',
    name: 'Temp dump',
    isArchived: true,
    storage: { kind: 'local', machineId: localId },
  });
  const foreignArchived = makeMemoryRepo({
    id: 'archived-other',
    name: 'Teammate archive',
    ownerUserId: 'user-2',
    visibility: 'workspace',
    isArchived: true,
    storage: { kind: 'local', machineId: localId },
  });
  mocks.machines.set(localId, {
    ...machine(localId, 'This Mac'),
    protocolCapabilities: { memoryProviders: MEMORY_REPOS_PROTOCOL_VERSION },
  });
  mocks.catalog = {
    ...EMPTY_WORKSPACE_CATALOG,
    memoryRepos: [archivedA, archivedB, foreignArchived],
    bots: [],
    roles: [],
    loaded: true,
  };
  const recorded: Array<{ machineId: MachineId; request: MachineMemoryRepoRequest }> = [];
  mocks.requestMemoryRepo.mockImplementation(async (machineId, request) => {
    recorded.push({ machineId, request });
    return { type: 'machine/memory-repo', ok: true, deleted: true };
  });

  await renderSetting((store) => {
    store.set(developerModeEnabledAtom, true);
    store.set(botModeBetaEnabledAtom, true);
    store.set(userAtom, { id: 'user-1' } as never);
    store.set(currentWorkspaceIdAtom, 'ws-1' as WorkspaceId);
    store.set(runtimeAtom, makeFakeRuntime({ contentMode: 'ordinary' }));
    store.set(workspaceContentModeAtom, null);
  });

  const toggle = container.querySelector<HTMLButtonElement>('[data-lody-memory-archived-toggle]');
  expect(toggle).not.toBeNull();
  expect(toggle?.textContent).toContain('Archived (2)');
  expect(container.querySelector('[data-lody-memory-archived-row="archived-a"]')).toBeNull();

  await act(async () => toggle!.click());
  expect(container.querySelector('[data-lody-memory-archived-row="archived-a"]')).not.toBeNull();
  expect(container.querySelector('[data-lody-memory-archived-row="archived-b"]')).not.toBeNull();
  expect(container.querySelector('[data-lody-memory-archived-row="archived-other"]')).toBeNull();

  const restoreBtn = container.querySelector<HTMLButtonElement>(
    '[data-lody-memory-restore="archived-a"]'
  );
  await act(async () => restoreBtn!.click());
  expect(recorded).toContainEqual({
    machineId: localId,
    request: {
      action: 'updateRepo',
      workspaceId: 'ws-1',
      memoryId: 'archived-a',
      isArchived: false,
    },
  });

  const deleteBtn = container.querySelector<HTMLButtonElement>(
    '[data-lody-memory-delete="archived-b"]'
  );
  await act(async () => deleteBtn!.click());
  const filesCheckbox = container.querySelector<HTMLButtonElement>(
    '[data-lody-memory-delete-files]'
  );
  expect(filesCheckbox).not.toBeNull();
  expect(filesCheckbox?.getAttribute('aria-checked')).toBe('false');
  await act(async () => filesCheckbox!.click());
  expect(filesCheckbox?.getAttribute('aria-checked')).toBe('true');

  const confirmBtn = container.querySelector<HTMLButtonElement>(
    '[data-lody-memory-delete-confirm]'
  );
  await act(async () => confirmBtn!.click());
  expect(recorded).toContainEqual({
    machineId: localId,
    request: {
      action: 'deleteRepo',
      workspaceId: 'ws-1',
      memoryId: 'archived-b',
      deleteLocalFiles: true,
    },
  });
});

it('browses, edits, and views snapshot history on cloud memory repos without any online machine via PlatformProvider.cloudMemory', async () => {
  mocks.cloudMemory = true;
  mocks.remote = true;
  mocks.online = 'offline';
  mocks.onlineIds = new Set();
  mocks.machines = new Map();
  mocks.catalog = {
    ...EMPTY_WORKSPACE_CATALOG,
    memoryRepos: [
      makeMemoryRepo({
        id: 'cloud-notes',
        name: 'Cloud Notes',
        storage: { kind: 'cloud' },
      }),
    ],
    loaded: true,
  };

  let soulContent = '# Cloud Soul\n';
  let soulRev = 2;
  const directCalls: string[] = [];
  const openedRefs: Array<{ ownerUserId: string; scope: string; memoryId: string }> = [];
  const cloudMemoryPort: CloudMemoryStoragePort = {
    async getStatus() {
      directCalls.push('status');
      return { available: true, provisioned: true };
    },
    async ensureProvisioned() {
      return { available: true, provisioned: true };
    },
    async deleteRepo() {},
    async moveRepoScope() {},
    openRepo(ref) {
      openedRefs.push({
        ownerUserId: ref.ownerUserId,
        scope: ref.scope,
        memoryId: ref.memoryId,
      });
      return {
        async stat(filePath) {
          return {
            path: filePath,
            kind: 'file',
            sizeBytes: soulContent.length,
            revision: soulRev,
            updatedAt: 1_700_000_000_000,
          };
        },
        async list() {
          directCalls.push('list');
          return [
            {
              path: 'SOUL.md',
              kind: 'file',
              sizeBytes: soulContent.length,
              revision: soulRev,
              updatedAt: 1_700_000_000_000,
            },
          ];
        },
        async read(filePath) {
          directCalls.push(`read:${filePath}`);
          return {
            path: filePath,
            content: soulContent,
            sizeBytes: soulContent.length,
            revision: soulRev,
            updatedAt: 1_700_000_000_000,
          };
        },
        async write(filePath, content) {
          directCalls.push(`write:${filePath}`);
          soulContent = content;
          soulRev += 1;
          return {
            path: filePath,
            sizeBytes: content.length,
            revision: soulRev,
            updatedAt: 1_700_000_000_000,
            changed: true,
          };
        },
        async move(_from, to) {
          return {
            path: to,
            sizeBytes: 0,
            revision: soulRev + 1,
            updatedAt: 1_700_000_000_000,
            changed: true,
          };
        },
        async delete() {
          return { deleted: true };
        },
        async search() {
          return [];
        },
        async listHistory() {
          directCalls.push('history');
          return [
            {
              sha: '20261224T110000Z-01JCLOUD0001',
              shortSha: '20261224T110000Z',
              message: 'Updated SOUL.md',
              authorName: 'Lody Memory',
              authorEmail: 'memory@lody.local',
              timestamp: '2026-12-24T10:00:00Z',
            },
          ];
        },
        async revertCommit(sha) {
          directCalls.push(`revert:${sha}`);
          soulContent = '# Reverted Soul\n';
          soulRev += 1;
          return { restoredFiles: 1 };
        },
      };
    },
  };

  const platform: PlatformProvider = {
    kind: 'cloud',
    identity: {
      session: createPlatformStore({
        status: 'authenticated',
        user: { id: 'user-1', name: 'Owner' },
      }),
      signOut: async () => {},
    },
    workspaces: {
      state: createPlatformStore({
        status: 'ready',
        workspaces: [{ id: 'ws-1', name: 'WS', slug: 'ws', role: 'owner' }],
        activeWorkspaceId: 'ws-1',
      }),
      setActive: async () => {},
    },
    cloudMemory: cloudMemoryPort,
    capabilities: CLOUD_PLATFORM_CAPABILITIES,
    cloudApi: null,
    sync: { mode: 'cloud' },
  };

  const store = createStore();
  store.set(localProbeResultAtom, { ok: false, error: 'offline' });
  store.set(developerModeEnabledAtom, true);
  store.set(botModeBetaEnabledAtom, true);
  store.set(userAtom, { id: 'user-1' } as never);
  store.set(currentWorkspaceIdAtom, 'ws-1' as WorkspaceId);
  store.set(currentWorkspaceSlugAtom, 'ws');
  store.set(runtimeAtom, makeFakeRuntime({ contentMode: 'ordinary' }));
  store.set(workspaceContentModeAtom, {
    accountId: 'user-1',
    workspaceSlug: 'ws',
    workspaceId: 'ws-1',
    descriptor: {
      workspaceId: 'ws-1',
      contentMode: 'plaintext',
      contentModeVersion: 1,
    } as never,
  });

  await act(async () =>
    root.render(
      <PlatformContext.Provider value={platform}>
        <Provider store={store}>
          <MemorySetting />
        </Provider>
      </PlatformContext.Provider>
    )
  );

  expect(directCalls).toContain('status');
  expect(mocks.requestMemoryRepo).not.toHaveBeenCalled();

  const browseBtn = container.querySelector<HTMLButtonElement>(
    '[data-lody-memory-browse="cloud-notes"]'
  );
  expect(browseBtn).not.toBeNull();
  expect(browseBtn?.disabled).toBe(false);
  await act(async () => browseBtn!.click());

  expect(directCalls).toContain('list');
  expect(directCalls).toContain('read:SOUL.md');
  expect(openedRefs).toContainEqual({
    ownerUserId: 'user-1',
    scope: 'private',
    memoryId: 'cloud-notes',
  });
  expect(document.body.textContent).toContain('Cloud Soul');
  expect(mocks.requestMemoryRepo).not.toHaveBeenCalled();

  const historyBtn = document.querySelector<HTMLButtonElement>('[data-memory-history-toggle]');
  expect(historyBtn).not.toBeNull();
  await act(async () => historyBtn!.click());
  expect(directCalls).toContain('history');
  expect(document.body.textContent).toContain('Updated SOUL.md');
});

it('classifies Cloud Memory admission across local, E2EE, pending/unclassified, and plaintext states', () => {
  const baseMode = {
    accountId: 'user-1',
    workspaceSlug: 'ws',
    workspaceId: 'ws-1',
  };
  const cloudPlatform: PlatformProvider = {
    kind: 'cloud',
    identity: {
      session: createPlatformStore({ status: 'authenticated', user: { id: 'user-1' } }),
      signOut: async () => {},
    },
    workspaces: {
      state: createPlatformStore({
        status: 'ready',
        workspaces: [{ id: 'ws-1', name: 'WS', slug: 'ws', role: 'owner' }],
        activeWorkspaceId: 'ws-1',
      }),
      setActive: async () => {},
    },
    cloudMemory: null,
    capabilities: CLOUD_PLATFORM_CAPABILITIES,
    cloudApi: null,
    sync: { mode: 'cloud' },
  };
  const baseArgs = {
    workspaceId: 'ws-1',
    platform: cloudPlatform,
    runtime: makeFakeRuntime({ contentMode: 'ordinary' }),
    accountId: 'user-1',
    currentWorkspaceId: 'ws-1',
    routeSlug: 'ws',
  };

  expect(
    resolveCloudMemoryAdmissionStatus({
      ...baseArgs,
      platform: { ...cloudPlatform, kind: 'local' },
      mode: {
        ...baseMode,
        descriptor: {
          workspaceId: 'ws-1',
          contentMode: 'plaintext',
          contentModeVersion: 1,
        } as never,
      },
    })
  ).toBe('blocked_local');

  expect(
    resolveCloudMemoryAdmissionStatus({
      ...baseArgs,
      mode: { ...baseMode, descriptor: { workspaceId: 'ws-1', contentMode: 'e2ee' } as never },
    })
  ).toBe('blocked_e2ee');

  expect(
    resolveCloudMemoryAdmissionStatus({
      ...baseArgs,
      mode: { ...baseMode, descriptor: null },
    })
  ).toBe('pending');

  // Server-verified legacy-unclassified ordinary workspaces (zero E2EE evidence) are admitted,
  // matching Streams and attachments; unsupported or corrupted descriptors remain pending.
  expect(
    resolveCloudMemoryAdmissionStatus({
      ...baseArgs,
      mode: {
        ...baseMode,
        descriptor: { workspaceId: 'ws-1', admission: 'legacy-unclassified' } as never,
      },
    })
  ).toBe('allowed');

  expect(
    resolveCloudMemoryAdmissionStatus({
      ...baseArgs,
      mode: {
        ...baseMode,
        descriptor: {
          workspaceId: 'ws-1',
          contentMode: 'plaintext',
          contentModeVersion: 2,
        } as never,
      },
    })
  ).toBe('pending');

  expect(
    resolveCloudMemoryAdmissionStatus({
      ...baseArgs,
      mode: {
        ...baseMode,
        descriptor: {
          workspaceId: 'ws-1',
          contentMode: 'plaintext',
          contentModeVersion: 1,
        } as never,
      },
    })
  ).toBe('allowed');

  // Target machine selection prefers host machine for local repos and online local -> preferred -> any for cloud.
  expect(
    resolveMemoryRepoTargetMachineId(
      { storage: { kind: 'local', machineId: remoteId } },
      { localMachineId: localId, onlineMachineIds: new Set([localId]) }
    )
  ).toBe(remoteId);
  expect(
    resolveMemoryRepoTargetMachineId(
      { storage: { kind: 'cloud' } },
      {
        localMachineId: localId,
        preferredMachineId: remoteId,
        onlineMachineIds: new Set([remoteId]),
      }
    )
  ).toBe(remoteId);
});

it('switches between SOUL.md and MEMORY.md from QueryClient without loading flashes, preserves dirty conflict detection, and writes through on save', async () => {
  const repo = makeMemoryRepo({
    id: 'local-mem',
    name: 'Local Memory',
    storage: { kind: 'local', machineId: localId },
  });
  let soulContent = '# Soul v1\n';
  let soulRevision = 1;
  let memoryContent = '# Memory v1\n';
  let memoryRevision = 1;
  let holdNextSoulRead: ((value: MachineMemoryRepoResponse) => void) | null = null;

  mocks.requestMemoryRepo.mockImplementation(async (_machineId, request) => {
    if (request.action === 'listFiles') {
      return {
        type: 'machine/memory-repo',
        ok: true,
        entries: [
          { path: 'SOUL.md', kind: 'file', sizeBytes: soulContent.length, revision: soulRevision },
          {
            path: 'MEMORY.md',
            kind: 'file',
            sizeBytes: memoryContent.length,
            revision: memoryRevision,
          },
        ],
      };
    }
    if (request.action === 'getRepoInfo') {
      return { type: 'machine/memory-repo', ok: true };
    }
    if (request.action === 'readFile') {
      if (request.path === 'SOUL.md' && holdNextSoulRead) {
        return new Promise<MachineMemoryRepoResponse>((resolve) => {
          holdNextSoulRead = resolve;
        });
      }
      const isSoul = request.path === 'SOUL.md';
      return {
        type: 'machine/memory-repo',
        ok: true,
        file: {
          path: request.path,
          content: isSoul ? soulContent : memoryContent,
          sizeBytes: (isSoul ? soulContent : memoryContent).length,
          revision: isSoul ? soulRevision : memoryRevision,
          updatedAt: 1_700_000_000_000,
        },
      };
    }
    if (request.action === 'writeFile') {
      if (request.path === 'MEMORY.md') {
        memoryContent = request.content;
        memoryRevision += 1;
      }
      return {
        type: 'machine/memory-repo',
        ok: true,
        writeResult: {
          path: request.path,
          sizeBytes: request.content.length,
          revision: request.path === 'MEMORY.md' ? memoryRevision : soulRevision,
          updatedAt: 1_700_000_000_000,
          changed: true,
        },
      };
    }
    return { type: 'machine/memory-repo', ok: true };
  });

  const store = createStore();
  store.set(localProbeResultAtom, { ok: true, machineId: localId });
  store.set(currentWorkspaceIdAtom, 'ws-1' as WorkspaceId);
  store.set(runtimeAtom, makeFakeRuntime({ contentMode: 'ordinary' }));
  const queryClient = createTestQueryClient();

  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Provider store={store}>
          <MemoryRepoBrowser repo={repo} machineId={localId} machineOnline />
        </Provider>
      </QueryClientProvider>
    )
  );

  const editor = () => container.querySelector<HTMLTextAreaElement>('[data-memory-editor]')!;
  expect(editor().value).toBe('# Soul v1\n');

  // Open MEMORY.md, edit, and save -> writes through to QueryClient.
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-memory-file="MEMORY.md"]')!.click();
  });
  expect(editor().value).toBe('# Memory v1\n');
  await fill('MEMORY.md', '# Memory saved\n');
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-memory-save]')!.click();
  });

  // Switch back to SOUL.md while background revalidation is still pending:
  // cached SOUL.md renders immediately (0 Loading... flash).
  let resolveSoulRevalidate!: (value: MachineMemoryRepoResponse) => void;
  holdNextSoulRead = (value) => resolveSoulRevalidate(value);
  mocks.requestMemoryRepo.mockImplementationOnce(
    () =>
      new Promise<MachineMemoryRepoResponse>((resolve) => {
        resolveSoulRevalidate = resolve;
      })
  );
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-memory-file="SOUL.md"]')!.click();
  });
  expect(container.textContent).not.toContain('Loading...');
  expect(editor().value).toBe('# Soul v1\n');

  // User edits SOUL.md before background revalidation resolves with a newer remote revision:
  // draft is preserved and conflict banner appears.
  await fill('SOUL.md', '# Soul local draft\n');
  await act(async () => {
    resolveSoulRevalidate({
      type: 'machine/memory-repo',
      ok: true,
      file: {
        path: 'SOUL.md',
        content: '# Soul remote v2\n',
        sizeBytes: 17,
        revision: 2,
        updatedAt: 1_700_000_001_000,
      },
    });
  });
  expect(editor().value).toBe('# Soul local draft\n');
  expect(container.querySelector('[data-memory-conflict-banner]')).not.toBeNull();

  // Switching back to MEMORY.md immediately shows the write-through saved content.
  holdNextSoulRead = null;
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-memory-file="MEMORY.md"]')!.click();
  });
  expect(editor().value).toBe('# Memory saved\n');
});

it('keeps saved content and revision intact when an earlier background readFile resolves with the old revision', async () => {
  const repo = makeMemoryRepo({
    id: 'local-mem-race',
    name: 'Local Memory Race',
    storage: { kind: 'local', machineId: localId },
  });
  let soulContent = '# Soul v1\n';
  let soulRevision = 1;
  const writeExpectedRevisions: Array<number | undefined> = [];
  let holdBackgroundSoulRead = false;
  let resolveBackgroundSoulRead: ((value: MachineMemoryRepoResponse) => void) | null = null;

  mocks.requestMemoryRepo.mockImplementation(async (_machineId, request) => {
    if (request.action === 'listFiles') {
      return {
        type: 'machine/memory-repo',
        ok: true,
        entries: [
          { path: 'SOUL.md', kind: 'file', sizeBytes: soulContent.length, revision: soulRevision },
          { path: 'MEMORY.md', kind: 'file', sizeBytes: 12, revision: 1 },
        ],
      };
    }
    if (request.action === 'getRepoInfo') {
      return { type: 'machine/memory-repo', ok: true };
    }
    if (request.action === 'readFile') {
      if (request.path === 'SOUL.md' && holdBackgroundSoulRead) {
        holdBackgroundSoulRead = false;
        return new Promise<MachineMemoryRepoResponse>((resolve) => {
          resolveBackgroundSoulRead = resolve;
        });
      }
      return {
        type: 'machine/memory-repo',
        ok: true,
        file: {
          path: request.path,
          content: request.path === 'SOUL.md' ? soulContent : '# Memory v1\n',
          sizeBytes: request.path === 'SOUL.md' ? soulContent.length : 12,
          revision: request.path === 'SOUL.md' ? soulRevision : 1,
          updatedAt: 1_700_000_000_000,
        },
      };
    }
    if (request.action === 'writeFile') {
      writeExpectedRevisions.push(request.expectedRevision);
      soulContent = request.content;
      soulRevision += 1;
      return {
        type: 'machine/memory-repo',
        ok: true,
        writeResult: {
          path: request.path,
          sizeBytes: request.content.length,
          revision: soulRevision,
          updatedAt: 1_700_000_001_000,
          changed: true,
        },
      };
    }
    return { type: 'machine/memory-repo', ok: true };
  });

  const store = createStore();
  store.set(localProbeResultAtom, { ok: true, machineId: localId });
  store.set(currentWorkspaceIdAtom, 'ws-1' as WorkspaceId);
  store.set(runtimeAtom, makeFakeRuntime({ contentMode: 'ordinary' }));
  const queryClient = createTestQueryClient();

  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <Provider store={store}>
          <MemoryRepoBrowser repo={repo} machineId={localId} machineOnline />
        </Provider>
      </QueryClientProvider>
    )
  );

  const editor = () => container.querySelector<HTMLTextAreaElement>('[data-memory-editor]')!;
  expect(editor().value).toBe('# Soul v1\n');

  // Switch to MEMORY.md, then reopen cached SOUL.md with a pending background readFile.
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-memory-file="MEMORY.md"]')!.click();
  });
  expect(editor().value).toBe('# Memory v1\n');

  holdBackgroundSoulRead = true;
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-memory-file="SOUL.md"]')!.click();
  });
  expect(resolveBackgroundSoulRead).not.toBeNull();
  expect(editor().value).toBe('# Soul v1\n');

  // Edit and save SOUL.md while the background readFile is still pending.
  await fill('SOUL.md', '# Soul saved v2\n');
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-memory-save]')!.click();
  });
  expect(editor().value).toBe('# Soul saved v2\n');
  expect(writeExpectedRevisions).toEqual([1]);

  // Now the earlier pending background readFile resolves with the old revision 1.
  await act(async () => {
    resolveBackgroundSoulRead?.({
      type: 'machine/memory-repo',
      ok: true,
      file: {
        path: 'SOUL.md',
        content: '# Soul v1\n',
        sizeBytes: 10,
        revision: 1,
        updatedAt: 1_700_000_000_000,
      },
    });
  });

  // Saved editor content, conflict state, cached revision, and next save's expectedRevision stay intact.
  expect(editor().value).toBe('# Soul saved v2\n');
  expect(container.querySelector('[data-memory-conflict-banner]')).toBeNull();
  expect(
    queryClient.getQueryData(['machine-rpc', 'ws-1', localId, 'memory-file', repo.id, 'SOUL.md'])
  ).toEqual({
    path: 'SOUL.md',
    content: '# Soul saved v2\n',
    revision: 2,
  });

  await fill('SOUL.md', '# Soul saved v3\n');
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-memory-save]')!.click();
  });
  expect(writeExpectedRevisions).toEqual([1, 2]);
});
