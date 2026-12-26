// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider, createStore, type Store } from 'jotai';

import {
  currentWorkspaceSlugAtom as workspaceSlugForTest,
  navigateDesktopSettingsAtom,
  settingsActiveTabAtom,
  settingsPluginTargetAtom,
} from '../src/atoms';
import { developerModeEnabledAtom } from '../src/atoms/settings';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { BetaFeaturesSection } from '../src/components/settings/beta-features-setting';
import {
  DesktopSettingsModal,
  SettingsModalNav,
  SettingsPaneTitle,
} from '../src/components/settings/desktop-settings-modal';
import { SettingsSubpageRow } from '../src/components/settings/settings-subpage-row';
import { ProjectSettingsView } from '../src/components/settings/project-settings';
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

  beforeEach(async () => {
    await initI18n('en');
    store = createStore();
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

  it('offers the GitHub connection row on Projects only until GitHub repositories are listed', async () => {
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
    expect(container!.querySelector('[data-settings-subpage="github"]')).not.toBeNull();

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

  it('handles mouse history inside Settings and closes on browser popstate', async () => {
    store.set(navigateDesktopSettingsAtom, { tab: 'preferences' });
    store.set(navigateDesktopSettingsAtom, { tab: 'plugins', plugin: { pluginId: 'demo-plugin' } });
    const testPlatform = {
      ...TEST_CLOUD_PLATFORM,
      cloudApi: {
        ...TEST_CLOUD_PLATFORM.cloudApi!,
        useQuery: () => undefined as never,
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
