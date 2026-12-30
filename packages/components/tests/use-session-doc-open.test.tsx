// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionHistory, SessionId, SessionMeta } from '@lody/shared';
import type { RoomSyncState } from '../src/lib/room-sync-state';
import {
  runtimeAtom,
  type SessionDocState,
  type SessionDocStore,
  type WorkspaceRuntime,
} from '../src/atoms/runtime';
import { activeWorkspaceRuntimeAtom } from '../src/atoms/runtime';
import { useSessionDoc, useSessionDocSyncState } from '../src/hooks/use-session-doc';
import { useOptimisticForkChatSurface } from '../src/hooks/use-optimistic-session-fork';
import {
  acceptOptimisticFork,
  buildOptimisticForkMeta,
  optimisticForkRegistryAtom,
  startOptimisticFork,
} from '../src/lib/optimistic-session-fork';
import { createLoroSessionData } from '@lody/shared/session-data';
import {
  createConversationViewFromReader,
  type ConversationView,
} from '../src/lib/conversation-view';
import {
  FIXTURE_SESSION_ID,
  buildFixtureHistory,
  buildSessionDoc,
  reimport,
} from './conversation-view-fixtures';
import { openReaderView } from './conversation-view-fixtures';

let root: Root;
let container: HTMLDivElement;
const views: ConversationView[] = [];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  for (const view of views.splice(0)) view.dispose();
  container.remove();
  vi.unstubAllGlobals();
});

async function openStore(
  sessionId: SessionId = FIXTURE_SESSION_ID,
  syncState: RoomSyncState = 'synced'
): Promise<SessionDocStore> {
  const view = await openReaderView(reimport(buildSessionDoc(buildFixtureHistory(3))), {
    sessionId,
  });
  views.push(view);
  const state = { session: { id: sessionId }, mq: [] } as unknown as SessionDocState;
  return {
    sessionId,
    history: view,
    getState: () => state,
    getSyncState: (): RoomSyncState => syncState,
    subscribe: () => () => {},
    subscribeSyncState: () => () => {},
    acquireSync: () => () => {},
  } as unknown as SessionDocStore;
}

function renderSessionDoc(runtime: Partial<WorkspaceRuntime>) {
  const store = createStore();
  store.set(runtimeAtom, {
    workspaceId: 'workspace-id',
    workspaceSlug: 'workspace-slug',
    ...runtime,
  } as WorkspaceRuntime);
  expect(store.get(activeWorkspaceRuntimeAtom)).not.toBeNull();
  const commits: { ready: boolean; turns: number }[] = [];
  function Probe() {
    const { ready, history } = useSessionDoc(FIXTURE_SESSION_ID);
    commits.push({ ready, turns: history?.turnCount ?? 0 });
    return null;
  }
  act(() => {
    root.render(
      <Provider store={store}>
        <Probe />
      </Provider>
    );
  });
  return commits;
}

describe('useSessionDoc opening', () => {
  it('renders an already-open store in its first commit', async () => {
    const open = await openStore();
    let acquired = 0;
    const commits = renderSessionDoc({
      peekSessionStore: (id) => (id === FIXTURE_SESSION_ID ? open : undefined),
      acquireSessionStore: async () => {
        acquired += 1;
        return open;
      },
      releaseSessionStoreRef: () => {},
    });

    expect(commits[0]).toEqual({ ready: true, turns: open.history.turnCount });
    expect(commits.every((commit) => commit.ready)).toBe(true);
    // The first render only reads; the effect still takes the reference.
    await act(async () => {});
    expect(acquired).toBe(1);
  });

  it('useSessionDocSyncState peeks cached stores on mount and across session switches without a reset frame', async () => {
    const sessionA = FIXTURE_SESSION_ID;
    const sessionB = 'session-cached-b' as SessionId;
    const storeA = await openStore(sessionA, 'synced');
    const storeB = await openStore(sessionB, 'syncing');
    const byId = new Map<SessionId, SessionDocStore>([
      [sessionA, storeA],
      [sessionB, storeB],
    ]);

    const jotaiStore = createStore();
    jotaiStore.set(runtimeAtom, {
      workspaceId: 'workspace-id',
      workspaceSlug: 'workspace-slug',
      peekSessionStore: (id: SessionId) => byId.get(id),
      acquireSessionStore: async (id: SessionId) => byId.get(id)!,
      releaseSessionStoreRef: () => {},
    } as unknown as WorkspaceRuntime);

    const commits: Array<{
      sessionId: SessionId;
      ready: boolean;
      syncState: RoomSyncState;
      hasLocalHistory: boolean;
    }> = [];
    function Probe({ sessionId }: { sessionId: SessionId }) {
      const result = useSessionDocSyncState(sessionId);
      commits.push({
        sessionId,
        ready: result.ready,
        syncState: result.syncState,
        hasLocalHistory: result.hasLocalHistory,
      });
      return null;
    }

    act(() => {
      root.render(
        <Provider store={jotaiStore}>
          <Probe sessionId={sessionA} />
        </Provider>
      );
    });
    expect(commits[0]).toEqual({
      sessionId: sessionA,
      ready: true,
      syncState: 'synced',
      hasLocalHistory: true,
    });

    const beforeSwitch = commits.length;
    act(() => {
      root.render(
        <Provider store={jotaiStore}>
          <Probe sessionId={sessionB} />
        </Provider>
      );
    });
    const afterSwitch = commits.slice(beforeSwitch);
    expect(afterSwitch[0]).toEqual({
      sessionId: sessionB,
      ready: true,
      syncState: 'syncing',
      hasLocalHistory: true,
    });
    expect(afterSwitch.every((c) => c.ready && c.hasLocalHistory)).toBe(true);
  });

  it('useOptimisticForkChatSurface keeps preview visible until real fork tail turns hydrate', async () => {
    const sourceId = FIXTURE_SESSION_ID;
    const targetId = 'fork-target-1' as SessionId;
    const sourceHistory = buildFixtureHistory(2);
    const sourceStore = await openStore(sourceId, 'synced');
    const originTurn: SessionHistory = {
      id: `session-fork-origin:${targetId}`,
      timestamp: '2026-01-01T00:05:00.000Z',
      role: 'system',
      fileDiff: [],
      finished: true,
      read: true,
      items: [
        {
          type: 'system_notice',
          name: 'session_fork_origin',
          meta: { sourceSessionId: sourceId, sourceTurnId: 'a-1', sourceTitle: 'Source' },
        },
      ],
    };
    const forkDoc = buildSessionDoc([...sourceHistory, originTurn]);
    const forkData = createLoroSessionData({ doc: forkDoc, sessionId: targetId });
    const bodyGate = Promise.withResolvers<void>();
    const readForDisplay = forkData.history.readTurnForDisplay!.bind(forkData.history);
    const targetView = createConversationViewFromReader(
      {
        ...forkData.history,
        readTurnForDisplay: async (turnId) => {
          await bodyGate.promise;
          return readForDisplay(turnId);
        },
      },
      {
        sessionId: targetId,
        tailKeep: 0,
        scheduleIdle: () => () => {},
        yieldToEventLoop: () => Promise.resolve(),
      }
    );
    views.push(targetView);

    // Wait until the target directory is populated with `session-fork-origin`
    // while bodies remain gated behind `bodyGate`.
    for (let i = 0; i < 50 && targetView.turnCount === 0; i += 1) await Promise.resolve();
    expect(targetView.indexOf(`session-fork-origin:${targetId}`)).toBeGreaterThanOrEqual(0);
    expect(targetView.isHydrated(0)).toBe(false);

    const sourceMeta = {
      id: sourceId,
      machineId: 'machine-1',
      userId: 'user-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      isArchived: false,
      cliType: 'builtin',
      agentType: 'claude',
      agentConfigId: 'agent-1',
      title: 'Source',
    } as unknown as SessionMeta;
    const jotaiStore = createStore();
    const optimisticMeta = buildOptimisticForkMeta(sourceMeta, {
      targetSessionId: targetId,
      placement: 'tab',
      requestedByUserId: 'user-1',
    });
    jotaiStore.set(optimisticForkRegistryAtom, (prev) =>
      acceptOptimisticFork(
        startOptimisticFork(prev, {
          targetSessionId: targetId,
          sourceSessionId: sourceId,
          sourceRootSessionId: sourceId,
          sourceTurnId: 'a-1',
          sourceTitle: 'Source',
          source: sourceMeta,
          placement: 'tab',
          optimisticMeta,
        }),
        targetId,
        { metaReady: true }
      )
    );
    const runtime = {
      workspaceId: 'workspace-id',
      workspaceSlug: 'workspace-slug',
      peekSessionStore: (id: SessionId) => (id === sourceId ? sourceStore : undefined),
      acquireSessionStore: async () => sourceStore,
      releaseSessionStoreRef: () => {},
    } as unknown as WorkspaceRuntime;

    const observed: Array<{
      isShowingPreview: boolean;
      usingRawView: boolean;
      rawHydrated: boolean;
    }> = [];
    function Probe() {
      const record = jotaiStore.get(optimisticForkRegistryAtom).active[targetId] ?? null;
      const surface = useOptimisticForkChatSurface({
        sessionId: targetId,
        runtime,
        optimisticFork: record,
        rawConversationView: targetView,
        sessionDoc: {},
        sessionDocReady: true,
        sessionDocSyncState: 'synced',
        t: (_k, fallback) => fallback,
      });
      observed.push({
        isShowingPreview: surface.isShowingPreview,
        usingRawView: surface.conversationView === targetView,
        rawHydrated: targetView.isHydrated(0) && targetView.isHydrated(targetView.turnCount - 1),
      });
      return null;
    }

    await act(async () => {
      root.render(
        <Provider store={jotaiStore}>
          <Probe />
        </Provider>
      );
    });

    // Real directory is present, but bodies are still blocked -> preview must stay up.
    expect(observed.at(-1)).toEqual({
      isShowingPreview: true,
      usingRawView: false,
      rawHydrated: false,
    });
    expect(jotaiStore.get(optimisticForkRegistryAtom).active[targetId]).toBeDefined();

    await act(async () => {
      bodyGate.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Once real bodies hydrate, handoff switches directly to the hydrated real view.
    expect(observed.at(-1)).toEqual({
      isShowingPreview: false,
      usingRawView: true,
      rawHydrated: true,
    });
    expect(jotaiStore.get(optimisticForkRegistryAtom).active[targetId]).toBeUndefined();
    forkData.dispose();
    forkDoc.free();
  });
});
