// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider, createStore, type Store } from 'jotai';

import {
  currentWorkspaceSlugAtom as workspaceSlugForTest,
  navigateDesktopSettingsAtom,
  settingsActiveTabAtom,
  settingsLocationAtom,
  settingsPluginTargetAtom,
} from '../src/atoms';
import { developerModeEnabledAtom, internalExtensionsBetaEnabledAtom } from '../src/atoms/settings';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { AboutSettingsComponent } from '../src/components/settings/about-setting';
import { BetaFeaturesSection } from '../src/components/settings/beta-features-setting';
import {
  DesktopSettingsModal,
  SettingsModalNav,
  SettingsPaneTitle,
} from '../src/components/settings/desktop-settings-modal';
import { peekSettingsPanel, preloadSettingsPanel } from '../src/components/settings/settings-code';
import { SettingsPaneHeaderProvider } from '../src/components/settings/settings-page-header';
import { SettingsSubpageRow } from '../src/components/settings/settings-subpage-row';
import {
  ProjectSettingsView,
  type ProjectSettingsSection,
} from '../src/components/settings/project-settings';
import type { LocalProjectId, MachineId } from '@lody/shared';
import { AuthenticatedConvexContext } from '../src/hooks/use-authenticated-convex';
import { ForceDesktopLayoutProvider } from '../src/hooks/use-mobile';
import { StableSessionContext } from '../src/hooks/useStableSession';
import { settingsDialogOpenAtom } from '../src/atoms';
import {
  useVisibleSettingsTabs,
  type SettingsTabId,
} from '../src/components/settings/settings-tabs';
import { initI18n } from '../src/i18n';
import { PlatformContext } from '@lody/platform/react';
import { LOCAL_PLATFORM_CAPABILITIES, type PlatformProvider } from '@lody/platform';
import { TEST_CLOUD_PLATFORM, TestCloudPlatformProvider } from './test-platform';

const promptsCode = vi.hoisted(() => Promise.withResolvers<void>());
const feedbackCode = vi.hoisted(() => Promise.withResolvers<void>());
const memoryCode = vi.hoisted(() => Promise.withResolvers<void>());
const machinePanel = vi.hoisted(() => ({
  resolve: undefined as ((machine: MachineId | null) => void) | undefined,
}));
vi.mock('../src/components/settings/machine-agent-settings', () => ({
  MachineAgentSettings: ({
    selectedMachineId,
    onSelectedMachineResolve,
  }: {
    selectedMachineId: MachineId | null;
    onSelectedMachineResolve: (machine: MachineId | null) => void;
  }) => {
    machinePanel.resolve = onSelectedMachineResolve;
    return <p>Selected machine: {selectedMachineId}</p>;
  },
}));
vi.mock('../src/components/settings/memory-setting', async () => {
  await memoryCode.promise;
  return { MemorySetting: () => <p>Memory page</p> };
});
vi.mock('../src/components/settings/prompt-shortcuts-setting', async () => {
  await promptsCode.promise;
  return { PromptShortcutsSetting: () => <p>Prompts page</p> };
});
vi.mock('../src/components/settings/feedback-setting', async () => {
  await feedbackCode.promise;
  return { FeedbackSettingsComponent: () => <p>Feedback page</p> };
});

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({}),
  useRouter: () => ({ navigate: vi.fn() }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Nav({
  activeTab,
  onSelect,
}: {
  activeTab: SettingsTabId;
  onSelect: (id: SettingsTabId) => void;
}) {
  const tabs = useVisibleSettingsTabs();
  return (
    <SettingsModalNav tabs={tabs} activeTab={activeTab} onSelect={onSelect} user={undefined} />
  );
}

describe('desktop settings navigation', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let store: Store;

  beforeAll(async () => {
    await Promise.all([preloadSettingsPanel('preferences'), preloadSettingsPanel('about')]);
  }, 15_000);

  beforeEach(async () => {
    await initI18n('en');
    store = createStore();
    store.set(developerModeEnabledAtom, false);
    store.set(internalExtensionsBetaEnabledAtom, false);
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
  });

  async function renderNav(
    activeTab: SettingsTabId,
    onSelect: (id: SettingsTabId) => void = () => {}
  ) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <Nav activeTab={activeTab} onSelect={onSelect} />
          </Provider>
        </TestCloudPlatformProvider>
      );
    });
  }

  function navGroups() {
    return [...container!.querySelectorAll('section')].map((section) => ({
      heading: section.querySelector('h2')?.textContent ?? null,
      items: [...section.querySelectorAll<HTMLElement>('[data-settings-tab-id]')].map(
        (item) => item.dataset.settingsTabId
      ),
    }));
  }

  it('groups the entries by purpose, most used first', async () => {
    await renderNav('preferences');

    expect(navGroups()).toEqual([
      { heading: null, items: ['account', 'preferences'] },
      { heading: 'Workspace', items: ['workspace', 'people', 'machines', 'projects', 'github'] },
      { heading: 'Agent', items: ['agents', 'mcp', 'agent-roles', 'prompt-shortcuts', 'memory'] },
      { heading: 'Usage & billing', items: ['ai-usage', 'billing'] },
      { heading: null, items: ['feedback', 'about'] },
    ]);
    const label = (id: string) =>
      container!.querySelector<HTMLElement>(`[data-settings-tab-id="${id}"]`)?.textContent;
    expect(label('github')).toBe('Git integrations');
    expect(label('agents')).toBe('AI Providers');
    expect(label('agent-roles')).toBe('Roles');
    expect(label('people')).toBe('Members');
  });

  it('opens on Preferences', () => {
    expect(store.get(settingsActiveTabAtom)).toBe('preferences');
  });

  it('keeps a sub-page out of the nav and highlights its parent', async () => {
    await renderNav('keyboard-shortcuts');

    expect(container!.querySelector('[data-settings-tab-id="keyboard-shortcuts"]')).toBeNull();
    expect(
      container!.querySelector('[aria-current="page"]')?.getAttribute('data-settings-tab-id')
    ).toBe('preferences');
  });

  async function renderInPlatform(node: React.ReactNode) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>{node}</Provider>
        </TestCloudPlatformProvider>
      );
    });
  }

  function TitleFor({
    tabId,
    onSelect,
  }: {
    tabId: SettingsTabId;
    onSelect: (id: SettingsTabId) => void;
  }) {
    const tabs = useVisibleSettingsTabs();
    const tab = tabs.find((candidate) => candidate.id === tabId)!;
    return <SettingsPaneTitle tab={tab} tabs={tabs} onSelect={onSelect} />;
  }

  it('titles a sub-page under its parent, and the parent goes back', async () => {
    const selected: SettingsTabId[] = [];
    await renderInPlatform(
      <TitleFor tabId="keyboard-shortcuts" onSelect={(id) => selected.push(id)} />
    );

    const back = container!.querySelector('button');
    expect(back?.textContent).toBe('Preferences');
    expect(container!.textContent).toBe('PreferencesKeyboard shortcuts');
    await act(async () => back?.click());
    expect(selected).toEqual(['preferences']);
  });

  it('titles a nav page by its own name', async () => {
    await renderInPlatform(<TitleFor tabId="preferences" onSelect={() => {}} />);

    expect(container!.querySelector('button')).toBeNull();
    expect(container!.textContent).toBe('Preferences');
  });

  it('opens a sub-page from its row on the parent page', async () => {
    store.set(workspaceSlugForTest, 'acme');
    await renderInPlatform(<SettingsSubpageRow tabId="keyboard-shortcuts" />);

    const row = container!.querySelector('button');
    expect(row?.textContent).toBe('Keyboard shortcuts');
    await act(async () => row?.click());
    expect(store.get(settingsActiveTabAtom)).toBe('keyboard-shortcuts');
    expect(store.get(settingsDialogOpenAtom)).toBe(true);
  });

  it('leaves out the row of a sub-page this host cannot open', async () => {
    await renderInPlatform(<SettingsSubpageRow tabId="data" />);

    expect(container!.textContent).toBe('');
  });

  it('does not duplicate the Git integrations row on Projects when empty and offers Manage GitHub connection once repositories are listed', async () => {
    const projects = (
      githubSections: Parameters<typeof ProjectSettingsView>[0]['githubSections']
    ) => (
      <ForceDesktopLayoutProvider>
        <ProjectSettingsView
          sections={[]}
          githubSections={githubSections}
          isLoading={false}
          githubProjectsLoading={false}
          onOpenGitHubSettings={() => {}}
        />
      </ForceDesktopLayoutProvider>
    );
    await renderInPlatform(projects([]));
    expect(container!.querySelector('[data-settings-subpage="github"]')).toBeNull();
    expect(container!.textContent).not.toContain('Git integrations');

    await act(async () => root?.unmount());
    container?.remove();
    await renderInPlatform(
      projects([
        {
          owner: 'lody-dev',
          rows: [
            {
              key: 'github:lody-dev/lody',
              name: 'lody',
              repoFullName: 'lody-dev/lody',
              private: true,
            },
          ],
        } as Parameters<typeof ProjectSettingsView>[0]['githubSections'][number],
      ])
    );
    expect(container!.querySelector('[data-settings-subpage="github"]')).toBeNull();
    expect(container!.textContent).toContain('Manage GitHub connection');
  });

  it('drills into a project in-pane with breadcrumb and lead slots instead of stacking a dialog', async () => {
    const sections: ProjectSettingsSection[] = [
      {
        machineId: 'machine-1' as MachineId,
        machineName: 'MacBook Pro',
        sharedWithTeam: false,
        rows: [
          {
            key: 'machine-1:proj-1',
            machineId: 'machine-1' as MachineId,
            machineName: 'MacBook Pro',
            shell: 'bash',
            project: {
              id: 'proj-1' as LocalProjectId,
              name: 'Lody',
              rootPath: '/Users/zoe/Workspaces/lody',
            },
            sharing: {
              kind: 'toggleable',
              sharedWithTeam: false,
              machineSharedWithTeam: true,
              isUpdating: false,
            },
            conversationCount: 3,
            worktreeSetup: { scripts: {} },
            isWorktreeSetupLoading: false,
            isWorktreeSetupSaving: false,
            worktreeSetupError: null,
            worktreeCleanup: { scripts: {} },
            isWorktreeCleanupLoading: false,
            isWorktreeCleanupSaving: false,
            worktreeCleanupError: null,
            historyImports: [],
          },
        ],
      },
    ];

    const breadcrumbHost = document.createElement('div');
    const actionsHost = document.createElement('div');
    const leadHost = document.createElement('p');
    const paneHost = document.createElement('div');
    let breadcrumbActive = false;

    await renderInPlatform(
      <SettingsPaneHeaderProvider
        value={{
          actions: actionsHost,
          lead: leadHost,
          pane: paneHost,
          breadcrumb: breadcrumbHost,
          parentLabel: 'Projects',
          setBreadcrumbActive: (active) => {
            breadcrumbActive = active;
          },
        }}
      >
        <ForceDesktopLayoutProvider>
          <ProjectSettingsView
            sections={sections}
            githubSections={[]}
            isLoading={false}
            githubProjectsLoading={false}
            onAddLocalProject={() => {}}
          />
        </ForceDesktopLayoutProvider>
      </SettingsPaneHeaderProvider>
    );

    expect(breadcrumbActive).toBe(false);
    expect(actionsHost.textContent).toContain('Add project');

    const projectButton = Array.from(container!.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('Lody')
    );
    expect(projectButton).toBeDefined();

    await act(async () => projectButton!.click());

    // In-pane drill-down: zero stacked modal dialogs, breadcrumb & lead portaled into pane header.
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(breadcrumbActive).toBe(true);
    expect(breadcrumbHost.textContent).toBe('ProjectsLody');
    expect(leadHost.textContent).toContain('/Users/zoe/Workspaces/lody');
    expect(leadHost.textContent).toContain('MacBook Pro');
    expect(actionsHost.textContent).toBe('');
    expect(container!.querySelector('h2')).toBeNull();
    expect(container!.querySelector('[role="tablist"]')).not.toBeNull();

    // Clicking the parent breadcrumb returns to the project list.
    const backBreadcrumb = breadcrumbHost.querySelector('button');
    expect(backBreadcrumb?.textContent).toBe('Projects');
    await act(async () => backBreadcrumb!.click());

    expect(breadcrumbActive).toBe(false);
    expect(actionsHost.textContent).toContain('Add project');
    expect(container!.textContent).toContain('MacBook Pro');
  });

  it('uses an inline Back button outside the Settings pane and avoids duplicate empty-state Add buttons', async () => {
    const actionsHost = document.createElement('div');
    await renderInPlatform(
      <SettingsPaneHeaderProvider
        value={{
          actions: actionsHost,
          lead: document.createElement('p'),
          pane: document.createElement('div'),
          breadcrumb: document.createElement('div'),
          parentLabel: 'Projects',
        }}
      >
        <ForceDesktopLayoutProvider>
          <ProjectSettingsView
            sections={[]}
            githubSections={[]}
            isLoading={false}
            githubProjectsLoading={false}
            onAddLocalProject={() => {}}
          />
        </ForceDesktopLayoutProvider>
      </SettingsPaneHeaderProvider>
    );

    // Empty state carries the single Add project action; header actions stay empty.
    expect(actionsHost.textContent).toBe('');
    const addButtons = Array.from(container!.querySelectorAll('button')).filter((el) =>
      el.textContent?.includes('Add project')
    );
    expect(addButtons).toHaveLength(1);

    await act(async () => root?.unmount());
    container?.remove();

    await renderInPlatform(
      <ForceDesktopLayoutProvider>
        <ProjectSettingsView
          sections={[]}
          githubSections={[
            {
              owner: 'lody-dev',
              rows: [
                {
                  key: 'github:lody-dev/lody',
                  owner: 'lody-dev',
                  name: 'lody',
                  repoFullName: 'lody-dev/lody',
                  private: true,
                  worktreeSetup: { scripts: {} },
                  isWorktreeSetupSaving: false,
                  worktreeSetupError: null,
                  worktreeCleanup: { scripts: {} },
                  isWorktreeCleanupSaving: false,
                  worktreeCleanupError: null,
                },
              ],
            },
          ]}
          isLoading={false}
          githubProjectsLoading={false}
        />
      </ForceDesktopLayoutProvider>
    );

    const repoButton = Array.from(container!.querySelectorAll('button')).find((el) =>
      el.textContent?.includes('lody')
    )!;
    await act(async () => repoButton.click());

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    const backBtn = Array.from(container!.querySelectorAll('button')).find(
      (el) => el.textContent === 'Projects'
    );
    expect(backBtn).toBeDefined();
    expect(container!.querySelector('h2')?.textContent).toBe('lody');

    await act(async () => backBtn!.click());
    expect(container!.querySelector('h2')?.textContent).toBe('Projects');
  });

  async function renderModal() {
    const unexpectedCloudCommand = async () => {
      throw new Error('Navigating settings must not run a cloud command');
    };
    const testPlatform: PlatformProvider = {
      ...TEST_CLOUD_PLATFORM,
      cloudApi: {
        useQuery: () => undefined,
        useOptionalAuthenticatedQuery: () => ({ data: undefined, error: null, retry: () => {} }),
        useMutation: () => unexpectedCloudCommand,
        useAction: () => unexpectedCloudCommand,
      },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <PlatformContext.Provider value={testPlatform}>
          <Provider store={store}>
            <AuthenticatedConvexContext.Provider
              value={{
                isAuthenticated: false,
                isLoading: false,
                authSessionId: null,
                confirmedUnauthenticated: false,
                isRecovering: false,
                claimAutomaticCommand: () => false,
                requestAuthRecovery: () => {},
              }}
            >
              <StableSessionContext.Provider
                value={{
                  data: null,
                  isPending: false,
                  error: null,
                  isOffline: false,
                  refetch: async () => ({ data: null, error: null }),
                }}
              >
                <ForceDesktopLayoutProvider>
                  <DesktopSettingsModal />
                </ForceDesktopLayoutProvider>
              </StableSessionContext.Provider>
            </AuthenticatedConvexContext.Provider>
          </Provider>
        </PlatformContext.Provider>
      );
    });
  }

  it('opens on a page whose code is still loading without an empty reveal', async () => {
    store.set(navigateDesktopSettingsAtom, { tab: 'prompt-shortcuts' });
    await renderModal();
    const surface = document.body.querySelector<HTMLElement>('[data-settings-surface]')!;
    expect(surface.querySelector('h2')?.textContent).toBe('Prompts');
    const status = surface.querySelector('[role="status"]');
    expect(status).not.toBeNull();
    expect(status!.closest('[inert]')).toBeNull();

    await act(async () => promptsCode.resolve());
    await act(async () => preloadSettingsPanel('prompt-shortcuts'));
    expect(surface.textContent).toContain('Prompts page');
    expect(surface.querySelector('[role="status"]')).toBeNull();
  });

  it('keeps the current page in place until the selected page has loaded', async () => {
    store.set(navigateDesktopSettingsAtom, { tab: 'about' });
    await renderModal();
    const surface = document.body.querySelector<HTMLElement>('[data-settings-surface]')!;
    const aboutPage = () =>
      surface.querySelector<HTMLElement>('[aria-label="Share app usage data"]');
    const feedbackTab = document.body.querySelector<HTMLElement>(
      '[data-settings-tab-id="feedback"]'
    )!;

    await act(async () => feedbackTab.click());
    expect(feedbackTab.getAttribute('aria-current')).toBe('page');
    expect(surface.querySelector('h2')?.textContent).toBe('About');
    expect(aboutPage()?.closest<HTMLElement>('[style*="display: none"]')).toBeNull();
    expect(aboutPage()?.closest('[inert]')).not.toBeNull();

    await act(async () => feedbackCode.resolve());
    await act(async () => preloadSettingsPanel('feedback'));
    expect(surface.querySelector('h2')?.textContent).toBe('Feedback');
    expect(surface.textContent).toContain('Feedback page');
    expect(aboutPage()).toBeNull();
    expect(surface.querySelector('[inert]')).toBeNull();
  });

  it('keeps callbacks from a deferred machine page bound to its previous visit', async () => {
    const previousMachine = 'machine-before' as MachineId;
    await act(async () => preloadSettingsPanel('machines'));
    store.set(navigateDesktopSettingsAtom, { tab: 'machines', machineId: previousMachine });
    await renderModal();
    const surface = document.body.querySelector<HTMLElement>('[data-settings-surface]')!;
    expect(surface.textContent).toContain('Selected machine: machine-before');

    await act(async () => {
      store.set(navigateDesktopSettingsAtom, { tab: 'memory' });
    });
    expect(surface.textContent).toContain('Selected machine: machine-before');
    expect(surface.querySelector('[inert]')).not.toBeNull();

    // A late automatic resolution from the still-mounted old panel must not
    // attach a machine to the new destination or alter its history.
    await act(async () => machinePanel.resolve?.('machine-late' as MachineId));
    expect(store.get(settingsLocationAtom)).toEqual({ tab: 'memory' });

    await act(async () => memoryCode.resolve());
    await act(async () => preloadSettingsPanel('memory'));
    expect(surface.textContent).toContain('Memory page');
    expect(surface.querySelector('[inert]')).toBeNull();
  });

  it('handles mouse history inside Settings, resets pane scroll, and closes on browser popstate', async () => {
    // The plugin destination is visible only when both developer gates are enabled.
    store.set(developerModeEnabledAtom, true);
    store.set(internalExtensionsBetaEnabledAtom, true);
    store.set(navigateDesktopSettingsAtom, { tab: 'preferences' });
    store.set(navigateDesktopSettingsAtom, { tab: 'plugins', plugin: { pluginId: 'demo-plugin' } });
    await renderModal();

    expect(store.get(settingsDialogOpenAtom)).toBe(true);
    const dialog = document.querySelector<HTMLElement>('[data-desktop-settings]');
    if (!dialog) throw new Error('Expected the desktop Settings dialog');
    Object.defineProperty(dialog, 'checkVisibility', { value: () => true });

    const back = new MouseEvent('mouseup', { button: 3, bubbles: true, cancelable: true });
    await act(async () => void dialog.dispatchEvent(back));
    expect(back.defaultPrevented).toBe(true);
    expect(store.get(settingsActiveTabAtom)).toBe('preferences');
    expect(store.get(settingsDialogOpenAtom)).toBe(true);

    const forward = new MouseEvent('mouseup', { button: 4, bubbles: true, cancelable: true });
    await act(async () => void dialog.dispatchEvent(forward));
    expect(forward.defaultPrevented).toBe(true);
    expect(store.get(settingsPluginTargetAtom)).toEqual({ pluginId: 'demo-plugin' });

    // Header lives inside the scroll viewport so it scrolls with page content,
    // and switching tabs resets scrollTop so the next tab's header stays visible.
    const viewport = document.body.querySelector<HTMLDivElement>('[data-scroll-area-viewport]');
    expect(viewport).not.toBeNull();
    expect(viewport!.querySelector('header')).not.toBeNull();
    viewport!.scrollTop = 320;
    expect(viewport!.scrollTop).toBe(320);

    // Load the real About module statically like the dedicated preferences suite.
    expect(typeof AboutSettingsComponent).toBe('function');
    await act(async () => {
      store.set(navigateDesktopSettingsAtom, { tab: 'about' });
    });
    // `about` was preloaded in beforeAll, so peekSettingsPanel resolves synchronously without suspending.
    expect(peekSettingsPanel('about')).toBeTypeOf('function');
    expect(viewport!.querySelector('[aria-label="Share app usage data"]')).not.toBeNull();
    expect(viewport!.scrollTop).toBe(0);

    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    expect(store.get(settingsDialogOpenAtom)).toBe(false);
    expect(store.get(settingsPluginTargetAtom)).toBeNull();
  });

  it('hides E2EE-only and cloud-only beta toggles on local-only builds', async () => {
    store.set(developerModeEnabledAtom, true);
    const localPlatform: PlatformProvider = {
      ...TEST_CLOUD_PLATFORM,
      kind: 'local',
      capabilities: LOCAL_PLATFORM_CAPABILITIES,
      cloudApi: undefined,
      e2eeWorkspaces: undefined,
      sync: { mode: 'local' },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <PlatformContext.Provider value={localPlatform}>
          <Provider store={store}>
            <BetaFeaturesSection />
          </Provider>
        </PlatformContext.Provider>
      );
    });
    expect(container.textContent).not.toContain('Encrypted workspace creation');
    expect(container.textContent).not.toContain('Lody Cloud Machines');

    const cloudWithE2ee: PlatformProvider = {
      ...TEST_CLOUD_PLATFORM,
      e2eeWorkspaces: {} as PlatformProvider['e2eeWorkspaces'],
    };
    await act(async () => {
      root?.render(
        <PlatformContext.Provider value={cloudWithE2ee}>
          <Provider store={store}>
            <BetaFeaturesSection />
          </Provider>
        </PlatformContext.Provider>
      );
    });
    expect(container.textContent).toContain('Encrypted workspace creation');
    expect(container.textContent).toContain('Lody Cloud Machines');
  });

  it('hides the workspace data tab in encrypted workspaces', async () => {
    const prevElectron = (window as { electron?: unknown }).electron;
    (window as { electron?: unknown }).electron = {
      services: { workspaceBundle: {} },
    };
    try {
      store.set(workspaceContentModeAtom, {
        accountId: 'user-1',
        workspaceId: 'ws-e2ee',
        workspaceSlug: 'ws-e2ee',
        descriptor: {
          workspaceId: 'ws-e2ee',
          contentMode: 'e2ee',
          contentModeVersion: 1,
          genesisHash: 'a'.repeat(64),
          cryptoOrgId: 'org-1',
          activation: 'control-only',
        },
      } as never);
      function Probe() {
        const tabs = useVisibleSettingsTabs();
        return <div data-testid="tabs">{tabs.map((tab) => tab.id).join(',')}</div>;
      }
      await renderInPlatform(<Probe />);
      expect(container!.querySelector('[data-testid="tabs"]')?.textContent).not.toContain('data');
    } finally {
      (window as { electron?: unknown }).electron = prevElectron;
    }
  });
});
