// @vitest-environment jsdom
import { CodeCollabSessionFileProvider } from '../src/lib/code-collab-session-file-provider';

import { act, createElement, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { atom, createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let localMachineId: string | null = 'machine-local';
let localHomeDir: string | null = '/Users/dev';
vi.mock('../src/atoms/local-probe', () => ({
  localHomeDirAtom: atom(() => localHomeDir),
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
      approvePathLauncher: async () => ({ approved: true }),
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
import { getSessionRoomId, type SessionMeta } from '@lody/shared';
import { sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { localFileLinkModifierActionAtom } from '../src/atoms/settings';
import {
  AgentFileLinkModifierClickContext,
  MarkdownRenderer,
} from '../src/components/ai-gui/markdown-renderer';
import {
  DEFAULT_PATH_LAUNCHER_PREFERENCE,
  writeStoredPathLauncherPreference,
} from '../src/lib/session-path-launchers';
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
  let store: ReturnType<typeof createStore>;
  const preview = vi.fn();

  beforeEach(async () => {
    await initI18n('en');
    store = createStore();
    preview.mockClear();
    localMachineId = ROOT_SESSION.machineId;
    localHomeDir = '/Users/dev';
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
    vi.unstubAllGlobals();
    delete (window as { __LODY_ELECTRON__?: boolean }).__LODY_ELECTRON__;
    delete (window as { __LODY_PLATFORM__?: { os: string } }).__LODY_PLATFORM__;
    writeStoredPathLauncherPreference(DEFAULT_PATH_LAUNCHER_PREFERENCE);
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

  const renderSession = async (
    session: SessionMeta,
    text: string,
    onAgentFileLinkClick?: (href: string) => void
  ) => {
    await act(async () =>
      root?.render(
        createElement(
          Provider,
          { store },
          createElement(
            SessionAgentFileLinkMenuProvider,
            { session },
            createElement(MarkdownRenderer, { text, onAgentFileLinkClick })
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

  const ctrl = { ctrlKey: true };
  const cmd = { metaKey: true };
  const showLink = (href: string, session = ROOT_SESSION, copyOnly = false) =>
    renderSession(session, `[report.pdf](${href})`, copyOnly ? undefined : preview);
  const click = async (init: MouseEventInit, selector = 'button[title]') => {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...init });
    await act(async () => container!.querySelector(selector)!.dispatchEvent(event));
  };

  it.each([
    ['darwin', '/Users/dev/project/report.pdf'],
    ['win32', 'C:/Users/dev/report.pdf'],
    ['linux', '/home/dev/report.pdf'],
  ])('honors modifier and preview preferences on %s', async (os, targetPath) => {
    vi.stubGlobal('__LODY_PLATFORM__', { os });
    const href = os === 'win32' ? `file:///${targetPath}` : `file://${targetPath}`;
    const selector = `button[title="${href}"]`;
    const [trigger, other] = os === 'darwin' ? [cmd, ctrl] : [ctrl, cmd];
    const ignored = [
      {},
      other,
      { ...trigger, shiftKey: true },
      { ...trigger, altKey: true },
      { ...cmd, ...ctrl },
    ];
    await showLink(href);
    for (const init of ignored) await click(init, selector);
    expect(openLocalPath).not.toHaveBeenCalled();
    expect(preview).toHaveBeenCalledTimes(ignored.length);

    await click(trigger, selector);
    expect(openLocalPath).toHaveBeenCalledTimes(1);
    expect(openLocalPath).toHaveBeenLastCalledWith(targetPath);
    await act(async () => store.set(localFileLinkModifierActionAtom, 'editor'));
    await click(trigger, selector);
    expect(launchLocalPath).toHaveBeenCalledWith(expect.objectContaining({ targetPath }));
    await act(async () => store.set(localFileLinkModifierActionAtom, 'built-in'));
    await click(trigger, selector);
    expect(openLocalPath).toHaveBeenCalledTimes(1);
    expect(launchLocalPath).toHaveBeenCalledTimes(1);
    expect(preview).toHaveBeenCalledTimes(ignored.length + 1);
  });

  it('keeps remote, copy-only, UNC/device, multi-repo and web links off the host', async () => {
    const href = 'file:///Users/dev/project/report.pdf';
    const expectPreview = async (link: string, session = ROOT_SESSION, expected = link) => {
      await showLink(link, session);
      await click(session === SIDE_SESSION ? cmd : ctrl);
      expect(preview).toHaveBeenLastCalledWith(expected);
      preview.mockClear();
    };
    await expectPreview(href, SIDE_SESSION);
    await showLink(href, ROOT_SESSION, true);
    await click(cmd);
    expect(writeTextToClipboard).toHaveBeenLastCalledWith('/Users/dev/project/report.pdf');

    vi.stubGlobal('__LODY_PLATFORM__', { os: 'win32' });
    for (const link of [
      'file:///%5C%5Cattacker.example%5Cshare%5Creport.pdf',
      'file:///%2F%2Fattacker.example%2Fshare%2Freport.pdf',
      'file:///%5C%5C%3F%5CC:/Users/dev/report.pdf',
      '%5C%5Cwsl.localhost%5C..%5Creport.pdf',
    ])
      await expectPreview(link);
    await expectPreview(
      '\\\\\\\\attacker.example\\\\share\\\\report.pdf',
      ROOT_SESSION,
      '%5C%5Cattacker.example%5Cshare%5Creport.pdf'
    );

    const path = 'docs/guide/intro.md';
    const members = {
      app: { access: 'worktree', path: 'app' },
      docs: { access: 'additional', path: 'docs' },
    };
    const parent = { ...ROOT_SESSION, projectRun: { members } } as unknown as SessionMeta;
    store.set(sessionMetaCacheAtom, { [getSessionRoomId(parent.id)]: parent });
    for (const target of [
      parent,
      { ...ROOT_SESSION, id: SIDE_SESSION.id, parentSessionId: parent.id },
    ]) {
      fileSources.set(target.id, {
        provider: createFakeSessionFileProvider({ files: [file(path)] }),
        status: 'ready',
      });
      await expectPreview(path, target);
      expect((await openContextMenu(container!)).textContent).toBe('Copy Path');
      await closeContextMenu();
    }
    vi.stubGlobal('__LODY_ELECTRON__', false);
    await expectPreview(href);
    expect(openLocalPath).not.toHaveBeenCalled();
    expect(launchLocalPath).not.toHaveBeenCalled();
  });

  it('uses the installed editor shown in the menu for a WSL file when VS Code is absent', async () => {
    vi.stubGlobal('__LODY_PLATFORM__', { os: 'win32' });
    localHomeDir = 'C:/Users/dev';
    probePathLaunchers.mockResolvedValueOnce({ availableIds: ['cursor'] });
    store.set(localFileLinkModifierActionAtom, 'editor');
    await showLink('%5C%5Cwsl.localhost%5CUbuntu%5Chome%5Cdev%5Creport.pdf');
    expect((await openContextMenu(container!)).textContent).toContain('Open in Cursor');
    await closeContextMenu();
    await click(ctrl);
    const targetPath = '//wsl.localhost/Ubuntu/home/dev/report.pdf';
    const expected = { launcherId: 'cursor', targetKind: 'file', targetPath };
    expect(launchLocalPath).toHaveBeenCalledWith(expected);
    expect(preview).not.toHaveBeenCalled();
  });

  it.each([
    ['win32', 'C:/Users/dev', 'phpstorm', 'empty'],
    ['linux', '/home/dev', 'webstorm', 'pending'],
  ] as const)('respects the editor choice on %s', async (os, home, id, probe) => {
    vi.stubGlobal('__LODY_PLATFORM__', { os });
    localHomeDir = home;
    store.set(localFileLinkModifierActionAtom, 'editor');
    const customLaunchers = [{ id, label: id, commandTemplate: `${id} {path}` }];
    writeStoredPathLauncherPreference({ selectedLauncherId: 'vscode', customLaunchers });
    if (probe === 'empty') probePathLaunchers.mockResolvedValueOnce({ availableIds: [] });
    else probePathLaunchers.mockImplementationOnce(() => new Promise(() => {}));
    const targetPath = `${home}/report.pdf`;
    const href = os === 'win32' ? `file:///${targetPath}` : `file://${targetPath}`;
    await showLink(href);
    await click(ctrl);
    if (probe === 'empty') {
      expect(launchLocalPath).not.toHaveBeenCalled();
      expect(preview).toHaveBeenCalledWith(href);
      await act(async () =>
        writeStoredPathLauncherPreference({ selectedLauncherId: `custom:${id}`, customLaunchers })
      );
      await click(ctrl);
    }
    expect(launchLocalPath).toHaveBeenCalledTimes(1);
    const launcherId = probe === 'empty' ? `custom:${id}` : 'vscode';
    const expected = expect.objectContaining({ launcherId, targetPath });
    expect(launchLocalPath).toHaveBeenLastCalledWith(expected);
  });

  it('keeps modifier context identity stable across title changes', async () => {
    store.set(localFileLinkModifierActionAtom, 'editor');
    const seen: unknown[] = [];
    const Capture = () => (seen.push(useContext(AgentFileLinkModifierClickContext)), null);
    for (const title of ['First', 'Renamed']) {
      await act(async () => {
        root?.render(
          <Provider store={store}>
            <SessionAgentFileLinkMenuProvider session={{ ...ROOT_SESSION, title }}>
              <Capture />
            </SessionAgentFileLinkMenuProvider>
          </Provider>
        );
      });
    }
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.at(-1)).toBe(seen[0]);
  });
});
