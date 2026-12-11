// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider, createStore, type Store } from 'jotai';

import {
  currentWorkspaceSlugAtom as workspaceSlugForTest,
  settingsActiveTabAtom,
} from '../src/atoms';
import {
  SettingsModalNav,
  SettingsPaneTitle,
} from '../src/components/settings/desktop-settings-modal';
import { SettingsSubpageRow } from '../src/components/settings/settings-subpage-row';
import { ProjectSettingsView } from '../src/components/settings/project-settings';
import { ForceDesktopLayoutProvider } from '../src/hooks/use-mobile';
import { settingsDialogOpenAtom } from '../src/atoms';
import {
  useVisibleSettingsTabs,
  type SettingsTabId,
} from '../src/components/settings/settings-tabs';
import { initI18n } from '../src/i18n';
import { TestCloudPlatformProvider } from './test-platform';

vi.mock('@tanstack/react-router', () => ({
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
      {
        heading: 'Agent',
        items: ['agents', 'lody-agent', 'mcp', 'agent-roles', 'prompt-shortcuts', 'memory'],
      },
      { heading: 'Usage & billing', items: ['ai-usage', 'billing'] },
      { heading: null, items: ['about'] },
    ]);
    const label = (id: string) =>
      container!.querySelector<HTMLElement>(`[data-settings-tab-id="${id}"]`)?.textContent;
    expect(label('github')).toBe('Git integrations');
    expect(label('agents')).toBe('AI Providers');
    expect(label('lody-agent')?.trim()).toBe('Lody Agent');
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
});
