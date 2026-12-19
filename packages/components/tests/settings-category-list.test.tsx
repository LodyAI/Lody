// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore, type Store } from 'jotai';

import { BetaFeaturesSection } from '../src/components/settings/beta-features-setting';
import { LodyAgentSpotlightHost } from '../src/components/feature-spotlight/lody-agent-spotlight-host';
import { ExperimentalFeaturesSection } from '../src/components/settings/experimental-features-setting';
import {
  agentConfigMetaCacheAtom,
  currentWorkspaceSlugAtom,
  developerModeEnabledAtom,
  e2eeWorkspaceCreationEnabledAtom,
  e2eeWorkspaceCreationFeatureEnabledAtom,
  experimentalFeaturesEnabledAtom,
  LODY_AGENT_SPOTLIGHT_SEEN_STORAGE_KEY,
  lodyAgentBetaEnabledAtom,
  lodyAgentFeatureEnabledAtom,
  lodyAgentSpotlightEnabledAtom,
  lodyAgentSpotlightSeenAtom,
  roostHistoryExperimentEnabledAtom,
  roostHistoryFeatureEnabledAtom,
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
} from '../src/atoms';

import { SettingsCategoryList } from '../src/components/settings/settings-category-list';
import { MobileSettingsFoldContext } from '../src/components/mobile/mobile-settings-fold-context';
import { MobileStatsSettings } from '../src/components/mobile/mobile-stats-settings';

import { MobileSettingsLayout } from '../src/components/mobile/mobile-settings-layout';
import { initI18n } from '../src/i18n';
import { TestCloudPlatformProvider } from './test-platform';

const usageCache = vi.hoisted(() => ({
  value: null as null | {
    workspaceId: string;
    usageTimelineByRange: {
      week?: {
        totals: { tokens: number; costUSD: number; unpricedModels?: string[] };
        buckets?: Array<{
          bucketStartMs: number;
          tokens: number;
          byModel: Array<{ modelId: string; tokens: number; costUSD: number }>;
        }>;
      };
    };
  },
}));
vi.mock('../src/components/settings/settings-data-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/settings/settings-data-cache')>()),
  useOptionalSettingsDataCache: () => usageCache.value,
  useSettingsDataCache: () => ({
    workspaceId: null,
    usageTimelineByRange: {},
    usageCalendar: null,
  }),
  useSettingsUsageDay: () => ({ day: undefined, loading: false }),
  useSettingsUsageTimeline: (range: 'day' | 'week' | 'month' | 'total' | null) =>
    range ? usageCache.value?.usageTimelineByRange[range] : undefined,
  useSettingsUsageCalendar: () => undefined,
}));

const route = vi.hoisted(() => ({ pathname: '/acme/settings/ai-usage' }));
const navigateMock = vi.fn();

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigateMock,
  useRouter: () => ({ navigate: navigateMock }),
  useParams: () => ({ workspaceName: 'acme' }),
  useLocation: () => ({ pathname: route.pathname }),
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

describe('SettingsCategoryList', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let store: Store | undefined;

  beforeEach(async () => {
    await initI18n('en');
    navigateMock.mockClear();
    usageCache.value = null;
    route.pathname = '/acme/settings/ai-usage';
    Object.defineProperty(HTMLElement.prototype, 'checkVisibility', {
      configurable: true,
      value: () => true,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    Reflect.deleteProperty(window, '__LODY_NATIVE__');
    Reflect.deleteProperty(window, 'Capacitor');
    window.localStorage.clear();
    store = createStore();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
    store = undefined;
    vi.restoreAllMocks();
    delete window.__LODY_HORIZONTAL_DIVISION__;
  });

  async function renderList(
    fold: { messageHeight: number; lowerTop: number; gapHeight: number } | null = null
  ) {
    if (!store) throw new Error('Missing test store');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        createElement(
          TestCloudPlatformProvider,
          null,
          createElement(
            Provider,
            { store },
            createElement(
              MobileSettingsFoldContext.Provider,
              { value: fold },
              createElement(SettingsCategoryList, { workspaceName: 'acme' })
            )
          )
        )
      );
    });
  }

  it('retains the selected usage range when the actual settings layout folds and unfolds', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      bottom: 900,
      left: 0,
      right: 669,
      width: 669,
      height: 800,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <MobileSettingsLayout
              title="Usage"
              isNativeApp
              isMachineDetail={false}
              isAgentConfigTab={false}
              onBack={() => {}}
            >
              <MobileStatsSettings />
            </MobileSettingsLayout>
          </Provider>
        </TestCloudPlatformProvider>
      )
    );
    const settingsViewport = container.querySelector<HTMLElement>('[data-scroll-area-viewport]');
    expect(settingsViewport).not.toBeNull();
    const day = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find(
      (tab) => tab.textContent === 'Day'
    )!;
    await act(async () => day.click());
    await act(async () => {
      window.__LODY_HORIZONTAL_DIVISION__ = { top: 455, height: 40, viewportHeight: 951 };
      window.dispatchEvent(new Event('lody:division-change'));
    });
    expect(container.querySelector<HTMLElement>('[data-usage-summary]')?.style.flexBasis).toBe(
      '355px'
    );
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Day');
    expect(container.querySelector('[data-scroll-area-viewport]')).toBe(settingsViewport);
    await act(async () => {
      delete window.__LODY_HORIZONTAL_DIVISION__;
      window.dispatchEvent(new Event('lody:division-change'));
    });
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Day');
    expect(container.querySelector('[data-scroll-area-viewport]')).toBe(settingsViewport);
  });

  it('requires developer mode only for new encrypted workspace creation and retains the preference', async () => {
    store?.set(developerModeEnabledAtom, true);
    store?.set(e2eeWorkspaceCreationEnabledAtom, false);
    container = document.createElement('div');
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <BetaFeaturesSection />
          </Provider>
        </TestCloudPlatformProvider>
      )
    );
    const control = container.querySelector<HTMLElement>(
      '[role="switch"][aria-label="Encrypted workspace creation"]'
    );
    expect(control).not.toBeNull();
    await act(async () => control?.click());
    expect(store?.get(e2eeWorkspaceCreationFeatureEnabledAtom)).toBe(true);
    await act(async () => store?.set(developerModeEnabledAtom, false));
    expect(store?.get(e2eeWorkspaceCreationFeatureEnabledAtom)).toBe(false);
    expect(store?.get(e2eeWorkspaceCreationEnabledAtom)).toBe(true);
    expect(container.querySelector('[role="switch"]')).toBeNull();
  });

  it('omits Today from Experimental features even when the master switch is on', async () => {
    store?.set(experimentalFeaturesEnabledAtom, true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Provider store={store}>
          <ExperimentalFeaturesSection />
        </Provider>
      );
    });
    expect(
      container.querySelector('[role="switch"][aria-label="Enable experimental features"]')
    ).not.toBeNull();
    expect(container.querySelector('[role="switch"][aria-label="Today"]')).toBeNull();
    expect(container.textContent).not.toContain('Today');
  });

  it('keeps Roost in developer features without an experimental master gate', async () => {
    store?.set(experimentalFeaturesEnabledAtom, false);
    store?.set(developerModeEnabledAtom, true);
    store?.set(roostHistoryExperimentEnabledAtom, false);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <ExperimentalFeaturesSection />
            <BetaFeaturesSection />
          </Provider>
        </TestCloudPlatformProvider>
      );
    });
    expect(container.textContent).not.toContain('Review agent');
    const roostSwitch = container.querySelector<HTMLElement>(
      '[role="switch"][aria-label="Roost history"]'
    );
    expect(roostSwitch).not.toBeNull();
    await act(async () => roostSwitch?.click());
    expect(store?.get(roostHistoryFeatureEnabledAtom)).toBe(true);

    await act(async () =>
      container
        ?.querySelector<HTMLElement>('[role="switch"][aria-label="Enable experimental features"]')
        ?.click()
    );
    expect(store?.get(roostHistoryFeatureEnabledAtom)).toBe(true);
    const experimentalSection = [...container.querySelectorAll('section')].find((section) =>
      section.textContent?.includes('Experimental features')
    );
    expect(experimentalSection?.textContent).not.toContain('Roost history');

    await act(async () => store?.set(developerModeEnabledAtom, false));
    expect(store?.get(roostHistoryFeatureEnabledAtom)).toBe(false);
    expect(container.querySelector('[role="switch"][aria-label="Roost history"]')).toBeNull();

    await act(async () => store?.set(developerModeEnabledAtom, true));
    expect(store?.get(roostHistoryFeatureEnabledAtom)).toBe(true);
    const restoredSwitch = container.querySelector<HTMLElement>(
      '[role="switch"][aria-label="Roost history"]'
    );
    expect(restoredSwitch?.getAttribute('aria-checked')).toBe('true');
    await act(async () => restoredSwitch?.click());
    expect(store?.get(roostHistoryFeatureEnabledAtom)).toBe(false);
  });

  it('shows weekly workspace totals and aggregates hourly buckets by UTC day', async () => {
    usageCache.value = {
      workspaceId: 'workspace',
      usageTimelineByRange: {
        week: {
          totals: { tokens: 125000, costUSD: 1.25 },
          buckets: [
            {
              bucketStartMs: 0,
              tokens: 10000,
              byModel: [{ modelId: 'model-a', tokens: 10000, costUSD: 0 }],
            },
            {
              bucketStartMs: 3600000,
              tokens: 15000,
              byModel: [{ modelId: 'model-a', tokens: 15000, costUSD: 0 }],
            },
            {
              bucketStartMs: 86400000,
              tokens: 100000,
              byModel: [{ modelId: 'model-b', tokens: 100000, costUSD: 0 }],
            },
          ],
        },
      },
    };
    await renderList({ messageHeight: 300, lowerTop: 450, gapHeight: 40 });
    const usage = container!.querySelector<HTMLElement>('[data-settings-fold-usage]')!;
    expect(usage.textContent).toContain('125K');
    expect(usage.textContent).toContain('$1.25');
    expect(usage.textContent).toContain('Workspace');
    expect(usage.textContent).toContain('Last 7 days');
    expect(usage.textContent).toContain('model-b');
    expect(usage.textContent).toContain('80%');
    const bars = usage.querySelectorAll<HTMLElement>('[data-settings-usage-chart] span');
    expect([...bars].map((bar) => bar.style.height)).toEqual(['25%', '100%']);
    expect(usage.textContent).not.toContain('UTC');
    await act(async () => usage.click());
    expect(navigateMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/$workspaceName/settings/ai-usage' })
    );
  });

  it('shows incomplete or unavailable cost labels on the folded weekly usage card instead of $0', async () => {
    const fold = { messageHeight: 300, lowerTop: 450, gapHeight: 40 };

    // Pure unpriced usage must show Cost unavailable · —, never $0.
    usageCache.value = {
      workspaceId: 'workspace',
      usageTimelineByRange: {
        week: {
          totals: { tokens: 50000, costUSD: 0, unpricedModels: ['gemini-4-neon'] },
          buckets: [],
        },
      },
    };
    await renderList(fold);
    let usage = container!.querySelector<HTMLElement>('[data-settings-fold-usage]')!;
    expect(usage.textContent).toContain('Cost unavailable · —');
    expect(usage.textContent).not.toContain('$0');
    await act(async () => root?.unmount());
    container?.remove();

    // Mixed priced + unpriced usage must label the partial cost.
    usageCache.value = {
      workspaceId: 'workspace',
      usageTimelineByRange: {
        week: {
          totals: { tokens: 50000, costUSD: 2.5, unpricedModels: ['gemini-4-neon'] },
          buckets: [],
        },
      },
    };
    await renderList(fold);
    usage = container!.querySelector<HTMLElement>('[data-settings-fold-usage]')!;
    expect(usage.textContent).toContain('Partial cost (USD) · $2.50');
    await act(async () => root?.unmount());
    container?.remove();

    // Complete free usage keeps Estimated cost (USD) · $0.00.
    usageCache.value = {
      workspaceId: 'workspace',
      usageTimelineByRange: {
        week: {
          totals: { tokens: 50000, costUSD: 0, unpricedModels: [] },
          buckets: [],
        },
      },
    };
    await renderList(fold);
    usage = container!.querySelector<HTMLElement>('[data-settings-fold-usage]')!;
    expect(usage.textContent).toContain('Estimated cost (USD) · $0.00');
  });

  it('shows actual zero usage when a zero-valued snapshot arrives', async () => {
    usageCache.value = {
      workspaceId: 'workspace',
      usageTimelineByRange: { week: { totals: { tokens: 0, costUSD: 0 } } },
    };
    await renderList({ messageHeight: 300, lowerTop: 450, gapHeight: 40 });
    const usage = container!.querySelector<HTMLElement>('[data-settings-fold-usage]')!;
    expect(usage.textContent).toContain('0');
    expect(usage.textContent).not.toContain('Loading');
    expect(usage.textContent).not.toContain('—');
  });

  it('does not present unavailable usage as zero', async () => {
    usageCache.value = { workspaceId: 'workspace', usageTimelineByRange: {} };
    await renderList({ messageHeight: 300, lowerTop: 450, gapHeight: 40 });
    const usage = container!.querySelector<HTMLElement>('[data-settings-fold-usage]')!;
    expect(usage.textContent).toContain('—');
    expect(usage.textContent).toContain('Loading');
  });

  it('exposes billing in a mobile web browser and navigates to it', async () => {
    await renderList();

    await act(async () => {
      getButton('Billing').click();
    });

    expect(navigateMock).toHaveBeenCalledWith({
      to: '/$workspaceName/settings/billing',
      params: { workspaceName: 'acme' },
      search: expect.any(Function),
    });
  });

  it('groups the mobile list like the desktop nav, without sub-pages', async () => {
    await renderList();

    const groups = [...container!.querySelectorAll('section')].map((section) => ({
      heading: section.querySelector('h2')?.textContent ?? null,
      items: [...section.querySelectorAll<HTMLElement>('[data-settings-tab-id]')].map(
        (item) => item.dataset.settingsTabId
      ),
    }));
    expect(groups).toEqual([
      { heading: null, items: ['preferences'] },
      { heading: 'Workspace', items: ['workspace', 'people', 'machines', 'projects', 'github'] },
      { heading: 'Agent', items: ['agents', 'mcp', 'agent-roles', 'prompt-shortcuts', 'memory'] },
      { heading: 'Usage & billing', items: ['ai-usage', 'billing'] },
      { heading: null, items: ['about'] },
    ]);
  });

  it('keeps the usage group when the native app hides billing', async () => {
    Object.defineProperty(window, 'Capacitor', {
      configurable: true,
      value: { getPlatform: () => 'ios' },
    });
    await renderList();

    const usage = container!.querySelector<HTMLElement>('[data-settings-tab-id="ai-usage"]');
    expect(usage?.closest('section')?.querySelector('h2')?.textContent).toBe('Usage & billing');
  });

  it('lists Machines in a workspace without other members', async () => {
    await renderList();

    await act(async () => {
      getButton('Machines').click();
    });

    expect(navigateMock).toHaveBeenCalledWith({
      to: '/$workspaceName/settings/machines',
      params: { workspaceName: 'acme' },
      search: expect.any(Function),
    });
  });

  it.each(['ios', 'android'])('does not expose billing in the native %s app', async (platform) => {
    Object.defineProperty(window, 'Capacitor', {
      configurable: true,
      value: {
        getPlatform: () => platform,
      },
    });

    await renderList();

    expect(container?.textContent).not.toContain('Billing');
  });

  it('auto-opens the Lody Agent spotlight once when toggling the beta switch and opens Settings -> Lody Agent on configure', async () => {
    if (!store) throw new Error('Missing test store');
    store.set(currentWorkspaceSlugAtom, 'acme');
    store.set(developerModeEnabledAtom, true);
    store.set(lodyAgentBetaEnabledAtom, false);
    store.set(lodyAgentSpotlightSeenAtom, false);
    store.set(settingsDialogOpenAtom, false);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <BetaFeaturesSection />
            <LodyAgentSpotlightHost />
          </Provider>
        </TestCloudPlatformProvider>
      );
    });

    expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();

    const lodyAgentSwitch = container.querySelector<HTMLElement>(
      '[role="switch"][aria-label="Lody Agent"]'
    );
    expect(lodyAgentSwitch).not.toBeNull();

    await act(async () => {
      lodyAgentSwitch?.click();
    });
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    const dialog = document.body.querySelector('[data-lody-dialog-content]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Meet Lody Agent');

    const configureButton = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Set up Lody Agent'
    );
    expect(configureButton).toBeDefined();

    await act(async () => {
      configureButton?.click();
    });

    expect(store.get(lodyAgentSpotlightSeenAtom)).toBe(true);
    expect(window.localStorage.getItem(LODY_AGENT_SPOTLIGHT_SEEN_STORAGE_KEY)).toBe('true');
    expect(store.get(settingsDialogOpenAtom)).toBe(true);
    expect(store.get(settingsActiveTabAtom)).toBe('lody-agent');
    expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();

    await act(async () => {
      lodyAgentSwitch?.click();
    });
    await act(async () => {
      lodyAgentSwitch?.click();
    });

    expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();
  });

  it('suppresses the Lody Agent spotlight when a Lody Agent configuration already exists', async () => {
    if (!store) throw new Error('Missing test store');
    store.set(currentWorkspaceSlugAtom, 'acme');
    store.set(developerModeEnabledAtom, true);
    store.set(lodyAgentBetaEnabledAtom, true);
    store.set(lodyAgentSpotlightSeenAtom, false);
    store.set(agentConfigMetaCacheAtom, {
      'agent-config:sorbet-local': {
        id: 'sorbet-local' as never,
        machineId: 'machine-a' as never,
        name: 'Lody Agent',
        cliType: 'builtin',
        agentType: 'sorbet',
        env: {},
      },
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <LodyAgentSpotlightHost />
          </Provider>
        </TestCloudPlatformProvider>
      );
      await vi.dynamicImportSettled();
    });

    expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();
  });

  it('auto-opens the Lody Agent spotlight when the beta flag is already enabled and dismisses permanently on Later', async () => {
    if (!store) throw new Error('Missing test store');
    store.set(currentWorkspaceSlugAtom, 'acme');
    store.set(developerModeEnabledAtom, true);
    store.set(lodyAgentBetaEnabledAtom, true);
    store.set(agentConfigMetaCacheAtom, {});
    store.set(lodyAgentSpotlightSeenAtom, false);
    store.set(settingsDialogOpenAtom, false);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <LodyAgentSpotlightHost />
          </Provider>
        </TestCloudPlatformProvider>
      );
      await vi.dynamicImportSettled();
    });

    const dialog = document.body.querySelector('[data-lody-dialog-content]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Meet Lody Agent');

    const laterButton = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent?.trim() === 'Later'
    );
    expect(laterButton).toBeDefined();

    await act(async () => {
      laterButton?.click();
    });

    expect(store.get(lodyAgentSpotlightSeenAtom)).toBe(true);
    expect(store.get(settingsDialogOpenAtom)).toBe(false);
    expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();
  });

  it('does not auto-open the Lody Agent spotlight without explicit Beta opt-in and Developer mode', async () => {
    if (!store) throw new Error('Missing test store');
    store.set(currentWorkspaceSlugAtom, 'acme');
    store.set(agentConfigMetaCacheAtom, {});
    store.set(lodyAgentSpotlightSeenAtom, false);
    store.set(developerModeEnabledAtom, true);
    store.set(lodyAgentBetaEnabledAtom, false);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <LodyAgentSpotlightHost />
          </Provider>
        </TestCloudPlatformProvider>
      );
      await vi.dynamicImportSettled();
    });

    expect(store.get(lodyAgentSpotlightEnabledAtom)).toBe(false);
    expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();

    // Beta opt-in alone without Developer mode also stays gated.
    await act(async () => {
      store?.set(developerModeEnabledAtom, false);
      store?.set(lodyAgentBetaEnabledAtom, true);
      await vi.dynamicImportSettled();
    });

    expect(store.get(lodyAgentSpotlightEnabledAtom)).toBe(false);
    expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();

    // Even if Lody Agent were broadly enabled by default without explicit Beta opt-in,
    // Spotlight must never fire as an unsolicited modal on workspace load.
    const originalRead = lodyAgentFeatureEnabledAtom.read;
    try {
      const freshStore = createStore();
      freshStore.set(currentWorkspaceSlugAtom, 'acme');
      freshStore.set(agentConfigMetaCacheAtom, {});
      freshStore.set(lodyAgentSpotlightSeenAtom, false);
      freshStore.set(developerModeEnabledAtom, false);
      freshStore.set(lodyAgentBetaEnabledAtom, false);
      lodyAgentFeatureEnabledAtom.read = () => true;

      expect(freshStore.get(lodyAgentFeatureEnabledAtom)).toBe(true);
      expect(freshStore.get(lodyAgentSpotlightEnabledAtom)).toBe(false);

      await act(async () => {
        root?.render(
          <TestCloudPlatformProvider>
            <Provider store={freshStore}>
              <LodyAgentSpotlightHost />
            </Provider>
          </TestCloudPlatformProvider>
        );
        await vi.dynamicImportSettled();
      });

      expect(document.body.querySelector('[data-lody-dialog-content]')).toBeNull();
    } finally {
      lodyAgentFeatureEnabledAtom.read = originalRead;
    }
  });

  function getButton(name: string): HTMLButtonElement {
    const button = Array.from(container?.querySelectorAll('button') ?? []).find((node) =>
      node.textContent?.includes(name)
    );
    if (!(button instanceof HTMLButtonElement)) {
      throw new Error(`Could not find button: ${name}`);
    }
    return button;
  }
});
