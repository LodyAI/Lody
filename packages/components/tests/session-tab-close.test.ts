import type { SessionMeta } from '@lody/shared';
import { describe, expect, it } from 'vitest';
import { closePersistedSessionTab } from '../src/lib/session-tab-close';

async function closeTab(
  meta: Partial<SessionMeta> | undefined,
  options?: { canDelete?: boolean }
) {
  const state = { deleted: false, closed: false };
  const outcome = await closePersistedSessionTab(meta, {
    canDelete: options?.canDelete,
    deleteSession: async () => {
      state.deleted = true;
    },
    markClosed: async () => {
      state.closed = true;
    },
  });
  return { outcome, ...state };
}

const KEPT = { outcome: 'closed', deleted: false, closed: true };

describe('closePersistedSessionTab', () => {
  // Phones publish the first message without `lastMessageAt`; the daemon only
  // writes that field when the first turn ends.
  it.each<[string, Partial<SessionMeta>]>([
    ['a first message sent from a phone', { latestUserMsgId: 'turn-1' }],
    ['a first turn that is running', { processingUserMsgId: 'turn-1' }],
    ['a first turn that was handled', { lastHandledUserMsgId: 'turn-1' }],
    ['a queued message', { messageQueueUpdatedAt: 1_000 }],
    ['a recorded last message', { lastMessageAt: 1_000 }],
    [
      'a used side chat',
      { childSessionPlacement: 'side-panel', lastMessageAt: 1_000, title: 'Side chat' },
    ],
  ])('keeps a conversation with %s', async (_name, meta) => {
    expect(await closeTab(meta)).toEqual(KEPT);
  });

  it('keeps a conversation whose metadata is not available yet', async () => {
    expect(await closeTab(undefined)).toEqual(KEPT);
  });

  it('deletes a conversation nobody ever used when deletion is allowed', async () => {
    expect(await closeTab({ title: 'New conversation' })).toEqual({
      outcome: 'deleted',
      deleted: true,
      closed: false,
    });
  });

  it('closes an unused conversation without deleting when deletion is not allowed', async () => {
    expect(
      await closeTab(
        { childSessionPlacement: 'side-panel', title: 'Unused side chat' },
        { canDelete: false }
      )
    ).toEqual(KEPT);
  });
});

describe('closeSideChatSession', () => {
  it('closes first without waiting for agent termination, and reports non-modal warning when stop fails or times out', async () => {
    const { closeSideChatSession } = await import('../src/lib/session-tab-close');
    const events: string[] = [];
    let resolveStop!: (result: { success: boolean; error?: string }) => void;
    const stopPromise = new Promise<{ success: boolean; error?: string }>((resolve) => {
      resolveStop = resolve;
    });

    const meta: Partial<SessionMeta> = {
      childSessionPlacement: 'side-panel',
      lastMessageAt: 1_000,
      isTabClosed: false,
    };

    const run = closeSideChatSession({
      fallbackMeta: meta,
      canDelete: true,
      onOptimisticClose: () => events.push('optimistic-close'),
      onRollback: () => events.push('rollback'),
      onCloseFailed: () => events.push('close-failed'),
      onStopMayStillRun: () => events.push('stop-warning'),
      readMeta: async () => ({ deleted: false, meta: { ...meta } }),
      markClosed: async () => {
        meta.isTabClosed = true;
        events.push('mark-closed');
      },
      deleteSession: async () => {
        events.push('delete');
      },
      terminateAgent: () => {
        events.push('terminate-started');
        return stopPromise;
      },
    });

    // Optimistic close runs synchronously in the same interaction.
    expect(events[0]).toBe('optimistic-close');

    // Resolve stop with failure (e.g. offline / timeout / success: false).
    resolveStop({ success: false, error: 'Machine offline' });
    await run;

    expect(events).toEqual(['optimistic-close', 'mark-closed', 'terminate-started', 'stop-warning']);
  });

  it('skips agent termination if the side chat was reopened before stop is sent', async () => {
    const { closeSideChatSession } = await import('../src/lib/session-tab-close');
    const events: string[] = [];
    let readCount = 0;
    let markClosedCalls = 0;

    await closeSideChatSession({
      fallbackMeta: { childSessionPlacement: 'side-panel', lastMessageAt: 1_000 },
      canDelete: true,
      onOptimisticClose: () => events.push('optimistic-close'),
      onRollback: () => events.push('rollback'),
      onCloseFailed: () => events.push('close-failed'),
      onStopMayStillRun: () => events.push('stop-warning'),
      readMeta: async () => {
        readCount += 1;
        // First read sees open side chat; second read (before stop) sees it reopened on another device.
        return {
          deleted: false,
          meta: {
            childSessionPlacement: 'side-panel',
            lastMessageAt: 1_000,
            isTabClosed: readCount === 1 ? false : false,
          },
        };
      },
      markClosed: async () => {
        markClosedCalls += 1;
        events.push('mark-closed');
      },
      deleteSession: async () => {
        events.push('delete');
      },
      terminateAgent: async () => {
        events.push('terminate-called');
        return { success: true };
      },
    });

    expect(markClosedCalls).toBe(1);
    expect(events).toEqual(['optimistic-close', 'mark-closed']);
  });

  it('treats a side chat already deleted on another device as closed with no error', async () => {
    const { closeSideChatSession } = await import('../src/lib/session-tab-close');
    const events: string[] = [];

    await closeSideChatSession({
      fallbackMeta: { childSessionPlacement: 'side-panel', lastMessageAt: 1_000 },
      canDelete: true,
      onOptimisticClose: () => events.push('optimistic-close'),
      onRollback: () => events.push('rollback'),
      onCloseFailed: () => events.push('close-failed'),
      onStopMayStillRun: () => events.push('stop-warning'),
      readMeta: async () => ({ deleted: true, meta: undefined }),
      markClosed: async () => {
        events.push('mark-closed');
      },
      deleteSession: async () => {
        events.push('delete');
      },
      terminateAgent: async () => {
        events.push('terminate');
        return { success: true };
      },
    });

    expect(events).toEqual(['optimistic-close']);
  });

  it('rolls back UI and reports error when writing isTabClosed fails', async () => {
    const { closeSideChatSession } = await import('../src/lib/session-tab-close');
    const events: string[] = [];

    await closeSideChatSession({
      fallbackMeta: { childSessionPlacement: 'side-panel', lastMessageAt: 1_000 },
      canDelete: true,
      onOptimisticClose: () => events.push('optimistic-close'),
      onRollback: () => events.push('rollback'),
      onCloseFailed: () => events.push('close-failed'),
      onStopMayStillRun: () => events.push('stop-warning'),
      readMeta: async () => ({
        deleted: false,
        meta: { childSessionPlacement: 'side-panel', lastMessageAt: 1_000 },
      }),
      markClosed: async () => {
        throw new Error('disk full');
      },
      deleteSession: async () => {
        events.push('delete');
      },
      terminateAgent: async () => {
        events.push('terminate');
        return { success: true };
      },
    });

    expect(events).toEqual(['optimistic-close', 'rollback', 'close-failed']);
  });

  it('stops agent before deleting an unused side chat, and falls back to markClosed if stop fails', async () => {
    const { closeSideChatSession } = await import('../src/lib/session-tab-close');
    const events: string[] = [];

    await closeSideChatSession({
      fallbackMeta: { childSessionPlacement: 'side-panel', title: 'Unused' },
      canDelete: true,
      onOptimisticClose: () => events.push('optimistic-close'),
      onRollback: () => events.push('rollback'),
      onCloseFailed: () => events.push('close-failed'),
      onStopMayStillRun: () => events.push('stop-warning'),
      readMeta: async () => ({
        deleted: false,
        meta: { childSessionPlacement: 'side-panel', title: 'Unused' },
      }),
      markClosed: async () => {
        events.push('mark-closed');
      },
      deleteSession: async () => {
        events.push('delete');
      },
      terminateAgent: async () => {
        events.push('terminate-ok');
        return { success: true };
      },
    });
    expect(events).toEqual(['optimistic-close', 'terminate-ok', 'delete']);

    const fallbackEvents: string[] = [];
    await closeSideChatSession({
      fallbackMeta: { childSessionPlacement: 'side-panel', title: 'Unused' },
      canDelete: true,
      onOptimisticClose: () => fallbackEvents.push('optimistic-close'),
      onRollback: () => fallbackEvents.push('rollback'),
      onCloseFailed: () => fallbackEvents.push('close-failed'),
      onStopMayStillRun: () => fallbackEvents.push('stop-warning'),
      readMeta: async () => ({
        deleted: false,
        meta: { childSessionPlacement: 'side-panel', title: 'Unused' },
      }),
      markClosed: async () => {
        fallbackEvents.push('mark-closed');
      },
      deleteSession: async () => {
        fallbackEvents.push('delete');
      },
      terminateAgent: async () => {
        fallbackEvents.push('terminate-fail');
        return { success: false, error: 'offline' };
      },
    });
    expect(fallbackEvents).toEqual([
      'optimistic-close',
      'terminate-fail',
      'mark-closed',
      'stop-warning',
    ]);
  });

  it('keeps side chat closed and warns when terminateAgent throws, and skips warning if reopened during wait', async () => {
    const { closeSideChatSession } = await import('../src/lib/session-tab-close');
    const meta: Partial<SessionMeta> = {
      childSessionPlacement: 'side-panel',
      lastMessageAt: 1_000,
      isTabClosed: false,
    };
    const throwEvents: string[] = [];

    await closeSideChatSession({
      fallbackMeta: meta,
      canDelete: true,
      onOptimisticClose: () => throwEvents.push('optimistic-close'),
      onRollback: () => throwEvents.push('rollback'),
      onCloseFailed: () => throwEvents.push('close-failed'),
      onStopMayStillRun: () => throwEvents.push('stop-warning'),
      readMeta: async () => ({ deleted: false, meta: { ...meta } }),
      markClosed: async () => {
        meta.isTabClosed = true;
        throwEvents.push('mark-closed');
      },
      deleteSession: async () => {
        throwEvents.push('delete');
      },
      terminateAgent: async () => {
        throw new Error('Request timed out');
      },
    });
    expect(throwEvents).toEqual(['optimistic-close', 'mark-closed', 'stop-warning']);

    // Reopen while terminateAgent is in flight -> no warning and never writes isTabClosed again.
    const reopenMeta: Partial<SessionMeta> = {
      childSessionPlacement: 'side-panel',
      lastMessageAt: 1_000,
      isTabClosed: false,
    };
    let markClosedCount = 0;
    const reopenEvents: string[] = [];
    let resolveStop!: (result: { success: boolean; error?: string }) => void;
    const stopPromise = new Promise<{ success: boolean; error?: string }>((resolve) => {
      resolveStop = resolve;
    });
    let signalTerminateStarted!: () => void;
    const terminateStarted = new Promise<void>((resolve) => {
      signalTerminateStarted = resolve;
    });

    const run = closeSideChatSession({
      fallbackMeta: reopenMeta,
      canDelete: true,
      onOptimisticClose: () => reopenEvents.push('optimistic-close'),
      onRollback: () => reopenEvents.push('rollback'),
      onCloseFailed: () => reopenEvents.push('close-failed'),
      onStopMayStillRun: () => reopenEvents.push('stop-warning'),
      readMeta: async () => ({ deleted: false, meta: { ...reopenMeta } }),
      markClosed: async () => {
        markClosedCount += 1;
        reopenMeta.isTabClosed = true;
        reopenEvents.push('mark-closed');
      },
      deleteSession: async () => {
        reopenEvents.push('delete');
      },
      terminateAgent: () => {
        reopenEvents.push('terminate-started');
        signalTerminateStarted();
        return stopPromise;
      },
    });

    await terminateStarted;
    // Reopened on this or another device while stop is still in flight.
    reopenMeta.isTabClosed = false;
    resolveStop({ success: false, error: 'timeout' });
    await run;

    expect(markClosedCount).toBe(1);
    expect(reopenEvents).toEqual(['optimistic-close', 'mark-closed', 'terminate-started']);
  });

  it('never deletes an unused side chat when the first readMeta or post-stop readMeta fails', async () => {
    const { closeSideChatSession } = await import('../src/lib/session-tab-close');

    // Case 1: first readMeta throws -> must NOT delete from fallbackMeta; only markClosed.
    const firstFailEvents: string[] = [];
    await closeSideChatSession({
      fallbackMeta: { childSessionPlacement: 'side-panel', title: 'Unused' },
      canDelete: true,
      onOptimisticClose: () => firstFailEvents.push('optimistic-close'),
      onRollback: () => firstFailEvents.push('rollback'),
      onCloseFailed: () => firstFailEvents.push('close-failed'),
      onStopMayStillRun: () => firstFailEvents.push('stop-warning'),
      readMeta: async () => {
        throw new Error('repo read failed');
      },
      markClosed: async () => {
        firstFailEvents.push('mark-closed');
      },
      deleteSession: async () => {
        firstFailEvents.push('delete');
      },
      terminateAgent: async () => {
        firstFailEvents.push('terminate');
        return { success: true };
      },
    });
    expect(firstFailEvents).toEqual(['optimistic-close', 'mark-closed', 'terminate']);

    // Case 2: first readMeta succeeds (unused), terminate succeeds, but post-stop readMeta throws -> must NOT delete; only markClosed.
    const postStopFailEvents: string[] = [];
    let reads = 0;
    await closeSideChatSession({
      fallbackMeta: { childSessionPlacement: 'side-panel', title: 'Unused' },
      canDelete: true,
      onOptimisticClose: () => postStopFailEvents.push('optimistic-close'),
      onRollback: () => postStopFailEvents.push('rollback'),
      onCloseFailed: () => postStopFailEvents.push('close-failed'),
      onStopMayStillRun: () => postStopFailEvents.push('stop-warning'),
      readMeta: async () => {
        reads += 1;
        if (reads === 1) {
          return { deleted: false, meta: { childSessionPlacement: 'side-panel', title: 'Unused' } };
        }
        throw new Error('post-stop read failed');
      },
      markClosed: async () => {
        postStopFailEvents.push('mark-closed');
      },
      deleteSession: async () => {
        postStopFailEvents.push('delete');
      },
      terminateAgent: async () => {
        postStopFailEvents.push('terminate-ok');
        return { success: true };
      },
    });
    expect(postStopFailEvents).toEqual(['optimistic-close', 'terminate-ok', 'mark-closed']);
  });

  it('invokes onClosePersisted once the close write settles (before remote stop finishes) and reinserts only the failed tab on rollback', async () => {
    const { closeSideChatSession, reinsertSidePanelTabOnRollback } = await import(
      '../src/lib/session-tab-close'
    );
    const events: string[] = [];
    let resolveStop!: (r: { success: boolean }) => void;
    const stopPromise = new Promise<{ success: boolean }>((resolve) => {
      resolveStop = resolve;
    });

    const run = closeSideChatSession({
      fallbackMeta: { childSessionPlacement: 'side-panel', lastMessageAt: 1_000 },
      canDelete: true,
      onOptimisticClose: () => events.push('optimistic-close'),
      onClosePersisted: () => events.push('close-persisted'),
      onRollback: () => events.push('rollback'),
      onCloseFailed: () => events.push('close-failed'),
      onStopMayStillRun: () => events.push('stop-warning'),
      readMeta: async () => ({
        deleted: false,
        meta: { childSessionPlacement: 'side-panel', lastMessageAt: 1_000, isTabClosed: false },
      }),
      markClosed: async () => {
        events.push('mark-closed');
      },
      deleteSession: async () => {
        events.push('delete');
      },
      terminateAgent: () => {
        events.push('terminate-started');
        return stopPromise;
      },
    });

    resolveStop({ success: true });
    await run;
    expect(events).toEqual(['optimistic-close', 'mark-closed', 'close-persisted']);

    // Rollback only puts back the single failed tab without discarding tabs opened/reordered meanwhile.
    expect(
      reinsertSidePanelTabOnRollback(['viewer:a', 'session:other'], 'session:failed', 1)
    ).toEqual(['viewer:a', 'session:failed', 'session:other']);
    expect(
      reinsertSidePanelTabOnRollback(['session:failed', 'viewer:a'], 'session:failed', 0)
    ).toEqual(['session:failed', 'viewer:a']);
  });

  it('guards persisted close snapshot cache writes against stale ops and newer cached state', async () => {
    const { shouldApplyPersistedCloseSnapshot } = await import('../src/lib/session-tab-close');

    // Stale operation (superseded by reopen or second close) must never write to cache.
    expect(
      shouldApplyPersistedCloseSnapshot({
        isCurrentOp: false,
        snapshot: { deleted: false, meta: { isTabClosed: true, lastMessageAt: 200 } },
        cachedMeta: { isTabClosed: false, lastMessageAt: 100 },
      })
    ).toBe(false);

    // Already removed/deleted from cache -> must not resurrect.
    expect(
      shouldApplyPersistedCloseSnapshot({
        isCurrentOp: true,
        snapshot: { deleted: false, meta: { isTabClosed: true, lastMessageAt: 200 } },
        cachedMeta: undefined,
      })
    ).toBe(false);

    // Newer cached state -> must not overwrite with older snapshot.
    expect(
      shouldApplyPersistedCloseSnapshot({
        isCurrentOp: true,
        snapshot: { deleted: false, meta: { isTabClosed: true, lastMessageAt: 200 } },
        cachedMeta: { isTabClosed: false, lastMessageAt: 300 },
      })
    ).toBe(false);

    // Already closed in cache -> no-op, do not clobber newer sibling fields.
    expect(
      shouldApplyPersistedCloseSnapshot({
        isCurrentOp: true,
        snapshot: { deleted: false, meta: { isTabClosed: true, lastMessageAt: 200 } },
        cachedMeta: { isTabClosed: true, lastMessageAt: 200 },
      })
    ).toBe(false);

    // Current op with current snapshot -> allowed.
    expect(
      shouldApplyPersistedCloseSnapshot({
        isCurrentOp: true,
        snapshot: { deleted: false, meta: { isTabClosed: true, lastMessageAt: 200 } },
        cachedMeta: { isTabClosed: false, lastMessageAt: 100 },
      })
    ).toBe(true);
  });
});

describe('archivedSideSessionsAtomFamily', () => {
  it('projects archived side chats only for archivedSideSessionsAtomFamily while keeping sideSessionsAtomFamily and archivedChildSessionsAtomFamily unchanged', async () => {
    const { createStore } = await import('jotai');
    const { getSessionRoomId } = await import('@lody/shared');
    const {
      archivedChildSessionsAtomFamily,
      archivedSideSessionsAtomFamily,
      setDocMetaByRoomIdAtom,
      sideSessionsAtomFamily,
    } = await import('../src/atoms/doc-meta');

    const store = createStore();
    const parentId = 'parent-archived' as SessionMeta['id'];
    store.set(setDocMetaByRoomIdAtom, getSessionRoomId(parentId), {
      id: parentId,
      userId: 'u1',
      title: 'Archived main',
      machineId: 'm1',
      cliType: 'builtin',
      agentType: 'claude',
      createdAt: '2026-12-01T00:00:00.000Z',
      isArchived: true,
    });
    store.set(setDocMetaByRoomIdAtom, getSessionRoomId('side-open' as SessionMeta['id']), {
      id: 'side-open',
      userId: 'u1',
      parentSessionId: parentId,
      childSessionPlacement: 'side-panel',
      title: 'Open archived side chat',
      machineId: 'm1',
      cliType: 'builtin',
      agentType: 'claude',
      createdAt: '2026-12-01T00:01:00.000Z',
      isArchived: true,
    });
    store.set(setDocMetaByRoomIdAtom, getSessionRoomId('side-closed' as SessionMeta['id']), {
      id: 'side-closed',
      userId: 'u1',
      parentSessionId: parentId,
      childSessionPlacement: 'side-panel',
      title: 'Closed archived side chat',
      machineId: 'm1',
      cliType: 'builtin',
      agentType: 'claude',
      createdAt: '2026-12-01T00:02:00.000Z',
      isArchived: true,
      isTabClosed: true,
    });
    store.set(setDocMetaByRoomIdAtom, getSessionRoomId('top-archived' as SessionMeta['id']), {
      id: 'top-archived',
      userId: 'u1',
      parentSessionId: parentId,
      title: 'Archived top tab',
      machineId: 'm1',
      cliType: 'builtin',
      agentType: 'claude',
      createdAt: '2026-12-01T00:03:00.000Z',
      isArchived: true,
    });

    expect(store.get(sideSessionsAtomFamily(parentId))).toEqual([]);
    expect(store.get(archivedChildSessionsAtomFamily(parentId)).map((s) => s.id)).toEqual([
      'top-archived',
    ]);
    expect(store.get(archivedSideSessionsAtomFamily(parentId)).map((s) => s.id)).toEqual([
      'side-open',
      'side-closed',
    ]);
  });
});
