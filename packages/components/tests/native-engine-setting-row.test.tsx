// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeEngineSwitchView } from '@lody/shared/electron-ipc';

const ipc: { view: NativeEngineSwitchView | undefined } = { view: undefined };
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));
vi.mock('@lody/platform/react', () => ({ usePlatformCapability: () => true }));
vi.mock('@/lib/electron-ipc-client', () => ({
  getIpcServices: () =>
    ipc.view
      ? { app: { getNativeEngineSwitch: async () => ipc.view, relaunchForNativeEngine: vi.fn() } }
      : null,
}));

const { NativeEngineSettingRow } =
  await import('../src/components/settings/native-engine-setting-row');
const { isNativeEngineSettingVisible } =
  await import('../src/components/settings/native-engine-setting-visibility');

const off: NativeEngineSwitchView = {
  enabled: false,
  source: 'default',
  setting: null,
  remoteDisabled: null,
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
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    ipc.view = undefined;
  });
  /** Mounts afresh: the row reads the switch once when it mounts. */
  const shown = async () => {
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<NativeEngineSettingRow />));
    await act(async () => {});
    return container.textContent?.includes('Experimental: native engine') ?? false;
  };

  it('shows to nobody, also where the environment turned the engine on', async () => {
    ipc.view = off;
    expect(await shown()).toBe(false);
    ipc.view = { ...off, enabled: true, source: 'environment', nextSource: 'environment' };
    expect(await shown()).toBe(false);
    ipc.view = { ...off, setting: true };
    expect(await shown()).toBe(false);
  });

  it('shows nothing without the desktop bridge', async () => {
    expect(await shown()).toBe(false);
  });

  it('hidden from ordinary users, still shows to anyone whose engine is on', () => {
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
