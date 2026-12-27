// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider, createStore, type Store } from 'jotai';

import {
  currentWorkspaceSlugAtom,
  developerModeEnabledAtom,
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
  settingsSearchTargetAtom,
} from '../src/atoms';
import { SettingsModalNav } from '../src/components/settings/desktop-settings-modal';
import { SettingsCategoryList } from '../src/components/settings/settings-category-list';
import {
  useVisibleSettingsTabs,
  type SettingsTabId,
} from '../src/components/settings/settings-tabs';
import type { SettingsSearchEntry } from '../src/components/settings/settings-search-index';
import { initI18n } from '../src/i18n';
import { TestCloudPlatformProvider } from './test-platform';

const navigateMock = vi.fn();

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigateMock,
  useParams: () => ({ workspaceName: 'acme' }),
  useRouter: () => ({ navigate: navigateMock }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

if (!('ResizeObserver' in globalThis)) {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function NavHarness({
  activeTab,
  onSelect,
  onSelectSearchResult,
}: {
  activeTab: SettingsTabId;
  onSelect: (id: SettingsTabId) => void;
  onSelectSearchResult?: (entry: SettingsSearchEntry) => void;
}) {
  const tabs = useVisibleSettingsTabs();
  return (
    <SettingsModalNav
      tabs={tabs}
      activeTab={activeTab}
      onSelect={onSelect}
      onSelectSearchResult={onSelectSearchResult}
      user={undefined}
    />
  );
}

describe('settings search UI', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let store: Store;

  beforeEach(async () => {
    await initI18n('en');
    navigateMock.mockClear();
    store = createStore();
    store.set(currentWorkspaceSlugAtom, 'acme');
    store.set(settingsDialogOpenAtom, true);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    root = undefined;
    container?.remove();
    container = undefined;
    vi.restoreAllMocks();
  });

  async function renderInProviders(node: React.ReactNode) {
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

  it('filters desktop settings nav items, supports keyboard selection, and clears on Escape', async () => {
    const selectedTabs: SettingsTabId[] = [];
    const selectedEntries: SettingsSearchEntry[] = [];
    await renderInProviders(
      <NavHarness
        activeTab="preferences"
        onSelect={(tab) => selectedTabs.push(tab)}
        onSelectSearchResult={(entry) => selectedEntries.push(entry)}
      />
    );

    const input = container!.querySelector<HTMLInputElement>('[data-settings-search-input]')!;
    expect(input).not.toBeNull();
    expect(container!.querySelectorAll('section')).toHaveLength(5);

    await act(async () => {
      setInputValue(input, 'clear local cache');
    });

    const results = container!.querySelectorAll('[data-settings-search-result]');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.getAttribute('data-settings-search-result')).toBe('pref-clear-cache');

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(selectedEntries[0]?.id).toBe('pref-clear-cache');
    expect(selectedEntries[0]?.requiresAdvanced).toBe(true);
    expect(selectedTabs).toHaveLength(0);

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(input.value).toBe('');
    expect(container!.querySelectorAll('section')).toHaveLength(5);
  });

  it('shows empty state and hides developer-only settings until Developer mode is enabled', async () => {
    await renderInProviders(<NavHarness activeTab="preferences" onSelect={() => {}} />);

    const input = container!.querySelector<HTMLInputElement>('[data-settings-search-input]')!;
    await act(async () => {
      setInputValue(input, 'Roost history');
    });
    expect(container!.querySelector('[data-settings-search-empty]')).not.toBeNull();

    await act(async () => {
      store.set(developerModeEnabledAtom, true);
    });
    expect(
      container!.querySelector('[data-settings-search-result="beta-roost-history"]')
    ).not.toBeNull();
  });

  it('searches and navigates from mobile SettingsCategoryList with search target context', async () => {
    await renderInProviders(<SettingsCategoryList workspaceName="acme" />);

    const input = container!.querySelector<HTMLInputElement>('[data-settings-search-input]')!;
    expect(input).not.toBeNull();

    await act(async () => {
      setInputValue(input, 'inline math');
    });

    const option = container!.querySelector<HTMLButtonElement>(
      '[data-settings-search-result="pref-inline-math"]'
    );
    expect(option).not.toBeNull();

    await act(async () => {
      option!.click();
    });

    expect(store.get(settingsSearchTargetAtom)).toEqual(
      expect.objectContaining({
        itemId: 'pref-inline-math',
        anchorId: 'pref-inline-math',
        expandAdvanced: true,
      })
    );
    expect(navigateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '/$workspaceName/settings/preferences',
        params: { workspaceName: 'acme' },
      })
    );
    expect(store.get(settingsActiveTabAtom)).toBe('preferences');
  });
});
