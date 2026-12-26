// @vitest-environment jsdom
import { CodeCollabSessionFileProvider } from '../src/lib/code-collab-session-file-provider';

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { atom, createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let localMachineId: string | null = 'machine-local';
vi.mock('../src/atoms/local-probe', () => ({
  localHomeDirAtom: atom('/Users/dev'),
  localMachineIdAtom: atom(() => localMachineId),
}));
vi.mock('../src/hooks/use-machine-flock-rows', () => ({
  useMachineFlockRows: () => ({}),
}));
vi.mock('../src/lib/native-platform', () => ({ isNativeAppShell: () => false }));

const revealLocalPath = vi.fn(async () => ({ revealed: true }));
const openLocalPath = vi.fn(async () => ({ opened: true }));
const launchLocalPath = vi.fn(async () => ({ launched: true }));
const probePathLaunchers = vi.fn(async (payload: { launchers: Array<{ launcherId: string }> }) => ({
  availableIds: payload.launchers.map((launcher) => launcher.launcherId),
}));
vi.mock('../src/lib/electron-ipc-client', () => ({
  onIpcEvent: () => () => {},
  getIpcServices: () => ({
    app: {
      revealLocalPath,
      openLocalPath,
      launchLocalPath,
      probePathLaunchers,
      getFullscreen: async () => false,
    },
  }),
}));

const writeTextToClipboard = vi.fn(async () => true);
vi.mock('../src/lib/clipboard', () => ({
  writeTextToClipboard: (text: string) => writeTextToClipboard(text),
}));
vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const fileSources = new Map<string, { provider: SessionFileProvider | null; status: string }>();
vi.mock('../src/hooks/use-code-collab-requested-role', () => ({
  useCodeCollabRequestedRole: () => 'read',
}));
vi.mock('../src/hooks/use-code-collab-session-file-provider', () => ({
  useCodeCollabSessionFileProvider: ({ sessionId }: { sessionId: string }) =>
    fileSources.get(sessionId) ?? { provider: null, status: 'loading' },
  useMachineOnDemandQueriesSupported: () => false,
}));

const requestFilePreview = vi.fn();
vi.mock('../src/atoms/runtime', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  activeWorkspaceRuntimeAtom: atom(() => ({ requestFilePreview })),
}));

import type {
  SessionFileProvider,
  SessionFileProviderEntry,
} from '../src/lib/session-file-provider';
import { createFakeSessionFileProvider } from '../src/lib/session-file-provider';
import { toast } from '../src/lib/toast';
import type { SessionMeta } from '@lody/shared';
import { localFileLinkModifierActionAtom } from '../src/atoms/settings';
import { MarkdownRenderer } from '../src/components/ai-gui/markdown-renderer';
import { SessionAgentFileLinkMenuProvider } from '../src/components/sessions/session-agent-file-link-menu';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ROOT_SESSION = {
  id: 'root-local',
  machineId: 'machine-local',
  createdAt: '2026-09-17T00:00:00.000Z',
  userId: 'user-1',
} as unknown as SessionMeta;
const SIDE_SESSION = {
  ...ROOT_SESSION,
  id: 'side-remote',
  machineId: 'machine-remote',
  parentSessionId: ROOT_SESSION.id,
  childSessionPlacement: 'side-panel',
} as SessionMeta;
const FILE_LINK = '[submit.ts](/tmp/build/Lody.zip:366)';

describe('SessionAgentFileLinkMenuProvider', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    localMachineId = ROOT_SESSION.machineId;
    revealLocalPath.mockClear();
    openLocalPath.mockClear();
    launchLocalPath.mockClear();
    probePathLaunchers.mockClear();
    writeTextToClipboard.mockClear();
    requestFilePreview.mockReset();
    fileSources.clear();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.success).mockClear();
    (window as { __LODY_ELECTRON__?: boolean }).__LODY_ELECTRON__ = true;
    (window as { __LODY_PLATFORM__?: { os: string } }).__LODY_PLATFORM__ = { os: 'darwin' };
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    document.querySelectorAll('[role="menu"]').forEach((node) => node.remove());
    delete (window as { __LODY_ELECTRON__?: boolean }).__LODY_ELECTRON__;
    delete (window as { __LODY_PLATFORM__?: { os: string } }).__LODY_PLATFORM__;
    window.localStorage.clear();
  });

  const openContextMenu = async (region: HTMLElement) => {
    const link = region.querySelector('button[title]');
    if (!link) throw new Error('Markdown file link did not render');
    await act(async () => {
      link.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 20,
          clientY: 20,
        })
      );
      await Promise.resolve();
    });
    const openMenus = [...document.querySelectorAll<HTMLElement>('[role="menu"]')].filter(
      (menu) => menu.hasAttribute('data-open') || menu.dataset.state === 'open'
    );
    const menu = openMenus[0];
    if (openMenus.length !== 1 || !menu) throw new Error('Exactly one context menu must be open');
    return menu;
  };

  const closeContextMenu = async () => {
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await Promise.resolve();
    });
    expect(
      [...document.querySelectorAll<HTMLElement>('[role="menu"]')].filter(
        (menu) => menu.hasAttribute('data-open') || menu.dataset.state === 'open'
      )
    ).toHaveLength(0);
  };

  it('does not let a remote side Session inherit its local root Session actions', async () => {
    await act(async () => {
      root?.render(
        createElement(
          Provider,
          null,
          createElement(
            'section',
            { 'data-testid': 'root-session' },
            createElement(
              SessionAgentFileLinkMenuProvider,
              { session: ROOT_SESSION },
              createElement(MarkdownRenderer, { text: FILE_LINK })
            )
          ),
          createElement(
            'section',
            { 'data-testid': 'side-session' },
            createElement(
              SessionAgentFileLinkMenuProvider,
              { session: SIDE_SESSION },
              createElement(MarkdownRenderer, { text: FILE_LINK })
            )
          )
        )
      );
      await Promise.resolve();
    });

    const rootRegion = container?.querySelector<HTMLElement>('[data-testid="root-session"]');
    const sideRegion = container?.querySelector<HTMLElement>('[data-testid="side-session"]');
    if (!rootRegion || !sideRegion) throw new Error('Session regions did not render');

    expect((await openContextMenu(rootRegion)).textContent).toContain('Open File');
    await closeContextMenu();

    const sideMenu = await openContextMenu(sideRegion);
    expect(sideMenu.textContent).toBe('Copy Path');
    const copyPath = sideMenu.querySelector<HTMLElement>('[role="menuitem"]');
    if (!copyPath) throw new Error('Copy Path action did not render');
    await act(async () => {
      copyPath.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(writeTextToClipboard).toHaveBeenLastCalledWith('/tmp/build/Lody.zip');
    expect(requestFilePreview).not.toHaveBeenCalled();
    expect(openLocalPath).not.toHaveBeenCalled();
    expect(revealLocalPath).not.toHaveBeenCalled();
    expect(launchLocalPath).not.toHaveBeenCalled();
  });

  const file = (path: string): SessionFileProviderEntry => ({
    path,
    kind: 'text',
    sourceState: 'live-readonly',
  });

  const renderSession = async (session: SessionMeta, text: string) => {
    await act(async () =>
      root?.render(
        createElement(
          Provider,
          null,
          createElement(
            SessionAgentFileLinkMenuProvider,
            { session },
            createElement(MarkdownRenderer, { text })
          )
        )
      )
    );
  };

  it('copies the authored relative path without resolving even when discovery would fail', async () => {
    fileSources.set(SIDE_SESSION.id, {
      provider: createFakeSessionFileProvider({ files: [file('src/a.ts')] }),
      status: 'ready',
    });
    requestFilePreview.mockRejectedValue(new Error('offline'));
    await renderSession(SIDE_SESSION, '[a.ts](./src/a.ts#L12)');
    const copyPath = (await openContextMenu(container!)).querySelector<HTMLElement>(
      '[role="menuitem"]'
    );
    if (!copyPath) throw new Error('Copy Path action did not render');
    await act(async () => copyPath.click());
    expect(writeTextToClipboard).toHaveBeenLastCalledWith('./src/a.ts');
    expect(toast.success).toHaveBeenLastCalledWith('File path copied');
    expect(toast.error).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(requestFilePreview).not.toHaveBeenCalled();
  });

  it('keeps the unencoded original Codex path when copying through the menu', async () => {
    const path = '/tmp/预算 #draft%20.xlsx';
    await renderSession(SIDE_SESSION, `:codex-file-citation{path="${path}"}`);
    const card = container!.querySelector('button')!;
    await act(async () =>
      card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    );
    const copyPath = document.querySelector<HTMLElement>('[role="menuitem"]');
    expect(copyPath?.textContent).toBe('Copy Path');
    await act(async () => copyPath!.click());
    expect(writeTextToClipboard).toHaveBeenLastCalledWith(path);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('confirms paths from the real provider initial subscription snapshot', async () => {
    fileSources.set(SIDE_SESSION.id, {
      provider: new CodeCollabSessionFileProvider({ files: [file('src/a.ts')] }),
      status: 'ready',
    });
    await renderSession(SIDE_SESSION, '`src/a.ts` and `missing/a.ts`');
    expect(container?.querySelector('button[title]')?.getAttribute('title')).toBe('src/a.ts');
    expect(container?.querySelector('code')?.textContent).toBe('missing/a.ts');
  });

  it('updates links from the provider subscription and releases it on session change', async () => {
    const listeners = new Set<(files: readonly SessionFileProviderEntry[]) => void>();
    const provider = createFakeSessionFileProvider();
    provider.subscribeFiles = (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };
    fileSources.set(SIDE_SESSION.id, { provider, status: 'ready' });
    await renderSession(SIDE_SESSION, '`src/a.ts`');
    expect(container?.querySelector('button[title]')).toBeNull();
    await act(async () => {
      for (const listener of listeners) listener([file('src/a.ts')]);
    });
    expect(container?.querySelector('button[title]')).not.toBeNull();
    await act(async () => {
      for (const listener of listeners) listener([]);
    });
    expect(container?.querySelector('button[title]')).toBeNull();
    expect(container?.querySelector('code')?.textContent).toBe('src/a.ts');
    await renderSession(ROOT_SESSION, '`src/a.ts`');
    expect(container?.querySelector('button[title]')).toBeNull();
    expect(container?.querySelector('code')?.textContent).toBe('src/a.ts');
    expect(listeners.size).toBe(0);
  });

  it('discards a late index list after switching sessions', async () => {
    let finish!: (files: readonly SessionFileProviderEntry[]) => void;
    const pending = new Promise<readonly SessionFileProviderEntry[]>((resolve) => {
      finish = resolve;
    });
    const provider = createFakeSessionFileProvider();
    provider.listFiles = () => pending;
    fileSources.set(SIDE_SESSION.id, { provider, status: 'ready' });
    await renderSession(SIDE_SESSION, '`src/a.ts`');
    await renderSession(ROOT_SESSION, '`src/a.ts`');
    await act(async () => finish([file('src/a.ts')]));
    expect(container?.querySelector('button[title]')).toBeNull();
    expect(container?.querySelector('code')?.textContent).toBe('src/a.ts');
  });

  it('keeps plain left-click in preview while Cmd+Click opens local file:/// links on macOS Electron', async () => {
    const store = createStore();
    const onAgentFileLinkClick = vi.fn();
    const href = 'file:///Users/dev/project/report.pdf';
    await act(async () => {
      root?.render(
        createElement(
          Provider,
          { store },
          createElement(
            SessionAgentFileLinkMenuProvider,
            { session: ROOT_SESSION },
            createElement(MarkdownRenderer, {
              text: `[report.pdf](${href})`,
              onAgentFileLinkClick,
            })
          )
        )
      );
      await Promise.resolve();
    });

    const link = container?.querySelector<HTMLButtonElement>(`button[title="${href}"]`);
    if (!link) throw new Error('file:/// link did not render');

    // Plain left-click keeps opening Lody's built-in preview.
    await act(async () => {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(onAgentFileLinkClick).toHaveBeenCalledTimes(1);
    expect(onAgentFileLinkClick).toHaveBeenLastCalledWith(href);
    expect(openLocalPath).not.toHaveBeenCalled();
    expect(launchLocalPath).not.toHaveBeenCalled();

    // Cmd+Click opens in system default app by default without opening preview.
    await act(async () => {
      link.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
      );
      await Promise.resolve();
    });
    expect(openLocalPath).toHaveBeenCalledTimes(1);
    expect(openLocalPath).toHaveBeenLastCalledWith('/Users/dev/project/report.pdf');
    expect(onAgentFileLinkClick).toHaveBeenCalledTimes(1);

    // Ctrl+Click and extra-modifier combos on macOS do not trigger external open.
    for (const init of [
      { ctrlKey: true },
      { metaKey: true, shiftKey: true },
      { metaKey: true, altKey: true },
      { metaKey: true, ctrlKey: true },
    ]) {
      await act(async () => {
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
        await Promise.resolve();
      });
    }
    expect(openLocalPath).toHaveBeenCalledTimes(1);
    expect(launchLocalPath).not.toHaveBeenCalled();
    expect(onAgentFileLinkClick).toHaveBeenCalledTimes(5);
  });

  it.each([
    {
      os: 'win32',
      href: 'file:///C:/Users/dev/report.pdf',
      expectedPath: 'C:/Users/dev/report.pdf',
    },
    {
      os: 'linux',
      href: 'file:///home/dev/report.pdf',
      expectedPath: '/home/dev/report.pdf',
    },
  ])(
    'uses Ctrl+Click on $os Electron and honors default-app, editor, and built-in preferences',
    async ({ os, href, expectedPath }) => {
      (window as { __LODY_PLATFORM__?: { os: string } }).__LODY_PLATFORM__ = { os };
      const store = createStore();
      const onAgentFileLinkClick = vi.fn();
      await act(async () => {
        root?.render(
          createElement(
            Provider,
            { store },
            createElement(
              SessionAgentFileLinkMenuProvider,
              { session: ROOT_SESSION },
              createElement(MarkdownRenderer, {
                text: `[report.pdf](${href})`,
                onAgentFileLinkClick,
              })
            )
          )
        );
        await Promise.resolve();
      });

      const link = container?.querySelector<HTMLButtonElement>(`button[title="${href}"]`);
      if (!link) throw new Error('file:/// link did not render');

      await act(async () => {
        link.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })
        );
        await Promise.resolve();
      });
      expect(openLocalPath).toHaveBeenCalledTimes(1);
      expect(openLocalPath).toHaveBeenLastCalledWith(expectedPath);
      expect(onAgentFileLinkClick).not.toHaveBeenCalled();

      // Meta+Click and Shift/Alt combos do not trigger external open on Windows/Linux.
      for (const init of [
        { metaKey: true },
        { ctrlKey: true, shiftKey: true },
        { ctrlKey: true, altKey: true },
      ]) {
        await act(async () => {
          link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
          await Promise.resolve();
        });
      }
      expect(openLocalPath).toHaveBeenCalledTimes(1);
      expect(launchLocalPath).not.toHaveBeenCalled();
      expect(onAgentFileLinkClick).toHaveBeenCalledTimes(3);

      // Selected editor preference invokes path launcher instead of default app or preview.
      await act(async () => {
        store.set(localFileLinkModifierActionAtom, 'editor');
      });
      await act(async () => {
        link.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })
        );
        await Promise.resolve();
      });
      expect(launchLocalPath).toHaveBeenCalledTimes(1);
      expect(launchLocalPath).toHaveBeenLastCalledWith(
        expect.objectContaining({ targetPath: expectedPath })
      );
      expect(openLocalPath).toHaveBeenCalledTimes(1);
      expect(onAgentFileLinkClick).toHaveBeenCalledTimes(3);

      // Built-in preview preference disables external open on Ctrl+Click.
      await act(async () => {
        store.set(localFileLinkModifierActionAtom, 'built-in');
      });
      await act(async () => {
        link.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })
        );
        await Promise.resolve();
      });
      expect(openLocalPath).toHaveBeenCalledTimes(1);
      expect(launchLocalPath).toHaveBeenCalledTimes(1);
      expect(onAgentFileLinkClick).toHaveBeenCalledTimes(4);
    }
  );

  it('never opens externally on modifier-click for remote sessions or non-Electron hosts', async () => {
    const href = 'file:///Users/dev/project/report.pdf';
    const onRemoteClick = vi.fn();
    await act(async () => {
      root?.render(
        createElement(
          Provider,
          null,
          createElement(
            SessionAgentFileLinkMenuProvider,
            { session: SIDE_SESSION },
            createElement(MarkdownRenderer, {
              text: `[report.pdf](${href})`,
              onAgentFileLinkClick: onRemoteClick,
            })
          )
        )
      );
      await Promise.resolve();
    });
    const remoteLink = container?.querySelector<HTMLButtonElement>(`button[title="${href}"]`);
    if (!remoteLink) throw new Error('Remote link did not render');
    await act(async () => {
      remoteLink.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
      );
      await Promise.resolve();
    });
    expect(onRemoteClick).toHaveBeenCalledWith(href);
    expect(openLocalPath).not.toHaveBeenCalled();
    expect(launchLocalPath).not.toHaveBeenCalled();

    // Non-Electron (Web/mobile) host never opens externally even for matching machineId.
    (window as { __LODY_ELECTRON__?: boolean }).__LODY_ELECTRON__ = false;
    const onWebClick = vi.fn();
    await act(async () => {
      root?.render(
        createElement(
          Provider,
          null,
          createElement(
            SessionAgentFileLinkMenuProvider,
            { session: ROOT_SESSION },
            createElement(MarkdownRenderer, {
              text: `[report.pdf](${href})`,
              onAgentFileLinkClick: onWebClick,
            })
          )
        )
      );
      await Promise.resolve();
    });
    const webLink = container?.querySelector<HTMLButtonElement>(`button[title="${href}"]`);
    if (!webLink) throw new Error('Web link did not render');
    await act(async () => {
      webLink.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
      );
      await Promise.resolve();
    });
    expect(onWebClick).toHaveBeenCalledWith(href);
    expect(openLocalPath).not.toHaveBeenCalled();
    expect(launchLocalPath).not.toHaveBeenCalled();
  });
});
