// @vitest-environment jsdom
import { chatLandingSessionStateAtomFamily } from '../src/atoms/local-storage-cache';
import { buildChatLandingDraftKey } from '../src/atoms/chat-landing-draft';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createStaticStore, type PlatformProvider } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import {
  getSessionRoomId,
  type RoostHistorySyncState,
  type SessionHistory,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { userAtom } from '../src/atoms';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import { lodyPresenceNowMsAtom, lodyPresenceStatesAtom } from '../src/atoms/presence';
import { createConversationViewFromHistory } from '../src/lib/conversation-view/create-conversation-view-from-history';
import {
  SessionHistoryReader,
  SessionHistoryView,
} from '../src/components/sessions/session-history-reader';
import { WINDOW_DRAG_REGION_CLASS, WINDOWS_CAPTION_PAD_CLASS } from '../src/ui/window-drag-region';
import {
  AuthenticatedConvexContext,
  type AuthenticatedConvexContextValue,
} from '../src/hooks/use-authenticated-convex';
import { initI18n } from '../src/i18n';
import { TEST_CLOUD_PLATFORM } from './test-platform';

vi.mock('../src/hooks/use-workspace-members', () => ({
  useWorkspaceMembers: () => ({ members: [], isMultiMember: false }),
}));
vi.mock('../src/hooks/use-session-sharing', () => ({
  useSessionSharing: () => ({
    resolve: () => ({
      visibility: 'team',
      access: 'read',
      canManage: false,
      machineId: 'unshared-owner-machine',
      localProjectId: null,
      machineName: null,
      projectName: null,
    }),
  }),
}));
const navigateMock = vi.fn(async () => {});
vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ navigate: navigateMock }) }));
// The browser story exercises the real windowed renderer; these tests exercise the
// connected reader and real C1 export gate without a jsdom virtual viewport.
vi.mock('../src/components/ai-gui', () => ({
  default: ({ sessionId }: { sessionId: string }) => <div data-history-stream={sessionId} />,
}));
vi.mock('../src/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../src/hooks/use-machine-online-status', () => ({
  useMachineOnlineStatus: () => machineStatus,
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sessionId = 'owner-history' as SessionId;
const workspaceId = 'encrypted-team' as WorkspaceId;
const history: SessionHistory[] = [
  {
    id: 'question',
    role: 'user',
    timestamp: '2026-10-01T00:00:00Z',
    fileDiff: [],
    items: [{ type: 'text', text: 'Original historical question.' }],
  },
  {
    id: 'answer',
    role: 'assistant',
    timestamp: '2026-10-01T00:00:01Z',
    fileDiff: [],
    finished: true,
    items: [{ type: 'text', text: 'The complete historical answer.' }],
  },
];
let root: Root, container: HTMLDivElement;
let store: ReturnType<typeof createStore>;
let view: ReturnType<typeof createConversationViewFromHistory>;
const writes: string[] = [];
let machineOperations = 0;
let activeReaders = 0;
let documentAcquisitions = 0;
let machineStatus: 'unknown' | 'offline';
let historySync: RoostHistorySyncState | undefined;
let syncState: 'syncing' | 'synced' = 'synced';
const syncListeners = new Set<(state: typeof syncState) => void>();
const platform: PlatformProvider = {
  ...TEST_CLOUD_PLATFORM,
  identity: {
    ...TEST_CLOUD_PLATFORM.identity,
    session: createStaticStore({ status: 'authenticated', user: { id: 'member' } }),
  },
  cloudApi: {
    ...TEST_CLOUD_PLATFORM.cloudApi,
    useQuery: () => undefined,
    useMutation: () => async () => {
      throw new Error('Reading history must not write to the cloud');
    },
    useAction: () => async () => {
      throw new Error('Reading history must not run a cloud action');
    },
  },
};
const authenticatedConvex: AuthenticatedConvexContextValue = {
  authSessionId: 'member-auth-session',
  isAuthenticated: true,
  isLoading: false,
  isRecovering: false,
  confirmedUnauthenticated: false,
  claimAutomaticCommand: () => false,
  requestAuthRecovery: () => {},
};
beforeEach(async () => {
  await initI18n('en');
  navigateMock.mockClear();
  writes.length = 0;
  machineOperations = 0;
  activeReaders = 0;
  documentAcquisitions = 0;
  machineStatus = 'unknown';
  historySync = undefined;
  syncState = 'synced';
  syncListeners.clear();
  view = createConversationViewFromHistory({
    sessionId,
    getHistory: () => history,
    subscribe: () => () => {},
  });
  const state = { session: { id: sessionId }, mq: [] };
  const sessionStore = {
    sessionId,
    doc: {},
    get history() {
      return view;
    },
    getState: () => state,
    getSyncState: () => syncState,
    getHistorySync: () => historySync,
    subscribe: () => () => {},
    subscribeSyncState: (listener: (next: typeof syncState) => void) => {
      syncListeners.add(listener);
      return () => {
        syncListeners.delete(listener);
      };
    },
    acquireSync: () => () => {},
  };
  store = createStore();
  store.set(userAtom, { id: 'member' } as never);
  store.set(currentWorkspaceIdAtom, workspaceId);
  store.set(currentWorkspaceSlugAtom, 'encrypted-team');
  store.set(workspaceContentModeAtom, {
    accountId: 'member',
    workspaceId,
    workspaceSlug: 'encrypted-team',
    descriptor: {
      workspaceId,
      contentMode: 'e2ee',
      contentModeVersion: 1,
      genesisHash: '11'.repeat(32),
    },
  } as never);
  store.set(runtimeAtom, {
    workspaceId,
    workspaceSlug: 'encrypted-team',
    accountId: 'member',
    contentMode: 'e2ee',
    peekSessionStore: () => sessionStore,
    acquireSessionStore: async () => {
      activeReaders++;
      documentAcquisitions++;
      return sessionStore;
    },
    releaseSessionStoreRef: () => {
      activeReaders--;
    },
    withSessionStore: async (_id: SessionId, read: (source: typeof sessionStore) => unknown) => {
      activeReaders++;
      try {
        return await read(sessionStore);
      } finally {
        activeReaders--;
      }
    },
    waitForContentAdmission: async () => {},
    rpc: {
      call: () => {
        machineOperations++;
        throw new Error('History must not send a machine RPC');
      },
    },
  } as unknown as WorkspaceRuntime);
  store.set(sessionMetaCacheAtom, {
    [getSessionRoomId(sessionId)]: {
      id: sessionId,
      machineId: 'unshared-owner-machine',
      userId: 'owner',
      title: 'Prior conversation',
      cliType: 'builtin',
      agentType: 'codex',
      createdAt: '2026-10-01T00:00:00Z',
    } as never,
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        writes.push(text);
      },
    },
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  expect(activeReaders).toBe(0);
  container.remove();
  view.dispose();
  delete window.__LODY_ELECTRON__;
  delete window.__LODY_PLATFORM__;
});
async function render(onBack?: () => void) {
  await act(async () =>
    root.render(
      <AuthenticatedConvexContext.Provider value={authenticatedConvex}>
        <PlatformContext.Provider value={platform}>
          <Provider store={store}>
            <SessionHistoryReader
              rootSessionId={sessionId}
              sessionId={sessionId}
              onMobileBack={onBack}
            />
          </Provider>
        </PlatformContext.Provider>
      </AuthenticatedConvexContext.Provider>
    )
  );
}
async function selectCopy() {
  await act(async () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!.click()
  );
  const trigger = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (x) => x.textContent === 'Copy'
  )!;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  });
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((x) => x.textContent === 'Copy as Markdown')!
      .click()
  );
}

it.each([
  { role: 'admin', offered: true },
  { role: 'member', offered: false },
  { role: null, offered: false },
] as const)(
  'offers permanent deletion of an archived conversation only to a verified admin; role=$role',
  async ({ role, offered }) => {
    store.set(runtimeAtom, {
      ...store.get(runtimeAtom)!,
      protectedMemberRole: { get: () => role, subscribe: () => () => {} },
    });
    const cached = store.get(sessionMetaCacheAtom);
    const roomId = getSessionRoomId(sessionId);
    store.set(sessionMetaCacheAtom, {
      ...cached,
      [roomId]: { ...cached[roomId]!, isArchived: true },
    });
    await render();
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!.click()
    );
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.some((item) => item.textContent === 'Copy')).toBe(true);
    const remove = items.find((item) => item.textContent === 'Delete permanently');
    expect(Boolean(remove)).toBe(offered);
    if (remove) {
      await act(async () => remove.click());
      expect(document.body.textContent).toContain('Delete permanently?');
    }
    // Opening the entry only asks for confirmation.
    expect(machineOperations).toBe(0);
  }
);

it('opens published read-only Roost history with an offline owner', async () => {
  const runtime = store.get(runtimeAtom)!;
  const admission = store.get(workspaceContentModeAtom)!;
  store.set(runtimeAtom, { ...runtime, contentMode: 'plaintext', cloudStreamsEnabled: true });
  store.set(workspaceContentModeAtom, {
    ...admission,
    descriptor: { workspaceId, contentMode: 'plaintext', contentModeVersion: 1 },
  });
  const metadata = store.get(sessionMetaCacheAtom);
  const roomId = getSessionRoomId(sessionId);
  store.set(sessionMetaCacheAtom, {
    ...metadata,
    [roomId]: {
      ...metadata[roomId]!,
      historyBackend: 'roost',
    },
  });
  machineStatus = 'offline';
  historySync = { source: 'streams', phase: 'ready', newerVersionPending: true };
  await render();

  expect(container.querySelector('[data-history-stream]')).toBeTruthy();
  expect(container.textContent).not.toContain('History from');
  expect(container.textContent).toContain('Showing the previous version');
});

it('opens published read-only encrypted Roost history with an offline owner', async () => {
  const runtime = store.get(runtimeAtom)!;
  store.set(runtimeAtom, { ...runtime, contentMode: 'e2ee', cloudStreamsEnabled: true });
  const metadata = store.get(sessionMetaCacheAtom);
  const roomId = getSessionRoomId(sessionId);
  store.set(sessionMetaCacheAtom, {
    ...metadata,
    [roomId]: {
      ...metadata[roomId]!,
      historyBackend: 'roost',
    },
  });
  machineStatus = 'offline';
  historySync = { source: 'streams', phase: 'ready', newerVersionPending: false };
  await render();

  expect(container.querySelector('[data-history-stream]')).toBeTruthy();
  expect(container.textContent).not.toContain('History from');
});

it('describes retained private messages without hiding a refusal or a failed initial read', async () => {
  const renderHistory = async (id: SessionId, sync: RoostHistorySyncState, ready = true) =>
    act(async () =>
      root.render(
        <PlatformContext.Provider value={platform}>
          <Provider store={store}>
            <SessionHistoryView
              sessionId={id}
              title="Prior conversation"
              history={ready ? view : null}
              ready={ready}
              historySync={sync}
            />
          </Provider>
        </PlatformContext.Provider>
      )
    );
  const privateId = 'ps1_retained' as SessionId;
  const retry = { source: 'streams', phase: 'retrying' } as const;
  await renderHistory(privateId, retry);
  expect(container.textContent).toContain('Only previously synced messages are shown.');
  expect(container.textContent).not.toContain('History read failed');
  await renderHistory(privateId, { source: 'streams', phase: 'ready' });
  expect(container.textContent).not.toContain('Only previously synced');
  await renderHistory(privateId, { source: 'streams', phase: 'refused', httpStatus: 403 });
  expect(container.textContent).toContain('Cloud history access denied');
  await renderHistory(privateId, retry, false);
  expect(container.textContent).toContain('History read failed');
  await renderHistory(sessionId, retry);
  expect(container.textContent).toContain('History read failed');
});

it('reads and copies history in one action, without a composer or machine operation', async () => {
  await render();
  expect(container.textContent).toContain('Prior conversation');
  expect(container.querySelector('footer [role="status"]')?.textContent).toBe(
    'This conversation is read-only'
  );
  expect(container.querySelector('textarea, input, [contenteditable="true"]')).toBeNull();
  expect(
    container
      .querySelector('[data-window-session-ready]')
      ?.getAttribute('data-window-session-ready')
  ).toBe(sessionId);
  await selectCopy();
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain('Original historical question.');
  expect(writes[0]).toContain('The complete historical answer.');
  expect(machineOperations).toBe(0);
});

it('keeps the history menu, copying and back navigation working in an Electron window', async () => {
  window.__LODY_ELECTRON__ = true;
  window.__LODY_PLATFORM__ = { os: 'darwin', homeDir: '/Users/test' };
  let returned = false;
  await render(() => {
    returned = true;
  });
  await selectCopy();
  expect(writes).toHaveLength(1);
  await act(async () =>
    container.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!.click()
  );
  expect(returned).toBe(true);
  expect(container.textContent).toContain('Prior conversation');
  expect(machineOperations).toBe(0);
});

it('does not display a view retained from another runtime or export after an account change', async () => {
  const read = Promise.withResolvers<void>();
  const readAll = view.readAll.bind(view);
  view.readAll = async () => {
    await read.promise;
    return readAll();
  };
  await render();
  await selectCopy();
  await act(async () => {
    store.set(userAtom, { id: 'other-member' } as never);
  });
  await act(async () => read.resolve());
  expect(writes).toEqual([]);
  await act(async () => {
    const host = store.get(runtimeAtom)!;
    store.set(runtimeAtom, { ...host, peekSessionStore: () => undefined } as WorkspaceRuntime);
  });
  expect(container.querySelector('[data-window-session-ready]')).toBeNull();
  expect(machineOperations).toBe(0);
});

it('does not announce an empty cold replica as ready before its first remote sync', async () => {
  view.dispose();
  view = createConversationViewFromHistory({
    sessionId,
    getHistory: () => [],
    subscribe: () => () => {},
  });
  syncState = 'syncing';
  await render();
  expect(container.querySelector('[data-window-session-ready]')).toBeNull();
  await selectCopy();
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(writes).toEqual([]);
  await act(async () => {
    syncState = 'synced';
    for (const listener of syncListeners) listener(syncState);
  });
  expect(container.querySelector('[data-window-session-ready]')).not.toBeNull();
  expect(machineOperations).toBe(0);
});

it('opens a read-only machine-owned history backend without exposing write controls', async () => {
  const cached = store.get(sessionMetaCacheAtom);
  store.set(sessionMetaCacheAtom, {
    [getSessionRoomId(sessionId)]: {
      ...cached[getSessionRoomId(sessionId)]!,
      historyBackend: 'roost',
    },
  });
  await render();
  expect(container.querySelector('[data-window-session-ready]')).not.toBeNull();
  expect(container.querySelector('textarea, [contenteditable="true"]')).toBeNull();
  expect(documentAcquisitions).toBe(1);
  expect(machineOperations).toBe(0);
  expect(writes).toEqual([]);
});

it.each([false, true])(
  'references a read-shared session while preserving the draft; machine moved=%s',
  async (moved) => {
    const runtime = store.get(runtimeAtom)!;
    let machineId = 'unshared-owner-machine';
    const grant = { machineId, canManage: false, readSharedSessionIds: [sessionId] };
    const meta = store.get(sessionMetaCacheAtom)[getSessionRoomId(sessionId)];
    Object.assign(runtime, {
      repo: { getDocMeta: async () => ({ meta: { ...meta, machineId } }) },
    });
    platform.sessionAccess = {
      list: async () => [grant],
      read: async () => {
        if (moved) machineId = 'different-machine';
        return grant;
      },
      set: async () => {
        throw new Error('not-owner');
      },
      subscribe: () => () => {},
    };
    const draftAtom = chatLandingSessionStateAtomFamily(
      buildChatLandingDraftKey('member', 'encrypted-team')
    );
    store.set(draftAtom, { ...store.get(draftAtom), prompt: 'Keep my draft', mentionRanges: [] });
    try {
      await render();
      await act(async () =>
        [...container.querySelectorAll('button')]
          .find((button) => button.textContent === 'Reference in a new session')!
          .click()
      );
      const draft = store.get(draftAtom);
      if (moved) expect(draft.prompt).toBe('Keep my draft');
      else {
        expect(draft.prompt).toMatch(/^Keep my draft @/);
        expect(draft.mentionRanges).toEqual([
          expect.objectContaining({ value: sessionId, kind: 'session' }),
        ]);
      }
      expect(machineOperations).toBe(0);
    } finally {
      delete platform.sessionAccess;
    }
  }
);

it.each([false, true])(
  'shows the current pin action, info bar machine, and read-only composer; pinned=%s',
  async (pinned) => {
    let toggled = false;
    await act(async () =>
      root.render(
        <PlatformContext.Provider value={platform}>
          <Provider store={store}>
            <SessionHistoryView
              sessionId={sessionId}
              title="Prior conversation"
              history={view}
              ready
              machineName="Studio Mac"
              pinned={pinned}
              onTogglePin={() => {
                toggled = true;
              }}
            />
          </Provider>
        </PlatformContext.Provider>
      )
    );
    expect(container.querySelector('[data-info-bar-surface]')?.textContent).toContain('Studio Mac');
    expect(container.querySelector('footer [role="status"]')?.textContent).toBe(
      'This conversation is read-only'
    );
    expect(container.querySelector('textarea, input, [contenteditable="true"]')).toBeNull();
    expect(container.querySelector('footer button')).toBeNull();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!.click()
    );
    const action = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === (pinned ? 'Unpin Session' : 'Pin Session')
    );
    expect(action).toBeDefined();
    await act(async () => action!.click());
    expect(toggled).toBe(true);
  }
);

it('renders contained child tabs in the top tab bar and navigates with explicit session: tab search', async () => {
  const childSessionId = 'child-history' as SessionId;
  const cached = store.get(sessionMetaCacheAtom);
  store.set(sessionMetaCacheAtom, {
    ...cached,
    [getSessionRoomId(childSessionId)]: {
      id: childSessionId,
      parentSessionId: sessionId,
      machineId: 'unshared-owner-machine',
      userId: 'owner',
      title: 'Follow-up tab',
      cliType: 'builtin',
      agentType: 'codex',
      createdAt: '2026-10-01T00:05:00Z',
    } as never,
  });

  await render();

  const tablist = container.querySelector('[role="tablist"]');
  expect(tablist).not.toBeNull();
  const tabs = [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
  expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
    'Prior conversation',
    'Follow-up tab',
  ]);
  expect(container.querySelector('button[aria-label="New tab"]')).toBeNull();
  expect(container.querySelector('textarea, input, [contenteditable="true"]')).toBeNull();

  await act(async () => {
    tabs[1]!.click();
  });
  expect(navigateMock).toHaveBeenCalledWith({
    to: '/$workspaceName/sessions/$sessionId',
    params: { workspaceName: 'encrypted-team', sessionId },
    search: { tab: `session:${childSessionId}` },
  });

  await act(async () => {
    tabs[0]!.click();
  });
  expect(navigateMock).toHaveBeenCalledWith({
    to: '/$workspaceName/sessions/$sessionId',
    params: { workspaceName: 'encrypted-team', sessionId },
    search: { tab: `session:${sessionId}` },
  });
  expect(machineOperations).toBe(0);
});

it('reserves the Windows caption inset on desktop read-only headers but not on native shells', async () => {
  const prevElectron = window.__LODY_ELECTRON__;
  const prevPlatform = window.__LODY_PLATFORM__;
  window.__LODY_ELECTRON__ = true;
  window.__LODY_PLATFORM__ = { os: 'win32' };
  try {
    const renderHeader = async (nativeApp: boolean) => {
      await act(async () =>
        root.render(
          <PlatformContext.Provider value={platform}>
            <Provider store={store}>
              <SessionHistoryView
                sessionId={sessionId}
                title="Prior conversation"
                history={view}
                ready
                nativeApp={nativeApp}
              />
            </Provider>
          </PlatformContext.Provider>
        )
      );
      return [...container.querySelector('header')!.classList];
    };

    const desktopClasses = await renderHeader(false);
    expect(desktopClasses).toContain(WINDOW_DRAG_REGION_CLASS);
    expect(desktopClasses).toContain(WINDOWS_CAPTION_PAD_CLASS);

    const nativeClasses = await renderHeader(true);
    expect(nativeClasses).not.toContain(WINDOWS_CAPTION_PAD_CLASS);
  } finally {
    window.__LODY_ELECTRON__ = prevElectron;
    window.__LODY_PLATFORM__ = prevPlatform;
  }
});

it('shows pending ask_question content to read-only viewers without allowing selection or machine writes', async () => {
  const questionMeta = (id: string, question: string, options: string[]) => ({
    lody: {
      elicitation: {
        version: 1,
        source: 'lody',
        allowCustomAnswer: true,
        questions: [
          {
            id,
            header: 'Decision',
            question,
            options: options.map((label) => ({ label })),
            multiSelect: false,
            note: { fieldId: `${id}_note`, title: 'Additional context' },
          },
        ],
      },
    },
  });

  let currentHistory: SessionHistory[] = [
    {
      id: 'user-1',
      role: 'user',
      timestamp: '2026-10-01T00:00:00Z',
      fileDiff: [],
      items: [{ type: 'text', text: 'Help me pick a strategy.' }],
    },
    {
      id: 'assistant-1',
      role: 'assistant',
      timestamp: '2026-10-01T00:00:01Z',
      fileDiff: [],
      finished: false,
      items: [
        {
          type: 'tool_call',
          toolCallId: 'tc-exec',
          title: 'Run shell command',
          kind: 'execute',
          status: 'pending',
          permissionRequest: {
            requestId: 'req-exec',
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          },
        },
        {
          type: 'tool_call',
          toolCallId: 'tc-q1',
          title: 'Ask user question',
          kind: 'other',
          status: 'pending',
          permissionRequest: {
            requestId: 'req-q1',
            options: [
              { optionId: 'answer', name: 'Submit', kind: 'allow_once' },
              { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
            ],
            _meta: questionMeta('strategy', 'Which rollout strategy should we pick?', [
              'Canary',
              'Blue-green',
            ]),
          },
        },
        {
          type: 'tool_call',
          toolCallId: 'tc-q2',
          title: 'Ask user question',
          kind: 'other',
          status: 'pending',
          permissionRequest: {
            requestId: 'req-q2',
            options: [{ optionId: 'answer', name: 'Submit', kind: 'allow_once' }],
            _meta: questionMeta('region', 'Which region first?', ['US-East', 'EU-West']),
          },
        },
      ],
    },
  ];
  const historyListeners = new Set<() => void>();
  view.dispose();
  view = createConversationViewFromHistory({
    sessionId,
    getHistory: () => currentHistory,
    subscribe: (listener) => {
      historyListeners.add(listener);
      return () => {
        historyListeners.delete(listener);
      };
    },
  });

  const nowMs = 1_765_800_000_000;
  store.set(lodyPresenceNowMsAtom, nowMs);
  store.set(lodyPresenceStatesAtom, {
    [`session:${sessionId}:inst-1`]: {
      kind: 'session',
      sessionId,
      machineId: 'unshared-owner-machine' as never,
      instanceId: 'inst-1' as never,
      status: { type: 'requestPermission' },
      updatedAt: nowMs,
    },
  });

  await render();

  expect(container.textContent).toContain('Which rollout strategy should we pick?');
  expect(container.textContent).toContain('Canary');
  expect(container.textContent).toContain('Blue-green');
  expect(container.textContent).toContain('Waiting for the author');
  expect(container.textContent).not.toContain('Run shell command');
  expect(container.textContent).not.toContain('Submit');
  expect(container.querySelector('textarea, input, [contenteditable="true"]')).toBeNull();

  const canaryOption = [...container.querySelectorAll<HTMLElement>('[role="button"]')].find((el) =>
    el.textContent?.includes('Canary')
  );
  expect(canaryOption).toBeDefined();
  expect(canaryOption!.getAttribute('aria-disabled')).toBe('true');
  expect(canaryOption!.getAttribute('aria-pressed')).toBe('false');
  await act(async () => {
    canaryOption!.click();
  });
  expect(canaryOption!.getAttribute('aria-pressed')).toBe('false');
  expect(machineOperations).toBe(0);

  const nextRequestButton = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Next request"]'
  );
  expect(nextRequestButton).not.toBeNull();
  await act(async () => {
    nextRequestButton!.click();
  });
  expect(container.textContent).toContain('Which region first?');
  expect(container.textContent).toContain('US-East');

  // Survives missing live presence while durable awaitingUserSince is set on meta.
  await act(async () => {
    store.set(lodyPresenceStatesAtom, {});
    const cached = store.get(sessionMetaCacheAtom);
    const roomId = getSessionRoomId(sessionId);
    store.set(sessionMetaCacheAtom, {
      ...cached,
      [roomId]: { ...cached[roomId]!, awaitingUserSince: nowMs },
    });
  });
  expect(container.textContent).toContain('Which region first?');

  // Fresh non-waiting live presence overrides a stale durable awaitingUserSince marker.
  await act(async () => {
    store.set(lodyPresenceStatesAtom, {
      [`session:${sessionId}:inst-1`]: {
        kind: 'session',
        sessionId,
        machineId: 'unshared-owner-machine' as never,
        instanceId: 'inst-1' as never,
        status: { type: 'initializing' },
        updatedAt: nowMs,
      },
    });
  });
  expect(container.textContent).not.toContain('Which region first?');

  // Restore awaiting state before verifying outcome sync clears the card.
  await act(async () => {
    store.set(lodyPresenceStatesAtom, {});
  });
  expect(container.textContent).toContain('Which rollout strategy should we pick?');

  // Clears once all questions have outcomes (flush the animation-frame subscription deterministically).
  vi.useFakeTimers();
  try {
    await act(async () => {
      currentHistory = [
        currentHistory[0]!,
        {
          ...currentHistory[1]!,
          items: (currentHistory[1]!.items as Array<Record<string, unknown>>).map((item) =>
            item.type === 'tool_call' && item.permissionRequest
              ? {
                  ...item,
                  permissionRequest: {
                    ...(item.permissionRequest as Record<string, unknown>),
                    outcome: { outcome: 'selected', optionId: 'answer' },
                  },
                }
              : item
          ) as SessionHistory['items'],
        },
      ];
      for (const listener of historyListeners) listener();
      vi.advanceTimersToNextFrame();
    });
  } finally {
    vi.useRealTimers();
  }
  expect(container.textContent).not.toContain('Which region first?');
  expect(container.textContent).not.toContain('Which rollout strategy should we pick?');
  expect(machineOperations).toBe(0);
});
