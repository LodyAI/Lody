// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  botModeBetaEnabledAtom,
  botModeFeatureEnabledAtom,
  developerModeEnabledAtom,
  inboxBetaEnabledAtom,
  inboxFeatureEnabledAtom,
  internalExtensionsBetaEnabledAtom,
  internalExtensionsFeatureEnabledAtom,
  lodyAgentBetaEnabledAtom,
  lodyAgentFeatureEnabledAtom,
} from '../src/atoms/settings';
import { MobileAboutSettings } from '../src/components/mobile/mobile-about-settings';

import { LOCAL_PLATFORM_CAPABILITIES } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { useVisibleSettingsTabs } from '../src/components/settings/settings-tabs';
import { TEST_CLOUD_PLATFORM, TestCloudPlatformProvider } from './test-platform';
import { initI18n } from '../src/i18n';
import { setElectronIpcBridgeOverride } from '../src/lib/electron-ipc-client';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class TestPointerEvent extends MouseEvent {
  readonly pointerType: string;

  constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) {
    super(type, init);
    this.pointerType = init.pointerType ?? '';
  }
}

let container: HTMLDivElement;
let root: Root;

const TEST_LOCAL_PLATFORM = {
  ...TEST_CLOUD_PLATFORM,
  kind: 'local' as const,
  capabilities: LOCAL_PLATFORM_CAPABILITIES,
  cloudApi: undefined,
};

function render(store: ReturnType<typeof createStore>): void {
  act(() => {
    root.render(
      <PlatformContext.Provider value={TEST_LOCAL_PLATFORM}>
        <Provider store={store}>
          <MobileAboutSettings />
        </Provider>
      </PlatformContext.Provider>
    );
  });
}

/**
 * The commit-hash row is the reveal target. It is used instead of the version
 * row precisely because it always renders — the version row disappears when no
 * version is known, which would strand the gesture.
 */
function revealRow(): HTMLElement {
  const row = [...container.querySelectorAll('button, [role="button"]')].find((el) =>
    el.textContent?.includes('unknown')
  );
  if (!row) throw new Error('reveal row not found');
  return row as HTMLElement;
}

function switchLabelled(label: string): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${label}"]`);
}

beforeEach(async () => {
  Object.defineProperty(globalThis, 'PointerEvent', {
    configurable: true,
    value: TestPointerEvent,
  });
  localStorage.clear();
  await initI18n();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setElectronIpcBridgeOverride(null);
  vi.unstubAllGlobals();
});

describe('MobileAboutSettings developer mode', () => {
  it('hides the Developer mode switch until the commit row is tapped enough times', () => {
    const store = createStore();
    render(store);

    expect(switchLabelled('Developer mode')).toBeNull();

    // Six taps must not be enough — an off-by-one here would make the easter
    // egg reachable by ordinary fidgeting.
    for (let i = 0; i < 6; i += 1) {
      act(() => revealRow().click());
    }
    expect(switchLabelled('Developer mode')).toBeNull();

    act(() => revealRow().click());
    expect(switchLabelled('Developer mode')).not.toBeNull();
  });

  it('does not show beta switches until Developer mode is actually on', () => {
    const store = createStore();
    render(store);
    for (let i = 0; i < 7; i += 1) act(() => revealRow().click());

    // Revealed, but not enabled: the beta section stays away.
    expect(switchLabelled('Developer mode')).not.toBeNull();
    expect(switchLabelled('Inbox')).toBeNull();
    expect(switchLabelled('Prompt Shortcuts')).toBeNull();

    act(() => switchLabelled('Developer mode')?.click());

    expect(store.get(developerModeEnabledAtom)).toBe(true);
    expect(switchLabelled('Inbox')).not.toBeNull();
    expect(switchLabelled('Prompt Shortcuts')).toBeNull();
  });

  it('enables Inbox only after its beta switch is enabled', () => {
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    render(store);

    expect(store.get(inboxFeatureEnabledAtom)).toBe(false);
    const toggle = switchLabelled('Inbox');
    expect(toggle).not.toBeNull();
    act(() => toggle?.click());
    expect(store.get(inboxBetaEnabledAtom)).toBe(true);
    expect(store.get(inboxFeatureEnabledAtom)).toBe(true);
    expect(toggle?.getAttribute('aria-checked')).toBe('true');

    act(() => toggle?.click());
    expect(store.get(inboxBetaEnabledAtom)).toBe(false);
    expect(store.get(inboxFeatureEnabledAtom)).toBe(false);
  });

  it('keeps Prompt Shortcuts in settings regardless of developer mode or the retired opt-in', () => {
    localStorage.setItem('lody-prompt-shortcuts-beta-enabled', 'false');
    const store = createStore();
    function SettingsEntries() {
      return (
        <>
          {useVisibleSettingsTabs().map((tab) => (
            <span key={tab.id}>{tab.id}</span>
          ))}
        </>
      );
    }
    const renderEntries = () =>
      act(() =>
        root.render(
          <TestCloudPlatformProvider>
            <Provider store={store}>
              <SettingsEntries />
            </Provider>
          </TestCloudPlatformProvider>
        )
      );
    renderEntries();
    expect(container.textContent).toContain('prompt-shortcuts');
    act(() => store.set(developerModeEnabledAtom, true));
    renderEntries();
    expect(container.textContent).toContain('prompt-shortcuts');
    act(() => store.set(developerModeEnabledAtom, false));
    renderEntries();
    expect(container.textContent).toContain('prompt-shortcuts');
  });

  it('re-hides the switch when Developer mode is turned off, so the reveal must be earned again', () => {
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    render(store);
    expect(switchLabelled('Developer mode')).not.toBeNull();

    act(() => switchLabelled('Developer mode')?.click());

    expect(store.get(developerModeEnabledAtom)).toBe(false);
    expect(switchLabelled('Developer mode')).toBeNull();
    expect(switchLabelled('Inbox')).toBeNull();
    expect(switchLabelled('Prompt Shortcuts')).toBeNull();
    expect(store.get(inboxFeatureEnabledAtom)).toBe(false);
  });

  it('keeps beta opt-ins when Developer mode goes off', () => {
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    store.set(inboxBetaEnabledAtom, true);
    render(store);

    act(() => switchLabelled('Developer mode')?.click());

    // Same rule as desktop: each gate is a conjunction, so the features
    // disappear, but the choice survives for when Developer mode comes back.
    expect(store.get(inboxBetaEnabledAtom)).toBe(true);
    expect(store.get(inboxFeatureEnabledAtom)).toBe(false);
    expect(switchLabelled('Prompt Shortcuts')).toBeNull();

    for (let i = 0; i < 7; i += 1) act(() => revealRow().click());
    act(() => switchLabelled('Developer mode')?.click());

    expect(store.get(inboxFeatureEnabledAtom)).toBe(true);
    expect(switchLabelled('Inbox')?.getAttribute('aria-checked')).toBe('true');
  });

  it('ignores Electron runtime version from updater and surfaces Runtime diagnostics under Developer mode', async () => {
    vi.stubGlobal('__APP_VERSION__', '0.113.1');
    vi.stubGlobal('__LODY_ELECTRON__', true);
    vi.stubGlobal('__LODY_PLATFORM__', {
      os: 'darwin',
      homeDir: '/Users/dev',
      electronVersion: '44.12.1',
      chromiumVersion: '134.0.6998.205',
    });
    setElectronIpcBridgeOverride({
      async invoke(channel) {
        if (channel === 'updater.getState') {
          return {
            phase: 'disabled',
            currentVersion: '44.12.1',
            disabledReason: 'updater_disabled_in_dev',
          };
        }
        return { ok: true };
      },
    });

    const store = createStore();
    render(store);
    await act(async () => {});

    expect(container.textContent).toContain('0.113.1');
    expect(container.textContent).not.toContain('44.12.1');
    expect(container.textContent).not.toContain('Runtime');

    for (let i = 0; i < 7; i += 1) act(() => revealRow().click());
    act(() => switchLabelled('Developer mode')?.click());

    expect(container.textContent).toContain('Runtime');
    expect(container.textContent).toContain('Electron 44.12.1 · Chromium 134.0.6998.205');
  });
});

it('requires both developer and internal-extension opt-ins for settings discovery', () => {
  const store = createStore();
  function Entries() {
    return (
      <>
        {useVisibleSettingsTabs().map((tab) => (
          <span key={tab.id}>{tab.id}</span>
        ))}
      </>
    );
  }
  act(() =>
    root.render(
      <TestCloudPlatformProvider>
        <Provider store={store}>
          <Entries />
        </Provider>
      </TestCloudPlatformProvider>
    )
  );
  expect(store.get(internalExtensionsBetaEnabledAtom)).toBe(false);
  expect(container.textContent).not.toContain('plugins');
  act(() => store.set(developerModeEnabledAtom, true));
  expect(container.textContent).not.toContain('plugins');
  act(() => store.set(internalExtensionsBetaEnabledAtom, true));
  expect(container.textContent).toContain('plugins');
  expect(store.get(internalExtensionsFeatureEnabledAtom)).toBe(true);
  act(() => store.set(developerModeEnabledAtom, false));
  expect(container.textContent).not.toContain('plugins');
  expect(store.get(internalExtensionsBetaEnabledAtom)).toBe(true);
});

it('gates Bot beta independently behind Developer mode and defaults it to off', () => {
  const store = createStore();
  render(store);

  expect(store.get(botModeBetaEnabledAtom)).toBe(false);
  expect(store.get(botModeFeatureEnabledAtom)).toBe(false);
  expect(switchLabelled('Bot')).toBeNull();

  // Enabling Developer mode and Lody Agent alone does not enable Bot mode.
  act(() => {
    store.set(developerModeEnabledAtom, true);
    store.set(lodyAgentBetaEnabledAtom, true);
  });
  expect(store.get(lodyAgentFeatureEnabledAtom)).toBe(true);
  expect(store.get(botModeFeatureEnabledAtom)).toBe(false);

  // Bot switch works independently even when Lody Agent is off.
  act(() => store.set(lodyAgentBetaEnabledAtom, false));
  const botSwitch = switchLabelled('Bot');
  expect(botSwitch).not.toBeNull();
  expect(botSwitch?.disabled).toBe(false);
  expect(botSwitch?.getAttribute('aria-checked')).toBe('false');

  act(() => botSwitch?.click());
  expect(store.get(botModeBetaEnabledAtom)).toBe(true);
  expect(store.get(botModeFeatureEnabledAtom)).toBe(true);
  expect(botSwitch?.getAttribute('aria-checked')).toBe('true');

  // Turning off Developer mode disables Bot immediately while preserving opt-in.
  act(() => store.set(developerModeEnabledAtom, false));
  expect(store.get(botModeBetaEnabledAtom)).toBe(true);
  expect(store.get(botModeFeatureEnabledAtom)).toBe(false);

  function Entries() {
    return (
      <>
        {useVisibleSettingsTabs().map((tab) => (
          <span key={tab.id}>{tab.id}</span>
        ))}
      </>
    );
  }
  act(() =>
    root.render(
      <TestCloudPlatformProvider>
        <Provider store={store}>
          <Entries />
        </Provider>
      </TestCloudPlatformProvider>
    )
  );
  expect(container.textContent).not.toContain('bot');

  act(() => store.set(developerModeEnabledAtom, true));
  expect(container.textContent).toContain('bot');
});

it('does not let extension deep links or retained workflow catalogs bypass the disabled master switch', async () => {
  const { PluginRoute } = await import('../src/plugins/plugin-route');
  const { PluginsSettings } = await import('../src/components/settings/plugin-inspector');
  const { workflowCatalogAtom } = await import('../src/atoms/agents');
  const store = createStore();
  store.set(internalExtensionsBetaEnabledAtom, true);
  const catalog = { workspaceId: 'w', providers: [], servers: [] };
  store.set(workflowCatalogAtom, catalog);
  act(() =>
    root.render(
      <Provider store={store}>
        <PluginsSettings pluginId="worktrees" />
        <PluginRoute
          workspaceName="w"
          pluginId="worktrees"
          id="worktrees"
          kind="project"
          machineId="m"
          projectId="p"
          params={{}}
        />
      </Provider>
    )
  );
  expect(container.textContent).toBe('');
  expect(store.get(workflowCatalogAtom)).toBeNull();
  act(() => root.render(null));
  store.set(developerModeEnabledAtom, true);
  expect(store.get(workflowCatalogAtom)).toBe(catalog);
  store.set(developerModeEnabledAtom, false);
  expect(store.get(workflowCatalogAtom)).toBeNull();
});

it('opts into Internal extensions through the Beta switch without enabling other beta features', () => {
  const store = createStore();
  store.set(developerModeEnabledAtom, true);
  render(store);
  const toggle = switchLabelled('Internal extensions');
  expect(toggle).not.toBeNull();
  expect(store.get(internalExtensionsFeatureEnabledAtom)).toBe(false);
  act(() => toggle?.click());
  expect(store.get(internalExtensionsFeatureEnabledAtom)).toBe(true);
  expect(store.get(inboxBetaEnabledAtom)).toBe(false);
  expect(store.get(lodyAgentBetaEnabledAtom)).toBe(false);
  act(() => toggle?.click());
  expect(store.get(internalExtensionsFeatureEnabledAtom)).toBe(false);
});

it('toggles Lody Agent from Mobile Beta features and keeps the opt-in across Developer mode toggles', () => {
  const store = createStore();
  render(store);

  for (let i = 0; i < 7; i += 1) act(() => revealRow().click());
  expect(switchLabelled('Lody Agent')).toBeNull();

  act(() => switchLabelled('Developer mode')?.click());
  const toggle = switchLabelled('Lody Agent');
  expect(toggle).not.toBeNull();
  expect(store.get(lodyAgentBetaEnabledAtom)).toBe(false);
  expect(store.get(lodyAgentFeatureEnabledAtom)).toBe(false);

  act(() => toggle?.click());
  expect(store.get(lodyAgentBetaEnabledAtom)).toBe(true);
  expect(store.get(lodyAgentFeatureEnabledAtom)).toBe(true);
  expect(toggle?.getAttribute('aria-checked')).toBe('true');

  // Turning Developer mode off disables the feature while preserving the opt-in.
  act(() => switchLabelled('Developer mode')?.click());
  expect(store.get(lodyAgentBetaEnabledAtom)).toBe(true);
  expect(store.get(lodyAgentFeatureEnabledAtom)).toBe(false);
  expect(switchLabelled('Lody Agent')).toBeNull();

  // Re-enabling Developer mode restores Lody Agent availability and switch state.
  for (let i = 0; i < 7; i += 1) act(() => revealRow().click());
  act(() => switchLabelled('Developer mode')?.click());
  expect(store.get(lodyAgentFeatureEnabledAtom)).toBe(true);
  expect(switchLabelled('Lody Agent')?.getAttribute('aria-checked')).toBe('true');

  act(() => switchLabelled('Lody Agent')?.click());
  expect(store.get(lodyAgentBetaEnabledAtom)).toBe(false);
  expect(store.get(lodyAgentFeatureEnabledAtom)).toBe(false);
});

it('requires both Developer mode and Lody Agent Beta opt-in to expose the Lody Agent settings tab', () => {
  const store = createStore();
  function Entries() {
    return (
      <>
        {useVisibleSettingsTabs().map((tab) => (
          <span key={tab.id}>{tab.id}</span>
        ))}
      </>
    );
  }
  act(() =>
    root.render(
      <TestCloudPlatformProvider>
        <Provider store={store}>
          <Entries />
        </Provider>
      </TestCloudPlatformProvider>
    )
  );
  expect(container.textContent).not.toContain('lody-agent');
  act(() => store.set(developerModeEnabledAtom, true));
  expect(container.textContent).not.toContain('lody-agent');
  act(() => store.set(lodyAgentBetaEnabledAtom, true));
  expect(container.textContent).toContain('lody-agent');
  act(() => store.set(developerModeEnabledAtom, false));
  expect(container.textContent).not.toContain('lody-agent');
  expect(store.get(lodyAgentBetaEnabledAtom)).toBe(true);
});
