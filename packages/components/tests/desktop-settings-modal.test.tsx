// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Provider, createStore, type Store } from 'jotai';

import { settingsActiveTabAtom } from '../src/atoms';
import { SettingsModalNav } from '../src/components/settings/desktop-settings-modal';
import {
  useVisibleSettingsTabs,
  type SettingsTabId,
} from '../src/components/settings/settings-tabs';
import { initI18n } from '../src/i18n';
import { TestCloudPlatformProvider } from './test-platform';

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
      { heading: 'Workspace', items: ['workspace', 'people', 'machines', 'projects'] },
      { heading: 'Agent', items: ['agents', 'mcp', 'agent-roles', 'prompt-shortcuts', 'memory'] },
      { heading: 'Usage & billing', items: ['ai-usage', 'billing'] },
      { heading: null, items: ['about'] },
    ]);
    const label = (id: string) =>
      container!.querySelector<HTMLElement>(`[data-settings-tab-id="${id}"]`)?.textContent;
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
});
