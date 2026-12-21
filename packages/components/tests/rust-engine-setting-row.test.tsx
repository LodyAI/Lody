// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore, type Store } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BetaFeaturesSection } from '../src/components/settings/beta-features-setting';
import { developerModeEnabledAtom } from '../src/atoms';
import { initI18n } from '../src/i18n';
import { TestCloudPlatformProvider } from './test-platform';

interface CutoverView {
  enabled: boolean;
  source: 'environment' | 'setting' | 'default';
  modules: Record<string, boolean>;
  channel: string;
  setting: boolean | null;
  settingAvailable: boolean;
  nextSource: 'environment' | 'setting' | 'default';
  nextEnabled: boolean;
  nextModules: Record<string, boolean>;
  restartRequired: boolean;
}

const ipc = vi.hoisted(() => ({
  view: undefined as CutoverView | undefined,
  setEnabled: vi.fn(),
  relaunch: vi.fn(),
}));
vi.mock('@lody/shared/electron-ipc', async (importOriginal) => importOriginal());
vi.mock('@/lib/electron-ipc-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/electron-ipc-client')>()),
  getIpcServices: () =>
    ipc.view
      ? {
          app: {
            getAppServerCutoverSwitch: async () => ipc.view,
            setAppServerCutoverEnabled: ipc.setEnabled,
            relaunchForAppServerCutover: ipc.relaunch,
          },
        }
      : null,
}));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useRouter: () => ({ navigate: vi.fn() }),
  useParams: () => ({ workspaceName: 'acme' }),
  useLocation: () => ({ pathname: '/acme/settings/general' }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ALL_MODULES = {
  workspaceMeta: true,
  roostSessions: true,
  todayBridge: true,
  e2eeRuntime: true,
};
const NO_MODULES = {
  workspaceMeta: false,
  roostSessions: false,
  todayBridge: false,
  e2eeRuntime: false,
};

const nightlyOff: CutoverView = {
  enabled: false,
  source: 'default',
  modules: NO_MODULES,
  channel: 'nightly',
  setting: null,
  settingAvailable: true,
  nextSource: 'default',
  nextEnabled: false,
  nextModules: NO_MODULES,
  restartRequired: false,
};

const LABEL = 'Lody Rust Engine (experimental)';

describe('the Lody Rust Engine setting in Beta features', () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: Store;

  beforeEach(async () => {
    await initI18n('en');
    Object.defineProperty(HTMLElement.prototype, 'checkVisibility', {
      configurable: true,
      value: () => true,
    });
    window.localStorage.clear();
    store = createStore();
    store.set(developerModeEnabledAtom, true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    ipc.setEnabled.mockReset();
    ipc.relaunch.mockReset();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    ipc.view = undefined;
  });

  const mount = async () => {
    await act(async () =>
      root.render(
        <TestCloudPlatformProvider>
          <Provider store={store}>
            <BetaFeaturesSection />
          </Provider>
        </TestCloudPlatformProvider>
      )
    );
    await act(async () => {});
  };
  const toggle = () =>
    container.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${LABEL}"]`);
  const button = (text: string) =>
    [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text));

  it('shows only with Developer mode on, on a Nightly/Canary build whose platform ships the engine', async () => {
    ipc.view = nightlyOff;
    store.set(developerModeEnabledAtom, false);
    await mount();
    expect(container.textContent).not.toContain(LABEL);

    await act(async () => store.set(developerModeEnabledAtom, true));
    expect(toggle()).not.toBeNull();
    expect(toggle()?.getAttribute('aria-checked')).toBe('false');

    // Stable, Next and unsupported platforms report the setting unavailable.
    await act(async () => root.unmount());
    root = createRoot(container);
    ipc.view = { ...nightlyOff, channel: 'stable', settingAvailable: false };
    await mount();
    expect(container.querySelector('[role="switch"]')).not.toBeNull();
    expect(toggle()).toBeNull();

    // No desktop bridge at all (browser, mobile).
    await act(async () => root.unmount());
    root = createRoot(container);
    ipc.view = undefined;
    await mount();
    expect(toggle()).toBeNull();
  });

  it('warns that encrypted workspaces are unsupported on the Rust engine and nothing carries over', async () => {
    ipc.view = nightlyOff;
    await mount();
    const text = container.textContent ?? '';
    expect(text).toContain(
      'Encrypted (E2EE) workspaces are not supported yet and cannot be opened while it is on.'
    );
    expect(text).toContain(
      'Workspaces and keys from the other mode do not carry over in either direction.'
    );
    expect(text).toContain('Changes apply after Lody restarts.');
  });

  it('stores the choice for the whole engine and offers a restart', async () => {
    ipc.view = nightlyOff;
    ipc.setEnabled.mockResolvedValueOnce({
      ...nightlyOff,
      setting: true,
      nextSource: 'setting',
      nextEnabled: true,
      nextModules: ALL_MODULES,
      restartRequired: true,
    });
    await mount();
    expect(button('Restart now')).toBeUndefined();

    await act(async () => toggle()?.click());
    // One switch turns on every cutover module, whatever an earlier partial choice left on disk.
    expect(ipc.setEnabled).toHaveBeenCalledWith({ enabled: true, modules: ALL_MODULES });
    expect(toggle()?.getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).toContain('Restart Lody to apply this change.');

    await act(async () => button('Restart now')?.click());
    expect(ipc.relaunch).toHaveBeenCalledTimes(1);
  });

  it('turns the engine back off through the same setting', async () => {
    ipc.view = {
      ...nightlyOff,
      enabled: true,
      source: 'setting',
      modules: ALL_MODULES,
      setting: true,
      nextSource: 'setting',
      nextEnabled: true,
      nextModules: ALL_MODULES,
    };
    ipc.setEnabled.mockResolvedValueOnce({
      ...ipc.view,
      setting: false,
      nextEnabled: false,
      nextModules: NO_MODULES,
      restartRequired: true,
    });
    await mount();
    expect(toggle()?.getAttribute('aria-checked')).toBe('true');
    await act(async () => toggle()?.click());
    expect(ipc.setEnabled).toHaveBeenCalledWith({ enabled: false, modules: ALL_MODULES });
    expect(toggle()?.getAttribute('aria-checked')).toBe('false');
    expect(button('Restart now')).toBeDefined();
  });

  it('is read-only and says why when an environment variable decides', async () => {
    ipc.view = {
      ...nightlyOff,
      enabled: true,
      source: 'environment',
      modules: ALL_MODULES,
      nextSource: 'environment',
      nextEnabled: true,
      nextModules: ALL_MODULES,
    };
    await mount();
    expect(toggle()?.getAttribute('aria-checked')).toBe('true');
    expect(toggle()?.disabled).toBe(true);
    expect(container.textContent).toContain(
      'Set by the LODY_DESKTOP_APP_SERVER environment variable.'
    );
    await act(async () => toggle()?.click());
    expect(ipc.setEnabled).not.toHaveBeenCalled();
  });
});
