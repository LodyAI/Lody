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
  machineFlockKeys,
  serializeMachineFlockKey,
  type AgentConfigId,
  type AgentConfigMeta,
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

import {
  localCliStartingAtom,
  localProbeAttemptedAtom,
  localProbeResultAtom,
} from '../src/atoms/local-probe';
import { runtimeAtom } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import {
  OnboardingOverlay,
  resolveDesktopOnboardingPhase,
} from '../src/components/onboarding/onboarding-overlay';

import { getDesktopOnboardingSteps } from '../src/components/onboarding/onboarding-steps';
import { LoginScreen } from '../src/components/onboarding/screens/login-screen';
import { ProjectsScreen } from '../src/components/onboarding/screens/projects-screen';
import { ProvidersScreenView } from '../src/components/onboarding/screens/providers-screen';
import { SummaryScreen } from '../src/components/onboarding/screens/summary-screen';
import { initI18n } from '../src/i18n';
import { TEST_CLOUD_PLATFORM, TestCloudPlatformProvider } from './test-platform';
import { PlatformContext } from '@lody/platform/react';
import {
  createStaticStore,
  createStore as createPlatformStore,
  type CloudApi,
  type PlatformSessionState,
} from '@lody/platform';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import {
  desktopOnboardingDraftAtom,
  desktopOnboardingPhaseAtom,
  developerModeEnabledAtom,
  electronLoginErrorAtom,
  electronLoginErrorDetailAtom,
  electronLoginPhaseAtom,
  lodyAgentBetaEnabledAtom,
  lodyAgentSpotlightSeenAtom,
  machineMetaCacheAtom,
  userAtom,
} from '../src/atoms';
import { machineFlockRowsByWorkspaceAtom } from '../src/atoms/machine-flock';
import { getHarness, harness } from '../src/components/harness/store';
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
    expect(getDesktopOnboardingSteps({ cloudAccount: false, multiWorkspace: false })).toEqual([
      'ceremony',
      'providers',
      'projects',
      'firstTask',
    ]);
    expect(getDesktopOnboardingSteps({ cloudAccount: true, multiWorkspace: true })).toEqual([
      'ceremony',
      'login',
      'workspace',
      'providers',
      'projects',
      'firstTask',
    ]);
    expect(
      resolveDesktopOnboardingPhase('login', {
        cloudAccount: false,
        multiWorkspace: false,
        hasAgent: false,
        hasProject: false,
      })
    ).toBe('providers');
    expect(
      resolveDesktopOnboardingPhase('firstTask', {
        cloudAccount: false,
        multiWorkspace: false,
        hasAgent: true,
        hasProject: false,
      })
    ).toBe('projects');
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

  it('does not prefetch managed third-party ACP runtimes when onboarding mounts', async () => {
    const requestMachineAcpBinaryStatus = vi.fn().mockResolvedValue({ status: 'not-installed' });
    const requestMachineAcpBinaryInstall = vi.fn().mockResolvedValue({ ok: true });
    store.set(desktopOnboardingPhaseAtom, 'ceremony');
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
    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: 'workspace-1',
      getMachineAcpBinaryProgress: () => null,
      subscribeMachineAcpBinaryProgress: () => () => undefined,
      requestMachineAcpBinaryStatus,
      requestMachineAcpBinaryInstall,
    } as never);

    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <OnboardingOverlay onCompleted={vi.fn()} />
          </Provider>
        </TestCloudPlatformProvider>
      );
      await Promise.resolve();
    });

    expect(requestMachineAcpBinaryStatus).not.toHaveBeenCalled();
    expect(requestMachineAcpBinaryInstall).not.toHaveBeenCalled();
  });

  it('sets up built-in Lody Agent inline without Beta gating and advances directly to Projects', async () => {
    const sorbetConfigId = 'cfg-sorbet-1' as AgentConfigId;
    const sorbetConfig: AgentConfigMeta = {
      id: sorbetConfigId,
      machineId,
      name: 'Lody Agent',
      description: undefined,
      cliType: 'builtin',
      agentType: 'sorbet',
      env: {},
    };
    const remoteMachineId = 'machine-remote' as MachineId;
    harness.select(remoteMachineId);

    store.set(developerModeEnabledAtom, false);
    store.set(lodyAgentBetaEnabledAtom, false);
    store.set(desktopOnboardingPhaseAtom, 'providers');
    store.set(localProbeAttemptedAtom, true);
    store.set(localProbeResultAtom, { ok: true, machineId } as never);
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        name: 'Local Mac',
        os: 'darwin',
        hostType: 'local',
        ownerUserId: 'account',
        protocolCapabilities: { sorbetCredentials: 2, sorbetProviders: 3, sorbetHostSettings: 1 },
      } as never,
      [getMachineRoomId(remoteMachineId)]: {
        id: remoteMachineId,
        name: 'Remote Box',
        os: 'linux',
        hostType: 'remote',
        ownerUserId: 'account',
        protocolCapabilities: { sorbetCredentials: 2, sorbetProviders: 3, sorbetHostSettings: 1 },
      } as never,
    });
    const sorbetRowKey = machineFlockKeys.agentConfig(sorbetConfigId);
    store.set(machineFlockRowsByWorkspaceAtom, {
      [String(workspaceId)]: {
        [String(machineId)]: {
          [serializeMachineFlockKey(sorbetRowKey)]: {
            key: sorbetRowKey,
            value: sorbetConfig,
          },
        },
      },
    });

    const requestLocalSorbetCredentials = vi.fn().mockResolvedValue({
      type: 'sorbet/credentials-list',
      credentials: [{ providerId: 'anthropic', type: 'oauth', account: 'alice@example.com' }],
      authenticationMethods: [
        {
          id: 'sorbet:anthropic:oauth',
          providerId: 'anthropic',
          providerName: 'Anthropic',
          type: 'oauth',
          name: 'Signed in',
          isCustom: false,
        },
      ],
    });
    const requestLocalSorbetProviders = vi
      .fn()
      .mockImplementation(async (_targetMachineId: MachineId, req: { method: string }) => {
        if (req.method === 'sorbet/models-list') {
          return {
            type: 'sorbet/models-list',
            models: [
              {
                selector: 'anthropic/claude-sonnet-4-6',
                providerId: 'anthropic',
                modelId: 'claude-sonnet-4-6',
                displayName: 'Claude Sonnet 4.6',
              },
            ],
          };
        }
        return { type: 'sorbet/providers-list', providers: [] };
      });
    const requestMachineAcpBinaryStatus = vi.fn();
    const requestMachineAcpBinaryInstall = vi.fn();

    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: 'workspace-1',
      getMachineAcpBinaryProgress: () => null,
      subscribeMachineAcpBinaryProgress: () => () => undefined,
      requestLocalSorbetCredentials,
      requestLocalSorbetProviders,
      requestMachineAcpBinaryStatus,
      requestMachineAcpBinaryInstall,
    } as never);

    const onCompleted = vi.fn().mockResolvedValue(true);

    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <OnboardingOverlay onCompleted={onCompleted} />
          </Provider>
        </TestCloudPlatformProvider>
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Queries pinned strictly to the local machine without mutating the Settings device switcher.
    expect(requestLocalSorbetCredentials).toHaveBeenCalledWith(machineId, expect.anything());
    expect(
      requestLocalSorbetCredentials.mock.calls.some(([target]) => target === remoteMachineId)
    ).toBe(false);
    expect(getHarness().activeDevice).toBe(remoteMachineId);

    // Zero third-party ACP prefetch calls.
    expect(requestMachineAcpBinaryStatus).not.toHaveBeenCalled();
    expect(requestMachineAcpBinaryInstall).not.toHaveBeenCalled();

    // Renders built-in Lody Agent setup directly with connected status and default model selector.
    expect(container.textContent).toContain('Set up Lody Agent');
    expect(container.textContent).toContain('1 provider connected');
    expect(container.textContent).toContain('Default model');

    const nextButton = findButton(container, 'Next');
    expect(nextButton.disabled).toBe(false);

    await act(async () => {
      nextButton.click();
    });

    // Advances to Projects inside onboarding instead of exiting to Settings.
    expect(onCompleted).not.toHaveBeenCalled();
    expect(store.get(desktopOnboardingPhaseAtom)).toBe('projects');
    expect(store.get(desktopOnboardingDraftAtom).provider).toEqual({
      kind: 'agentConfig',
      agentConfigId: sorbetConfigId,
      agentName: 'Lody Agent',
    });
  });

  it('keeps Next disabled before a model provider is connected and toggles cleanly to other coding agents', async () => {
    const requestLocalSorbetCredentials = vi.fn().mockResolvedValue({
      type: 'sorbet/credentials-list',
      credentials: [],
      authenticationMethods: [
        {
          id: 'sorbet:openai:api_key',
          providerId: 'openai',
          providerName: 'OpenAI',
          type: 'api_key',
          name: 'API key',
          isCustom: false,
        },
      ],
    });
    const requestLocalSorbetProviders = vi
      .fn()
      .mockResolvedValue({ type: 'sorbet/providers-list', providers: [] });
    const requestMachineAcpBinaryStatus = vi.fn();
    const requestMachineAcpBinaryInstall = vi.fn();

    store.set(desktopOnboardingPhaseAtom, 'providers');
    store.set(localProbeAttemptedAtom, true);
    store.set(localProbeResultAtom, { ok: true, machineId } as never);
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        name: 'Local Mac',
        os: 'darwin',
        hostType: 'local',
        ownerUserId: 'account',
        protocolCapabilities: { sorbetCredentials: 2, sorbetProviders: 3, providerSetup: 1 },
      } as never,
    });
    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: 'workspace-1',
      getMachineAcpBinaryProgress: () => null,
      subscribeMachineAcpBinaryProgress: () => () => undefined,
      requestLocalSorbetCredentials,
      requestLocalSorbetProviders,
      requestMachineAcpBinaryStatus,
      requestMachineAcpBinaryInstall,
    } as never);

    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <OnboardingOverlay onCompleted={vi.fn()} />
          </Provider>
        </TestCloudPlatformProvider>
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(requestLocalSorbetCredentials).toHaveBeenCalledWith(machineId, expect.anything());
    expect(container.textContent).toContain('Set up Lody Agent');
    expect(container.textContent).toContain('OpenAI');
    expect(container.textContent).toContain('Add API key');
    expect(findButton(container, 'Next').disabled).toBe(true);

    // Switch to other coding agents — still zero background binary prefetch.
    await act(async () => {
      findButton(container, 'Use another agent').click();
    });

    expect(container.textContent).toContain('Connect a coding agent');
    expect(container.textContent).toContain('Add your first Agent');
    expect(requestMachineAcpBinaryStatus).not.toHaveBeenCalled();
    expect(requestMachineAcpBinaryInstall).not.toHaveBeenCalled();

    // Switch back to built-in Lody Agent.
    await act(async () => {
      findButton(container, 'Use built-in Lody Agent instead').click();
    });

    expect(container.textContent).toContain('Set up Lody Agent');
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
