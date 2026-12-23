// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeEngineSwitchView } from '@lody/shared/electron-ipc';

const ipc: {
  view: NativeEngineSwitchView | undefined;
  setEnabled: ReturnType<typeof vi.fn>;
  relaunch: ReturnType<typeof vi.fn>;
} = {
  view: undefined,
  setEnabled: vi.fn(),
  relaunch: vi.fn(),
};
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));
vi.mock('@lody/platform/react', () => ({ usePlatformCapability: () => true }));
vi.mock('@/lib/electron-ipc-client', () => ({
  getIpcServices: () =>
    ipc.view
      ? {
          app: {
            getNativeEngineSwitch: async () => ipc.view,
            setNativeEngineEnabled: ipc.setEnabled,
            relaunchForNativeEngine: ipc.relaunch,
          },
        }
      : null,
}));

const { NativeEngineSettingRow } =
  await import('../src/components/settings/native-engine-setting-row');
const { isNativeEngineSettingVisible } =
  await import('../src/components/settings/native-engine-setting-visibility');

const stableOff: NativeEngineSwitchView = {
  enabled: false,
  source: 'default',
  setting: null,
  settingAvailable: false,
  nextSource: 'default',
  restartRequired: false,
};

const nightlyDefault: NativeEngineSwitchView = {
  enabled: true,
  source: 'default',
  setting: null,
  settingAvailable: true,
  nextSource: 'default',
  restartRequired: false,
};

describe('the experimental native engine setting', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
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
  /** Mounts afresh: the row reads the switch once when it mounts. */
  const renderRow = async () => {
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<NativeEngineSettingRow />));
    await act(async () => {});
  };
  const shown = async () => {
    await renderRow();
    return container.textContent?.includes('Experimental: native engine') ?? false;
  };

  it('hides on non-Nightly channels even when Nightly saved a setting or env turned it on', async () => {
    ipc.view = stableOff;
    expect(await shown()).toBe(false);
    ipc.view = { ...stableOff, enabled: true, source: 'environment', nextSource: 'environment' };
    expect(await shown()).toBe(false);
    ipc.view = { ...stableOff, setting: true };
    expect(await shown()).toBe(false);
  });

  it('shows checked by default on Nightly and toggles cleanly with a Restart button', async () => {
    ipc.view = nightlyDefault;
    await renderRow();
    const toggle = container.querySelector('button[role="switch"]') as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).not.toContain('Restart now');

    ipc.setEnabled.mockResolvedValueOnce({
      ...nightlyDefault,
      setting: false,
      nextSource: 'setting',
      restartRequired: true,
    });
    await act(async () => {
      toggle?.click();
    });
    expect(ipc.setEnabled).toHaveBeenCalledWith(false);
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).toContain('Restart Lody to apply this change.');
    const restartButton = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Restart now')
    );
    expect(restartButton).toBeDefined();
    await act(async () => {
      restartButton?.click();
    });
    expect(ipc.relaunch).toHaveBeenCalledTimes(1);
  });

  it('remains visible on Nightly when opted out so the user can re-enable it', async () => {
    ipc.view = {
      enabled: false,
      source: 'setting',
      setting: false,
      settingAvailable: true,
      nextSource: 'setting',
      restartRequired: false,
    };
    await renderRow();
    const toggle = container.querySelector('button[role="switch"]') as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
  });

  it('locks to the environment value when an env override is active on Nightly', async () => {
    ipc.view = {
      enabled: false,
      source: 'environment',
      setting: null,
      settingAvailable: true,
      nextSource: 'environment',
      restartRequired: false,
    };
    await renderRow();
    const toggle = container.querySelector('button[role="switch"]') as HTMLButtonElement | null;
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    expect(toggle?.disabled).toBe(true);
    expect(container.textContent).toContain('Set by an environment variable.');
  });

  it('shows nothing without the desktop bridge', async () => {
    expect(await shown()).toBe(false);
  });

  it('checks visibility policies per audience', () => {
    expect(
      isNativeEngineSettingVisible({ desktop: true, engaged: false, settingAvailable: false })
    ).toBe(false);
    expect(
      isNativeEngineSettingVisible({ desktop: true, engaged: false, settingAvailable: true })
    ).toBe(true);
    expect(
      isNativeEngineSettingVisible({ desktop: false, engaged: true, settingAvailable: true })
    ).toBe(false);
    expect(isNativeEngineSettingVisible({ desktop: true, engaged: false }, 'engaged-only')).toBe(
      false
    );
    expect(isNativeEngineSettingVisible({ desktop: true, engaged: true }, 'engaged-only')).toBe(
      true
    );
    expect(isNativeEngineSettingVisible({ desktop: false, engaged: true }, 'all-desktops')).toBe(
      false
    );
    expect(isNativeEngineSettingVisible({ desktop: true, engaged: false }, 'all-desktops')).toBe(
      true
    );
    expect(isNativeEngineSettingVisible({ desktop: true, engaged: true }, 'nobody')).toBe(false);
  });
});
