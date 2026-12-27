// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ElectronUpdaterState, QuitAndInstallElectronUpdateResult } from '@lody/shared';
import {
  pickLocalizedReleaseNotes,
  readUpdateBannerState,
  resolveSidebarUpdateSurface,
} from '../src/lib/electron-update-banner';
import {
  useElectronUpdater,
  type ElectronUpdaterController,
} from '../src/hooks/use-electron-updater-state';
import { SidebarUpdateBanner } from '../src/components/sidebar-update-banner';
import { initI18n } from '../src/i18n';

function state(overrides: Partial<ElectronUpdaterState>): ElectronUpdaterState {
  return { phase: 'idle', currentVersion: '1.0.0', ...overrides };
}

describe('readUpdateBannerState', () => {
  it.each(['idle', 'checking', 'up_to_date', 'error', 'disabled'] as const)(
    'stays silent in the %s phase',
    (phase) => {
      expect(readUpdateBannerState(state({ phase, availableVersion: '1.1.0' }))).toBeNull();
    }
  );

  it('reports an indeterminate download when the feed has no percent', () => {
    expect(
      readUpdateBannerState(state({ phase: 'downloading', availableVersion: '1.1.0' }))
    ).toEqual({ stage: 'downloading', version: '1.1.0', percent: null });
  });

  it('prefers the downloaded version once the download finishes', () => {
    expect(
      readUpdateBannerState(
        state({
          phase: 'downloaded',
          availableVersion: '1.1.0',
          downloadedVersion: '1.1.1',
          percent: 100,
        })
      )
    ).toEqual({ stage: 'downloaded', version: '1.1.1' });
  });

  it('falls back to the available version when only that one is reported', () => {
    expect(
      readUpdateBannerState(state({ phase: 'downloaded', availableVersion: '1.1.0' }))
    ).toEqual({ stage: 'downloaded', version: '1.1.0' });
  });

  it('stays silent when no version is known', () => {
    expect(
      readUpdateBannerState(state({ phase: 'downloading', availableVersion: '   ' }))
    ).toBeNull();
  });
});

describe('resolveSidebarUpdateSurface', () => {
  it('hides only the banner when a downloaded version is dismissed and re-shows newer versions', () => {
    const v1 = state({ phase: 'downloaded', downloadedVersion: '1.2.0' });
    const v2 = state({ phase: 'downloaded', downloadedVersion: '1.3.0' });

    expect(
      resolveSidebarUpdateSurface(v1, { downloadingVersion: null, downloadedVersion: '1.2.0' })
    ).toEqual({ status: 'downloaded', version: '1.2.0', bannerVisible: false });
    expect(
      resolveSidebarUpdateSurface(v2, { downloadingVersion: null, downloadedVersion: '1.2.0' })
    ).toEqual({ status: 'downloaded', version: '1.3.0', bannerVisible: true });
  });

  it('keeps downloading distinct from downloaded regardless of dismissal', () => {
    const downloading = state({ phase: 'downloading', availableVersion: '1.2.0', percent: 45 });
    expect(
      resolveSidebarUpdateSurface(downloading, {
        downloadingVersion: '1.2.0',
        downloadedVersion: null,
      })
    ).toEqual({ status: 'downloading', version: '1.2.0', percent: 45, bannerVisible: false });
    expect(
      resolveSidebarUpdateSurface(state({ phase: 'idle' }), {
        downloadingVersion: null,
        downloadedVersion: null,
      })
    ).toEqual({ status: 'inactive' });
  });
});

describe('pickLocalizedReleaseNotes', () => {
  const notes = state({
    phase: 'downloaded',
    downloadedVersion: '1.1.0',
    releaseNotes: 'publisher notes',
    releaseNotesByLocale: {
      en: 'English notes',
      zh_CN: '中文说明',
      zh_Hant: '繁體說明',
      ja: '日本語ノート',
      ko: '한국어 노트',
      es: 'Notas en español',
      fr: 'Notes en français',
      ru: 'Заметки на русском',
    },
  });

  it('picks the notes for each active language and BCP-47 alias', () => {
    expect(pickLocalizedReleaseNotes(notes, 'en')).toBe('English notes');
    expect(pickLocalizedReleaseNotes(notes, 'zh_CN')).toBe('中文说明');
    expect(pickLocalizedReleaseNotes(notes, 'zh-Hans-CN')).toBe('中文说明');
    expect(pickLocalizedReleaseNotes(notes, 'zh_Hant')).toBe('繁體說明');
    expect(pickLocalizedReleaseNotes(notes, 'zh-TW')).toBe('繁體說明');
    expect(pickLocalizedReleaseNotes(notes, 'zh-HK')).toBe('繁體說明');
    expect(pickLocalizedReleaseNotes(notes, 'ja')).toBe('日本語ノート');
    expect(pickLocalizedReleaseNotes(notes, 'ko-KR')).toBe('한국어 노트');
    expect(pickLocalizedReleaseNotes(notes, 'es-ES')).toBe('Notas en español');
    expect(pickLocalizedReleaseNotes(notes, 'fr-FR')).toBe('Notes en français');
    expect(pickLocalizedReleaseNotes(notes, 'ru-RU')).toBe('Заметки на русском');
  });

  it('falls back to English when the active language has no notes', () => {
    const enOnly = state({ releaseNotesByLocale: { en: 'English notes' } });
    expect(pickLocalizedReleaseNotes(enOnly, 'zh_CN')).toBe('English notes');
    expect(pickLocalizedReleaseNotes(enOnly, 'ja')).toBe('English notes');
  });

  it('falls back to the publisher notes when no localized notes exist', () => {
    expect(pickLocalizedReleaseNotes(state({ releaseNotes: 'publisher notes' }), 'zh_CN')).toBe(
      'publisher notes'
    );
  });
});

describe('Electron update state subscription and room lifecycle', () => {
  let root: Root;
  let container: HTMLDivElement;
  let resolveSnapshot: (value: ElectronUpdaterState) => void;
  let rejectSnapshot: (reason: Error) => void;
  let listeners: Set<(payload: unknown) => void>;
  let subscribeCount: number;
  let quitAndInstallImpl: () => Promise<QuitAndInstallElectronUpdateResult>;
  let controllers: Record<string, ElectronUpdaterController>;

  function Probe({ id = 'primary' }: { id?: string }) {
    const controller = useElectronUpdater();
    controllers[id] = controller;
    const banner = controller.state && readUpdateBannerState(controller.state);
    return createElement(
      'output',
      { 'data-probe': id },
      JSON.stringify({
        current: controller.state,
        isInstalling: controller.isInstalling,
        banner,
      })
    );
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    listeners = new Set();
    subscribeCount = 0;
    controllers = {};
    quitAndInstallImpl = vi.fn(async () => ({ ok: true }));
    const snapshot = new Promise<ElectronUpdaterState>((resolve, reject) => {
      resolveSnapshot = resolve;
      rejectSnapshot = reject;
    });
    window.__LODY_ELECTRON__ = true;
    window.ipc = {
      invoke: async (channel) => {
        if (channel === 'updater.getState') return snapshot;
        if (channel === 'updater.quitAndInstall') return quitAndInstallImpl();
        throw new Error(`unexpected IPC: ${channel}`);
      },
      on: (channel, listener) => {
        if (channel === 'updater.state') {
          subscribeCount += 1;
          listeners.add(listener);
        }
        return () => listeners.delete(listener);
      },
      send: () => {},
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(createElement(Probe)));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    delete window.ipc;
    delete window.__LODY_ELECTRON__;
    vi.restoreAllMocks();
  });

  function read(id = 'primary') {
    const node = container.querySelector(`[data-probe="${id}"]`);
    return JSON.parse(node?.textContent ?? '{}');
  }

  function publish(next: ElectronUpdaterState) {
    act(() => {
      for (const listener of listeners) listener(next);
    });
  }

  it('shows the initial snapshot when no push has arrived', async () => {
    expect(read().current).toBeNull();
    await act(async () => resolveSnapshot(state({ phase: 'checking' })));
    expect(read().current.phase).toBe('checking');
  });

  it('keeps the install-ready banner when an older download snapshot arrives late', async () => {
    publish(state({ phase: 'downloaded', downloadedVersion: '1.1.0' }));
    await act(async () =>
      resolveSnapshot(state({ phase: 'downloading', availableVersion: '1.1.0', percent: 10 }))
    );
    expect(read().banner).toEqual({ stage: 'downloaded', version: '1.1.0' });
    // Later pushes still own the state, including recovery from a terminal phase.
    publish(state({ phase: 'checking' }));
    expect(read().current.phase).toBe('checking');
  });

  it('continues receiving progress after the initial snapshot fails', async () => {
    await act(async () => rejectSnapshot(new Error('synthetic IPC failure')));
    expect(read().current).toBeNull();
    publish(state({ phase: 'downloading', availableVersion: '1.1.0', percent: 50 }));
    expect(read().banner).toEqual({ stage: 'downloading', version: '1.1.0', percent: 50 });
  });

  it('retires the old read when the updater observer remounts', async () => {
    act(() => root.unmount());
    root = createRoot(container);
    act(() => root.render(createElement(Probe)));
    publish(state({ phase: 'downloaded', downloadedVersion: '1.1.0' }));
    await act(async () => resolveSnapshot(state({ phase: 'idle' })));
    expect(read().banner).toEqual({ stage: 'downloaded', version: '1.1.0' });
  });

  it('shares one IPC subscription and isInstalling state across mounted consumers until the last unmounts', async () => {
    subscribeCount = 0;
    act(() =>
      root.render(
        createElement(
          'div',
          null,
          createElement(Probe, { id: 'a' }),
          createElement(Probe, { id: 'b' })
        )
      )
    );
    expect(subscribeCount).toBe(1);
    expect(listeners.size).toBe(1);

    let resolveInstall!: (result: QuitAndInstallElectronUpdateResult) => void;
    quitAndInstallImpl = vi.fn(
      () =>
        new Promise<QuitAndInstallElectronUpdateResult>((resolve) => {
          resolveInstall = resolve;
        })
    );

    let firstCall!: Promise<QuitAndInstallElectronUpdateResult>;
    let secondCall!: Promise<QuitAndInstallElectronUpdateResult>;
    act(() => {
      firstCall = controllers.a!.quitAndInstall();
      secondCall = controllers.b!.quitAndInstall();
    });
    expect(secondCall).toBe(firstCall);
    expect(quitAndInstallImpl).toHaveBeenCalledTimes(1);
    expect(read('a').isInstalling).toBe(true);
    expect(read('b').isInstalling).toBe(true);

    // Unmounting one consumer keeps the shared IPC subscription alive.
    act(() => root.render(createElement(Probe, { id: 'b' })));
    expect(listeners.size).toBe(1);

    await act(async () => {
      resolveInstall({ ok: false, error: 'install_failed' });
      await firstCall;
    });
    expect(read('b').isInstalling).toBe(false);

    // Last unmount releases the IPC listener.
    act(() => root.render(null));
    expect(listeners.size).toBe(0);
  });

  it('recovers isInstalling when quitAndInstall rejects or a later push supersedes the install', async () => {
    quitAndInstallImpl = vi.fn(async () => {
      throw new Error('ipc_disconnected');
    });
    let rejectedResult!: QuitAndInstallElectronUpdateResult;
    await act(async () => {
      rejectedResult = await controllers.primary!.quitAndInstall();
    });
    expect(rejectedResult).toEqual({ ok: false, error: 'ipc_disconnected' });
    expect(read().isInstalling).toBe(false);

    // Sparkle may resolve `{ ok: true }` before asynchronously reporting an error
    // or a different version/phase; the room clears `isInstalling` on that push.
    quitAndInstallImpl = vi.fn(async () => ({ ok: true }));
    publish(state({ phase: 'downloaded', downloadedVersion: '1.1.0' }));
    await act(async () => {
      await controllers.primary!.quitAndInstall();
    });
    expect(read().isInstalling).toBe(true);

    publish(state({ phase: 'downloaded', downloadedVersion: '1.2.0' }));
    expect(read().isInstalling).toBe(false);

    await act(async () => {
      await controllers.primary!.quitAndInstall();
    });
    expect(read().isInstalling).toBe(true);

    publish(state({ phase: 'error', error: 'sparkle_failed' }));
    expect(read().isInstalling).toBe(false);
  });
});

describe('SidebarUpdateBanner', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('groups changelog and actions in one footer row and keeps progress outside the polite status region', async () => {
    const onViewChangelog = vi.fn();
    const onRestart = vi.fn();
    const onLater = vi.fn();

    await act(async () => {
      root.render(
        createElement(SidebarUpdateBanner, {
          stage: 'downloading',
          version: '2.4.0',
          percent: 38,
          isRestarting: false,
          onViewChangelog,
          onRestart,
          onLater,
        })
      );
    });

    const status = container.querySelector('[role="status"]');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toContain('2.4.0');
    expect(status?.textContent).not.toContain('38%');
    expect(container.textContent).toContain('38%');

    const buttons = [...container.querySelectorAll('button')];
    const changelogBtn = buttons.find((b) => b.textContent?.includes('View changelog'));
    const laterBtn = buttons.find((b) => b.textContent?.includes('Later'));
    expect(changelogBtn).toBeDefined();
    expect(laterBtn).toBeDefined();
    expect(buttons.find((b) => b.textContent?.includes('Update & Restart'))).toBeUndefined();
    // Changelog and action buttons share the same footer wrapper.
    expect(changelogBtn?.parentElement).toBe(laterBtn?.parentElement?.parentElement);

    await act(async () => {
      changelogBtn!.click();
      laterBtn!.click();
    });
    expect(onViewChangelog).toHaveBeenCalledOnce();
    expect(onLater).toHaveBeenCalledOnce();
    expect(onRestart).not.toHaveBeenCalled();
  });

  it('wires downloaded footer actions and disables repeat clicks while restarting', async () => {
    const onViewChangelog = vi.fn();
    const onRestart = vi.fn();
    const onLater = vi.fn();

    await act(async () => {
      root.render(
        createElement(SidebarUpdateBanner, {
          stage: 'downloaded',
          version: '2.4.0',
          isRestarting: false,
          onViewChangelog,
          onRestart,
          onLater,
        })
      );
    });

    const buttons = [...container.querySelectorAll('button')];
    const changelogBtn = buttons.find((b) => b.textContent?.includes('View changelog'));
    const laterBtn = buttons.find((b) => b.textContent?.includes('Later'));
    const restartBtn = buttons.find((b) => b.textContent?.includes('Update & Restart'));
    expect(changelogBtn).toBeDefined();
    expect(laterBtn).toBeDefined();
    expect(restartBtn).toBeDefined();
    expect(changelogBtn?.parentElement).toBe(laterBtn?.parentElement?.parentElement);
    expect(laterBtn?.parentElement).toBe(restartBtn?.parentElement);

    await act(async () => {
      changelogBtn!.click();
      laterBtn!.click();
      restartBtn!.click();
    });
    expect(onViewChangelog).toHaveBeenCalledOnce();
    expect(onLater).toHaveBeenCalledOnce();
    expect(onRestart).toHaveBeenCalledOnce();

    await act(async () => {
      root.render(
        createElement(SidebarUpdateBanner, {
          stage: 'downloaded',
          version: '2.4.0',
          isRestarting: true,
          onViewChangelog,
          onRestart,
          onLater,
        })
      );
    });

    const restartingBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Update & Restart')
    );
    expect(restartingBtn?.disabled).toBe(true);
    expect(restartingBtn?.getAttribute('aria-busy')).toBe('true');
    const spinnerSvg = restartingBtn?.querySelector('[data-slot="spinner"] svg');
    expect(spinnerSvg?.getAttribute('aria-hidden')).toBe('true');
    expect(spinnerSvg?.getAttribute('role')).toBe('presentation');

    await act(async () => {
      restartingBtn!.click();
    });
    expect(onRestart).toHaveBeenCalledOnce();
  });
});
