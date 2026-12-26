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

  beforeEach(async () => {
    await initI18n('en');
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

  const renderWithStore = async (
    session: SessionMeta,
    text: string,
    options: {
      store?: ReturnType<typeof createStore>;
      onAgentFileLinkClick?: (href: string) => void;
    } = {}
  ) => {
    await act(async () => {
      root?.render(
        <Provider store={options.store}>
          <SessionAgentFileLinkMenuProvider session={session}>
            <MarkdownRenderer text={text} onAgentFileLinkClick={options.onAgentFileLinkClick} />
          </SessionAgentFileLinkMenuProvider>
        </Provider>
      );
      await Promise.resolve();
    });
  };

  const clickLink = async (selector: string, init: MouseEventInit = {}) => {
    const link = container?.querySelector<HTMLButtonElement>(selector);
    if (!link) throw new Error(`Link not found: ${selector}`);
    await act(async () => {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
      await Promise.resolve();
    });
  };

  it('keeps plain left-click in preview while Cmd+Click opens local file:/// links on macOS Electron', async () => {
    const store = createStore();
    const onAgentFileLinkClick = vi.fn();
    const href = 'file:///Users/dev/project/report.pdf';
    await renderWithStore(ROOT_SESSION, `[report.pdf](${href})`, { store, onAgentFileLinkClick });

    await clickLink(`button[title="${href}"]`);
    expect(onAgentFileLinkClick).toHaveBeenCalledTimes(1);
    expect(onAgentFileLinkClick).toHaveBeenLastCalledWith(href);
    expect(openLocalPath).not.toHaveBeenCalled();

    await clickLink(`button[title="${href}"]`, { metaKey: true });
    expect(openLocalPath).toHaveBeenCalledTimes(1);
    expect(openLocalPath).toHaveBeenLastCalledWith('/Users/dev/project/report.pdf');
    expect(onAgentFileLinkClick).toHaveBeenCalledTimes(1);

    for (const init of [
      { ctrlKey: true },
      { metaKey: true, shiftKey: true },
      { metaKey: true, altKey: true },
      { metaKey: true, ctrlKey: true },
    ]) {
      await clickLink(`button[title="${href}"]`, init);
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
    { os: 'linux', href: 'file:///home/dev/report.pdf', expectedPath: '/home/dev/report.pdf' },
  ])(
    'uses Ctrl+Click on $os Electron and honors default-app, editor, and built-in preferences',
    async ({ os, href, expectedPath }) => {
      (window as { __LODY_PLATFORM__?: { os: string } }).__LODY_PLATFORM__ = { os };
      const store = createStore();
      const onAgentFileLinkClick = vi.fn();
      await renderWithStore(ROOT_SESSION, `[report.pdf](${href})`, { store, onAgentFileLinkClick });

      await clickLink(`button[title="${href}"]`, { ctrlKey: true });
      expect(openLocalPath).toHaveBeenCalledTimes(1);
      expect(openLocalPath).toHaveBeenLastCalledWith(expectedPath);
      expect(onAgentFileLinkClick).not.toHaveBeenCalled();

      for (const init of [
        { metaKey: true },
        { ctrlKey: true, shiftKey: true },
        { ctrlKey: true, altKey: true },
      ]) {
        await clickLink(`button[title="${href}"]`, init);
      }
      expect(openLocalPath).toHaveBeenCalledTimes(1);
      expect(onAgentFileLinkClick).toHaveBeenCalledTimes(3);

      await act(async () => store.set(localFileLinkModifierActionAtom, 'editor'));
      await clickLink(`button[title="${href}"]`, { ctrlKey: true });
      expect(launchLocalPath).toHaveBeenCalledTimes(1);
      expect(launchLocalPath).toHaveBeenLastCalledWith(
        expect.objectContaining({ targetPath: expectedPath })
      );
      expect(onAgentFileLinkClick).toHaveBeenCalledTimes(3);

      await act(async () => store.set(localFileLinkModifierActionAtom, 'built-in'));
      await clickLink(`button[title="${href}"]`, { ctrlKey: true });
      expect(openLocalPath).toHaveBeenCalledTimes(1);
      expect(launchLocalPath).toHaveBeenCalledTimes(1);
      expect(onAgentFileLinkClick).toHaveBeenCalledTimes(4);
    }
  );

  it('blocks remote sessions, non-Electron hosts, copy-only links, UNC/device paths, and additional multi-repo mounts', async () => {
    const href = 'file:///Users/dev/project/report.pdf';
    const onRemote = vi.fn();
    await renderWithStore(SIDE_SESSION, `[report.pdf](${href})`, {
      onAgentFileLinkClick: onRemote,
    });
    await clickLink(`button[title="${href}"]`, { metaKey: true });
    expect(onRemote).toHaveBeenCalledWith(href);

    // Copy-only links (no onAgentFileLinkClick) copy path instead of launching external apps.
    await renderWithStore(ROOT_SESSION, `[report.pdf](${href})`);
    await clickLink(`button[title="${href}"]`, { metaKey: true });
    expect(writeTextToClipboard).toHaveBeenLastCalledWith('/Users/dev/project/report.pdf');

    // Encoded/raw UNC network and Windows device paths never reach Electron IPC.
    (window as { __LODY_PLATFORM__?: { os: string } }).__LODY_PLATFORM__ = { os: 'win32' };
    const store = createStore();
    for (const [mdHref, expected] of [
      [
        'file:///%5C%5Cattacker.example%5Cshare%5Creport.pdf',
        'file:///%5C%5Cattacker.example%5Cshare%5Creport.pdf',
      ],
      [
        'file:///%2F%2Fattacker.example%2Fshare%2Freport.pdf',
        'file:///%2F%2Fattacker.example%2Fshare%2Freport.pdf',
      ],
      [
        'file:///%5C%5C%3F%5CC:/Users/dev/report.pdf',
        'file:///%5C%5C%3F%5CC:/Users/dev/report.pdf',
      ],
      [
        '\\\\\\\\attacker.example\\\\share\\\\report.pdf',
        '%5C%5Cattacker.example%5Cshare%5Creport.pdf',
      ],
    ] as const) {
      const onPreview = vi.fn();
      await renderWithStore(ROOT_SESSION, `[x](${mdHref})`, {
        store,
        onAgentFileLinkClick: onPreview,
      });
      await clickLink('button[title]', { ctrlKey: true });
      expect(onPreview).toHaveBeenCalledWith(expected);
    }

    // Multi-repo additional member display path stays on built-in preview instead of wrong main-root path.
    const multiRepoSession = {
      ...ROOT_SESSION,
      id: 'root-multi-repo',
      projectRun: {
        id: 'run-1',
        name: 'Shop',
        root: 'project-shop-run-1',
        members: {
          docs: {
            o: 1,
            access: 'additional',
            src: { kind: 'local', machineId: ROOT_SESSION.machineId, localProjectId: 'docs' },
            placement: { kind: 'root', dir: 'docs' },
            path: 'docs',
            base: 'HEAD',
          },
        },
      },
    } as unknown as SessionMeta;
    fileSources.set(multiRepoSession.id, {
      provider: createFakeSessionFileProvider({ files: [file('docs/guide/intro.md')] }),
      status: 'ready',
    });
    const onMultiRepo = vi.fn();
    await renderWithStore(multiRepoSession, '[intro](docs/guide/intro.md)', {
      store,
      onAgentFileLinkClick: onMultiRepo,
    });
    await clickLink('button[title="docs/guide/intro.md"]', { ctrlKey: true });
    expect(onMultiRepo).toHaveBeenCalledWith('docs/guide/intro.md');

    // Non-Electron (Web/mobile) host never opens externally even on matching machineId.
    (window as { __LODY_ELECTRON__?: boolean }).__LODY_ELECTRON__ = false;
    const onWeb = vi.fn();
    await renderWithStore(ROOT_SESSION, `[report.pdf](${href})`, { onAgentFileLinkClick: onWeb });
    await clickLink(`button[title="${href}"]`, { ctrlKey: true });
    expect(onWeb).toHaveBeenCalledWith(href);

    expect(openLocalPath).not.toHaveBeenCalled();
    expect(launchLocalPath).not.toHaveBeenCalled();
  });

  it('handles empty/pending editor probes without launching uninstalled or unrelated custom launchers and keeps context identity stable', async () => {
    const store = createStore();
    store.set(localFileLinkModifierActionAtom, 'editor');
    const href = 'file:///C:/Users/dev/report.pdf';

    // (a) Completed empty probe falls back cleanly to built-in preview (0 launchLocalPath calls).
    localHomeDir = 'C:/Users/dev';
    (window as { __LODY_PLATFORM__?: { os: string } }).__LODY_PLATFORM__ = { os: 'win32' };
    probePathLaunchers.mockResolvedValueOnce({ availableIds: [] });
    const onFallback = vi.fn();
    await renderWithStore(ROOT_SESSION, `[report.pdf](${href})`, {
      store,
      onAgentFileLinkClick: onFallback,
    });
    await clickLink(`button[title="${href}"]`, { ctrlKey: true });
    expect(launchLocalPath).not.toHaveBeenCalled();
    expect(onFallback).toHaveBeenCalledWith(href);

    // (b) Pending probe with an unselected custom launcher never promotes the unrelated custom launcher.
    writeStoredPathLauncherPreference({
      selectedLauncherId: 'vscode',
      customLaunchers: [{ id: 'phpstorm', label: 'PhpStorm', commandTemplate: 'phpstorm {path}' }],
    });
    probePathLaunchers.mockImplementationOnce(() => new Promise(() => {}));
    const onPending = vi.fn();
    await renderWithStore(ROOT_SESSION, `[report.pdf](${href})`, {
      store,
      onAgentFileLinkClick: onPending,
    });
    await clickLink(`button[title="${href}"]`, { ctrlKey: true });
    expect(launchLocalPath).toHaveBeenCalledTimes(1);
    expect(launchLocalPath).toHaveBeenLastCalledWith(
      expect.objectContaining({ launcherId: 'vscode', targetPath: 'C:/Users/dev/report.pdf' })
    );

    // (c) Context callback identity stays referentially stable when session.title changes.
    const seen: unknown[] = [];
    function Capture() {
      seen.push(useContext(AgentFileLinkModifierClickContext));
      return null;
    }
    await act(async () => {
      root?.render(
        <Provider store={store}>
          <SessionAgentFileLinkMenuProvider session={{ ...ROOT_SESSION, title: 'First' }}>
            <Capture />
          </SessionAgentFileLinkMenuProvider>
        </Provider>
      );
    });
    await act(async () => {
      root?.render(
        <Provider store={store}>
          <SessionAgentFileLinkMenuProvider session={{ ...ROOT_SESSION, title: 'Renamed' }}>
            <Capture />
          </SessionAgentFileLinkMenuProvider>
        </Provider>
      );
    });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.at(-1)).toBe(seen[0]);
  });
});
