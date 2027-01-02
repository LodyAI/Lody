// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  type CodeCollabV2FileDigest,
  type CodeCollabV2SaveTextResponse,
  type FilePreviewV3Response,
  filePreviewV3Error,
  getLodyMachinePresenceKey,
  getMachineRoomId,
  getServerNow,
  type LodyPresenceInstanceId,
  type MachineId,
  type MachineMeta,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, type TestContext, vi } from 'vitest';
import { Provider, createStore } from 'jotai';
import {
  SessionFileContentView,
  type SessionFileSaveViewState,
} from '../src/components/sessions/session-file-content-view';
import { SessionFileQuickOpen } from '../src/components/sessions/session-file-quick-open';
import { PagedFileViewer } from '../src/components/sessions/paged-file-viewer';
import { PlatformContext } from '@lody/platform/react';
import { TEST_CLOUD_PLATFORM } from './test-platform';
import { createFrameHarness } from './support/scroll-frame-harness';
import { createTestI18n, withTestI18n } from './test-i18n';
import { setWorkspaceContextAtom } from '../src/atoms/workspace-context';
import { settingsActiveTabAtom, settingsDialogOpenAtom } from '../src/atoms';
import { ForceMobileLayoutProvider } from '../src/hooks/use-mobile';
import {
  TEST_DIGEST_1 as DIGEST_1,
  TEST_DIGEST_2 as DIGEST_2,
  createCodeCollabRuntime as createRuntime,
  previewOk,
  textResult,
} from './code-collab-test-helpers';
import { createFakeSessionFileProvider } from '../src/lib/session-file-provider';
import {
  CodeCollabSessionFileProvider,
  createCodeCollabSessionFileProviderTextState,
  type CodeCollabSessionFileProviderRuntime,
} from '../src/lib/code-collab-session-file-provider';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { lodyPresenceStatesAtom, lodyPresenceSyncStateAtom } from '../src/atoms/presence';
import { localProbeResultAtom } from '../src/atoms/local-probe';

import { Tooltip } from '@lody/ui/tooltip';
import { useSessionFileActions } from '../src/hooks/use-session-file-actions';
import { SessionFileActionsMenu } from '../src/components/sessions/session-file-actions-menu';
import { DiffFileHeaderActions } from '../src/ui/diff-viewer/diff-file-header-actions';
import { DetachedPanelWindowPortal } from '../src/components/sessions/side-panel/detached-panel-window';
import { __resetFileViewerViewStateCacheForTests } from '../src/components/sessions/side-panel/file-viewer-view-state-cache';
import { SESSION_DEEP_LINK_EVENT } from '../src/lib/session-deep-link';

const i18n = createTestI18n();

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  useRouter: () => ({ navigate: vi.fn() }),
}));

function createClipboard() {
  return {
    text: '',
    async writeText(text: string) {
      this.text = text;
    },
  };
}

const mainClipboard = createClipboard();
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
beforeAll(() => {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: mainClipboard });
});
afterAll(() => {
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
});

function createPanelWindow(onTestFinished: TestContext['onTestFinished']) {
  const frame = document.createElement('iframe');
  document.body.appendChild(frame);
  onTestFinished(() => frame.remove());
  const popup = frame.contentDocument!.defaultView!;
  popup.focus = () => {};
  const clipboard = createClipboard();
  Object.defineProperty(popup.navigator, 'clipboard', { value: clipboard });
  const button = (label: string) =>
    popup.document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  return { popup, clipboard, button };
}

const saveBytesAsFile = vi.fn(async (..._args: unknown[]) => ({ saved: true }));
vi.mock('../src/lib/download-file', () => ({
  saveBytesAsFile: (...args: unknown[]) => saveBytesAsFile(...args),
}));

const monacoMockState = vi.hoisted(() => ({
  mountCount: 0,
  unmountCount: 0,
  emitInitialContentChange: false,
  onContentChange: undefined as ((text: string) => void) | undefined,
  readOnly: undefined as boolean | undefined,
  lastMountInitialText: undefined as string | undefined,
}));

vi.mock('../src/components/sessions/session-monaco-text-viewer', async () => {
  const React = await import('react');
  return {
    SessionMonacoTextViewer: (props: {
      readonly text: string;
      readonly onContentChange?: (text: string) => void;
      readonly readOnly?: boolean;
    }) => {
      monacoMockState.onContentChange = props.onContentChange;
      monacoMockState.readOnly = props.readOnly;
      React.useEffect(() => {
        monacoMockState.mountCount += 1;
        monacoMockState.lastMountInitialText = props.text;
        if (monacoMockState.emitInitialContentChange) {
          props.onContentChange?.(props.text);
        }
        return () => {
          monacoMockState.unmountCount += 1;
        };
        // This mock models Monaco's mount lifecycle. Tests toggle the
        // initial emission flag to catch accidental open-as-edit saves.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
      return React.createElement('div', {
        'data-testid': 'monaco-viewer',
        'data-text': props.text,
      });
    },
  };
});

vi.mock('../src/components/sessions/managed-preview-surface', async () => {
  const React = await import('react');
  return {
    ManagedPreviewSurface: (props: {
      readonly viewerUrl: string;
      readonly documentHtml?: string;
      readonly command?: { readonly id: number };
    }) =>
      React.createElement('div', {
        'data-testid': 'managed-html-preview',
        'data-viewer-url': props.viewerUrl,
        'data-document-html': props.documentHtml,
        'data-command-id': props.command?.id,
      }),
  };
});

const installCredentiallessIframeSupportForTest = () => {
  Object.defineProperty(HTMLIFrameElement.prototype, 'credentialless', {
    configurable: true,
    value: false,
    writable: true,
  });
};

beforeAll(installCredentiallessIframeSupportForTest);

afterAll(() => {
  delete (HTMLIFrameElement.prototype as HTMLIFrameElement & { credentialless?: boolean })
    .credentialless;
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom does not implement object URLs; stub them for the image preview path.
let objectUrlSeq = 0;
if (typeof URL.createObjectURL !== 'function') {
  URL.createObjectURL = () => `blob:mock/${(objectUrlSeq += 1)}`;
}
if (typeof URL.revokeObjectURL !== 'function') {
  URL.revokeObjectURL = () => undefined;
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let currentStore: ReturnType<typeof createStore> | null = null;

afterEach(() => {
  if (root && container) {
    act(() => {
      root?.unmount();
    });
  }
  root = null;
  currentStore = null;
  container?.remove();
  container = null;
  monacoMockState.mountCount = 0;
  monacoMockState.unmountCount = 0;
  monacoMockState.emitInitialContentChange = false;
  monacoMockState.onContentChange = undefined;
  monacoMockState.readOnly = undefined;
  mainClipboard.text = '';
  sharedCodeCollabTextState = createCodeCollabSessionFileProviderTextState();
  __resetFileViewerViewStateCacheForTests();
  delete window.__LODY_ELECTRON__;
  delete window.ipc;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type RenderOptions = {
  /** Machine liveness comes from ephemeral presence. Defaults to online. */
  readonly machineOnline?: boolean;
  readonly localMachine?: boolean;
  readonly workspacePath?: string;
};

function createMachineMeta(): MachineMeta {
  return {
    id: session.machineId,
    name: 'Test machine',
    cliVersion: '0.56.0',
    os: 'macOS',
    sessions: [],
    raceLimits: {},
    needToArchiveSessions: {},
    needToDeleteSessions: {},
  };
}

async function render(node: ReactNode, options: RenderOptions = {}): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const store = createStore();
  currentStore = store;
  store.set(machineMetaCacheAtom, {
    [getMachineRoomId(session.machineId)]: {
      ...createMachineMeta(),
      workspacePaths: options.workspacePath ? { [session.id]: options.workspacePath } : {},
    },
  });
  store.set(lodyPresenceSyncStateAtom, 'synced');
  if (options.localMachine === true) {
    store.set(localProbeResultAtom, { ok: true, machineId: session.machineId });
  }
  if (options.machineOnline ?? true) {
    store.set(lodyPresenceStatesAtom, {
      [getLodyMachinePresenceKey(session.machineId, 'test-instance' as LodyPresenceInstanceId)]: {
        kind: 'machine',
        machineId: session.machineId,
        instanceId: 'test-instance' as LodyPresenceInstanceId,
        updatedAt: getServerNow(),
      },
    });
  }
  await rerender(node);
  return container;
}

async function rerender(node: ReactNode): Promise<void> {
  if (!currentStore) {
    throw new Error('Test render store is not initialized.');
  }
  await act(async () => {
    root?.render(
      createElement(
        Provider,
        { store: currentStore },
        createElement(Tooltip.Provider, null, withTestI18n(node, i18n))
      )
    );
  });
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function waitForRealTimer(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function clickSave(view: HTMLElement): Promise<void> {
  const saveButton = view.querySelector('button[aria-label="Save"]') as HTMLButtonElement | null;
  expect(saveButton).not.toBeNull();
  await act(async () => {
    saveButton?.click();
    await Promise.resolve();
  });
}

const session = {
  id: 'session-file-content-view-test' as SessionId,
  machineId: 'machine-1' as MachineId,
  userId: 'user-1',
  title: 'Session file content view test',
  status: { type: 'running' },
  createdAt: '2026-05-20T00:00:00.000Z',
  cliType: 'codex',
  agentType: 'codex',
} satisfies SessionMeta;

function createCodeCollabRuntime(
  overrides: Partial<CodeCollabSessionFileProviderRuntime> = {}
): CodeCollabSessionFileProviderRuntime {
  return createRuntime({
    sessionId: session.id,
    previewFile: vi.fn(
      async (path: string, knownDigest?: string): Promise<FilePreviewV3Response> =>
        knownDigest === DIGEST_1
          ? { status: 'unchanged', v: 3, path, digest: DIGEST_1, sizeBytes: 14 }
          : previewOk('let value = 1;', DIGEST_1, path)
    ),
    ...overrides,
  });
}

function createCodeCollabProvider(runtime: CodeCollabSessionFileProviderRuntime) {
  return new CodeCollabSessionFileProvider({
    runtime,
    role: 'write',
    fileTree: { 'src/live.ts': true },
    textState: sharedCodeCollabTextState,
  });
}

let sharedCodeCollabTextState = createCodeCollabSessionFileProviderTextState();

function createEditableProvider() {
  return createFakeSessionFileProvider({
    files: [
      {
        path: 'src/live.ts',
        fileId: 't:live',
        kind: 'text',
        sourceState: 'live-collaborative',
      },
    ],
    snapshots: {
      'src/live.ts': { kind: 'text', text: 'let value = 1;' },
    },
  });
}

async function renderEditableProviderFile(
  provider = createEditableProvider(),
  options: RenderOptions = {}
): Promise<HTMLDivElement> {
  const view = await render(
    createElement(SessionFileContentView, {
      sessionId: session.id,
      session,
      filePath: 'src/live.ts',
      fileId: 't:live',
      fileProvider: provider,
      fileProviderPending: false,
      fileProviderRole: 'write',
      active: true,
    }),
    options
  );
  await flushMicrotasks();
  return view;
}

async function renderCodeCollabProviderFile(
  provider: CodeCollabSessionFileProvider,
  options: RenderOptions = {}
): Promise<HTMLDivElement> {
  const view = await render(
    createElement(SessionFileContentView, {
      sessionId: session.id,
      session,
      filePath: 'src/live.ts',
      fileId: 'src/live.ts',
      fileProvider: provider,
      fileProviderPending: false,
      fileProviderRole: 'write',
      active: true,
    }),
    options
  );
  await flushMicrotasks();
  return view;
}

function installFileListLayout(onTestFinished: TestContext['onTestFinished']) {
  const layout = createFrameHarness({
    viewportHeight: () => 200,
    scrollHeightOf: () => 200,
    sizeOf: () => 200,
  });
  onTestFinished(layout.restore);
  const scrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = () => {};
  onTestFinished(() => {
    Element.prototype.scrollIntoView = scrollIntoView;
  });
  return layout;
}

async function searchFiles(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('limits mounted Quick Open rows and finds files outside the visible window', async ({
  onTestFinished,
}) => {
  installFileListLayout(onTestFinished);
  const paths = Array.from({ length: 80 }, (_, index) => `src/file-${100 + index}.ts`);
  await render(
    <PlatformContext.Provider value={TEST_CLOUD_PLATFORM}>
      <SessionFileQuickOpen
        open
        fallbackPaths={paths}
        onOpenChange={() => {}}
        onOpenFile={() => {}}
      />
    </PlatformContext.Provider>
  );
  const dialog = document.querySelector('[role="dialog"]')!;
  const options = () => dialog.querySelectorAll('[role="option"]');
  expect(options().length).toBeGreaterThan(0);
  expect(options().length).toBeLessThan(paths.length);
  expect(dialog.textContent).toContain('80 files');
  expect(dialog.textContent).not.toContain('file-179.ts');
  const input = dialog.querySelector('input')!;
  await searchFiles(input, 'src/file-179');
  expect(options()).toHaveLength(1);
  expect([...dialog.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual([
    'file-179',
    'src',
  ]);
  await searchFiles(input, '');
  expect(options()[0]?.textContent).toContain('file-100.ts');
  expect(options().length).toBeLessThan(paths.length);
});

it('highlights file and directory matches, restores search focus and opens the selected path', async ({
  onTestFinished,
}) => {
  installFileListLayout(onTestFinished);
  const provider = createFakeSessionFileProvider({
    files: [
      { path: 'package.json', kind: 'text', sourceState: 'live-collaborative' },
      {
        path: 'src/ui.test/UI.test.ts',
        kind: 'text',
        sourceState: 'live-readonly',
        readonly: true,
      },
    ],
  });
  let opened: string | undefined;
  let open = true;
  await render(
    <PlatformContext.Provider value={TEST_CLOUD_PLATFORM}>
      <SessionFileQuickOpen
        open={open}
        provider={provider}
        onOpenChange={(value) => {
          open = value;
        }}
        onOpenFile={(path) => {
          opened = path;
        }}
      />
    </PlatformContext.Provider>
  );
  const dialog = document.querySelector('[role="dialog"]')!;
  const input = dialog.querySelector('input')!;
  const rows = () => [...dialog.querySelectorAll('[role="option"]')];
  expect(dialog.querySelector('button')).toBeNull();
  expect(rows()[0]?.textContent).toBe('package.json');
  expect(rows()[1]?.textContent).toContain('Read-only');
  expect(rows()[1]?.textContent).not.toContain('src/ui.test/UI.test.ts');
  expect(dialog.textContent).toContain('2 files');
  await searchFiles(input, 'ui.test');
  expect([...dialog.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual([
    'UI.test',
    'ui.test',
  ]);
  await act(async () =>
    dialog.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')!.click()
  );
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('');
  await searchFiles(input, '  [missing]  ');
  expect(dialog.textContent).toContain('No files matching “[missing]”');
  const clear = [...dialog.querySelectorAll('button')].find(
    (button) => button.textContent === 'Clear search'
  )!;
  await act(async () => clear.click());
  expect(document.activeElement).toBe(input);
  expect(rows()).toHaveLength(2);
  for (const key of ['ArrowDown', 'Enter']) {
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key }));
    });
  }
  expect(opened).toBe('src/ui.test/UI.test.ts');
  expect(open).toBe(false);
});

it('retries the current large-file page and keeps its row numbers out of selectable text', async ({
  onTestFinished,
}) => {
  const layout = installFileListLayout(onTestFinished);
  const pending = Promise.withResolvers<string>();
  let retry = false;
  const source = {
    sizeBytes: 3 * 1024 ** 3,
    pageBytes: 1024 ** 2,
    async readPage(page: number) {
      if (page === 0) return 'first page';
      if (!retry) throw new Error('read failed');
      return `page ${page + 1}\r\n${await pending.promise}`;
    },
  };
  const view = await render(<PagedFileViewer source={source} />);
  expect(view.textContent).toContain('3.00 GB');
  await act(async () =>
    view.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')!.click()
  );
  const alert = view.querySelector('[role="alert"]')!;
  expect(alert.textContent).toContain('This page couldn’t be loaded. The file may have changed.');
  expect(alert.textContent).toContain('Retry');
  retry = true;
  await act(async () => alert.querySelector('button')!.click());
  expect(view.querySelector('[role="alert"]')).toBeNull();
  expect(view.querySelector('[role="status"]')?.textContent).toContain('Loading file…');
  await act(async () => pending.resolve('second line'));
  act(() => {
    layout.frame();
  });
  const lines = [...view.querySelectorAll('[data-text-selectable]')];
  expect(lines.map((line) => line.textContent)).toEqual(['page 2', 'second line']);
  expect(lines.map((line) => line.previousElementSibling?.textContent)).toEqual(['1', '2']);
  expect(lines.map((line) => line.previousElementSibling?.getAttribute('aria-hidden'))).toEqual([
    'true',
    'true',
  ]);
});

describe('SessionFileContentView', () => {
  it('cancels a hidden preview and discards a late response before reopening', async () => {
    const path = 'photo.png';
    const pending = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<AbortSignal>();
    const provider = createFakeSessionFileProvider({
      files: [{ path, kind: 'binary', sourceState: 'live-readonly' }],
      snapshots: { [path]: { kind: 'binary', bytes: Uint8Array.of(137, 80, 78, 71) } },
    });
    const open = provider.openFile.bind(provider);
    provider.openFile = async (file, options) => {
      if (!options) throw new Error('Missing active preview signal');
      reading.resolve(options.previewSignal);
      await pending.promise;
      return open(file);
    };
    const file = (active: boolean) => (
      <SessionFileContentView
        sessionId={session.id}
        session={session}
        filePath={path}
        fileProvider={provider}
        fileProviderPending={false}
        active={active}
      />
    );
    const view = await render(file(true));
    const signal = await reading.promise;
    await rerender(file(false));
    expect(signal.aborted).toBe(true);
    await act(async () => pending.resolve());
    expect(view.querySelector('img')).toBeNull();
    await rerender(file(true));
    expect(view.querySelector('img')?.src).toMatch(/^blob:/);
  });

  it('offers billing only for a confirmed free Web preview refusal and opens the current workspace billing tab', async () => {
    const runtime = createCodeCollabRuntime({
      previewFile: async (path) =>
        filePreviewV3Error('too_large', { path, sizeBytes: 3 * 1024 * 1024 }),
      readFileChunk: async (path) => ({
        status: 'error',
        code: path === 'old.mp3' ? 'unsupported_protocol' : 'paid_plan_required',
      }),
    });
    const provider = createCodeCollabProvider(runtime);
    const file = (path: string, tier = 'free', mobile = false) => {
      const platform = {
        ...TEST_CLOUD_PLATFORM,
        cloudApi: {
          ...TEST_CLOUD_PLATFORM.cloudApi!,
          useQueryState: (operation: { name: string }, args: { workspaceId: string }) => ({
            data:
              operation.name === 'billing:getWorkspaceBillingEntitlement' &&
              args.workspaceId === 'preview-ws'
                ? {
                    effectivePlanTier: tier === 'pending' ? 'free' : tier,
                    checkoutPending: tier === 'pending',
                  }
                : undefined,
            error: null,
            retry: vi.fn(),
          }),
        } as typeof TEST_CLOUD_PLATFORM.cloudApi,
      };
      return (
        <PlatformContext.Provider value={platform}>
          <ForceMobileLayoutProvider force={mobile}>
            <SessionFileContentView
              sessionId={session.id}
              session={session}
              filePath={path}
              fileProvider={provider}
              fileProviderPending={false}
            />
          </ForceMobileLayoutProvider>
        </PlatformContext.Provider>
      );
    };
    const view = await render(file('mix.mp3'));
    const store = currentStore!;
    await act(async () => {
      store.set(setWorkspaceContextAtom, {
        workspaceId: 'preview-ws' as WorkspaceId,
        slug: 'preview',
      });
    });
    const upgrade = () =>
      Array.from(view.querySelectorAll('button')).find(
        (button) => button.textContent === 'Upgrade plan'
      );
    expect(view.textContent).toContain('Free workspaces can preview files up to 2 MB');
    expect(view.textContent).toContain('up to 100 MB');
    expect(upgrade()).toBeDefined();
    await act(async () => upgrade()?.click());
    expect(store.get(settingsDialogOpenAtom)).toBe(true);
    expect(store.get(settingsActiveTabAtom)).toBe('billing');
    await rerender(file('book.xlsx'));
    expect(view.textContent).toContain('up to 25 MB');
    for (const node of [
      file('old.mp3'),
      file('mix.mp3', 'plus'),
      file('mix.mp3', 'pending'),
      file('mix.mp3', 'free', true),
    ]) {
      await rerender(node);
      expect(view.textContent).toContain('File is too large to preview');
      expect(upgrade()).toBeUndefined();
    }
  });

  it('falls back to an idle same-machine github worktree when Code Collab is unavailable', async () => {
    const readSessionWorktreeFile = vi.fn(async () => ({
      path: 'README.md',
      content: '# Local worktree',
      truncated: false,
    }));
    Object.defineProperty(window, '__LODY_ELECTRON__', {
      configurable: true,
      value: true,
    });
    Object.defineProperty(window, 'ipc', {
      configurable: true,
      value: {
        invoke: async (channel: string, ...args: unknown[]) => {
          if (channel === 'localProjects.readSessionWorktreeFile') {
            return readSessionWorktreeFile(...args);
          }
          throw new Error(`unexpected invoke ${channel}`);
        },
        on: () => () => {},
        send: () => {},
      },
    });
    const githubSession = {
      ...session,
      status: { type: 'idle' },
      project: {
        kind: 'github',
        repoFullName: 'loro-dev/lody',
        branch: 'main',
      },
    } satisfies SessionMeta;

    const view = await render(
      createElement(SessionFileContentView, {
        sessionId: githubSession.id,
        session: githubSession,
        filePath: 'README.md',
        fileProvider: null,
        fileProviderPending: false,
        active: true,
      }),
      { localMachine: true }
    );
    await flushMicrotasks();

    // The viewer asks for the machine's whole read allowance rather than the
    // 64 KiB preview default, which used to truncate every larger file.
    expect(readSessionWorktreeFile).toHaveBeenCalledWith(
      'loro-dev/lody',
      githubSession.id,
      'README.md',
      { maxBytes: 5 * 1024 * 1024 }
    );
    expect(view.textContent).toContain('Local worktree');
    expect(view.querySelector('[data-testid="monaco-viewer"]')).toBeNull();
    expect(view.textContent).not.toContain('Local project is unavailable');
  });

  it('shows unsaved dirty state without live sync in the bottom status bar', async () => {
    vi.useFakeTimers();
    const provider = createEditableProvider();
    provider.updateLiveText = vi.fn(() => new Promise<void>(() => undefined));
    const view = await renderEditableProviderFile(provider);

    await act(async () => {
      monacoMockState.onContentChange?.('let value = 2;');
    });
    await act(async () => {
      vi.advanceTimersByTime(8);
      await Promise.resolve();
    });

    expect(view.textContent).toContain('Unsaved');
    expect(view.textContent).not.toContain('Syncing live');
    expect(provider.updateLiveText).not.toHaveBeenCalled();
  });

  it('clears the toolbar and tab dirty state on undo and retains redo protection', async () => {
    const provider = createEditableProvider();
    const states: SessionFileSaveViewState[] = [];
    const view = await render(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'src/live.ts',
        fileId: 't:live',
        fileProvider: provider,
        fileProviderPending: false,
        fileProviderRole: 'write',
        onSaveStateChange: (state) => states.push(state),
      })
    );
    const save = view.querySelector('button[aria-label="Save"]') as HTMLButtonElement;
    const refresh = view.querySelector('button[aria-label="Refresh"]') as HTMLButtonElement;
    await act(async () => monacoMockState.onContentChange?.('let value = 2;'));
    expect(states.at(-1)).toMatchObject({ dirty: true, canSave: true });
    await act(async () => monacoMockState.onContentChange?.('let value = 1;'));
    expect(view.textContent).not.toContain('Unsaved');
    expect(save.disabled).toBe(true);
    expect(refresh.disabled).toBe(false);
    expect(states.at(-1)).toMatchObject({ dirty: false, canSave: false });
    await act(async () => monacoMockState.onContentChange?.('let value = 2;'));
    expect(view.textContent).toContain('Unsaved');
    expect(save.disabled).toBe(false);
    expect(refresh.disabled).toBe(true);
    expect(states.at(-1)).toMatchObject({ dirty: true, canSave: true });
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it('does not replace dirty provider text or save base digest after provider rebuild', async () => {
    const firstRuntime = createCodeCollabRuntime();
    const saveText = vi
      .fn<CodeCollabSessionFileProviderRuntime['saveText']>()
      .mockResolvedValueOnce({
        status: 'ok',
        path: 'src/live.ts',
        digest: `sha256:${'3'.repeat(64)}` as CodeCollabV2FileDigest,
        rawBytes: 15,
      } satisfies CodeCollabV2SaveTextResponse);
    const secondRuntime = createCodeCollabRuntime({
      refreshText: vi.fn(async () =>
        textResult('updated', 'let value = 2;', DIGEST_2, 'src/live.ts')
      ),
      saveText,
    });
    const firstProvider = createCodeCollabProvider(firstRuntime);
    const secondProvider = createCodeCollabProvider(secondRuntime);
    const view = await renderCodeCollabProviderFile(firstProvider);

    await act(async () => {
      monacoMockState.onContentChange?.('let value = 10;');
    });
    expect(view.textContent).toContain('Unsaved');
    await rerender(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'src/live.ts',
        fileId: 'src/live.ts',
        fileProvider: secondProvider,
        fileProviderPending: false,
        fileProviderRole: 'write',
        active: true,
      })
    );
    await flushMicrotasks();

    // A dirty editor must not be re-read at all; only the change check runs.
    expect(secondRuntime.previewFile).not.toHaveBeenCalled();
    expect(secondRuntime.refreshText).toHaveBeenCalledWith('src/live.ts', DIGEST_1);
    expect(view.textContent).toContain('External change detected');

    await clickSave(view);
    await flushMicrotasks();

    expect(saveText).toHaveBeenCalledWith(
      'src/live.ts',
      DIGEST_1,
      { encoding: 'plain', text: 'let value = 10;', rawBytes: 15 },
      { encoding: 'utf8', eol: 'lf' }
    );
    expect(saveText).not.toHaveBeenCalledWith(
      'src/live.ts',
      DIGEST_2,
      expect.anything(),
      expect.anything()
    );
  });

  it('refreshes clean provider text after provider rebuild', async () => {
    const firstRuntime = createCodeCollabRuntime();
    const secondRuntime = createCodeCollabRuntime({
      previewFile: vi.fn(async () => previewOk('let value = 2;', DIGEST_2, 'src/live.ts')),
    });
    const firstProvider = createCodeCollabProvider(firstRuntime);
    const secondProvider = createCodeCollabProvider(secondRuntime);
    const view = await renderCodeCollabProviderFile(firstProvider);
    expect(view.querySelector('[data-testid="monaco-viewer"]')?.getAttribute('data-text')).toBe(
      'let value = 1;'
    );

    await rerender(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'src/live.ts',
        fileId: 'src/live.ts',
        fileProvider: secondProvider,
        fileProviderPending: false,
        fileProviderRole: 'write',
        active: true,
      })
    );
    await flushMicrotasks();

    expect(secondRuntime.previewFile).toHaveBeenCalledWith('src/live.ts', DIGEST_1);
    expect(view.querySelector('[data-testid="monaco-viewer"]')?.getAttribute('data-text')).toBe(
      'let value = 2;'
    );
  });

  it('unsubscribes provider live text without discarding pending edits when a tab is inactive', async () => {
    const provider = createFakeSessionFileProvider({
      files: [
        {
          path: 'src/live.ts',
          fileId: 't:live',
          kind: 'text',
          sourceState: 'live-collaborative',
        },
      ],
      snapshots: {
        'src/live.ts': { kind: 'text', text: 'let value = 1;' },
      },
    });
    const unsubscribe = vi.fn();
    const subscribeText = vi.fn(() => unsubscribe);
    provider.subscribeText = subscribeText;
    provider.updateLiveText = vi.fn(async () => undefined);
    const saveText = vi.spyOn(provider, 'saveText');

    await render(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'src/live.ts',
        fileId: 't:live',
        fileProvider: provider,
        fileProviderPending: false,
        fileProviderRole: 'write',
        active: true,
      })
    );
    await flushMicrotasks();

    expect(subscribeText).toHaveBeenCalledTimes(1);
    expect(subscribeText).toHaveBeenCalledWith('t:live', expect.any(Function));
    await act(async () => {
      monacoMockState.onContentChange?.('let value = 2;');
    });

    await rerender(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'src/live.ts',
        fileId: 't:live',
        fileProvider: provider,
        fileProviderPending: false,
        fileProviderRole: 'write',
        active: false,
      })
    );
    await flushMicrotasks();

    expect(unsubscribe).toHaveBeenCalledTimes(1);

    await rerender(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'src/live.ts',
        fileId: 't:live',
        fileProvider: provider,
        fileProviderPending: false,
        fileProviderRole: 'write',
        active: true,
      })
    );
    await flushMicrotasks();
    await clickSave(container as HTMLDivElement);

    expect(saveText).toHaveBeenCalledWith('t:live', 'let value = 2;');
  });

  it('does not treat Monaco initial content events as provider edits', async () => {
    monacoMockState.emitInitialContentChange = true;
    const provider = createFakeSessionFileProvider({
      files: [
        {
          path: 'src/live.ts',
          fileId: 't:live',
          kind: 'text',
          sourceState: 'live-collaborative',
        },
      ],
      snapshots: {
        'src/live.ts': { kind: 'text', text: 'let value = 1;' },
      },
    });
    provider.updateLiveText = vi.fn(async () => undefined);
    const saveText = vi.spyOn(provider, 'saveText');

    await render(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'src/live.ts',
        fileId: 't:live',
        fileProvider: provider,
        fileProviderPending: false,
        active: true,
      })
    );
    await flushMicrotasks();
    await waitForRealTimer(50);

    expect(provider.updateLiveText).not.toHaveBeenCalled();
    expect(saveText).not.toHaveBeenCalled();
  });

  it('renders Markdown files by default and can switch to the source editor', async () => {
    const markdown = '# Rendered by default';
    const provider = createFakeSessionFileProvider({
      files: [{ path: 'README.md', kind: 'text', sourceState: 'live-readonly' }],
      snapshots: { 'README.md': { kind: 'text', text: markdown } },
    });

    const view = await render(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'README.md',
        fileProvider: provider,
        fileProviderPending: false,
      })
    );
    await flushMicrotasks();

    expect(view.textContent).toContain('Rendered by default');
    expect(view.querySelector('[data-testid="monaco-viewer"]')).toBeNull();

    const previewEye = Array.from(view.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === 'Hide preview'
    );
    expect(previewEye).not.toBeUndefined();

    await act(async () => {
      previewEye?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();

    expect(view.querySelector('[data-testid="monaco-viewer"]')?.getAttribute('data-text')).toBe(
      markdown
    );
    expect(view.querySelector('button[aria-label="Preview"]')).not.toBeNull();
  });

  it.each([true, false])(
    'opens exact Markdown session links with fileProvider=%s',
    async (withProvider) => {
      const uri = 'lody://session/preview-target?workspace=preview-workspace';
      const actionUri = 'lody://settings/agents?machine=mac-1&create=codex';
      const scheduleUri = 'lody://schedules?create=1';
      const previewSession = {
        ...session,
        project: { kind: 'github', repoFullName: 'example/preview', branch: 'main' },
      } satisfies SessionMeta;
      const markdown = `[Target](${uri})\n\n[Legacy](session://legacy-target)\n\n[Configure Codex](${actionUri})\n\n[New Schedule](${scheduleUri})\n\n[Blocked](lody://settings/agents?create=custom&command=sh)\n\n[Guide](./guide.md)\n\n[Website](https://example.com/guide)`;
      const provider = createFakeSessionFileProvider({
        files: [{ path: 'README.md', kind: 'text', sourceState: 'live-readonly' }],
        snapshots: { 'README.md': { kind: 'text', text: markdown } },
      });
      if (!withProvider) {
        Object.defineProperty(window, '__LODY_ELECTRON__', {
          configurable: true,
          value: true,
        });
        Object.defineProperty(window, 'ipc', {
          configurable: true,
          value: {
            invoke: async (channel: string) => {
              if (channel === 'localProjects.readSessionWorktreeFile') {
                return { path: 'README.md', content: markdown, truncated: false };
              }
              throw new Error(`Unexpected invoke ${channel}`);
            },
            on: () => () => {},
            send: () => {},
          },
        });
      }
      const destinations: string[] = [];
      const onDeepLink = (event: Event) => destinations.push((event as CustomEvent<string>).detail);
      window.addEventListener(SESSION_DEEP_LINK_EVENT, onDeepLink);
      try {
        const view = await render(
          createElement(SessionFileContentView, {
            sessionId: session.id,
            session: previewSession,
            filePath: 'README.md',
            fileProvider: withProvider ? provider : null,
            sessionLinksEnabled: true,
          }),
          { localMachine: !withProvider }
        );
        await flushMicrotasks();
        const target = view.querySelector<HTMLElement>('[data-session-link="preview-target"]');
        const legacy = view.querySelector<HTMLElement>('[data-session-link="legacy-target"]');
        const action = view.querySelector<HTMLElement>(`[data-action-link="${actionUri}"]`);
        const schedule = view.querySelector<HTMLElement>(`[data-action-link="${scheduleUri}"]`);
        expect(target?.tagName).toBe('BUTTON');
        expect(legacy?.tagName).toBe('BUTTON');
        expect(action?.tagName).toBe('BUTTON');
        expect(schedule?.tagName).toBe('BUTTON');
        expect(view.querySelector('[data-action-link*="command="]')).toBeNull();
        await act(async () => target!.click());
        expect(destinations).toEqual([uri]);
        await act(async () => legacy!.click());
        expect(destinations).toEqual([uri, 'lody://session/legacy-target']);
        await act(async () => action!.click());
        expect(destinations).toEqual([uri, 'lody://session/legacy-target', actionUri]);
        await act(async () => schedule!.click());
        expect(destinations).toEqual([uri, 'lody://session/legacy-target', actionUri, scheduleUri]);

        const guide = [...view.querySelectorAll('button')].find(
          (button) => button.textContent === 'Guide'
        );
        expect(guide).toBeDefined();
        await act(async () => guide!.click());
        expect(mainClipboard.text).toBe('./guide.md');
        expect(destinations).toEqual([uri, 'lody://session/legacy-target', actionUri, scheduleUri]);
        expect(
          view.querySelector('a[href="https://example.com/guide"]')?.getAttribute('target')
        ).toBe('_blank');

        await rerender(
          createElement(SessionFileContentView, {
            sessionId: session.id,
            session: previewSession,
            filePath: 'README.md',
            fileProvider: withProvider ? provider : null,
          })
        );
        const inertTarget = view.querySelector<HTMLElement>('[data-session-link="preview-target"]');
        const inertLegacy = view.querySelector<HTMLElement>('[data-session-link="legacy-target"]');
        const inertAction = view.querySelector<HTMLElement>(`[data-action-link="${actionUri}"]`);
        expect(inertTarget?.tagName).toBe('SPAN');
        expect(inertLegacy?.tagName).toBe('SPAN');
        expect(inertAction?.tagName).toBe('SPAN');
        await act(async () => {
          inertTarget!.click();
          inertLegacy!.click();
          inertAction!.click();
        });
        expect(destinations).toEqual([uri, 'lody://session/legacy-target', actionUri, scheduleUri]);
      } finally {
        window.removeEventListener(SESSION_DEEP_LINK_EVENT, onDeepLink);
      }
    }
  );

  it('loads document-relative remote images only after a click, while keeping the prose visible', async () => {
    const provider = createFakeSessionFileProvider({
      files: [
        { path: 'docs/README.md', kind: 'text', sourceState: 'live-readonly' },
        { path: 'images/chart.png', kind: 'binary', sourceState: 'live-readonly' },
      ],
      snapshots: {
        'docs/README.md': {
          kind: 'text',
          text: '# Guide\n\n![Chart](../images/chart.png)\n\nEnd of document.',
        },
        'images/chart.png': { kind: 'binary', bytes: new Uint8Array([137, 80, 78, 71]) },
      },
    });
    const paths: string[] = [];
    const openFile = provider.openFile.bind(provider);
    provider.openFile = async (path) => {
      paths.push(path);
      return openFile(path);
    };
    const view = await render(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'docs/README.md',
        fileProvider: provider,
      })
    );
    await flushMicrotasks();
    expect(view.textContent).toContain('End of document.');
    expect(view.querySelector('img')).toBeNull();
    expect(paths).not.toContain('images/chart.png');
    const load = [...view.querySelectorAll('button')].find(
      (button) => button.textContent === 'Load image'
    );
    expect(load).toBeDefined();
    await act(async () => load!.click());
    await flushMicrotasks();
    expect(paths).toContain('images/chart.png');
    expect(view.querySelector('img')?.src).toMatch(/^blob:/);
    expect(view.textContent).toContain('End of document.');
  });

  it('copies the full Markdown source from the toolbar and external mobile request', async () => {
    const markdown = '# Copy me\n\n- whole document';
    const provider = createFakeSessionFileProvider({
      files: [{ path: 'README.md', kind: 'text', sourceState: 'live-readonly' }],
      snapshots: { 'README.md': { kind: 'text', text: markdown } },
    });
    const renderView = (copyMarkdownRequestSeq: number) =>
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'README.md',
        fileProvider: provider,
        fileProviderPending: false,
        copyMarkdownRequestSeq,
      });

    const view = await render(renderView(0));
    await flushMicrotasks();

    expect(view.querySelector('[data-text-selectable]')).not.toBeNull();
    await act(async () => {
      view.querySelector<HTMLButtonElement>('button[aria-label="Copy full Markdown"]')?.click();
    });
    await flushMicrotasks();
    expect(mainClipboard.text).toBe(markdown);

    mainClipboard.text = '';
    await rerender(renderView(1));
    await flushMicrotasks();
    expect(mainClipboard.text).toBe(markdown);
  });

  it('uses the window showing the file menu and diff even when the opener built the actions', async ({
    onTestFinished,
  }) => {
    const { popup, clipboard, button } = createPanelWindow(onTestFinished);
    function Opener() {
      const { menuItems } = useSessionFileActions({ session });
      return (
        <DetachedPanelWindowPortal
          target={{ host: 'browser', popup }}
          title="Changes"
          onDockBack={() => {}}
          moreSlot={<SessionFileActionsMenu filePath="docs/readme.md" items={menuItems} />}
        >
          <DiffFileHeaderActions path="src/changed.ts" />
        </DetachedPanelWindowPortal>
      );
    }
    await render(<Opener />);
    await act(async () => button('Copy file path').click());
    expect(clipboard.text).toBe('src/changed.ts');
    await act(async () => button('File actions').click());
    const copy = [...popup.document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === 'Copy relative path'
    );
    expect(copy).toBeDefined();
    await act(async () => copy!.click());
    expect(clipboard.text).toBe('docs/readme.md');
    expect(mainClipboard.text).toBe('');
  });

  it('copies full Markdown through the detached window, including selection fallback', async ({
    onTestFinished,
  }) => {
    const { popup, clipboard, button } = createPanelWindow(onTestFinished);
    const markdown =
      '# Detached\n\n**Full source**\n\n| Key | Value |\n| --- | --- |\n| name | Lody |';
    const fileProvider = createFakeSessionFileProvider({
      files: [{ path: 'README.md', kind: 'text', sourceState: 'live-readonly' }],
      snapshots: { 'README.md': { kind: 'text', text: markdown } },
    });
    await render(
      <DetachedPanelWindowPortal
        target={{ host: 'browser', popup }}
        title="README.md"
        onDockBack={() => {}}
      >
        <SessionFileContentView
          sessionId={session.id}
          session={session}
          filePath="README.md"
          fileProvider={fileProvider}
        />
      </DetachedPanelWindowPortal>
    );
    await flushMicrotasks();
    const table = button('Copy table');
    await act(async () => table.click());
    expect(clipboard.text).toBe('| Key | Value |\n| --- | --- |\n| name | Lody |');
    const copy = button('Copy full Markdown');
    await act(async () => copy.click());
    expect(clipboard.text).toBe(markdown);
    expect(mainClipboard.text).toBe('');

    clipboard.text = '';
    clipboard.writeText = async () => {
      throw new Error('Clipboard unavailable');
    };
    popup.document.execCommand = (command) => {
      const field = popup.document.querySelector('textarea:focus');
      if (command !== 'copy' || !field) return false;
      const { value, selectionStart, selectionEnd } = field as HTMLTextAreaElement;
      clipboard.text = value.slice(selectionStart, selectionEnd);
      return true;
    };
    await act(async () => copy.click());
    expect(clipboard.text).toBe(markdown);
    expect(popup.document.querySelector('textarea')).toBeNull();
    expect(mainClipboard.text).toBe('');
  });

  it('uses the native selectable text surface for Markdown source on mobile', async () => {
    const markdown = '# Native selection\n\nLong press me.';
    const provider = createFakeSessionFileProvider({
      files: [{ path: 'README.md', kind: 'text', sourceState: 'live-readonly' }],
      snapshots: { 'README.md': { kind: 'text', text: markdown } },
    });

    const view = await render(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'README.md',
        fileProvider: provider,
        fileProviderPending: false,
        preferNativeMarkdownSelection: true,
      })
    );
    await flushMicrotasks();

    await act(async () => {
      view.querySelector<HTMLButtonElement>('button[aria-label="Hide preview"]')?.click();
    });
    await flushMicrotasks();

    const source = view.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Markdown source"]'
    );
    expect(source?.value).toBe(markdown);
    expect(source?.readOnly).toBe(true);
    expect(source?.hasAttribute('data-text-selectable')).toBe(true);
    expect(view.querySelector('[data-testid="monaco-viewer"]')).toBeNull();
  });

  it.each(['write', 'read'] as const)(
    'opens read-only and resets on reopen with role=%s',
    async (role) => {
      const provider = createEditableProvider();
      const renderView = (active: boolean) =>
        createElement(SessionFileContentView, {
          sessionId: session.id,
          session,
          filePath: 'src/live.ts',
          fileId: 't:live',
          fileProvider: provider,
          fileProviderRole: role,
          defaultReadOnly: true,
          active,
        });
      const view = await render(renderView(true));
      await flushMicrotasks();
      expect(monacoMockState.readOnly).toBe(true);
      expect(monacoMockState.onContentChange).toBeUndefined();
      const editButton = () =>
        view.querySelector<HTMLButtonElement>('button[aria-label="Edit file"]');
      if (role === 'read') {
        expect(editButton()).toBeNull();
        return;
      }
      expect(editButton()).not.toBeNull();
      await act(async () => editButton()?.click());
      expect(monacoMockState.readOnly).toBe(false);
      expect(monacoMockState.onContentChange).toBeTypeOf('function');
      const mountedEditor = view.querySelector('[data-testid="monaco-viewer"]');
      await act(async () => {
        view.querySelector<HTMLButtonElement>('button[aria-label="Switch to read-only"]')?.click();
      });
      expect(monacoMockState.readOnly).toBe(true);
      expect(view.querySelector('[data-testid="monaco-viewer"]')).toBe(mountedEditor);
      await act(async () => editButton()?.click());
      await rerender(renderView(false));
      await rerender(renderView(true));
      await flushMicrotasks();
      expect(monacoMockState.readOnly).toBe(true);
      expect(editButton()).not.toBeNull();
    }
  );

  it.each([false, true])(
    'copies unsaved Markdown edits with defaultReadOnly=%s',
    async (defaultReadOnly) => {
      const provider = createFakeSessionFileProvider({
        files: [
          {
            path: 'README.md',
            fileId: 't:readme',
            kind: 'text',
            sourceState: 'live-collaborative',
          },
        ],
        snapshots: { 'README.md': { kind: 'text', text: '# Original' } },
      });
      const view = await render(
        createElement(SessionFileContentView, {
          sessionId: session.id,
          session,
          filePath: 'README.md',
          fileId: 't:readme',
          fileProvider: provider,
          fileProviderPending: false,
          fileProviderRole: 'write',
          preferNativeMarkdownSelection: true,
          defaultReadOnly,
        })
      );
      await flushMicrotasks();

      await act(async () => {
        view.querySelector<HTMLButtonElement>('button[aria-label="Hide preview"]')?.click();
      });
      const source = view.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Markdown source"]'
      );
      expect(source?.readOnly).toBe(defaultReadOnly);
      if (defaultReadOnly) {
        await act(async () => {
          view.querySelector<HTMLButtonElement>('button[aria-label="Edit file"]')?.click();
        });
        expect(source?.readOnly).toBe(false);
      }

      const editedMarkdown = '# Edited locally\n\nNot saved yet.';
      await act(async () => {
        const valueSetter = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value'
        )?.set;
        valueSetter?.call(source, editedMarkdown);
        source?.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await flushMicrotasks();
      if (defaultReadOnly) {
        await act(async () => {
          view
            .querySelector<HTMLButtonElement>('button[aria-label="Switch to read-only"]')
            ?.click();
        });
        expect(source?.readOnly).toBe(true);
        expect(source?.value).toBe(editedMarkdown);
        expect(view.querySelector<HTMLButtonElement>('button[aria-label="Save"]')?.disabled).toBe(
          false
        );
      }

      await act(async () => {
        view.querySelector<HTMLButtonElement>('button[aria-label="Copy full Markdown"]')?.click();
      });
      await flushMicrotasks();
      expect(mainClipboard.text).toBe(editedMarkdown);
    }
  );

  it('renders SVG text files as an image by default with a preview eye toggle', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';
    const provider = createFakeSessionFileProvider({
      files: [{ path: 'assets/icon.svg', kind: 'text', sourceState: 'live-readonly' }],
      snapshots: { 'assets/icon.svg': { kind: 'text', text: svg } },
    });

    const view = await render(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'assets/icon.svg',
        fileProvider: provider,
        fileProviderPending: false,
      })
    );
    await flushMicrotasks();

    // Default = rendered: an <img> is shown and Monaco is not mounted.
    expect(view.querySelector('img')).not.toBeNull();
    expect(view.querySelector('[data-testid="monaco-viewer"]')).toBeNull();

    // The render-mode control is a single eye button. While the preview is the
    // committed view it offers "Hide preview"; the editor view offers "Preview".
    const previewEye = () =>
      Array.from(view.querySelectorAll('button')).find((b) => {
        const label = b.getAttribute('aria-label');
        return label === 'Preview' || label === 'Hide preview';
      });
    expect(previewEye()?.getAttribute('aria-label')).toBe('Hide preview');

    // Click the eye: switch to the editor, Monaco renders the source.
    await act(async () => {
      previewEye()?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    const monaco = view.querySelector('[data-testid="monaco-viewer"]');
    expect(monaco).not.toBeNull();
    expect(monaco?.getAttribute('data-text')).toBe(svg);
    expect(view.querySelector('img')).toBeNull();
    expect(previewEye()?.getAttribute('aria-label')).toBe('Preview');

    // Click the eye again: back to the rendered image.
    await act(async () => {
      previewEye()?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushMicrotasks();
    expect(view.querySelector('img')).not.toBeNull();
    expect(view.querySelector('[data-testid="monaco-viewer"]')).toBeNull();
    expect(previewEye()?.getAttribute('aria-label')).toBe('Hide preview');
  });

  it('opens HTML snapshots in an isolated srcdoc preview and switches back to source', async () => {
    const provider = createFakeSessionFileProvider({
      files: [{ path: 'output/result.HTM', kind: 'text', sourceState: 'live-readonly' }],
      snapshots: {
        'output/result.HTM': { kind: 'text', text: '<!doctype html><h1>Agent result</h1>' },
      },
    });
    const renderView = (active = true) =>
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'output/result.HTM',
        fileProvider: provider,
        fileProviderPending: false,
        active,
      });

    const view = await render(renderView());
    await flushMicrotasks();

    const managedPreview = view.querySelector('[data-testid="managed-html-preview"]');
    expect(managedPreview).not.toBeNull();
    expect(view.querySelector('[data-testid="monaco-viewer"]')).toBeNull();
    expect(managedPreview?.getAttribute('data-viewer-url')).toBe(
      'https://html-file-preview.invalid/file/relative?path=output%2Fresult.HTM'
    );
    expect(managedPreview?.getAttribute('data-document-html')).toContain('<h1>Agent result</h1>');
    expect(managedPreview?.getAttribute('data-document-html')).toContain(
      'data-lody-visual-annotation-runtime="true"'
    );
    expect(managedPreview?.getAttribute('data-document-html')).toContain(
      'http-equiv="Content-Security-Policy"'
    );

    await act(async () => {
      view.querySelector<HTMLButtonElement>('button[aria-label="Reload"]')?.click();
    });
    await flushMicrotasks();
    expect(
      view.querySelector('[data-testid="managed-html-preview"]')?.getAttribute('data-command-id')
    ).toBe('1');

    await rerender(renderView(false));
    expect(view.querySelector('[data-testid="managed-html-preview"]')).toBeNull();
    await rerender(renderView());
    expect(view.querySelector('[data-testid="managed-html-preview"]')).not.toBeNull();
    expect(
      view.querySelector('[data-testid="managed-html-preview"]')?.getAttribute('data-command-id')
    ).toBeNull();

    await act(async () => {
      view.querySelector<HTMLButtonElement>('button[aria-label="Hide preview"]')?.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(view.querySelector('[data-testid="managed-html-preview"]')).toBeNull();
    expect(view.querySelector('[data-testid="monaco-viewer"]')).not.toBeNull();

    await act(async () => {
      view
        .querySelector<HTMLButtonElement>('button[aria-label="Preview HTML (runs scripts)"]')
        ?.click();
    });
    await flushMicrotasks();
    expect(view.querySelector('[data-testid="managed-html-preview"]')).not.toBeNull();
    expect(view.querySelector('[data-testid="monaco-viewer"]')).toBeNull();
  });

  it('enters rendered HTML for an explicit attachment preview request', async () => {
    const provider = createFakeSessionFileProvider({
      files: [{ path: 'artifacts/result.html', kind: 'text', sourceState: 'live-readonly' }],
      snapshots: {
        'artifacts/result.html': { kind: 'text', text: '<!doctype html><h1>Artifact</h1>' },
      },
    });
    const view = await render(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'artifacts/result.html',
        fileProvider: provider,
        fileProviderPending: false,
        htmlPreviewRequestSeq: 1,
      })
    );
    await flushMicrotasks();

    expect(view.querySelector('[data-testid="managed-html-preview"]')).not.toBeNull();
    expect(view.querySelector('[data-testid="monaco-viewer"]')).toBeNull();
    expect(view.querySelector('button[aria-label="Reload"]')).not.toBeNull();
    expect(view.querySelector('button[aria-label="Refresh"]')).toBeNull();

    await provider.saveText('artifacts/result.html', '<h1>Updated artifact</h1>');
    await act(async () => {
      view.querySelector<HTMLButtonElement>('button[aria-label="Reload"]')?.click();
    });
    await flushMicrotasks();
    expect(
      view.querySelector('[data-testid="managed-html-preview"]')?.getAttribute('data-document-html')
    ).toContain('Updated artifact');

    // Switching back to code mode and receiving a new preview request re-enters rendered HTML.
    await act(async () => {
      view.querySelector<HTMLButtonElement>('button[aria-label="Hide preview"]')?.click();
    });
    expect(view.querySelector('[data-testid="managed-html-preview"]')).toBeNull();
    expect(view.querySelector('[data-testid="monaco-viewer"]')).not.toBeNull();

    await act(async () => {
      root?.render(
        createElement(
          Provider,
          { store: currentStore! },
          createElement(SessionFileContentView, {
            sessionId: session.id,
            session,
            filePath: 'artifacts/result.html',
            fileProvider: provider,
            fileProviderPending: false,
            htmlPreviewRequestSeq: 2,
          })
        )
      );
    });
    await flushMicrotasks();
    expect(view.querySelector('[data-testid="managed-html-preview"]')).not.toBeNull();
    expect(view.querySelector('[data-testid="monaco-viewer"]')).toBeNull();
  });

  it('previews the latest editor text instead of the opened HTML snapshot', async () => {
    const provider = createFakeSessionFileProvider({
      files: [
        {
          path: 'result.html',
          fileId: 't:result',
          kind: 'text',
          sourceState: 'live-collaborative',
        },
      ],
      snapshots: { 'result.html': { kind: 'text', text: '<h1>Opened</h1>' } },
    });
    const saveText = vi.spyOn(provider, 'saveText');
    const view = await render(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'result.html',
        fileId: 't:result',
        fileProvider: provider,
        fileProviderPending: false,
        fileProviderRole: 'write',
      })
    );
    await flushMicrotasks();

    await act(async () => {
      view.querySelector<HTMLButtonElement>('button[aria-label="Hide preview"]')?.click();
    });
    await flushMicrotasks();

    await act(async () => {
      monacoMockState.onContentChange?.('<h1>Edited</h1>');
    });
    await act(async () => {
      view
        .querySelector<HTMLButtonElement>('button[aria-label="Preview HTML (runs scripts)"]')
        ?.click();
    });
    await flushMicrotasks();

    const documentHtml = view
      .querySelector('[data-testid="managed-html-preview"]')
      ?.getAttribute('data-document-html');
    expect(documentHtml).toContain('<h1>Edited</h1>');
    expect(documentHtml).not.toContain('<h1>Opened</h1>');

    await clickSave(view);
    await flushMicrotasks();
    expect(saveText).toHaveBeenCalledWith('t:result', '<h1>Edited</h1>');

    await act(async () => {
      view.querySelector<HTMLButtonElement>('button[aria-label="Hide preview"]')?.click();
    });
    await flushMicrotasks();
    expect(view.querySelector('[data-testid="monaco-viewer"]')?.getAttribute('data-text')).toBe(
      '<h1>Edited</h1>'
    );
  });

  it('opens mobile HTML without credentialless support and toggles source without executing it', async () => {
    delete (HTMLIFrameElement.prototype as HTMLIFrameElement & { credentialless?: boolean })
      .credentialless;
    const text = '<h1>Preview</h1><script>window.executed = true</script>';
    const provider = createFakeSessionFileProvider({
      files: [{ path: 'result.html', kind: 'text', sourceState: 'live-readonly' }],
      snapshots: { 'result.html': { kind: 'text', text } },
    });
    const renderView = (active = true) =>
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'result.html',
        fileProvider: provider,
        fileProviderPending: false,
        defaultHtmlPreview: true,
        active,
      });
    const view = await render(renderView());
    await flushMicrotasks();
    const frame = view.querySelector('iframe');
    expect(frame?.getAttribute('sandbox')).toBe('');
    expect(frame?.srcdoc).toContain('<h1>Preview</h1>');
    expect(frame?.srcdoc).not.toContain('<script>');
    expect(view.querySelector('[data-testid="managed-html-preview"]')).toBeNull();
    expect(view.querySelector('button[aria-label="Reload"]')).toBeNull();
    await act(async () =>
      view.querySelector<HTMLButtonElement>('button[aria-label="Hide preview"]')?.click()
    );
    expect(view.querySelector('iframe')).toBeNull();
    expect(view.querySelector('[data-testid="monaco-viewer"]')?.getAttribute('data-text')).toBe(
      text
    );
    await act(async () =>
      view.querySelector<HTMLButtonElement>('button[aria-label="Preview"]')?.click()
    );
    expect(view.querySelector('iframe')).not.toBeNull();
    await rerender(renderView(false));
    expect(view.querySelector('iframe')).toBeNull();
    await rerender(renderView());
    expect(view.querySelector('iframe')).not.toBeNull();
    installCredentiallessIframeSupportForTest();
  });

  it('runs WebKit HTML scripts only after an explicit opt-in and resets it on hide', async () => {
    delete (HTMLIFrameElement.prototype as HTMLIFrameElement & { credentialless?: boolean })
      .credentialless;
    const userAgent = vi
      .spyOn(navigator, 'userAgent', 'get')
      .mockReturnValue(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
      );
    try {
      const text = '<h1>Preview</h1><script>window.executed = true</script>';
      const provider = createFakeSessionFileProvider({
        files: [{ path: 'result.html', kind: 'text', sourceState: 'live-readonly' }],
        snapshots: { 'result.html': { kind: 'text', text } },
      });
      const view = await render(
        createElement(SessionFileContentView, {
          sessionId: session.id,
          session,
          filePath: 'result.html',
          fileProvider: provider,
          fileProviderPending: false,
          defaultHtmlPreview: true,
          active: true,
        })
      );
      await flushMicrotasks();
      expect(view.querySelector('iframe')?.getAttribute('sandbox')).toBe('');
      expect(view.querySelector('[data-testid="managed-html-preview"]')).toBeNull();

      const runScripts = view.querySelector<HTMLButtonElement>('button[aria-label="Run scripts"]');
      expect(runScripts?.getAttribute('aria-pressed')).toBe('false');
      await act(async () => runScripts?.click());
      await flushMicrotasks();
      expect(view.querySelector('[data-testid="managed-html-preview"]')).not.toBeNull();
      expect(
        view.querySelector('button[aria-label="Stop scripts"]')?.getAttribute('aria-pressed')
      ).toBe('true');

      await act(async () =>
        view.querySelector<HTMLButtonElement>('button[aria-label="Hide preview"]')?.click()
      );
      await act(async () =>
        view.querySelector<HTMLButtonElement>('button[aria-label="Preview"]')?.click()
      );
      await flushMicrotasks();
      expect(view.querySelector('[data-testid="managed-html-preview"]')).toBeNull();
      expect(view.querySelector('iframe')?.getAttribute('sandbox')).toBe('');
    } finally {
      userAgent.mockRestore();
      installCredentiallessIframeSupportForTest();
    }
  });

  it('keeps Gecko HTML read-only without a script opt-in', async () => {
    delete (HTMLIFrameElement.prototype as HTMLIFrameElement & { credentialless?: boolean })
      .credentialless;
    const userAgent = vi
      .spyOn(navigator, 'userAgent', 'get')
      .mockReturnValue(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.0; rv:131.0) Gecko/20100101 Firefox/131.0'
      );
    try {
      const provider = createFakeSessionFileProvider({
        files: [{ path: 'result.html', kind: 'text', sourceState: 'live-readonly' }],
        snapshots: { 'result.html': { kind: 'text', text: '<script>1</script><p>x</p>' } },
      });
      const view = await render(
        createElement(SessionFileContentView, {
          sessionId: session.id,
          session,
          filePath: 'result.html',
          fileProvider: provider,
          fileProviderPending: false,
          defaultHtmlPreview: true,
          active: true,
        })
      );
      await flushMicrotasks();
      expect(view.querySelector('iframe')?.getAttribute('sandbox')).toBe('');
      expect(view.querySelector('button[aria-label="Run scripts"]')).toBeNull();
    } finally {
      userAgent.mockRestore();
      installCredentiallessIframeSupportForTest();
    }
  });

  it('opens paged local HTML directly from disk without consent and returns to paged source', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    const path = 'large.html';
    const url = 'lody-html-preview://preview/large.html';
    let receivedRequest: unknown = null;
    Object.defineProperty(window, '__LODY_ELECTRON__', { configurable: true, value: true });
    Object.defineProperty(window, 'ipc', {
      configurable: true,
      value: {
        invoke: async (channel: string, request: unknown) => {
          if (channel === 'machineRpc.openHtmlPreview') {
            receivedRequest = request;
            return { status: 'ok', url };
          }
          throw new Error(`Unexpected invoke ${channel}`);
        },
        on: () => () => {},
        send: () => {},
      },
    });
    const provider = createFakeSessionFileProvider({
      files: [{ path, kind: 'text', sourceState: 'live-readonly', readonly: true }],
      snapshots: {
        [path]: {
          kind: 'paged-text',
          source: { sizeBytes: 524289, pageBytes: 65536, readPage: async () => '<h1>Page' },
        },
      },
    });
    const view = await render(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: path,
        fileProvider: provider,
        active: true,
      }),
      { localMachine: true, workspacePath: '/work' }
    );
    await flushMicrotasks();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(receivedRequest).toEqual({
      machineId: session.machineId,
      path: '/work/large.html',
      allowScripts: true,
    });
    expect(view.querySelector('iframe')?.getAttribute('src')).toBe(url);
    expect(view.querySelector('iframe')?.getAttribute('sandbox')).toBe(
      'allow-scripts allow-same-origin allow-forms'
    );
    await act(async () =>
      view.querySelector<HTMLButtonElement>('button[aria-label="Hide preview"]')!.click()
    );
    expect(view.textContent).toContain('Large file · read-only');
    expect(view.querySelector('iframe')).toBeNull();
    const preview = view.querySelector<HTMLButtonElement>(
      'button[aria-label="Preview HTML (runs scripts)"]'
    );
    expect(preview).not.toBeNull();
    await act(async () => preview!.click());
    await flushMicrotasks();
    expect(view.querySelector('iframe')?.getAttribute('src')).toBe(url);
  });

  it('does not preview a truncated HTML snapshot even with mobile default preview', async () => {
    Object.defineProperty(window, '__LODY_ELECTRON__', {
      configurable: true,
      value: true,
    });
    Object.defineProperty(window, 'ipc', {
      configurable: true,
      value: {
        invoke: async (channel: string) => {
          if (channel === 'localProjects.readSessionWorktreeFile') {
            return {
              path: 'large.html',
              content: '<script>window.partial = true',
              truncated: true,
            };
          }
          throw new Error(`unexpected invoke ${channel}`);
        },
        on: () => () => {},
        send: () => {},
      },
    });
    const githubSession = {
      ...session,
      status: { type: 'idle' },
      project: {
        kind: 'github',
        repoFullName: 'loro-dev/lody',
        branch: 'main',
      },
    } satisfies SessionMeta;
    const view = await render(
      createElement(SessionFileContentView, {
        sessionId: githubSession.id,
        session: githubSession,
        filePath: 'large.html',
        defaultHtmlPreview: true,
        fileProvider: null,
        fileProviderPending: false,
        active: true,
      }),
      { localMachine: true }
    );
    await flushMicrotasks();

    expect(view.querySelector('[data-testid="monaco-viewer"]')).not.toBeNull();
    expect(view.querySelector('button[aria-label="Preview HTML (runs scripts)"]')).toBeNull();
    expect(view.querySelector('[data-testid="managed-html-preview"]')).toBeNull();
  });
});

describe('independent preview remount investigation', () => {
  it.each([false, true])(
    'preserves the actual native editor draft across preview after refresh=%s',
    async (refreshFirst) => {
      const provider = createFakeSessionFileProvider({
        files: [
          {
            path: 'README.md',
            fileId: 't:readme',
            kind: 'text',
            sourceState: 'live-collaborative',
          },
        ],
        snapshots: { 'README.md': { kind: 'text', text: '# Original' } },
      });
      const states: SessionFileSaveViewState[] = [];
      const view = await render(
        createElement(SessionFileContentView, {
          sessionId: session.id,
          session,
          filePath: 'README.md',
          fileId: 't:readme',
          fileProvider: provider,
          fileProviderPending: false,
          fileProviderRole: 'write',
          preferNativeMarkdownSelection: true,
          onSaveStateChange: (state) => states.push(state),
        })
      );
      const click = async (label: string) => {
        const button = view.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
        expect(button).not.toBeNull();
        expect(button?.disabled).toBe(false);
        await act(async () => {
          button?.click();
        });
      };
      await click('Hide preview');
      if (refreshFirst) await click('Refresh');
      const textarea = () =>
        view.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown source"]');
      expect(textarea()?.value).toBe('# Original');
      expect(textarea()?.readOnly).toBe(false);
      const draft = '# My unsaved work\n\nA whole paragraph written before preview.';
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
          textarea(),
          draft
        );
        textarea()?.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(textarea()?.value).toBe(draft);
      expect(states.at(-1)).toMatchObject({ dirty: true, canSave: true });
      await click('Preview');
      expect(view.textContent).toContain('A whole paragraph written before preview.');
      await click('Hide preview');
      expect(textarea()?.value).toBe(draft);
      expect(states.at(-1)).toMatchObject({ dirty: true, canSave: true });
    }
  );

  it('retains acknowledged provider live text after preview remount', async () => {
    const runtime = createCodeCollabRuntime({
      previewFile: async () => ({
        ...previewOk('# Original', DIGEST_1, 'README.md'),
        path: 'README.md',
      }),
      saveText: async () => ({ status: 'ok', path: 'README.md', digest: DIGEST_2, rawBytes: 18 }),
    });
    const provider = new CodeCollabSessionFileProvider({
      runtime,
      role: 'write',
      fileTree: { 'README.md': true },
      textState: sharedCodeCollabTextState,
    });
    const states: SessionFileSaveViewState[] = [];
    const view = await render(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'README.md',
        fileId: 'README.md',
        fileProvider: provider,
        fileProviderPending: false,
        fileProviderRole: 'write',
        preferNativeMarkdownSelection: true,
        onSaveStateChange: (state) => states.push(state),
      })
    );
    const click = async (label: string) => {
      const button = view.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      expect(button).not.toBeNull();
      expect(button?.disabled).toBe(false);
      await act(async () => {
        button?.click();
      });
    };
    const textarea = () =>
      view.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown source"]');
    await click('Hide preview');
    expect(textarea()?.value).toBe('# Original');
    await act(async () => {
      await provider.saveText('README.md', '# Updated elsewhere');
    });
    expect(textarea()?.value).toBe('# Updated elsewhere');
    expect(states.at(-1)).toMatchObject({ dirty: false, canSave: false });
    await click('Preview');
    expect(view.textContent).toContain('Updated elsewhere');
    await click('Hide preview');
    expect(textarea()?.value).toBe('# Updated elsewhere');
    expect(states.at(-1)).toMatchObject({ dirty: false, canSave: false });
    for (const text of ['# Local draft', '# Updated elsewhere']) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
          textarea(),
          text
        );
        textarea()?.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(states.at(-1)).toMatchObject({ dirty: text !== '# Updated elsewhere' });
    }
  });

  it('discards a live ack when a fresh open returns the original text', async () => {
    const firstRuntime = createCodeCollabRuntime({
      previewFile: async () => ({
        ...previewOk('# Original', DIGEST_1, 'README.md'),
        path: 'README.md',
      }),
      saveText: async () => ({ status: 'ok', path: 'README.md', digest: DIGEST_2, rawBytes: 18 }),
    });
    const secondRuntime = createCodeCollabRuntime({
      previewFile: async () => ({
        ...previewOk('# Original', DIGEST_1, 'README.md'),
        path: 'README.md',
      }),
      openText: async () => textResult('ok', '# Original', DIGEST_1, 'README.md'),
    });
    const firstProvider = new CodeCollabSessionFileProvider({
      runtime: firstRuntime,
      role: 'write',
      fileTree: { 'README.md': true },
      textState: sharedCodeCollabTextState,
    });
    const secondProvider = new CodeCollabSessionFileProvider({
      runtime: secondRuntime,
      role: 'write',
      fileTree: { 'README.md': true },
      textState: createCodeCollabSessionFileProviderTextState(),
    });
    const view = await render(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'README.md',
        fileId: 'README.md',
        fileProvider: firstProvider,
        fileProviderPending: false,
        fileProviderRole: 'write',
        preferNativeMarkdownSelection: true,
      })
    );
    const click = async (label: string) => {
      const button = view.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      expect(button).not.toBeNull();
      expect(button?.disabled).toBe(false);
      await act(async () => {
        button?.click();
      });
    };
    const textarea = () =>
      view.querySelector<HTMLTextAreaElement>('textarea[aria-label="Markdown source"]');
    await click('Hide preview');
    expect(textarea()?.value).toBe('# Original');
    await act(async () => {
      await firstProvider.saveText('README.md', '# Updated elsewhere');
    });
    expect(textarea()?.value).toBe('# Updated elsewhere');
    await rerender(
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'README.md',
        fileId: 'README.md',
        fileProvider: secondProvider,
        fileProviderPending: false,
        fileProviderRole: 'write',
        preferNativeMarkdownSelection: true,
      })
    );
    await flushMicrotasks();
    await click('Preview');
    expect(view.textContent).toContain('Original');
    await click('Hide preview');
    expect(textarea()?.value).toBe('# Original');
  });
});

describe('failed file preview recovery', () => {
  it.each(['reopen', 'retry button'])('reads the recovered file through %s', async (action) => {
    let available = false;
    const provider = createCodeCollabProvider(
      createCodeCollabRuntime({
        previewFile: async () =>
          available
            ? previewOk('recovered file', DIGEST_1, 'src/live.ts')
            : { status: 'error', v: 3, code: 'file_not_found', message: 'File was not found.' },
      })
    );
    const viewNode = (focusRequestSeq: number) =>
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'src/live.ts',
        fileId: 'src/live.ts',
        fileProvider: provider,
        fileProviderPending: false,
        fileProviderRole: 'write',
        active: true,
        focusRequestSeq,
      });
    const view = await render(viewNode(1));
    expect(view.textContent).toContain('File not found');
    available = true;
    if (action === 'reopen') await rerender(viewNode(2));
    else
      await act(async () => {
        const retry = [...view.querySelectorAll('button')].find(
          (button) => button.textContent === 'Retry'
        );
        expect(retry).toBeDefined();
        retry?.click();
      });
    expect(view.querySelector('[data-testid="session-file-error-state"]')).toBeNull();
    expect(view.querySelector('[data-testid="monaco-viewer"]')?.getAttribute('data-text')).toBe(
      'recovered file'
    );
    // Focusing a successful preview must not replace its accepted snapshot.
    available = false;
    await rerender(viewNode(3));
    expect(view.querySelector('[data-testid="monaco-viewer"]')?.getAttribute('data-text')).toBe(
      'recovered file'
    );
  });

  it('presents restricted sensitive paths distinctly from filesystem permission denials and legacy outside-workspace errors', async () => {
    let errorMessage =
      'File path is restricted: Lody blocks remote preview for sensitive credential and key paths.';
    const provider = createCodeCollabProvider(
      createCodeCollabRuntime({
        previewFile: async () => ({
          status: 'error',
          v: 3,
          code: 'path_not_allowed',
          message: errorMessage,
        }),
      })
    );
    const viewNode = (focusRequestSeq: number) =>
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: '/Users/dev/.ssh/id_ed25519',
        fileId: '/Users/dev/.ssh/id_ed25519',
        fileProvider: provider,
        fileProviderPending: false,
        fileProviderRole: 'read',
        active: true,
        focusRequestSeq,
      });
    const view = await render(viewNode(1));
    expect(view.textContent).toContain('Sensitive path cannot be previewed');
    expect(view.textContent).not.toContain('Access denied');
    expect(view.querySelector('[data-testid="session-file-error-copy-path"]')).toBeNull();

    errorMessage =
      'File is outside the workspace: preview is limited to this session’s workspace and Lody temporary directories.';
    await rerender(viewNode(2));
    expect(view.textContent).toContain('File is outside the workspace');
  });

  it('preserves dirty editor buffer across v3 context updates and foreground focus refreshes', async () => {
    const { CodeCollabV3ContextClient } = await import('../src/lib/code-collab-v3');
    const { EMPTY_SESSION_FILE_ROOT_MOUNTS } = await import('../src/lib/session-file-root-mounts');

    let diskText = 'initial-on-disk';
    let diskDigest = DIGEST_1;
    const makeClient = (hostInstance: string) =>
      new CodeCollabV3ContextClient({
        sessionId: session.id,
        initialContext: {
          status: 'ok',
          hostInstance,
          capabilityGeneration: 1,
          capabilities: { codeCollabV3LocalBrowse: 1, codeCollabV3LocalDiffList: 1 },
        },
        transport: {
          requestContext: async () => ({
            status: 'ok',
            hostInstance,
            capabilityGeneration: 1,
            capabilities: { codeCollabV3LocalBrowse: 1, codeCollabV3LocalDiffList: 1 },
          }),
          requestQuery: async () => null,
          requestDiff: async () => null,
        },
      });

    const v3Client = makeClient('a'.repeat(32));
    const provider = createCodeCollabProvider({
      ...createRuntime({
        previewFile: async () => previewOk(diskText, diskDigest, 'src/draft.ts'),
      }),
      saveText: async () => ({ status: 'ok', baseDigest: DIGEST_2 }),
    });
    provider.updateV3Runtime({ client: v3Client, mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS });

    const viewNode = (focusRequestSeq: number) =>
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'src/draft.ts',
        fileId: 'src/draft.ts',
        fileProvider: provider,
        fileProviderPending: false,
        fileProviderRole: 'write',
        active: true,
        focusRequestSeq,
      });

    const view = await render(viewNode(1));
    expect(view.querySelector('[data-testid="monaco-viewer"]')?.getAttribute('data-text')).toBe(
      'initial-on-disk'
    );

    // Edit text to make the buffer dirty.
    act(() => {
      monacoMockState.onContentChange?.('unsaved local draft edit');
    });
    expect(view.querySelector('[data-testid="monaco-viewer"]')?.getAttribute('data-text')).toBe(
      'unsaved local draft edit'
    );

    // Even if disk content changes and v3 context updates + focus refresh runs, dirty draft stays intact.
    diskText = 'changed-on-disk';
    diskDigest = DIGEST_2;
    provider.updateV3Runtime({
      client: makeClient('b'.repeat(32)),
      mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS,
    });
    await rerender(viewNode(2));
    expect(view.querySelector('[data-testid="monaco-viewer"]')?.getAttribute('data-text')).toBe(
      'unsaved local draft edit'
    );
  });

  it('retains rendered Markdown preview across transient provider re-handshake and withdraws it on error or file switch', async () => {
    const firstProvider = createFakeSessionFileProvider({
      files: [{ path: 'README.md', kind: 'text', sourceState: 'live-readonly' }],
      snapshots: { 'README.md': { kind: 'text', text: '# Stable Heading\n\nOriginal body.' } },
    });
    const reopenDeferred = Promise.withResolvers<void>();
    const secondProvider = createFakeSessionFileProvider({
      files: [{ path: 'README.md', kind: 'text', sourceState: 'live-readonly' }],
      snapshots: { 'README.md': { kind: 'text', text: '# Stable Heading\n\nUpdated body.' } },
    });
    const baseOpen = secondProvider.openFile.bind(secondProvider);
    secondProvider.openFile = async (file, options) => {
      await reopenDeferred.promise;
      return baseOpen(file, options);
    };

    const renderMarkdown = (props: {
      readonly filePath?: string;
      readonly fileProvider: ReturnType<typeof createFakeSessionFileProvider> | null;
      readonly fileProviderPending: boolean;
      readonly fileProviderMessage?: string;
    }) =>
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: props.filePath ?? 'README.md',
        fileProvider: props.fileProvider,
        fileProviderPending: props.fileProviderPending,
        fileProviderMessage: props.fileProviderMessage,
        active: true,
      });

    const view = await render(
      renderMarkdown({ fileProvider: firstProvider, fileProviderPending: false })
    );
    await flushMicrotasks();

    const markdownContainer = view.querySelector('[data-text-selectable]');
    const initialHeading = view.querySelector('h1');
    expect(markdownContainer).not.toBeNull();
    expect(initialHeading?.textContent).toBe('Stable Heading');
    expect(view.textContent).toContain('Original body.');
    expect(view.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.disabled).toBe(
      false
    );

    // Transient re-handshake: provider briefly drops to null with fileProviderPending=true.
    await rerender(renderMarkdown({ fileProvider: null, fileProviderPending: true }));
    expect(view.textContent).toContain('Original body.');
    expect(view.textContent).not.toContain('Connecting to code session');
    expect(view.textContent).not.toContain('Loading file');
    // Same Markdown DOM container and heading stay mounted (no unmount/remount flicker).
    expect(view.querySelector('[data-text-selectable]')).toBe(markdownContainer);
    expect(view.querySelector('h1')).toBe(initialHeading);
    // Refresh toolbar button remains visible (no toolbar jump) but disabled until provider returns.
    expect(view.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.disabled).toBe(
      true
    );

    // Provider returns and begins background openFile: keep showing retained content while opening.
    await rerender(renderMarkdown({ fileProvider: secondProvider, fileProviderPending: false }));
    expect(view.textContent).toContain('Original body.');
    expect(view.textContent).not.toContain('Loading file');
    expect(view.querySelector('[data-text-selectable]')).toBe(markdownContainer);

    await act(async () => {
      reopenDeferred.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(view.textContent).toContain('Updated body.');
    expect(view.querySelector('[data-text-selectable]')).toBe(markdownContainer);
    expect(view.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.disabled).toBe(
      false
    );

    // Switching to another file during provider-pending must never show the previous file's content.
    await rerender(
      renderMarkdown({
        filePath: 'OTHER.md',
        fileProvider: null,
        fileProviderPending: true,
      })
    );
    expect(view.textContent).not.toContain('Updated body.');
    expect(view.textContent).toContain('Connecting to code session');

    // Return to README.md, load it, then simulate revocation/handshake error (unavailable).
    await rerender(
      renderMarkdown({
        filePath: 'README.md',
        fileProvider: firstProvider,
        fileProviderPending: false,
      })
    );
    await flushMicrotasks();
    expect(view.textContent).toContain('Original body.');

    await rerender(
      renderMarkdown({
        filePath: 'README.md',
        fileProvider: null,
        fileProviderPending: true,
      })
    );
    expect(view.textContent).toContain('Original body.');

    await rerender(
      renderMarkdown({
        filePath: 'README.md',
        fileProvider: null,
        fileProviderPending: false,
        fileProviderMessage: 'permission_denied',
      })
    );
    await flushMicrotasks();
    expect(view.textContent).not.toContain('Original body.');
    expect(view.textContent).toContain('permission_denied');
  });

  it('keeps mounted Monaco editor and dirty draft intact across transient provider-pending re-handshake', async () => {
    const firstProvider = createEditableProvider();
    firstProvider.getLspDefinition = vi.fn(async () => ({ status: 'ok', locations: [] }));
    const secondProvider = createEditableProvider();
    secondProvider.getLspDefinition = vi.fn(async () => ({ status: 'ok', locations: [] }));
    const saveText = vi.spyOn(secondProvider, 'saveText');

    const renderEditor = (props: {
      readonly fileProvider: ReturnType<typeof createFakeSessionFileProvider> | null;
      readonly fileProviderPending: boolean;
      readonly fileProviderRole?: 'write' | 'read';
    }) =>
      createElement(SessionFileContentView, {
        sessionId: session.id,
        session,
        filePath: 'src/live.ts',
        fileId: 't:live',
        fileProvider: props.fileProvider,
        fileProviderPending: props.fileProviderPending,
        fileProviderRole: props.fileProviderRole,
        active: true,
      });

    const view = await render(
      renderEditor({
        fileProvider: firstProvider,
        fileProviderPending: false,
        fileProviderRole: 'write',
      })
    );
    await flushMicrotasks();
    expect(monacoMockState.mountCount).toBe(1);
    expect(monacoMockState.unmountCount).toBe(0);

    await act(async () => {
      monacoMockState.onContentChange?.('let value = 42;');
    });
    expect(view.textContent).toContain('Unsaved');

    // Transient re-handshake drops provider and role while handshakePending is true.
    await rerender(
      renderEditor({
        fileProvider: null,
        fileProviderPending: true,
        fileProviderRole: undefined,
      })
    );
    expect(monacoMockState.mountCount).toBe(1);
    expect(monacoMockState.unmountCount).toBe(0);
    expect(view.textContent).toContain('Unsaved');
    expect(view.textContent).not.toContain('Connecting to code session');
    expect(view.querySelector<HTMLButtonElement>('button[aria-label="Save"]')?.disabled).toBe(true);

    // Reconnected provider restores Save and persists the untouched draft.
    await rerender(
      renderEditor({
        fileProvider: secondProvider,
        fileProviderPending: false,
        fileProviderRole: 'write',
      })
    );
    await flushMicrotasks();
    expect(monacoMockState.mountCount).toBe(1);
    expect(monacoMockState.unmountCount).toBe(0);
    expect(view.querySelector<HTMLButtonElement>('button[aria-label="Save"]')?.disabled).toBe(
      false
    );

    await clickSave(view);
    await flushMicrotasks();
    expect(saveText).toHaveBeenCalledWith('t:live', 'let value = 42;');
  });

  it('restores unsaved edits across unmount and remount when detaching or docking a writable file', async () => {
    const provider = createFakeSessionFileProvider({
      files: [
        { path: 'notes.txt', fileId: 'f:notes', kind: 'text', sourceState: 'live-collaborative' },
      ],
      snapshots: {
        'notes.txt': { kind: 'text', text: 'Original line' },
      },
    });
    const saveText = vi.spyOn(provider, 'saveText');
    const renderTextEditor = () => (
      <SessionFileContentView
        sessionId={session.id}
        session={session}
        filePath="notes.txt"
        fileId="f:notes"
        fileProvider={provider}
        fileProviderRole="write"
        active
      />
    );

    const view = await render(renderTextEditor());
    await act(async () => {
      currentStore!.set(setWorkspaceContextAtom, {
        workspaceId: 'ws-1' as WorkspaceId,
        slug: 'local',
      });
    });
    await flushMicrotasks();
    await act(async () => {
      monacoMockState.onContentChange?.('Original line\nUnsaved paragraph');
    });
    expect(view.textContent).toContain('Unsaved');

    // Unmount and remount (simulating cross-Document detach or off-session redock).
    await rerender(null);
    await flushMicrotasks();
    await rerender(renderTextEditor());
    await flushMicrotasks();
    expect(view.textContent).toContain('Unsaved');
    expect(monacoMockState.lastMountInitialText).toBe('Original line\nUnsaved paragraph');
    expect(view.querySelector('[data-testid="monaco-viewer"]')?.getAttribute('data-text')).toBe(
      'Original line\nUnsaved paragraph'
    );

    await clickSave(view);
    await flushMicrotasks();
    expect(saveText).toHaveBeenCalledWith('f:notes', 'Original line\nUnsaved paragraph');
  });

  it('shows a Diff | File segmented toggle when onOpenDiff is provided and switches back to diff', async () => {
    const onOpenDiff = vi.fn();
    const provider = createFakeSessionFileProvider({
      files: [{ path: 'src/auth.ts', kind: 'text', sourceState: 'live-collaborative' }],
      snapshots: { 'src/auth.ts': { kind: 'text', text: 'export const ok = true;\n' } },
    });
    const view = await render(
      <SessionFileContentView
        sessionId={session.id}
        session={session}
        filePath="src/auth.ts"
        fileProvider={provider}
        onOpenDiff={onOpenDiff}
        active
      />
    );
    await flushMicrotasks();

    const viewModeTabs = view.querySelector('[role="tablist"][aria-label="View mode"]');
    expect(viewModeTabs).not.toBeNull();
    const diffTab = [...viewModeTabs!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (btn) => btn.textContent === 'Diff'
    );
    const fileTab = [...viewModeTabs!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (btn) => btn.textContent === 'File'
    );
    expect(fileTab?.getAttribute('aria-selected')).toBe('true');
    expect(diffTab?.getAttribute('aria-selected')).toBe('false');

    await act(async () => {
      fileTab?.click();
    });
    expect(onOpenDiff).not.toHaveBeenCalled();

    await act(async () => {
      diffTab?.click();
    });
    expect(onOpenDiff).toHaveBeenCalledWith('src/auth.ts');
  });

  it('mounts binary video previews in the definite-height body instead of ScrollArea so bottom controls stay pinned', async () => {
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    try {
      const provider = createFakeSessionFileProvider({
        files: [{ path: 'demo.mp4', kind: 'binary', sourceState: 'live-readonly' }],
        snapshots: {
          'demo.mp4': { kind: 'binary', url: 'blob:authorized-demo-video' },
        },
      });
      const view = await render(
        <SessionFileContentView
          sessionId={session.id}
          session={session}
          filePath="demo.mp4"
          fileProvider={provider}
          active
        />
      );
      await flushMicrotasks();

      const player = view.querySelector('[data-testid="video-player"]');
      expect(player).not.toBeNull();
      expect(view.querySelector('[data-scroll-area-viewport]')).toBeNull();
      expect(player?.closest('[data-scroll-area-viewport]')).toBeNull();
      expect(view.querySelector('button[aria-label="Play"]')).not.toBeNull();
    } finally {
      await rerender(null);
      pauseSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });
});
