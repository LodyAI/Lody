// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ElectronCliState } from '@lody/shared';

const desktop = vi.hoisted(() => ({
  view: { supported: true, enabled: false },
  state: {} as Partial<ElectronCliState>,
  set: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));
vi.mock('@/hooks/use-electron-cli-daemon', () => ({
  useElectronCliDaemon: () => ({ state: desktop.state }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: desktop.toastError } }));
vi.mock('@/lib/electron-ipc-client', () => ({
  getIpcServices: () => ({
    cli: {
      getKeepAgentsRunning: async () => desktop.view,
      setKeepAgentsRunning: desktop.set,
    },
  }),
}));

const { KeepAgentsRunningSettingRow } =
  await import('../src/components/settings/keep-agents-running-setting-row');

describe('keep agents running after quitting', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    desktop.view = { supported: true, enabled: false };
    desktop.state = { localAgentEnabled: true };
    desktop.set.mockReset();
    desktop.toastError.mockReset();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const render = async () => {
    await act(async () => root.render(<KeepAgentsRunningSettingRow />));
  };
  const toggle = () => container.querySelector<HTMLButtonElement>('button[role="switch"]');
  const click = async (element: HTMLElement | null | undefined) => {
    await act(async () => element?.click());
  };

  it('is hidden where the desktop cannot use the daemon', async () => {
    desktop.view = { supported: false, enabled: false };
    await render();
    expect(container.textContent).toBe('');
  });

  it('shows the new value at once and restores the old one when the change fails', async () => {
    let settle: (value: unknown) => void = () => {};
    desktop.set.mockReturnValue(new Promise((resolve) => (settle = resolve)));
    await render();
    await click(toggle());
    expect(toggle()?.getAttribute('aria-checked')).toBe('true');
    await act(async () => settle({ ok: false, enabled: false, error: 'offline' }));
    expect(toggle()?.getAttribute('aria-checked')).toBe('false');
    expect(desktop.toastError).toHaveBeenCalledWith(expect.any(String), {
      description: 'offline',
    });
  });

  it('says when agents run inside the app because the daemon could not start', async () => {
    desktop.view = { supported: true, enabled: true };
    desktop.state = { localAgentEnabled: true, runtimeOwnership: 'external' };
    await render();
    expect(container.textContent).not.toContain('could not start');
    desktop.state = { localAgentEnabled: true, runtimeOwnership: 'owned' };
    await render();
    expect(container.textContent).toContain('could not start');
  });
});
