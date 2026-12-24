// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { atom, createStore, Provider } from 'jotai';
import { getMachineRoomId, type MachineMeta, type SessionId, type SessionMeta } from '@lody/shared';
import { botModeFeatureEnabledAtom } from '../src/atoms';
import { runtimeAtom, type SessionDocState, type WorkspaceRuntime } from '../src/atoms/runtime';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { lodyPresenceSyncStateAtom } from '../src/atoms/presence';
import { ElectronSessionCompletionNotifier } from '../src/components/electron-session-completion-notifier';

vi.mock('../src/hooks/use-visible-session-metas', () => ({
  useVisibleSessionMetas: vi.fn(),
}));

vi.mock('../src/atoms', () => ({
  botModeFeatureEnabledAtom: atom<boolean>(false),
  currentWorkspaceSlugAtom: atom<string | null>('ws-1'),
  electronSessionCompletionNotificationsEnabledAtom: atom<boolean>(true),
  userAtom: atom<{ id: string } | null>({ id: 'user-1' }),
}));

const navigateMock = vi.fn();
let currentRouterPathname = '/ws-1/sessions/other';
let routerRefVersion = 0;
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({
    navigate: navigateMock,
    version: routerRefVersion,
    state: {
      location: {
        pathname: currentRouterPathname,
      },
    },
  }),
}));

let translateVersion = 0;
vi.mock('react-i18next', () => ({
  useTranslation: () => {
    const version = translateVersion;
    return {
      t: (key: string, params?: Record<string, unknown>) => {
        void version;
        if (params && typeof params === 'object' && 'title' in params) {
          return `${key}:${String(params.title)}`;
        }
        return key;
      },
    };
  },
}));

const showSessionCompletionNotification = vi.fn();
const unsubscribeClick = vi.fn();
const onSessionCompletionNotificationClick = vi.fn(() => unsubscribeClick);

function installWindowIpc() {
  Object.defineProperty(window, '__LODY_ELECTRON__', {
    configurable: true,
    value: true,
  });
  Object.defineProperty(window, 'ipc', {
    configurable: true,
    value: {
      invoke: async (channel: string, ...args: unknown[]) => {
        if (channel === 'notifications.showSessionCompletion') {
          return showSessionCompletionNotification(args[0]);
        }
        throw new Error(`unexpected invoke ${channel}`);
      },
      on: (channel: string, listener: (payload: unknown) => void) => {
        if (channel === 'app.sessionCompletionClick') {
          return onSessionCompletionNotificationClick(listener);
        }
        return () => {};
      },
      send: () => {},
    },
  });
}

function uninstallWindowIpc() {
  delete window.__LODY_ELECTRON__;
  delete window.ipc;
}

import { useVisibleSessionMetas } from '../src/hooks/use-visible-session-metas';
import { isAppForeground } from '../src/lib/session-completion-notification';

const mockedUseVisibleSessionMetas = vi.mocked(useVisibleSessionMetas);

function createSession(
  id: string,
  status: SessionMeta['status'],
  overrides: Partial<SessionMeta> = {}
): SessionMeta & { id: SessionId } {
  return {
    id: id as SessionId,
    userId: 'user-1',
    machineId: 'machine-1',
    title: `Session ${id}`,
    status,
    ...overrides,
  } as SessionMeta & { id: SessionId };
}

function createFakeSessionStore(initialNotification?: SessionDocState['notification']) {
  let state = { notification: initialNotification } as SessionDocState;
  const listeners = new Set<(next: SessionDocState) => void>();

  return {
    store: {
      acquireSync: () => () => {},
      waitUntilSynced: async () => {},
      getState: () => state,
      subscribe: (listener: (next: SessionDocState) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    emitNotification(notification: SessionDocState['notification']) {
      state = { ...state, notification } as SessionDocState;
      for (const listener of [...listeners]) {
        listener(state);
      }
    },
  };
}

describe('ElectronSessionCompletionNotifier', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let hasFocusSpy: ReturnType<typeof vi.spyOn> | undefined;
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    installWindowIpc();
    showSessionCompletionNotification.mockClear();
    onSessionCompletionNotificationClick.mockClear();
    navigateMock.mockClear();
    unsubscribeClick.mockClear();
    currentRouterPathname = '/ws-1/sessions/other';
    routerRefVersion = 0;
    translateVersion = 0;
    store = createStore();
    hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);

    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    uninstallWindowIpc();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    hasFocusSpy?.mockRestore();
    hasFocusSpy = undefined;
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = undefined;
    }
    if (container) {
      container.remove();
      container = undefined;
    }
    vi.clearAllMocks();
  });

  async function renderComponent() {
    root = createRoot(container!);
    await act(async () => {
      root!.render(
        React.createElement(
          Provider,
          { store },
          React.createElement(ElectronSessionCompletionNotifier)
        )
      );
    });
  }

  async function updateSessions(
    sessions: ReturnType<typeof createSession>[],
    options: { isLoading?: boolean } = {}
  ) {
    mockedUseVisibleSessionMetas.mockReturnValue({
      sessions,
      allActiveSessions: sessions,
      visibleMachineIds: new Set(),
      visibleLocalProjectKeys: new Set(),
      isLoading: options.isLoading ?? false,
    });
    await act(async () => {
      root?.render(
        React.createElement(
          Provider,
          { store },
          React.createElement(ElectronSessionCompletionNotifier)
        )
      );
    });
  }

  it('shows completion notification after 5s if session stays idle and app is not foreground', async () => {
    mockedUseVisibleSessionMetas.mockReturnValue({
      sessions: [createSession('s1', { type: 'running' })],
      allActiveSessions: [createSession('s1', { type: 'running' })],
      visibleMachineIds: new Set(),
      visibleLocalProjectKeys: new Set(),
      isLoading: false,
    });

    await renderComponent();

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    hasFocusSpy?.mockReturnValue(false);
    expect(isAppForeground()).toBe(false);

    await updateSessions([createSession('s1', { type: 'idle' })]);
    expect(showSessionCompletionNotification).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(5000);
      // Notification formatting resolves through a lazy import.
      await vi.dynamicImportSettled();
    });

    expect(showSessionCompletionNotification).toHaveBeenCalledTimes(1);
    expect(showSessionCompletionNotification).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 's1' })
    );
  });

  it('cancels pending completion notification if session goes back to working within 5s', async () => {
    mockedUseVisibleSessionMetas.mockReturnValue({
      sessions: [createSession('s1', { type: 'running' })],
      allActiveSessions: [createSession('s1', { type: 'running' })],
      visibleMachineIds: new Set(),
      visibleLocalProjectKeys: new Set(),
      isLoading: false,
    });

    await renderComponent();

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });

    await updateSessions([createSession('s1', { type: 'idle' })]);

    act(() => {
      vi.advanceTimersByTime(2500);
    });
    await updateSessions([createSession('s1', { type: 'running' })]);

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(showSessionCompletionNotification).not.toHaveBeenCalled();
  });

  it('does not show completion notification after 5s if app is in foreground', async () => {
    mockedUseVisibleSessionMetas.mockReturnValue({
      sessions: [createSession('s1', { type: 'running' })],
      allActiveSessions: [createSession('s1', { type: 'running' })],
      visibleMachineIds: new Set(),
      visibleLocalProjectKeys: new Set(),
      isLoading: false,
    });

    await renderComponent();

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });

    await updateSessions([createSession('s1', { type: 'idle' })]);

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(showSessionCompletionNotification).not.toHaveBeenCalled();
  });

  it('routes OS notification clicks for a Bot session directly to /bots/$botId only when Bot mode is enabled', async () => {
    const botSession = createSession('bot-session-1', { type: 'idle' }, {
      bot: { version: 1, botId: 'bot_primary_1' },
    } as Partial<SessionMeta>);
    mockedUseVisibleSessionMetas.mockReturnValue({
      sessions: [botSession],
      allActiveSessions: [botSession],
      visibleMachineIds: new Set(),
      visibleLocalProjectKeys: new Set(),
      isLoading: false,
    });

    await renderComponent();

    const clickListener = onSessionCompletionNotificationClick.mock.calls[0]?.[0] as
      | ((payload: { sessionId: string; workspaceSlug?: string }) => void)
      | undefined;
    expect(clickListener).toBeTypeOf('function');

    // Suppressed while Bot mode beta is off.
    act(() => {
      clickListener?.({ sessionId: 'bot-session-1', workspaceSlug: 'ws-1' });
    });
    expect(navigateMock).not.toHaveBeenCalled();

    // Routes once Bot mode beta is enabled.
    act(() => {
      store.set(botModeFeatureEnabledAtom as never, true as never);
    });
    act(() => {
      clickListener?.({ sessionId: 'bot-session-1', workspaceSlug: 'ws-1' });
    });

    expect(navigateMock).toHaveBeenCalledWith({
      to: '/$workspaceName/bots/$botId',
      params: { workspaceName: 'ws-1', botId: 'bot_primary_1' },
    });
  });

  it('delivers terminal completion notifications without cloud presenceSync and survives loading/router/i18n churn', async () => {
    const fakeStore = createFakeSessionStore(undefined);
    const runtime = {
      workspaceId: 'ws-id-1',
      workspaceSlug: 'ws-1',
      withSessionStore: async <T,>(_sessionId: SessionId, fn: (s: unknown) => Promise<T> | T) =>
        await fn(fakeStore.store),
    } as unknown as WorkspaceRuntime;

    store.set(runtimeAtom, runtime);
    store.set(lodyPresenceSyncStateAtom, 'idle');
    store.set(machineMetaCacheAtom, {
      [getMachineRoomId('machine-1' as MachineMeta['id'])]: {
        id: 'machine-1',
        protocolCapabilities: { terminalNotifications: 1 },
      } as MachineMeta,
    });

    const notificationId = 'a42f1111-1111-4111-8111-111111111111';
    mockedUseVisibleSessionMetas.mockReturnValue({
      sessions: [createSession('s1', { type: 'running' })],
      allActiveSessions: [createSession('s1', { type: 'running' })],
      visibleMachineIds: new Set(),
      visibleLocalProjectKeys: new Set(),
      isLoading: false,
    });

    await renderComponent();

    await updateSessions([createSession('s1', { type: 'idle' }, { notificationId })]);
    expect(showSessionCompletionNotification).not.toHaveBeenCalled();

    // Transient loading / router / i18n churn must not tear down the in-flight consumer.
    routerRefVersion += 1;
    translateVersion += 1;
    await updateSessions([createSession('s1', { type: 'idle' }, { notificationId })], {
      isLoading: true,
    });
    await updateSessions([createSession('s1', { type: 'idle' }, { notificationId })], {
      isLoading: false,
    });

    await act(async () => {
      fakeStore.emitNotification({
        id: notificationId,
        recipientId: 'user-1',
        turnId: 'turn-1',
        outcome: 'succeeded',
        presentation: {
          kind: 'conversation',
          conversationTitle: 'Windows fix',
          projectName: 'lody',
          replyPreview: 'Fixed the Windows path handling.',
        },
        createdAt: Date.now() + 200,
      });
      await vi.dynamicImportSettled();
    });

    expect(showSessionCompletionNotification).toHaveBeenCalledTimes(1);
    expect(showSessionCompletionNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        workspaceSlug: 'ws-1',
        title: 'Windows fix',
        body: 'lody\nFixed the Windows path handling.',
        allowWhileForeground: true,
      })
    );
  });
});
