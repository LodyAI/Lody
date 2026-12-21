// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider, createStore } from 'jotai';
import type { GetNotificationPermissionStatusResult } from '@lody/shared/electron-ipc';

import { GeneralSettingsComponent } from '../src/components/settings/general-setting';
import { EarlyAccessSection } from '../src/components/settings/about-setting';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import { initI18n } from '../src/i18n';
import { setElectronIpcBridgeOverride } from '../src/lib/electron-ipc-client';
import { settingContainerClass } from '../src/components/settings';
import { PlatformContext } from '@lody/platform/react';
import type { CloudApi, PlatformProvider } from '@lody/platform';
import { TEST_CLOUD_PLATFORM } from './test-platform';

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
    window.localStorage.removeItem('lody-electron-session-completion-notifications-enabled');
  });

  async function render(node: React.ReactNode, mobile = false) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <PlatformContext.Provider value={platform}>
          <Provider store={createStore()}>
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
});
