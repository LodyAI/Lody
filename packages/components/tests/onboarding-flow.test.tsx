// @vitest-environment jsdom
import { stepCamera } from '../src/components/onboarding/tour/camera';
import { getFunctionName } from 'convex/server';
import {
  createRouter,
  createRootRoute,
  createRoute,
  createMemoryHistory,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore, type Store } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getMachineRoomId,
  type AgentConfigId,
  type MachineId,
  type ProviderSetupTask,
  type WorkspaceId,
} from '@lody/shared';

const mocks = vi.hoisted(() => ({
  personalAuthorization: 'authorized',
  workspaceRepos: [] as Array<{ fullName: string; private: boolean }>,
  createGitHubInstallState: vi.fn(),
  getCliState: vi.fn(),
  onCliState: vi.fn(),
  openExternalUrl: vi.fn(),
  selectLocalProjectDirectory: vi.fn(),
  useVisibleLocalProjects: vi.fn(),
}));

vi.mock('convex/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('convex/react')>()),
  useAction: () => mocks.createGitHubInstallState,
}));

vi.mock('../src/hooks/use-recoverable-convex-query', () => ({
  usePublicConvexQuery: () => undefined,
  useRecoverableConvexQuery: (ref: unknown) =>
    getFunctionName(ref as never) === 'github:getPersonalOperationSettings'
      ? { enabled: false, authorization: { state: mocks.personalAuthorization } }
      : mocks.workspaceRepos,
}));

vi.mock('../src/hooks/use-authenticated-convex', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/hooks/use-authenticated-convex')>();
  return {
    ...actual,
    useAuthenticatedConvex: () => ({ isAuthenticated: true, isLoading: false }),
    useOptionalAuthenticatedConvex: () => ({ isAuthenticated: true, isLoading: false }),
  };
});

vi.mock('../src/hooks/use-visible-local-projects', () => ({
  useVisibleLocalProjects: mocks.useVisibleLocalProjects,
}));

vi.mock('../src/lib/native-browser', () => ({
  openExternalUrl: mocks.openExternalUrl,
}));

vi.mock('../src/components/onboarding/tour/tour-still', () => ({
  TourStill: () => null,
}));

import { localCliStartingAtom, localProbeResultAtom } from '../src/atoms/local-probe';
import { runtimeAtom } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import {
  OnboardingOverlay,
  resolveDesktopOnboardingPhase,
} from '../src/components/onboarding/onboarding-overlay';

import {
  getDesktopOnboardingSteps,
  OnboardingStepsProvider,
} from '../src/components/onboarding/onboarding-steps';
import { LoginScreen } from '../src/components/onboarding/screens/login-screen';
import { ProjectsScreen } from '../src/components/onboarding/screens/projects-screen';
import { ProvidersScreenView } from '../src/components/onboarding/screens/providers-screen';
import { SummaryScreen } from '../src/components/onboarding/screens/summary-screen';
import { ThemeScreenView } from '../src/components/onboarding/screens/theme-screen';
import {
  OnboardingShell,
  OnboardingShellHost,
} from '../src/components/onboarding/onboarding-shell';
import { initI18n } from '../src/i18n';
import { TEST_CLOUD_PLATFORM, TestCloudPlatformProvider } from './test-platform';
import { PlatformContext } from '@lody/platform/react';
import {
  createStaticStore,
  createStore as createPlatformStore,
  type CloudApi,
  type PlatformSessionState,
  type ReadonlyStore,
  type WorkspacesState,
} from '@lody/platform';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { recordWorkspaceModeRejection } from '../src/lib/e2ee-workspace-storage';
import {
  agentConfigMetaCacheAtom,
  desktopOnboardingPhaseAtom,
  developerModeEnabledAtom,
  electronLoginErrorAtom,
  electronLoginErrorDetailAtom,
  electronLoginPhaseAtom,
  lodyAgentBetaEnabledAtom,
  lodyAgentSpotlightSeenAtom,
  machineMetaCacheAtom,
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
  settingsSelectedMachineIdAtom,
  userAtom,
} from '../src/atoms';
import { Route as OnboardingRoute } from '../src/routes/onboarding';
import { ErrorBoundary } from '../src/components/error-boundary';

const workspaceId = 'workspace-1' as WorkspaceId;
const machineId = 'machine-1' as MachineId;

function installElectronWindowIpc() {
  mocks.getCliState.mockReturnValue(new Promise(() => undefined));
  mocks.onCliState.mockReturnValue(() => undefined);

  Object.defineProperty(window, '__LODY_ELECTRON__', { configurable: true, value: true });
  Object.defineProperty(window, 'ipc', {
    configurable: true,
    value: {
      invoke: async (channel: string, ...args: unknown[]) => {
        if (channel === 'cli.getState') return mocks.getCliState();
        if (channel === 'localProjects.selectDirectory') {
          return mocks.selectLocalProjectDirectory(...args);
        }
        throw new Error(`unexpected invoke ${channel}`);
      },
      on: (channel: string, listener: (payload: unknown) => void) => {
        if (channel === 'cli.state') return mocks.onCliState(listener);
        return () => {};
      },
      send: () => {},
    },
  });
}

function uninstallElectronWindowIpc() {
  delete window.__LODY_ELECTRON__;
  delete window.ipc;
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

const personalWorkspace = {
  id: 'personal',
  slug: 'octocat',
  name: "octocat's workspace",
  role: 'owner',
};
const teamWorkspace = { id: 'team', slug: 'acme', name: 'Acme', role: 'member' };

function signedInPlatform(
  workspaces: readonly object[],
  options: {
    activeWorkspaceId?: string | null;
    setActive?: (id: string) => Promise<void>;
    incomplete?: true;
    state?: ReadonlyStore<WorkspacesState>;
  } = {}
) {
  return {
    ...TEST_CLOUD_PLATFORM,
    identity: {
      ...TEST_CLOUD_PLATFORM.identity,
      session: createStaticStore<PlatformSessionState>({
        status: 'authenticated',
        user: { id: 'account' },
      }),
    },
    workspaces: {
      ...TEST_CLOUD_PLATFORM.workspaces,
      state:
        options.state ??
        createStaticStore({
          status: 'ready',
          workspaces,
          activeWorkspaceId:
            options.activeWorkspaceId === undefined ? 'personal' : options.activeWorkspaceId,
          ...(options.incomplete ? { incomplete: true } : {}),
        } as never),
      ...(options.setActive ? { setActive: options.setActive } : {}),
    },
  };
}

async function renderOverlay(root: Root | undefined, store: Store, platform: object) {
  await act(async () => {
    root?.render(
      <PlatformContext.Provider value={platform as typeof TEST_CLOUD_PLATFORM}>
        <Provider store={store}>
          <OnboardingOverlay onCompleted={vi.fn()} />
        </Provider>
      </PlatformContext.Provider>
    );
  });
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((item) =>
    item.textContent?.includes(label)
  );
  if (!button) throw new Error(`Expected button containing "${label}"`);
  return button;
}

describe('desktop onboarding flow', () => {
  let root: Root | undefined;
  let container: HTMLDivElement;
  let store: Store;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    localStorage.clear();
    mocks.personalAuthorization = 'authorized';
    mocks.workspaceRepos = [];
    mocks.createGitHubInstallState.mockResolvedValue({ state: 'github-state-1' });
    mocks.openExternalUrl.mockResolvedValue(true);
    mocks.useVisibleLocalProjects.mockReturnValue({
      projects: new Map(),
      accessByProjectKey: new Map(),
      isLoading: false,
    });
    installElectronWindowIpc();

    store = createStore();
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, 'workspace-1');
    store.set(userAtom, { id: 'account' } as never);
    store.set(workspaceContentModeAtom, {
      accountId: 'account',
      workspaceId,
      workspaceSlug: 'workspace-1',
      descriptor: { workspaceId, contentMode: 'plaintext', contentModeVersion: 1 },
    });
    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: 'workspace-1',
      getMachineAcpBinaryProgress: () => null,
      subscribeMachineAcpBinaryProgress: () => () => undefined,
    } as never);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    container.remove();
    document.body.innerHTML = '';
    uninstallElectronWindowIpc();
    vi.clearAllMocks();
  });

  it('renders the welcome step without waiting for the Electron CLI bootstrap', async () => {
    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <OnboardingOverlay onCompleted={vi.fn()} />
          </Provider>
        </TestCloudPlatformProvider>
      );
    });

    expect(container.textContent).toContain('Stay in the flow.');
    expect(container.querySelector('img')).not.toBeNull();
    expect(container.textContent).not.toContain('Preparing your workspace');
    expect(mocks.getCliState).not.toHaveBeenCalled();
  });

  it('derives steps and repairs stale phases from platform capabilities', () => {
    expect(
      getDesktopOnboardingSteps({
        cloudAccount: false,
        multiWorkspace: false,
        localWorkspaces: false,
        soleWorkspace: false,
      })
    ).toEqual(['ceremony', 'providers', 'projects', 'firstTask']);
    expect(
      getDesktopOnboardingSteps({
        cloudAccount: true,
        multiWorkspace: true,
        localWorkspaces: false,
        soleWorkspace: false,
      })
    ).toEqual(['ceremony', 'login', 'workspace', 'providers', 'projects', 'firstTask']);
    expect(
      resolveDesktopOnboardingPhase('login', {
        cloudAccount: false,
        multiWorkspace: false,
        localWorkspaces: false,
        soleWorkspace: false,
        hasAgent: false,
        hasProject: false,
      })
    ).toBe('providers');
    // Without an account, a desktop with local workspaces still offers signing in.
    const local = {
      cloudAccount: false,
      multiWorkspace: false,
      localWorkspaces: true,
      soleWorkspace: false,
    };
    expect(getDesktopOnboardingSteps(local)).toEqual([
      'ceremony',
      'login',
      'providers',
      'projects',
      'firstTask',
    ]);
    expect(
      resolveDesktopOnboardingPhase('login', { ...local, hasAgent: false, hasProject: false })
    ).toBe('login');
    expect(
      resolveDesktopOnboardingPhase('firstTask', {
        cloudAccount: false,
        multiWorkspace: false,
        localWorkspaces: false,
        soleWorkspace: false,
        hasAgent: true,
        hasProject: false,
      })
    ).toBe('projects');
    const soleCloud = {
      cloudAccount: true,
      multiWorkspace: true,
      localWorkspaces: false,
      soleWorkspace: true,
    };
    expect(getDesktopOnboardingSteps(soleCloud)).toEqual([
      'ceremony',
      'login',
      'providers',
      'projects',
      'firstTask',
    ]);
  });

  it.each([
    {
      name: 'enters the only active workspace without asking',
      workspaces: [personalWorkspace],
      skips: true,
    },
    {
      name: 'asks which workspace when there are several',
      workspaces: [personalWorkspace, teamWorkspace],
      skips: false,
    },
    {
      name: 'asks for a sole workspace listed as encrypted',
      workspaces: [{ ...personalWorkspace, contentMode: 'e2ee' }],
      skips: false,
    },
    {
      name: 'asks while the encrypted workspace directory has not answered',
      workspaces: [personalWorkspace],
      incomplete: true as const,
      skips: false,
    },
    {
      name: 'asks for a sole workspace with local encrypted evidence',
      workspaces: [personalWorkspace],
      localEvidence: true,
      skips: false,
    },
  ])('$name', async ({ workspaces, skips, ...input }) => {
    if ('localEvidence' in input) {
      recordWorkspaceModeRejection(localStorage, 'account', personalWorkspace.id, 'e2ee');
    }
    store.set(desktopOnboardingPhaseAtom, 'workspace');
    await renderOverlay(
      root,
      store,
      signedInPlatform(workspaces, 'incomplete' in input ? { incomplete: input.incomplete } : {})
    );
    await act(async () => undefined);

    if (skips) {
      await vi.waitFor(() => expect(container.textContent).toContain('Connect a coding agent'));
      expect(store.get(desktopOnboardingPhaseAtom)).toBe('providers');
      expect(store.get(currentWorkspaceSlugAtom)).toBe('octocat');
      expect(store.get(currentWorkspaceIdAtom)).toBe('personal');
    } else {
      expect(container.textContent).toContain('Choose your workspace');
      expect(store.get(desktopOnboardingPhaseAtom)).toBe('workspace');
    }
  });

  it('restores the sole workspace context when onboarding reloads past the Workspace step', async () => {
    store.set(desktopOnboardingPhaseAtom, 'providers');
    await renderOverlay(root, store, signedInPlatform([personalWorkspace]));

    expect(store.get(currentWorkspaceIdAtom)).toBe('personal');
    expect(container.textContent).toContain('Connect a coding agent');
  });

  it('stays on the create form when a timed-out activation finishes late', async () => {
    vi.useFakeTimers();
    try {
      let finish: (() => void) | undefined;
      const setActive = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
      );
      const state = createPlatformStore<WorkspacesState>({
        status: 'ready',
        workspaces: [personalWorkspace],
        activeWorkspaceId: null,
      });
      store.set(desktopOnboardingPhaseAtom, 'workspace');
      await renderOverlay(root, store, signedInPlatform([], { state, setActive }));
      await act(async () => undefined);
      expect(setActive).toHaveBeenCalledWith('personal');

      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await act(async () => {
        findButton(container, 'Create a new workspace').click();
      });
      await act(async () => {
        finish?.();
        state.set({
          status: 'ready',
          workspaces: [personalWorkspace],
          activeWorkspaceId: 'personal',
        });
        await Promise.resolve();
      });

      expect(store.get(desktopOnboardingPhaseAtom)).toBe('workspace');
      expect(container.textContent).toContain('Create a workspace');
    } finally {
      await act(async () => {
        root?.unmount();
      });
      root = undefined;
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it('does not re-lock the step with an automatic confirm after a manual one times out', async () => {
    vi.useFakeTimers();
    try {
      const setActive = vi.fn(() => new Promise<void>(() => undefined));
      const inactive = {
        status: 'ready' as const,
        workspaces: [personalWorkspace],
        activeWorkspaceId: null,
      };
      const state = createPlatformStore<WorkspacesState>({ ...inactive, incomplete: true });
      store.set(desktopOnboardingPhaseAtom, 'workspace');
      await renderOverlay(root, store, signedInPlatform([], { state, setActive }));
      await act(async () => {
        findButton(container, "octocat's workspace").click();
      });
      await act(async () => {
        findButton(container, 'Next').click();
      });
      await act(async () => {
        state.set(inactive);
      });

      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await act(async () => undefined);

      expect(setActive).toHaveBeenCalledTimes(1);
      expect(findButton(container, 'Next').disabled).toBe(false);
      expect(findButton(container, 'Back').disabled).toBe(false);
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
  });

  it('activates a sole workspace that is not active yet, without asking', async () => {
    const setActive = vi.fn(async (_id: string) => undefined);
    store.set(desktopOnboardingPhaseAtom, 'workspace');
    await renderOverlay(
      root,
      store,
      signedInPlatform([personalWorkspace], { activeWorkspaceId: null, setActive })
    );
    await act(async () => undefined);

    expect(setActive).toHaveBeenCalledWith('personal');
    expect(store.get(desktopOnboardingPhaseAtom)).toBe('providers');
    expect(store.get(currentWorkspaceIdAtom)).toBe('personal');
  });

  it('keeps the Workspace step retryable when activating the sole workspace fails', async () => {
    const setActive = vi.fn(async (_id: string) => {
      throw new Error('network down');
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    store.set(desktopOnboardingPhaseAtom, 'workspace');
    await renderOverlay(
      root,
      store,
      signedInPlatform([personalWorkspace], { activeWorkspaceId: null, setActive })
    );
    await act(async () => undefined);

    expect(store.get(desktopOnboardingPhaseAtom)).toBe('workspace');
    expect(container.textContent).toContain('Choose your workspace');
    expect(findButton(container, 'Next').disabled).toBe(false);
  });

  it.each([
    { from: 'providers', workspaces: [personalWorkspace] },
    { from: 'workspace', workspaces: [personalWorkspace, teamWorkspace] },
  ] as const)('goes Back from $from to the intro without passing sign-in', async (input) => {
    store.set(desktopOnboardingPhaseAtom, input.from);
    const visited: unknown[] = [];
    const unsubscribe = store.sub(desktopOnboardingPhaseAtom, () => {
      visited.push(store.get(desktopOnboardingPhaseAtom));
    });
    await renderOverlay(root, store, signedInPlatform(input.workspaces));

    await act(async () => {
      findButton(container, 'Back').click();
    });
    unsubscribe();

    expect(visited).not.toContain('login');
    expect(store.get(desktopOnboardingPhaseAtom)).toBe('ceremony');
  });

  it.each(['unknown', 'provisional'] as const)(
    'restores projects with %s mode without querying refused GitHub catalogs',
    async (state) => {
      store.set(userAtom, { id: 'account' } as never);
      store.set(
        workspaceContentModeAtom,
        state === 'unknown'
          ? null
          : { accountId: 'account', workspaceId, workspaceSlug: 'workspace-1', descriptor: null }
      );
      const platform = {
        ...TEST_CLOUD_PLATFORM,
        workspaces: {
          ...TEST_CLOUD_PLATFORM.workspaces,
          state: createStaticStore({
            status: 'ready',
            workspaces: [
              { id: workspaceId, slug: 'workspace-1', name: 'Unmarked workspace', role: 'owner' },
            ],
          } as never),
        },
        cloudApi: {
          ...TEST_CLOUD_PLATFORM.cloudApi!,
          useMutation: () => async () => {
            throw new Error('unexpected cloud mutation');
          },
          useAction: () => async () => {
            throw new Error('unexpected cloud action');
          },
          useQuery: ((_operation, args) => {
            if (args !== 'skip') throw new Error('e2ee_control_only');
            return undefined;
          }) as CloudApi['useQuery'],
        },
      };
      await act(async () =>
        root?.render(
          <PlatformContext.Provider value={platform}>
            <Provider store={store}>
              <ErrorBoundary
                fallbackRender={({ error }) => <output role="alert">{String(error)}</output>}
              >
                <ProjectsScreen onBack={vi.fn()} onSkip={vi.fn()} onComplete={vi.fn()} />
              </ErrorBoundary>
            </Provider>
          </PlatformContext.Provider>
        )
      );
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.textContent).toContain('Loading your repositories');
      expect(findButton(container, 'Connect a GitHub repository').disabled).toBe(true);
    }
  );

  it('keeps local projects and Back available when restored encrypted projects offer the encryption settings', async () => {
    store.set(workspaceContentModeAtom, {
      accountId: 'account',
      workspaceId,
      workspaceSlug: 'workspace-1',
      descriptor: {
        workspaceId,
        contentMode: 'e2ee',
        contentModeVersion: 1,
        activation: 'control-only',
        genesisHash: 'ab'.repeat(32),
        cryptoOrgId: 'ab'.repeat(32),
      },
    });
    store.set(localProbeResultAtom, { ok: true, machineId } as never);
    mocks.useVisibleLocalProjects.mockReturnValue({
      projects: new Map([
        [
          'machine-1:local',
          {
            key: 'machine-1:local',
            machineId,
            project: { id: 'local', name: 'Kept local project', rootPath: '/synthetic/local' },
            machine: { name: 'Local' },
          },
        ],
      ]),
      accessByProjectKey: new Map(),
      isLoading: false,
    });
    const back = vi.fn();
    const platform = {
      ...TEST_CLOUD_PLATFORM,
      cloudApi: {
        ...TEST_CLOUD_PLATFORM.cloudApi!,
        useMutation: () => async () => {
          throw new Error('unexpected mutation');
        },
        useAction: () => async () => {
          throw new Error('unexpected action');
        },
        useQuery: ((_operation, args) => {
          if (args !== 'skip') throw new Error('e2ee_control_only');
          return undefined;
        }) as CloudApi['useQuery'],
      },
    };
    const base = createRootRoute({ component: Outlet });
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ['/onboarding'] }),
      routeTree: base.addChildren([
        createRoute({
          getParentRoute: () => base,
          path: '/onboarding',
          component: () => <ProjectsScreen onBack={back} onSkip={vi.fn()} onComplete={vi.fn()} />,
        }),
        createRoute({
          getParentRoute: () => base,
          path: '/$workspaceName/settings/encryption',
          component: () => <p>Encryption settings</p>,
        }),
      ]),
    });
    await act(async () => {
      await router.load();
      root?.render(
        <PlatformContext.Provider value={platform}>
          <Provider store={store}>
            <RouterProvider router={router} />
          </Provider>
        </PlatformContext.Provider>
      );
    });
    expect(container.textContent).toContain('Kept local project');
    expect(findButton(container, 'Connect a GitHub repository').disabled).toBe(true);
    await act(async () => findButton(container, 'Back').click());
    expect(back).toHaveBeenCalledOnce();
    const control = container.querySelector<HTMLAnchorElement>('a[href*="/settings/encryption"]');
    expect(control).not.toBeNull();
    const pathname = window.location.pathname;
    await act(async () => {
      control!.click();
      await router.load();
    });
    expect(router.state.location.pathname).toBe('/workspace-1/settings/encryption');
    expect(window.location.pathname).toBe(pathname);
    expect(container.textContent).toContain('Encryption settings');
  });

  it('guides missing personal GitHub authorization to settings before starting App installation', async () => {
    mocks.personalAuthorization = 'missing';
    await act(async () =>
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <ProjectsScreen onBack={vi.fn()} onSkip={vi.fn()} onComplete={vi.fn()} />
          </Provider>
        </TestCloudPlatformProvider>
      )
    );
    await act(async () => findButton(container, 'Connect a GitHub repository').click());
    expect(mocks.openExternalUrl.mock.calls.at(-1)?.[0]).toContain(
      '/workspace-1/settings/github?github_install_error=authorization_required'
    );
    expect(mocks.createGitHubInstallState).not.toHaveBeenCalled();
  });

  it('keeps GitHub available while the local agent is not ready', async () => {
    store.set(localProbeResultAtom, null);
    store.set(localCliStartingAtom, false);
    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <ProjectsScreen onBack={vi.fn()} onSkip={vi.fn()} onComplete={vi.fn()} />
          </Provider>
        </TestCloudPlatformProvider>
      );
    });

    expect(findButton(container, 'Add a local project').disabled).toBe(true);
    const githubButton = findButton(container, 'Connect a GitHub repository');
    expect(githubButton.disabled).toBe(false);
    await act(async () => {
      githubButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(mocks.createGitHubInstallState).toHaveBeenCalledWith({
      workspaceId,
      workspaceSlug: 'workspace-1',
      returnTarget: 'desktop',
    });
  });

  it('keeps a pending setup distinct from a completed AgentConfig', async () => {
    const onNext = vi.fn();
    const setup: ProviderSetupTask = {
      v: 1,
      id: 'setup-1' as ProviderSetupTask['id'],
      machineId,
      config: {
        id: 'setup-1' as ProviderSetupTask['id'],
        machineId,
        name: 'Codex',
        description: undefined,
        cliType: 'builtin',
        agentType: 'codex',
        env: {},
        prompt: '',
      },
      status: 'preparing-runtime',
      attempt: 1,
      createdAt: 10,
      updatedAt: 20,
    };

    await act(async () => {
      root?.render(
        <ProvidersScreenView
          configs={[]}
          setups={[setup]}
          testStatuses={{}}
          selectedProviderId={setup.id}
          noLocalMachine={false}
          localMachineId={machineId}
          onEdit={vi.fn()}
          onTest={vi.fn()}
          onDelete={vi.fn()}
          onAdd={vi.fn()}
          onBack={vi.fn()}
          onSkip={vi.fn()}
          onNext={onNext}
        />
      );
    });

    expect(findButton(container, 'Working').disabled).toBe(true);

    await act(async () => {
      findButton(container, 'Next').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onNext).toHaveBeenCalledWith({
      kind: 'providerSetup',
      providerSetupId: setup.id,
      agentName: setup.config.name,
    });
  });

  it('keeps failed Agent setup retryable from Summary with investigation detail', async () => {
    const retry = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('machine is offline'))
      .mockResolvedValueOnce(undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await act(async () => {
      root?.render(
        <SummaryScreen
          agentState="failed"
          agentName="Codex"
          agentFailureCode="runtime-install-failed"
          onBack={vi.fn()}
          onComplete={vi.fn()}
          onRetryAgent={retry}
        />
      );
    });

    expect(container.textContent).toContain(
      'Lody could not download the Agent runtime. Check your connection and try again.'
    );
    expect(container.textContent).not.toContain('runtime-install-failed');
    await act(async () => {
      findButton(container, 'Retry').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('machine is offline');
    expect(consoleError).toHaveBeenCalledWith(
      '[onboarding] Failed to retry Agent setup from Summary:',
      expect.any(Error)
    );
    expect(findButton(container, 'Retry').disabled).toBe(false);

    await act(async () => {
      findButton(container, 'Retry').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(retry).toHaveBeenCalledTimes(2);
  });

  it('surfaces main-process browser sign-in failures during onboarding and stays retryable while waiting', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sessionState = createPlatformStore<PlatformSessionState>({ status: 'unauthenticated' });
    const detail = 'safeStorage.isEncryptionAvailable() returned false';
    const signInSocial = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(async () => {
        store.set(electronLoginPhaseAtom, 'error');
        store.set(electronLoginErrorAtom, 'secure_storage_unavailable');
        store.set(electronLoginErrorDetailAtom, detail);
      })
      .mockImplementationOnce(async () => {
        sessionState.set({ status: 'loading' });
        store.set(electronLoginPhaseAtom, 'waiting');
        store.set(electronLoginErrorAtom, null);
        store.set(electronLoginErrorDetailAtom, null);
      });
    const base = createRootRoute({ component: Outlet });
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ['/onboarding'] }),
      context: { authClient: { signIn: { social: signInSocial } } },
      routeTree: base.addChildren([
        createRoute({
          getParentRoute: () => base,
          path: '/onboarding',
          component: () => <LoginScreen onBack={vi.fn()} onNext={vi.fn()} />,
        }),
      ]),
    });

    await act(async () => {
      await router.load();
      root?.render(
        <PlatformContext.Provider value={{ ...TEST_CLOUD_PLATFORM, session: sessionState }}>
          <Provider store={store}>
            <RouterProvider router={router} />
          </Provider>
        </PlatformContext.Provider>
      );
    });

    await act(async () => {
      findButton(container, 'Continue in browser').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const alertText = container.querySelector('[role="alert"]')?.textContent;
    expect(alertText).toContain(
      "Lody can't save your sign-in because this system's secure storage is unavailable."
    );
    expect(alertText).toContain(`Details: ${detail}`);
    expect(container.textContent).not.toContain('Complete sign-in in the browser to continue.');
    expect(consoleError).toHaveBeenCalledWith(
      '[onboarding] Failed to sign in with browser:',
      'secure_storage_unavailable',
      detail
    );
    const retryButton = findButton(container, 'Continue in browser');
    expect(retryButton.disabled).toBe(false);

    await act(async () => {
      retryButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(signInSocial).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('Complete sign-in in the browser to continue.');
    expect(findButton(container, 'Open browser again').disabled).toBe(false);
    expect(findButton(container, 'Back').disabled).toBe(false);
  });

  it('filters connected projects locally by name, path, and visibility while preserving selection', async () => {
    store.set(localProbeResultAtom, { ok: true, machineId } as never);
    mocks.useVisibleLocalProjects.mockReturnValue({
      projects: new Map([
        [
          'machine-1:local-1',
          {
            key: 'machine-1:local-1',
            machineId,
            project: { id: 'local-1', name: 'Local notes', rootPath: '/synthetic/dev/notes' },
            machine: { name: 'Local' },
          },
        ],
      ]),
    });
    mocks.workspaceRepos = [
      { fullName: 'acme/alpha-api', private: true },
      { fullName: 'lody/zeta-web', private: false },
    ];
    const onComplete = vi.fn();

    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <ProjectsScreen onBack={vi.fn()} onSkip={vi.fn()} onComplete={onComplete} />
          </Provider>
        </TestCloudPlatformProvider>
      );
    });

    const searchInput = container.querySelector<HTMLInputElement>('input[role="searchbox"]');
    if (!searchInput) throw new Error('Expected project filter searchbox');
    expect(document.activeElement).toBe(searchInput);
    expect(container.textContent).toContain('3 projects');

    await act(async () => {
      setInputValue(searchInput, '  ZETA  ');
    });
    expect(container.textContent).toContain('1 of 3 projects');
    expect(container.textContent).toContain('lody/zeta-web');
    expect(container.textContent).not.toContain('acme/alpha-api');
    expect(container.textContent).not.toContain('Local notes');

    await act(async () => {
      setInputValue(searchInput, 'private');
    });
    expect(container.textContent).toContain('1 of 3 projects');
    expect(container.textContent).toContain('acme/alpha-api');
    expect(container.textContent).not.toContain('lody/zeta-web');

    await act(async () => {
      setInputValue(searchInput, '/SYNTHETIC/DEV/NOTES');
    });
    expect(container.textContent).toContain('1 of 3 projects');
    expect(container.textContent).toContain('Local notes');
    expect(container.textContent).not.toContain('acme/alpha-api');

    await act(async () => {
      setInputValue(searchInput, 'machine-1');
    });
    expect(container.textContent).toContain('0 of 3 projects');

    await act(async () => {
      setInputValue(searchInput, 'no-such-repo');
    });
    expect(container.textContent).toContain('0 of 3 projects');
    expect(container.textContent).toContain('No projects match "no-such-repo".');

    await act(async () => {
      findButton(container, 'Next').click();
    });
    expect(onComplete).toHaveBeenCalledWith({
      kind: 'local',
      machineId,
      localProjectId: 'local-1',
      name: 'Local notes',
    });

    await act(async () => {
      findButton(container, 'Clear search').click();
    });
    expect(searchInput.value).toBe('');
    expect(document.activeElement).toBe(searchInput);
    expect(container.textContent).toContain('3 projects');
    expect(container.textContent).toContain('acme/alpha-api');
    expect(container.textContent).toContain('lody/zeta-web');
  });

  it('supports keyboard navigation, Enter selection, IME guards, and Escape clearing in the project filter', async () => {
    mocks.workspaceRepos = [
      { fullName: 'org/alpha', private: false },
      { fullName: 'org/beta', private: true },
      { fullName: 'org/gamma', private: false },
    ];
    const onComplete = vi.fn();

    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <ProjectsScreen onBack={vi.fn()} onSkip={vi.fn()} onComplete={onComplete} />
          </Provider>
        </TestCloudPlatformProvider>
      );
    });

    const searchInput = container.querySelector<HTMLInputElement>('input[role="searchbox"]');
    if (!searchInput) throw new Error('Expected project filter searchbox');

    await act(async () => {
      searchInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement?.textContent).toContain('org/alpha');

    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement?.textContent).toContain('org/beta');

    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement?.textContent).toContain('org/alpha');

    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })
      );
    });
    expect(document.activeElement).toBe(searchInput);

    await act(async () => {
      setInputValue(searchInput, 'gamma');
    });
    await act(async () => {
      searchInput.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        })
      );
      searchInput.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        })
      );
      searchInput.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(searchInput.value).toBe('gamma');
    expect(document.activeElement).toBe(searchInput);

    await act(async () => {
      searchInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      );
    });
    await act(async () => {
      searchInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    expect(searchInput.value).toBe('');
    expect(container.textContent).toContain('3 projects');

    await act(async () => {
      searchInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      );
    });

    await act(async () => {
      findButton(container, 'Next').click();
    });
    expect(onComplete).toHaveBeenCalledWith({
      kind: 'github',
      repoFullName: 'org/gamma',
      name: 'org/gamma',
    });
  });

  it('keeps Set up Lody Agent CTA visible alongside auto-detected CLIs and advances through ProjectsScreen before completing into Settings -> Lody Agent', async () => {
    store.set(developerModeEnabledAtom, true);
    store.set(lodyAgentBetaEnabledAtom, true);
    store.set(lodyAgentSpotlightSeenAtom, false);
    store.set(desktopOnboardingPhaseAtom, 'providers');
    store.set(localProbeResultAtom, { ok: true, machineId } as never);
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        name: 'Local Mac',
        os: 'darwin',
        hostType: 'local',
        ownerUserId: 'account',
      } as never,
    });
    // Simulate an existing user whose `~/.claude` was auto-detected (`configs.length > 0`).
    store.set(agentConfigMetaCacheAtom, {
      'agent-config:claude-detected': {
        id: 'claude-detected' as AgentConfigId,
        machineId,
        name: 'Claude Code',
        cliType: 'builtin',
        agentType: 'claude',
        env: {},
      },
    });
    const onCompleted = vi.fn().mockResolvedValue(true);

    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      await act(async () => {
        root?.render(
          <TestCloudPlatformProvider>
            <Provider store={store}>
              <OnboardingOverlay onCompleted={onCompleted} />
            </Provider>
          </TestCloudPlatformProvider>
        );
      });

      // Even with Claude Code already detected, Set up Lody Agent CTA stays visible!
      await act(async () => {
        findButton(container, 'Set up Lody Agent').click();
      });

      // Project selection is NOT skipped when no project was selected yet!
      expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();
      expect(store.get(lodyAgentSpotlightSeenAtom)).toBe(true);
      expect(store.get(desktopOnboardingPhaseAtom)).toBe('projects');
      expect(onCompleted).not.toHaveBeenCalled();

      let projectsForm: HTMLElement | null = null;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        projectsForm = container.querySelector<HTMLElement>('[data-onboarding-form="projects"]');
        if (projectsForm) break;
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
        });
      }
      expect(projectsForm).not.toBeNull();

      // Skipping or completing project selection then finishes onboarding and opens Settings -> Lody Agent.
      await act(async () => {
        findButton(projectsForm!, 'Skip for now').click();
      });

      expect(onCompleted).toHaveBeenCalledWith(
        expect.objectContaining({
          entryPoint: 'lody_agent_setup',
          sourceStep: 'projects',
          openSettings: { tab: 'lody-agent', machineId },
        })
      );
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('completes the onboarding route after ProjectsScreen and opens Settings -> Lody Agent for the local machine', async () => {
    const completeOnboarding = vi.fn().mockResolvedValue({ ok: true });
    Object.defineProperty(window, 'ipc', {
      configurable: true,
      value: {
        invoke: async (channel: string, ...args: unknown[]) => {
          if (channel === 'cli.getState') return mocks.getCliState();
          if (channel === 'app.completeOnboarding') return completeOnboarding(...args);
          throw new Error(`unexpected invoke ${channel}`);
        },
        on: (channel: string, listener: (payload: unknown) => void) => {
          if (channel === 'cli.state') return mocks.onCliState(listener);
          return () => {};
        },
        send: () => {},
      },
    });
    store.set(developerModeEnabledAtom, true);
    store.set(lodyAgentBetaEnabledAtom, true);
    store.set(lodyAgentSpotlightSeenAtom, false);
    store.set(desktopOnboardingPhaseAtom, 'providers');
    store.set(localProbeResultAtom, { ok: true, machineId } as never);
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        name: 'Local Mac',
        os: 'darwin',
        hostType: 'local',
        ownerUserId: 'account',
      } as never,
    });
    store.set(settingsDialogOpenAtom, false);
    store.set(settingsActiveTabAtom, 'preferences');

    const OnboardingComponent = OnboardingRoute.options.component!;
    const base = createRootRoute({ component: Outlet });
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ['/onboarding'] }),
      routeTree: base.addChildren([
        createRoute({
          getParentRoute: () => base,
          path: '/onboarding',
          component: OnboardingComponent,
        }),
        createRoute({
          getParentRoute: () => base,
          path: '/$workspaceName/chat',
          component: () => <p>Workspace chat</p>,
        }),
      ]),
    });

    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      await act(async () => {
        await router.load();
        root?.render(
          <TestCloudPlatformProvider>
            <Provider store={store}>
              <RouterProvider router={router} />
            </Provider>
          </TestCloudPlatformProvider>
        );
      });

      await act(async () => {
        findButton(container, 'Set up Lody Agent').click();
      });
      let projectsForm: HTMLElement | null = null;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        projectsForm = container.querySelector<HTMLElement>('[data-onboarding-form="projects"]');
        if (projectsForm) break;
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
        });
      }
      expect(projectsForm).not.toBeNull();

      await act(async () => {
        findButton(projectsForm!, 'Skip for now').click();
        await Promise.resolve();
      });

      expect(router.state.location.pathname).toBe('/workspace-1/chat');
      expect(container.textContent).toContain('Workspace chat');
      expect(store.get(settingsDialogOpenAtom)).toBe(true);
      expect(store.get(settingsActiveTabAtom)).toBe('lody-agent');
      expect(store.get(settingsSelectedMachineIdAtom)).toBe(machineId);
      expect(store.get(lodyAgentSpotlightSeenAtom)).toBe(true);
      expect(completeOnboarding).toHaveBeenCalledOnce();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('marks Lody Agent spotlight seen on onboarding completion only when Beta spotlight is enabled', async () => {
    store.set(developerModeEnabledAtom, false);
    store.set(lodyAgentBetaEnabledAtom, false);
    store.set(lodyAgentSpotlightSeenAtom, false);
    store.set(desktopOnboardingPhaseAtom, 'summary');
    const onCompleted = vi.fn().mockResolvedValue(true);

    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <OnboardingOverlay onCompleted={onCompleted} />
          </Provider>
        </TestCloudPlatformProvider>
      );
    });

    await act(async () => {
      findButton(container, 'Enter Lody').click();
    });

    expect(onCompleted).toHaveBeenCalledOnce();
    expect(store.get(lodyAgentSpotlightSeenAtom)).toBe(false);

    // When both Developer mode and Lody Agent Beta are opted in, onboarding marks spotlight seen.
    onCompleted.mockClear();
    await act(async () => {
      store.set(developerModeEnabledAtom, true);
      store.set(lodyAgentBetaEnabledAtom, true);
    });

    await act(async () => {
      findButton(container, 'Enter Lody').click();
    });

    expect(onCompleted).toHaveBeenCalledOnce();
    expect(store.get(lodyAgentSpotlightSeenAtom)).toBe(true);
  });

  it('renders segmented setup step progress excluding ceremony and aligns Summary to the final step', async () => {
    const localOnlySteps = getDesktopOnboardingSteps({
      cloudAccount: false,
      multiWorkspace: false,
      localWorkspaces: false,
      soleWorkspace: false,
    });
    await act(async () => {
      root?.render(
        <OnboardingStepsProvider steps={localOnlySteps}>
          <ProvidersScreenView
            configs={[]}
            testStatuses={{}}
            noLocalMachine={false}
            onEdit={vi.fn()}
            onTest={vi.fn()}
            onDelete={vi.fn()}
            onAdd={vi.fn()}
            onBack={vi.fn()}
            onSkip={vi.fn()}
            onNext={vi.fn()}
          />
        </OnboardingStepsProvider>
      );
    });

    const progress = container.querySelector('[role="progressbar"]');
    expect(progress?.getAttribute('aria-valuenow')).toBe('1');
    expect(progress?.getAttribute('aria-valuemin')).toBe('1');
    expect(progress?.getAttribute('aria-valuemax')).toBe('3');
    expect(container.textContent).toContain('Step 1 of 3');

    const localWorkspaceSteps = getDesktopOnboardingSteps({
      cloudAccount: false,
      multiWorkspace: false,
      localWorkspaces: true,
      soleWorkspace: false,
    });
    await act(async () => {
      root?.render(
        <OnboardingStepsProvider steps={localWorkspaceSteps}>
          <ProvidersScreenView
            configs={[]}
            testStatuses={{}}
            noLocalMachine={false}
            onEdit={vi.fn()}
            onTest={vi.fn()}
            onDelete={vi.fn()}
            onAdd={vi.fn()}
            onBack={vi.fn()}
            onSkip={vi.fn()}
            onNext={vi.fn()}
          />
        </OnboardingStepsProvider>
      );
    });

    const workspaceProgress = container.querySelector('[role="progressbar"]');
    expect(workspaceProgress?.getAttribute('aria-valuenow')).toBe('2');
    expect(workspaceProgress?.getAttribute('aria-valuemax')).toBe('4');
    expect(container.textContent).toContain('Step 2 of 4');

    await act(async () => {
      root?.render(
        <OnboardingStepsProvider steps={localWorkspaceSteps}>
          <SummaryScreen agentState="missing" onBack={vi.fn()} onComplete={vi.fn()} />
        </OnboardingStepsProvider>
      );
    });

    const summaryProgress = container.querySelector('[role="progressbar"]');
    expect(summaryProgress?.getAttribute('aria-valuenow')).toBe('4');
    expect(summaryProgress?.getAttribute('aria-valuemax')).toBe('4');
    expect(container.textContent).toContain('Step 4 of 4');
  });

  it('demotes Add another Agent to secondary once providers exist and disables +N more without local machine', async () => {
    const config = {
      id: 'cfg-1' as AgentConfigId,
      machineId,
      name: 'Codex',
      description: undefined,
      cliType: 'builtin' as const,
      agentType: 'codex' as const,
      env: {},
    };

    await act(async () => {
      root?.render(
        <ProvidersScreenView
          configs={[]}
          testStatuses={{}}
          noLocalMachine={false}
          onEdit={vi.fn()}
          onTest={vi.fn()}
          onDelete={vi.fn()}
          onAdd={vi.fn()}
          onBack={vi.fn()}
          onSkip={vi.fn()}
          onNext={vi.fn()}
        />
      );
    });
    expect(findButton(container, 'Add your first Agent').dataset.variant).toBe('primary');

    await act(async () => {
      root?.render(
        <ProvidersScreenView
          configs={[config]}
          testStatuses={{}}
          noLocalMachine={false}
          onEdit={vi.fn()}
          onTest={vi.fn()}
          onDelete={vi.fn()}
          onAdd={vi.fn()}
          onBack={vi.fn()}
          onSkip={vi.fn()}
          onNext={vi.fn()}
        />
      );
    });

    expect(findButton(container, 'Add another Agent').dataset.variant).toBe('secondary');
    expect(findButton(container, 'Next').dataset.variant).toBe('primary');

    await act(async () => {
      root?.render(
        <ProvidersScreenView
          configs={[]}
          testStatuses={{}}
          noLocalMachine
          onEdit={vi.fn()}
          onTest={vi.fn()}
          onDelete={vi.fn()}
          onAdd={vi.fn()}
          onBack={vi.fn()}
          onSkip={vi.fn()}
          onNext={vi.fn()}
        />
      );
    });

    const moreButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => /\+\d+\s+more/.test(btn.textContent ?? '')
    );
    expect(moreButton?.disabled).toBe(true);
  });

  it('supports ceremony beat navigation, keyboard stepping, Skip intro, and pauses auto-advance on manual step', async () => {
    vi.useFakeTimers();
    try {
      await act(async () => {
        root?.render(
          <TestCloudPlatformProvider>
            <Provider store={store}>
              <OnboardingOverlay onCompleted={vi.fn()} />
            </Provider>
          </TestCloudPlatformProvider>
        );
      });

      const progressGroup = container.querySelector('[aria-label="Intro progress"]');
      expect(progressGroup).not.toBeNull();
      const pills = Array.from(progressGroup!.querySelectorAll<HTMLButtonElement>('button'));
      expect(pills).toHaveLength(4);
      expect(pills[0]?.getAttribute('aria-current')).toBe('step');

      const prevBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Previous step"]'
      );
      const nextBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Next step"]');
      expect(prevBtn?.disabled).toBe(true);
      expect(nextBtn?.disabled).toBe(false);
      expect(container.textContent).not.toContain('Configure Lody');

      // Step forward via Next button — pauses auto-advance.
      await act(async () => {
        nextBtn!.click();
      });
      expect(container.textContent).toContain('Step away with confidence.');
      expect(pills[1]?.getAttribute('aria-current')).toBe('step');
      expect(prevBtn?.disabled).toBe(false);

      // Even after 10 seconds, manual step keeps auto-advance paused on beat 1.
      await act(async () => {
        vi.advanceTimersByTime(10_000);
      });
      expect(pills[1]?.getAttribute('aria-current')).toBe('step');

      // ArrowRight advances to beat 2; ArrowLeft steps back to beat 1.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      });
      expect(pills[2]?.getAttribute('aria-current')).toBe('step');
      expect(container.textContent).toContain('Pick up anytime.');

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      });
      expect(pills[1]?.getAttribute('aria-current')).toBe('step');

      // Previous step button returns to beat 0 and disables itself at the start.
      await act(async () => {
        prevBtn!.click();
      });
      expect(pills[0]?.getAttribute('aria-current')).toBe('step');
      expect(prevBtn?.disabled).toBe(true);

      // Skip intro jumps to beat 4 and reveals Configure Lody while hiding Next and Skip.
      await act(async () => {
        findButton(container, 'Skip intro').click();
      });
      expect(pills[3]?.getAttribute('aria-current')).toBe('step');
      expect(container.textContent).toContain('Configure Lody');
      expect(container.querySelector('button[aria-label="Next step"]')).toBeNull();

      // Users can still revisit beat 0 from beat 4.
      await act(async () => {
        pills[0]!.click();
      });
      expect(pills[0]?.getAttribute('aria-current')).toBe('step');
      expect(container.textContent).not.toContain('Configure Lody');
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders ThemeScreenView preview swatches, commits mode on click only, and avoids hardcoded light inline backdrop/veil styles', async () => {
    const onModeChange = vi.fn();
    const onBack = vi.fn();
    const onNext = vi.fn();

    await act(async () => {
      root?.render(
        <ThemeScreenView mode="dark" onModeChange={onModeChange} onBack={onBack} onNext={onNext} />
      );
    });

    const stage = container.querySelector<HTMLElement>('[data-onboarding-stage="theme"]');
    expect(stage).not.toBeNull();
    // Backdrop must be token-driven via StyleX rather than an inline light-mode radial gradient.
    const backdrop = stage!.querySelector<HTMLElement>(':scope > [aria-hidden="true"]');
    expect(backdrop).not.toBeNull();
    expect(backdrop!.style.backgroundImage).toBe('');

    const radiogroup = container.querySelector<HTMLElement>('[role="radiogroup"]');
    expect(radiogroup).not.toBeNull();
    const labelledBy = radiogroup!.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)?.textContent).toBe('Mode');

    const radios = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(radios.map((radio) => radio.textContent)).toEqual(['Light', 'Dark', 'System']);
    expect(radios.map((radio) => radio.getAttribute('aria-checked'))).toEqual([
      'false',
      'true',
      'false',
    ]);

    // Each card renders a decorative preview swatch; System splits light and dark halves.
    const lightSwatch = radios[0]!.querySelector('[data-theme-swatch="light"]');
    const darkSwatch = radios[1]!.querySelector('[data-theme-swatch="dark"]');
    const systemSwatch = radios[2]!.querySelector('[data-theme-swatch="system"]');
    expect(lightSwatch?.getAttribute('aria-hidden')).toBe('true');
    expect(darkSwatch?.getAttribute('aria-hidden')).toBe('true');
    expect(systemSwatch?.getAttribute('aria-hidden')).toBe('true');
    expect(
      Array.from(lightSwatch!.querySelectorAll('[data-theme-swatch-tone]')).map((el) =>
        el.getAttribute('data-theme-swatch-tone')
      )
    ).toEqual(['light']);
    expect(
      Array.from(darkSwatch!.querySelectorAll('[data-theme-swatch-tone]')).map((el) =>
        el.getAttribute('data-theme-swatch-tone')
      )
    ).toEqual(['dark']);
    expect(
      Array.from(systemSwatch!.querySelectorAll('[data-theme-swatch-tone]')).map((el) =>
        el.getAttribute('data-theme-swatch-tone')
      )
    ).toEqual(['light', 'dark']);

    // Hover does not preview; click commits the selected mode.
    await act(async () => {
      radios[0]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(onModeChange).not.toHaveBeenCalled();

    await act(async () => {
      radios[0]!.click();
      radios[2]!.click();
    });
    expect(onModeChange.mock.calls).toEqual([['light'], ['system']]);

    await act(async () => {
      findButton(container, 'Back').click();
      findButton(container, 'Next').click();
    });
    expect(onBack).toHaveBeenCalledOnce();
    expect(onNext).toHaveBeenCalledOnce();

    // When the stage veil mounts beside the product preview, its background is also token-driven.
    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <OnboardingShellHost>
            <OnboardingShell stepKey="appearance" title="Appearance">
              <div>Content</div>
            </OnboardingShell>
          </OnboardingShellHost>
        </TestCloudPlatformProvider>
      );
    });
    const appearanceStage = container.querySelector<HTMLElement>(
      '[data-onboarding-stage="appearance"]'
    );
    expect(appearanceStage).not.toBeNull();
    const ariaHiddenLayers = Array.from(
      appearanceStage!.querySelectorAll<HTMLElement>(':scope > [aria-hidden="true"]')
    );
    expect(ariaHiddenLayers.length).toBe(2);
    for (const layer of ariaHiddenLayers) {
      expect(layer.style.backgroundImage).toBe('');
    }
  });
});

it('parks the onboarding tour at its new shot when reduced motion interrupts a pan', () => {
  const moving = {
    scale: 1,
    centreX: 20,
    centreY: 40,
    velocity: { scale: 2, centreX: 80, centreY: -30 },
  };
  const target = { scale: 2, centreX: 320, centreY: 240 };
  const parked = stepCamera(moving, target, 0.016, true);
  expect(parked).toEqual({ ...target, velocity: { scale: 0, centreX: 0, centreY: 0 } });
  expect(stepCamera(parked, target, 0.016, true)).toEqual(parked);
  expect(stepCamera(moving, target, 0.016)).not.toEqual(parked);
});
