// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider, createStore } from 'jotai';
import type { GetNotificationPermissionStatusResult } from '@lody/shared/electron-ipc';

import { GeneralSettingsComponent } from '../src/components/settings/general-setting';
import {
  AboutSettingsComponent,
  EarlyAccessSection,
} from '../src/components/settings/about-setting';
import {
  formatRuntimeDiagnostics,
  resolveAboutDisplayVersion,
} from '../src/components/settings/about-version';
import {
  botModeBetaEnabledAtom,
  developerModeEnabledAtom,
  hiddenSidebarNavItemsAtom,
  localFileLinkModifierActionAtom,
} from '../src/atoms/settings';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { initI18n } from '../src/i18n';
import { setElectronIpcBridgeOverride } from '../src/lib/electron-ipc-client';
import { toast } from '../src/lib/toast';
import { settingContainerClass } from '../src/components/settings';
import { PlatformContext } from '@lody/platform/react';
import { LOCAL_PLATFORM_CAPABILITIES, type CloudApi, type PlatformProvider } from '@lody/platform';
import { TEST_CLOUD_PLATFORM } from './test-platform';

const localPlatform: PlatformProvider = {
  ...TEST_CLOUD_PLATFORM,
  kind: 'local',
  capabilities: LOCAL_PLATFORM_CAPABILITIES,
  cloudApi: undefined,
};

const platform: PlatformProvider = {
  ...TEST_CLOUD_PLATFORM,
  cloudApi: {
    ...TEST_CLOUD_PLATFORM.cloudApi!,
    useQuery: (() => undefined) as CloudApi['useQuery'],
    useMutation: (() => async () => undefined) as CloudApi['useMutation'],
    useAction: (() => async () => undefined) as CloudApi['useAction'],
  },
};

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ navigate: vi.fn() }),
  useNavigate: () => vi.fn(),
  useParams: () => ({ workspaceName: 'acme' }),
  useLocation: () => ({ pathname: '/acme/settings/preferences', search: {} }),
  useRouterState: () => ({ location: { pathname: '/acme/settings/preferences' } }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('Preferences page', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = undefined;
    container?.remove();
    setElectronIpcBridgeOverride(null);
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  async function render(
    node: React.ReactNode,
    mobile = false,
    platformOverride: PlatformProvider = platform,
    store = createStore()
  ) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <PlatformContext.Provider value={platformOverride}>
          <Provider store={store}>
            {mobile ? (
              <ForceMobileLayoutProvider force>{node}</ForceMobileLayoutProvider>
            ) : (
              <ForceDesktopLayoutProvider>{node}</ForceDesktopLayoutProvider>
            )}
          </Provider>
        </PlatformContext.Provider>
      );
    });
  }

  const text = () => container!.textContent ?? '';

  const notificationSwitch = () =>
    container!.querySelector<HTMLButtonElement>('#notification-toggle')!;
  const toggle = async () => act(async () => notificationSwitch().click());
  const refocus = async () =>
    act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

  function installMacNotifications(permission: NotificationPermission) {
    // The product page has Chromium permission even when the app is blocked by macOS.
    vi.stubGlobal('__LODY_ELECTRON__', true);
    vi.stubGlobal('__LODY_PLATFORM__', { os: 'darwin' });
    vi.stubGlobal(
      'Notification',
      class {
        static permission = 'granted';
        static requestPermission = async () => 'granted';
      }
    );
    const system = {
      permission,
      promptAnswer: 'granted' as NotificationPermission,
      settingsOpen: false,
      read: async (): Promise<GetNotificationPermissionStatusResult> => ({
        supported: true,
        permission: system.permission,
        source: 'system',
        appName: 'Lody Nightly',
      }),
    };
    setElectronIpcBridgeOverride({
      async invoke(channel) {
        if (channel === 'notifications.getPermissionStatus') return system.read();
        if (channel === 'notifications.requestPermission') {
          system.permission = system.promptAnswer;
          return system.read();
        }
        if (channel === 'notifications.openSystemSettings') {
          system.settingsOpen = true;
          return { opened: true, platform: 'darwin' };
        }
        return { supported: false };
      },
    });
    return system;
  }

  it.each([false, true])(
    'opens macOS settings when re-enabling blocked notifications (compact=%s)',
    async (compact) => {
      const system = installMacNotifications('granted');
      await render(<GeneralSettingsComponent />, compact);
      expect(notificationSwitch().getAttribute('aria-checked')).toBe('true');
      await toggle();
      expect(notificationSwitch().getAttribute('aria-checked')).toBe('false');
      system.permission = 'denied';
      await toggle();
      expect(system.settingsOpen).toBe(true);
      expect(system.permission).toBe('denied');
      expect(notificationSwitch().getAttribute('aria-checked')).toBe('false');
      expect(text()).toContain('Notifications are blocked by system settings');
      expect(text()).toContain('Lody Nightly');
      system.permission = 'granted';
      await refocus();
      expect(notificationSwitch().getAttribute('aria-checked')).toBe('true');
      system.permission = 'denied';
      await refocus();
      expect(notificationSwitch().getAttribute('aria-checked')).toBe('false');
    }
  );

  it('asks macOS only on explicit enable and respects the first refusal', async () => {
    const system = installMacNotifications('default');
    system.promptAnswer = 'denied';
    await render(<GeneralSettingsComponent />);
    await refocus();
    expect(system.permission).toBe('default');
    await toggle();
    expect(system.permission).toBe('denied');
    expect(system.settingsOpen).toBe(false);
    expect(notificationSwitch().getAttribute('aria-checked')).toBe('false');
    await toggle();
    expect(system.settingsOpen).toBe(true);
  });

  it('keeps the desktop preference off across focus until the user opts back in', async () => {
    const system = installMacNotifications('default');
    await render(<GeneralSettingsComponent />);
    await toggle();
    expect(system.permission).toBe('granted');
    expect(notificationSwitch().getAttribute('aria-checked')).toBe('true');
    await toggle();
    await refocus();
    expect(notificationSwitch().getAttribute('aria-checked')).toBe('false');
    expect(system.settingsOpen).toBe(false);
  });

  it('never treats a Chromium grant as evidence when the Mac permission could not be read', async () => {
    const system = installMacNotifications('denied');
    system.read = async () => ({ supported: true, source: 'renderer', permission: 'default' });
    await render(<GeneralSettingsComponent />);
    expect(notificationSwitch().getAttribute('aria-checked')).toBe('false');
    system.read = async () => {
      throw new Error('IPC unavailable');
    };
    await toggle();
    expect(system.settingsOpen).toBe(true);
    expect(notificationSwitch().getAttribute('aria-checked')).toBe('false');
  });

  it('ignores a pre-grant focus read that completes after returning from System Settings', async () => {
    const system = installMacNotifications('denied');
    await render(<GeneralSettingsComponent />);
    await toggle();
    const earlier = Promise.withResolvers<GetNotificationPermissionStatusResult>();
    const read = system.read;
    system.read = () => earlier.promise;
    await refocus();
    system.read = read;
    system.permission = 'granted';
    await refocus();
    expect(notificationSwitch().getAttribute('aria-checked')).toBe('true');
    await act(async () =>
      earlier.resolve({ supported: true, source: 'system', permission: 'denied' })
    );
    expect(notificationSwitch().getAttribute('aria-checked')).toBe('true');
  });

  it('does not open System Settings after leaving Preferences during a permission check', async () => {
    const system = installMacNotifications('denied');
    await render(<GeneralSettingsComponent />);
    const pending = Promise.withResolvers<GetNotificationPermissionStatusResult>();
    system.read = () => pending.promise;
    await toggle();
    await act(async () => root?.render(null));
    await act(async () =>
      pending.resolve({ supported: true, source: 'system', permission: 'denied' })
    );
    expect(system.settingsOpen).toBe(false);
  });

  it('still uses the renderer permission when enabling Windows notifications', async () => {
    vi.stubGlobal('__LODY_ELECTRON__', true);
    vi.stubGlobal('__LODY_PLATFORM__', { os: 'win32' });
    class WindowsNotification {
      static permission: NotificationPermission = 'default';
      static async requestPermission() {
        return (this.permission = 'granted');
      }
    }
    vi.stubGlobal('Notification', WindowsNotification);
    setElectronIpcBridgeOverride({
      async invoke(channel) {
        return channel === 'notifications.getPermissionStatus'
          ? { supported: true, source: 'renderer', permission: 'default' }
          : { supported: false };
      },
    });
    await render(<GeneralSettingsComponent />);
    expect(notificationSwitch().getAttribute('aria-checked')).toBe('false');
    await toggle();
    await refocus();
    expect(WindowsNotification.permission).toBe('granted');
    expect(notificationSwitch().getAttribute('aria-checked')).toBe('true');
  });

  it('starts with appearance', async () => {
    await render(<GeneralSettingsComponent />);

    expect(container!.querySelector('section header p')?.textContent).toBe('Appearance');
    expect(text()).toContain('Theme');
    expect(text()).toContain('Language');
    // Appearance shares the page column; a nested column would narrow and centre it.
    const columns = [...container!.querySelectorAll<HTMLElement>('div')].filter(
      (node) => node.className === settingContainerClass
    );
    expect(columns).toHaveLength(1);
  });

  it('keeps rarely changed settings folded under Advanced', async () => {
    await render(<GeneralSettingsComponent />);

    expect(text()).not.toContain('Font ligatures');
    expect(text()).not.toContain('Clear local cache');
    const advanced = [...container!.querySelectorAll('button')].find(
      (button) => button.textContent === 'Advanced'
    );
    expect(advanced?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => advanced?.click());
    expect(text()).toContain('Font ligatures');
    expect(text()).toContain('Clear local cache');
  });

  it('moves the experimental switch to About', async () => {
    await render(<GeneralSettingsComponent />);
    const advanced = [...container!.querySelectorAll('button')].find(
      (button) => button.textContent === 'Advanced'
    );
    await act(async () => advanced?.click());
    expect(text()).not.toContain('Enable experimental features');

    await act(async () => root?.unmount());
    container?.remove();
    await render(<EarlyAccessSection />);
    expect(text()).toContain('Early access');
    expect(text()).toContain('Enable experimental features');
  });

  it('includes appearance on the mobile Preferences page', async () => {
    await render(<GeneralSettingsComponent />, true);

    expect(text()).toContain('Theme');
    expect(text()).toContain('Language');
    expect(text()).toContain('Font ligatures');
  });

  it('persists Sidebar navigation item toggles in Preferences across desktop and mobile', async () => {
    const store = createStore();
    await render(<GeneralSettingsComponent />, false, platform, store);

    const prsSwitch = container!.querySelector<HTMLButtonElement>('#sidebar-nav-prs-toggle')!;
    const todaySwitch = container!.querySelector<HTMLButtonElement>('#sidebar-nav-today-toggle')!;
    const schedulesSwitch = container!.querySelector<HTMLButtonElement>(
      '#sidebar-nav-schedules-toggle'
    )!;
    expect(prsSwitch.getAttribute('aria-checked')).toBe('true');
    expect(todaySwitch.getAttribute('aria-checked')).toBe('true');
    expect(schedulesSwitch.getAttribute('aria-checked')).toBe('true');
    expect(container!.querySelector('#sidebar-nav-bot-toggle')).toBeNull();

    await act(async () => prsSwitch.click());
    expect(prsSwitch.getAttribute('aria-checked')).toBe('false');
    expect(store.get(hiddenSidebarNavItemsAtom)).toEqual(['prs']);

    await act(async () => todaySwitch.click());
    expect(store.get(hiddenSidebarNavItemsAtom)).toEqual(['prs', 'today']);

    // Enabling Bot mode reveals the Bot sidebar toggle
    await act(async () => {
      store.set(developerModeEnabledAtom, true);
      store.set(botModeBetaEnabledAtom, true);
    });
    const botSwitch = container!.querySelector<HTMLButtonElement>('#sidebar-nav-bot-toggle')!;
    expect(botSwitch.getAttribute('aria-checked')).toBe('true');
    await act(async () => botSwitch.click());
    expect(store.get(hiddenSidebarNavItemsAtom)).toEqual(['prs', 'today', 'bot']);

    // Re-enabling Pull Requests removes it from the hidden list
    await act(async () => prsSwitch.click());
    expect(store.get(hiddenSidebarNavItemsAtom)).toEqual(['today', 'bot']);

    // Mobile Preferences shares the same persisted state
    await act(async () => root?.unmount());
    container?.remove();
    await render(<GeneralSettingsComponent />, true, platform, store);
    const mobilePrsSwitch = container!.querySelector<HTMLButtonElement>(
      '#mobile-sidebar-nav-prs-toggle'
    )!;
    expect(mobilePrsSwitch.getAttribute('aria-checked')).toBe('true');
    await act(async () => mobilePrsSwitch.click());
    expect(store.get(hiddenSidebarNavItemsAtom)).toEqual(['today', 'bot', 'prs']);
  });

  it('shows and persists the desktop local file link modifier preference per platform and hides it on Web', async () => {
    // Non-Electron (Web) hides the desktop-only preference row.
    await render(<GeneralSettingsComponent />);
    expect(container!.querySelector('#local-file-link-modifier-action-select')).toBeNull();
    expect(text()).not.toContain('Local file links');

    await act(async () => root?.unmount());
    container?.remove();

    // macOS Electron normalizes invalid stored values to default-app and persists changes.
    window.localStorage.setItem('lody-local-file-link-modifier-action', JSON.stringify('invalid'));
    vi.stubGlobal('__LODY_ELECTRON__', true);
    vi.stubGlobal('__LODY_PLATFORM__', { os: 'darwin' });
    const macStore = createStore();
    await render(<GeneralSettingsComponent />, false, localPlatform, macStore);

    expect(text()).toContain('Local file links (⌘+Click)');
    const trigger = container!.querySelector<HTMLButtonElement>(
      '#local-file-link-modifier-action-select'
    )!;
    expect(trigger.textContent).toContain('System default app');
    expect(macStore.get(localFileLinkModifierActionAtom)).toBe('default-app');

    const pointerClick = async (element: HTMLElement) => {
      const init = { bubbles: true, cancelable: true, button: 0, detail: 1 };
      await act(async () => {
        element.dispatchEvent(new MouseEvent('pointerdown', init));
        element.dispatchEvent(new MouseEvent('mousedown', init));
        element.focus();
        element.dispatchEvent(new MouseEvent('pointerup', init));
        element.dispatchEvent(new MouseEvent('mouseup', init));
        element.click();
        await Promise.resolve();
      });
    };

    const chooseOption = async (label: string) => {
      await pointerClick(trigger);
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((node) =>
        node.textContent?.includes(label)
      );
      if (!option) throw new Error(`Missing option: ${label}`);
      await pointerClick(option);
    };

    await chooseOption('Selected editor');
    expect(trigger.textContent).toContain('Selected editor');
    expect(macStore.get(localFileLinkModifierActionAtom)).toBe('editor');
    expect(window.localStorage.getItem('lody-local-file-link-modifier-action')).toBe('"editor"');

    await chooseOption('Built-in preview');
    expect(trigger.textContent).toContain('Built-in preview');
    expect(macStore.get(localFileLinkModifierActionAtom)).toBe('built-in');
    expect(window.localStorage.getItem('lody-local-file-link-modifier-action')).toBe('"built-in"');

    // Storage QuotaExceededError rolls back to the previous persisted selection and reports a toast.
    const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '' as never);
    const setItemSpy = vi
      .spyOn(Object.getPrototypeOf(window.localStorage), 'setItem')
      .mockImplementation(() => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      });
    try {
      await chooseOption('Selected editor');
      expect(trigger.textContent).toContain('Built-in preview');
      expect(macStore.get(localFileLinkModifierActionAtom)).toBe('built-in');
      expect(toastErrorSpy).toHaveBeenCalledWith('Could not save this setting.');
    } finally {
      setItemSpy.mockRestore();
      toastErrorSpy.mockRestore();
    }

    // Windows Electron shows Ctrl+Click label and restores the persisted preference.
    await act(async () => root?.unmount());
    container?.remove();
    vi.stubGlobal('__LODY_PLATFORM__', { os: 'win32' });
    const winStore = createStore();
    await render(<GeneralSettingsComponent />, false, localPlatform, winStore);

    expect(text()).toContain('Local file links (Ctrl+Click)');
    const winTrigger = container!.querySelector<HTMLButtonElement>(
      '#local-file-link-modifier-action-select'
    )!;
    expect(winTrigger.textContent).toContain('Built-in preview');
    expect(winStore.get(localFileLinkModifierActionAtom)).toBe('built-in');
  });

  it('displays the build-time Lody version instead of the Electron runtime version and reveals Runtime diagnostics in Developer mode', async () => {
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
        if (channel === 'app.getDefaultLinkHandler') return { isDefault: true };
        if (channel === 'app.getDevbarConfig') return { enabled: false, devframe: null };
        if (channel === 'app.getWindowWarmup') return { enabled: false };
        return { ok: true };
      },
    });

    await render(<AboutSettingsComponent />, false, localPlatform);

    expect(text()).toContain('Lody 0.113.1');
    expect(text()).not.toContain('Lody 44.12.1');
    expect(text()).not.toContain('Electron 44.12.1');

    const licensesRow = [...container!.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Open Source Licenses')
    );
    expect(licensesRow).toBeDefined();
    await act(async () => {
      licensesRow?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });

    const devModeSwitch = container!.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Developer mode"]'
    );
    expect(devModeSwitch).not.toBeNull();
    // Revealed but still off: runtime diagnostics stay hidden until enabled.
    expect(text()).not.toContain('Electron 44.12.1');

    await act(async () => {
      devModeSwitch?.click();
    });

    expect(text()).toContain('Runtime');
    expect(text()).toContain('Electron 44.12.1 · Chromium 134.0.6998.205');
    const runtimeNode = [...container!.querySelectorAll('[data-text-selectable]')].find((node) =>
      node.textContent?.includes('Electron 44.12.1 · Chromium 134.0.6998.205')
    );
    expect(runtimeNode).toBeDefined();

    await act(async () => {
      devModeSwitch?.click();
    });
    expect(text()).not.toContain('Electron 44.12.1');
  });

  it('prefers a packaged updater version distinct from Electron and omits runtime diagnostics when absent', async () => {
    vi.stubGlobal('__APP_VERSION__', '0.113.1');
    vi.stubGlobal('__LODY_ELECTRON__', true);
    vi.stubGlobal('__LODY_PLATFORM__', {
      os: 'darwin',
      homeDir: '/Users/dev',
      electronVersion: '44.12.1',
    });
    setElectronIpcBridgeOverride({
      async invoke(channel) {
        if (channel === 'updater.getState') {
          return { phase: 'up_to_date', currentVersion: '0.113.2' };
        }
        if (channel === 'app.getDefaultLinkHandler') return { isDefault: true };
        return { ok: true };
      },
    });

    await render(<AboutSettingsComponent />, false, localPlatform);
    expect(text()).toContain('Lody 0.113.2');
    expect(text()).not.toContain('Lody 0.113.1');

    expect(
      resolveAboutDisplayVersion({
        updaterVersion: ' 44.12.1 ',
        appVersion: null,
        electronVersion: '44.12.1',
      })
    ).toBeNull();
    expect(formatRuntimeDiagnostics({ electronVersion: '44.12.1', chromiumVersion: '   ' })).toBe(
      'Electron 44.12.1'
    );

    // Web (no Electron/Chromium versions on platform): Runtime row is omitted in Developer mode.
    await act(async () => root?.unmount());
    container?.remove();
    vi.stubGlobal('__LODY_PLATFORM__', undefined);
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    await render(<EarlyAccessSection />, false, platform, store);
    expect(text()).not.toContain('Runtime');
  });
});
