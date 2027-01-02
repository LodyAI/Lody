// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatMessageQuote,
  getSessionRoomId,
  type SessionHistory,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { sessionMetaCacheAtom } from '../src/atoms/doc-meta';
import type { RoomSyncState } from '../src/lib/room-sync-state';
import {
  runtimeAtom,
  type SessionDocState,
  type SessionDocStore,
  type WorkspaceRuntime,
} from '../src/atoms/runtime';
import { activeWorkspaceRuntimeAtom } from '../src/atoms/runtime';
import { useSessionDoc, useSessionDocSyncState } from '../src/hooks/use-session-doc';
import { setCanonicalWorkspaceTransportProvider } from '../src/providers/canonical-app-server-registry';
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

  it('routes useSessionDoc remove/reorder/saveMessageQueueEdit through canonical Phase 3C queue commands', async () => {
    const mq = [
      {
        $cid: 'cid-a',
        userTurnId: 'in-a',
        task: 'first',
        userId: 'u-1',
        timestamp: '2026-12-31T10:00:00.000Z',
        isEditing: false,
      },
      {
        $cid: 'cid-b',
        userTurnId: 'in-b',
        task: 'second',
        userId: 'u-1',
        timestamp: '2026-12-31T10:00:01.000Z',
        isEditing: false,
      },
      {
        $cid: 'cid-c',
        userTurnId: 'in-c',
        task: 'third',
        userId: 'u-1',
        timestamp: '2026-12-31T10:00:02.000Z',
        isEditing: false,
      },
    ];
    const open = await openStore();
    const state = { session: { id: FIXTURE_SESSION_ID }, mq } as unknown as SessionDocState;
    const storeLike = {
      ...open,
      getState: () => state,
    } as unknown as SessionDocStore;

    const callOrder: string[] = [];
    let withdrawOutcome: 'withdrawn' | 'missing' | 'started' | 'unconfirmed' = 'withdrawn';
    const withdrawQueuedItem = vi.fn(async (params: { queueItemId: string; inputId: string }) => ({
      queueItemId: params.queueItemId,
      inputId: params.inputId,
      outcome: withdrawOutcome,
    }));
    const moveQueuedItem = vi.fn(async (params: { queueItemId: string; inputId: string }) => ({
      moved: true,
      queueItemId: params.queueItemId,
      inputId: params.inputId,
    }));
    const stageAttachments = vi.fn(async () => {
      callOrder.push('stage');
    });
    const editQueuedItem = vi.fn(async (params: { queueItemId: string; inputId: string }) => {
      callOrder.push('edit');
      return {
        queueItemId: params.queueItemId,
        inputId: params.inputId,
        editing: false,
        paused: false,
      };
    });
    const legacyRemove = vi.fn(async () => {});
    const legacyReorder = vi.fn(async () => {});

    setCanonicalWorkspaceTransportProvider({
      createHistoryTransport: () => null,
      createInputTransport: (wsId) =>
        wsId === 'ws-queue'
          ? {
              submit: vi.fn(async () => 'accepted' as const),
              lookupReceipt: vi.fn(async () => 'unknown' as const),
              stopTurn: vi.fn(async () => 'applied' as const),
              stageAttachments,
              cancelAttachmentStaging: vi.fn(async () => false),
              withdrawQueuedItem,
              moveQueuedItem,
              editQueuedItem,
            }
          : null,
    });

    let hook!: ReturnType<typeof useSessionDoc>;
    const jotaiStore = createStore();
    jotaiStore.set(sessionMetaCacheAtom, {
      [getSessionRoomId(FIXTURE_SESSION_ID)]: {
        id: FIXTURE_SESSION_ID,
        historyBackend: 'roost',
      } as SessionMeta,
    });
    jotaiStore.set(runtimeAtom, {
      workspaceId: 'ws-queue',
      workspaceSlug: 'ws-queue',
      peekSessionStore: () => storeLike,
      acquireSessionStore: async () => storeLike,
      releaseSessionStoreRef: () => {},
      withSessionStore: async (_id: SessionId, fn: (s: SessionDocStore) => unknown) =>
        fn(storeLike),
      writer: {
        removeSessionMessage: legacyRemove,
        reorderSessionMessages: legacyReorder,
      },
    } as unknown as WorkspaceRuntime);

    function Probe() {
      hook = useSessionDoc(FIXTURE_SESSION_ID);
      return null;
    }

    try {
      await act(async () => {
        root.render(
          <Provider store={jotaiStore}>
            <Probe />
          </Provider>
        );
      });

      // queue/withdraw: withdrawn & missing succeed; started & unconfirmed throw; after-send skips
      await hook.removeMessageQueueItem('cid-a');
      expect(withdrawQueuedItem).toHaveBeenCalledWith({
        sessionId: FIXTURE_SESSION_ID,
        queueItemId: 'cid-a',
        inputId: 'in-a',
      });
      expect(legacyRemove).not.toHaveBeenCalled();

      withdrawOutcome = 'missing';
      await expect(hook.removeMessageQueueItem('cid-a')).resolves.toBeUndefined();

      withdrawOutcome = 'started';
      await expect(hook.removeMessageQueueItem('cid-a')).rejects.toThrow(/already started/i);

      withdrawOutcome = 'unconfirmed';
      await expect(hook.removeMessageQueueItem('cid-a')).rejects.toThrow(/could not confirm/i);

      await hook.removeMessageQueueItem(state.mq[0]!);
      expect(legacyRemove).toHaveBeenCalledWith(FIXTURE_SESSION_ID, state.mq[0]!);

      // queue/move: moving cid-c before cid-a passes beforeQueueItemId: 'cid-a';
      // moving cid-a to end omits beforeQueueItemId.
      await hook.reorderMessageQueueItem('cid-c', 'cid-a');
      expect(moveQueuedItem).toHaveBeenNthCalledWith(1, {
        sessionId: FIXTURE_SESSION_ID,
        queueItemId: 'cid-c',
        inputId: 'in-c',
        beforeQueueItemId: 'cid-a',
      });
      await hook.reorderMessageQueueItem('cid-a', 'cid-c');
      expect(moveQueuedItem).toHaveBeenNthCalledWith(2, {
        sessionId: FIXTURE_SESSION_ID,
        queueItemId: 'cid-a',
        inputId: 'in-a',
      });
      expect(legacyReorder).not.toHaveBeenCalled();

      // queue/edit save: stages new attachment before saving full blocks/quotes/allowlisted config
      const hexVer = 'c'.repeat(64);
      const quoteText = formatMessageQuote('quoted snippet');
      const shotBytes = new Uint8Array([7, 8, 9]);
      const shotBlob = Object.assign(new Blob([shotBytes], { type: 'image/png' }), {
        arrayBuffer: async () =>
          shotBytes.buffer.slice(shotBytes.byteOffset, shotBytes.byteOffset + shotBytes.byteLength),
      });
      await hook.saveMessageQueueEdit(
        'cid-b',
        {
          task: 'updated with quote',
          userId: 'editor',
          userName: 'Editor',
          author: undefined,
          isEditing: false,
          editingStartedAt: undefined,
          acpSessionConfig: {
            cliType: 'builtin',
            agentType: 'codex',
            prompt: `${quoteText}\nupdated with quote`,
            modelId: 'm-2',
            agentRoleId: 'role-9',
            agentRoleRevision: 5,
            inputBlocks: [
              {
                type: 'text',
                text: `${quoteText}\nupdated with quote`,
                spans: [
                  {
                    kind: 'message_quote',
                    start: 0,
                    end: quoteText.length,
                    label: 'Quote',
                    target: 'msg-quoted',
                    quoteVersion: 1,
                  },
                ],
              },
            ],
          } as never,
        },
        {
          attachments: [
            {
              id: 'att-new',
              kind: 'image',
              source: shotBlob,
              name: 'dir/shot.png',
              mimeType: 'image/png',
              lastModified: 0,
            },
          ],
          canonicalLease: {
            editToken: 'tok-save',
            version: hexVer,
            operationId: 'op-fixed',
          },
        }
      );

      expect(callOrder).toEqual(['stage', 'edit']);
      expect(stageAttachments).toHaveBeenCalledWith({
        sessionId: FIXTURE_SESSION_ID,
        inputId: 'in-b',
        text: `${quoteText}\nupdated with quote`,
        mode: 'queue',
        quotes: [{ id: 'msg-quoted', text: quoteText }],
        runConfig: {
          modelId: 'm-2',
          agentRoleId: 'role-9',
          agentRoleRevision: 5,
        },
        attachments: [
          expect.objectContaining({
            kind: 'image',
            fileName: 'shot.png',
            mimeType: 'image/png',
            sizeBytes: 3,
          }),
        ],
      });
      expect(editQueuedItem).toHaveBeenCalledWith({
        sessionId: FIXTURE_SESSION_ID,
        queueItemId: 'cid-b',
        inputId: 'in-b',
        action: 'save',
        editToken: 'tok-save',
        expectedVersion: hexVer,
        operationId: 'op-fixed',
        text: `${quoteText}\nupdated with quote`,
        quotes: [{ id: 'msg-quoted', text: quoteText }],
        inputBlocks: [
          {
            type: 'text',
            text: `${quoteText}\nupdated with quote`,
            spans: [
              {
                kind: 'message_quote',
                start: 0,
                end: quoteText.length,
                label: 'Quote',
                target: 'msg-quoted',
                quoteVersion: 1,
              },
            ],
          },
        ],
        runConfig: {
          modelId: 'm-2',
          agentRoleId: 'role-9',
          agentRoleRevision: 5,
        },
      });

      // Legacy loro sessions bypass Roost-only canonical queue withdraw & reorder.
      jotaiStore.set(sessionMetaCacheAtom, {
        [getSessionRoomId(FIXTURE_SESSION_ID)]: {
          id: FIXTURE_SESSION_ID,
          historyBackend: 'loro',
        } as SessionMeta,
      });
      const withdrawCountBeforeLoro = withdrawQueuedItem.mock.calls.length;
      const moveCountBeforeLoro = moveQueuedItem.mock.calls.length;
      await hook.removeMessageQueueItem('cid-b');
      await hook.reorderMessageQueueItem('cid-c', 'cid-a');
      expect(withdrawQueuedItem).toHaveBeenCalledTimes(withdrawCountBeforeLoro);
      expect(moveQueuedItem).toHaveBeenCalledTimes(moveCountBeforeLoro);
      expect(legacyRemove).toHaveBeenCalledWith(FIXTURE_SESSION_ID, 'cid-b');
      expect(legacyReorder).toHaveBeenCalledWith(FIXTURE_SESSION_ID, ['cid-c', 'cid-a', 'cid-b']);
    } finally {
      setCanonicalWorkspaceTransportProvider(null);
    }
  });

  it('retries cloud_visibility_unavailable until recovery without latching loadError, while native_doc_read_denied stays terminal', async () => {
    vi.useFakeTimers();
    try {
      const store = await openStore();
      let attempts = 0;
      let shouldFail = true;
      const jotaiStore = createStore();
      jotaiStore.set(runtimeAtom, {
        workspaceId: 'workspace-id',
        workspaceSlug: 'workspace-slug',
        acquireSessionStore: async () => {
          attempts += 1;
          if (shouldFail) throw new Error('cloud_visibility_unavailable');
          return store;
        },
        releaseSessionStoreRef: () => {},
      } as unknown as WorkspaceRuntime);

      let latest!: ReturnType<typeof useSessionDoc>;
      let latestSync!: ReturnType<typeof useSessionDocSyncState>;
      function Probe() {
        latest = useSessionDoc(FIXTURE_SESSION_ID);
        latestSync = useSessionDocSyncState(FIXTURE_SESSION_ID);
        return null;
      }

      await act(async () => {
        root.render(
          <Provider store={jotaiStore}>
            <Probe />
          </Provider>
        );
        await Promise.resolve();
      });

      expect(latest.ready).toBe(false);
      expect(latest.loadError).toBe(false);
      expect(latestSync.ready).toBe(false);
      const attemptsAfterInitialFailure = attempts;
      expect(attemptsAfterInitialFailure).toBeGreaterThanOrEqual(1);

      shouldFail = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
        await Promise.resolve();
      });

      expect(attempts).toBeGreaterThan(attemptsAfterInitialFailure);
      expect(latest.ready).toBe(true);
      expect(latest.loadError).toBe(false);
      expect(latest.history?.turnCount).toBe(6);
      expect(latestSync.ready).toBe(true);

      // True permission denied stays terminal and never retries.
      let deniedAttempts = 0;
      const deniedStore = createStore();
      deniedStore.set(runtimeAtom, {
        workspaceId: 'workspace-id',
        workspaceSlug: 'workspace-slug',
        acquireSessionStore: async () => {
          deniedAttempts += 1;
          throw new Error('native_doc_read_denied');
        },
        releaseSessionStoreRef: () => {},
      } as unknown as WorkspaceRuntime);

      let deniedLatest!: ReturnType<typeof useSessionDoc>;
      function DeniedProbe() {
        deniedLatest = useSessionDoc(FIXTURE_SESSION_ID);
        return null;
      }

      await act(async () => {
        root.render(
          <Provider store={deniedStore}>
            <DeniedProbe />
          </Provider>
        );
        await Promise.resolve();
      });

      expect(deniedLatest.ready).toBe(false);
      expect(deniedLatest.loadError).toBe(true);
      expect(deniedAttempts).toBe(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
        await Promise.resolve();
      });
      expect(deniedAttempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels canonical lease and falls back on cloudDirectOnly queue edits with new attachments, rich blocks, or null config clears', async () => {
    const { canSaveQueuedEditCanonicallyOnCloud } = await import('../src/hooks/use-session-doc');
    expect(
      canSaveQueuedEditCanonicallyOnCloud({
        inputConfig: { modelId: 'claude-sonnet', agentRoleId: 'role-1' },
        inputBlocks: [{ type: 'text', text: 'simple update' }],
        attachments: [],
      })
    ).toBe(true);
    expect(
      canSaveQueuedEditCanonicallyOnCloud({
        inputConfig: { modelId: 'claude-sonnet' },
        inputBlocks: [{ type: 'text', text: 'with new file' }],
        attachments: [
          {
            id: 'a1',
            kind: 'file',
            name: 'x.txt',
            mimeType: 'text/plain',
            lastModified: 1,
            source: new Blob(['hi']),
          },
        ],
      })
    ).toBe(false);
    expect(
      canSaveQueuedEditCanonicallyOnCloud({
        inputConfig: { agentRoleId: null },
        inputBlocks: [{ type: 'text', text: 'clear role' }],
        attachments: [],
      })
    ).toBe(false);
    expect(
      canSaveQueuedEditCanonicallyOnCloud({
        inputConfig: { modelId: null },
        inputBlocks: [{ type: 'text', text: 'clear model' }],
        attachments: [],
      })
    ).toBe(false);
    expect(
      canSaveQueuedEditCanonicallyOnCloud({
        inputConfig: {},
        inputBlocks: [
          { type: 'comment_reference', filePath: 'a.ts', startLine: 1, endLine: 2, text: 'note' },
          { type: 'text', text: 'updated' },
        ],
        attachments: [],
      })
    ).toBe(false);
    expect(
      canSaveQueuedEditCanonicallyOnCloud({
        inputConfig: {},
        inputBlocks: [
          {
            type: 'text',
            text: '> quote\nupdated',
            spans: [{ kind: 'message_quote', start: 0, end: 7, target: 'm-1' }],
          },
        ],
        attachments: [],
      })
    ).toBe(false);
  });
});
