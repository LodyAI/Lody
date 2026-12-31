import { createStore } from 'jotai';
import {
  getSessionRoomId,
  hasFailedLatestTurn,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  createNextSessionsCacheAdapter,
  projectNextSessionRowToMeta,
  type NextBadgeRow,
  type NextSessionRow,
  type NextSessionRowDetail,
  type NextSessionsPage,
} from '../src/atoms/next-sessions-cache-adapter';
import { sessionMetaAtomFamily } from '../src/atoms/doc-meta';
import {
  getCachedSessionMeta,
  pendingSendSessionMetasAtom,
  sessionMetaCacheAtom,
} from '../src/atoms/session-meta-cache';

const WORKSPACE_ID = 'ws_test_1' as WorkspaceId;
const OTHER_WORKSPACE_ID = 'ws_test_2' as WorkspaceId;

function makeSessionRow(
  id: string,
  overrides: Partial<NextSessionRowDetail> & { body?: string; version?: number } = {}
): NextSessionRow {
  const { body = `Session ${id}`, version = 1, ...detailOverrides } = overrides;
  return {
    id,
    version,
    body,
    detail: {
      kind: 'session',
      machineId: 'mach_1',
      updatedAt: 1_700_000_100_000,
      createdAt: 1_700_000_000_000,
      status: 'idle',
      archived: false,
      ...detailOverrides,
    },
  };
}

function makePage(
  revision: number,
  items: readonly NextSessionRow[],
  overrides: Partial<NextSessionsPage> = {}
): NextSessionsPage {
  return {
    revision,
    items,
    before: null,
    after: null,
    consistency: 'snapshot',
    coverage: 'complete',
    sync: 'local',
    ...overrides,
  };
}

function makePendingPlaceholder(id: string): SessionMeta {
  return {
    id: id as SessionId,
    machineId: 'mach_1' as MachineId,
    createdAt: new Date(1_700_000_000_000).toISOString(),
    userId: '',
    cliType: 'builtin',
    agentType: '',
    title: `Pending ${id}`,
    status: { type: 'idle' },
  };
}

describe('projectNextSessionRowToMeta', () => {
  it('maps canonical RowDetail::Session fields and defaults deterministically', () => {
    const row = makeSessionRow('s_canon', {
      body: 'Fix sidebar virtualization',
      machineId: 'mach_abc',
      projectId: 'LodyAI/lody',
      updatedAt: 1_700_000_500_000,
      createdAt: 1_700_000_000_000,
      status: 'waiting_permission',
      archived: false,
      activeTurnId: 'turn_active',
      isPinned: true,
      unread: true,
      failedUserMsgId: 'turn_fail',
      readOnly: true,
    });

    const meta = projectNextSessionRowToMeta(row);

    expect(meta).toEqual({
      id: 's_canon',
      machineId: 'mach_abc',
      createdAt: new Date(1_700_000_000_000).toISOString(),
      userId: '',
      cliType: 'builtin',
      agentType: '',
      title: 'Fix sidebar virtualization',
      lastMessageAt: 1_700_000_500_000,
      unreadMessageAt: 1_700_000_500_000,
      status: { type: 'requestPermission' },
      isArchived: false,
      isPinned: true,
      processingUserMsgId: 'turn_active',
      lastFailedUserMsgId: 'turn_fail',
      lastHandledUserMsgId: 'turn_fail',
      repoFullName: 'LodyAI/lody',
      project: { kind: 'github', repoFullName: 'LodyAI/lody', branch: '' },
      historyBackend: 'loro',
    });
    expect(hasFailedLatestTurn(meta)).toBe(true);
  });

  it('maps local project IDs, quiet unread state, status variants, and Stage B fields', () => {
    const running = projectNextSessionRowToMeta(
      makeSessionRow('s_local', {
        projectId: 'local_proj_1',
        status: 'processing',
        unread: false,
        readOnly: false,
        parentSessionId: 's_parent',
        openedBySessionId: 's_opener',
        pinSectionId: 'sec_1',
        orderKey: 'a0',
        snoozedUntil: 1_700_010_000_000,
        settledAt: 1_700_005_000_000,
        lastReadAt: 1_700_000_200_000,
        awaitingUserSince: 1_700_000_150_000,
        repoFullName: 'org/repo',
        branchName: 'feat/next-sidebar',
        historyBackend: 'roost',
      })
    );

    expect(running.status).toEqual({ type: 'running' });
    expect(running.unreadMessageAt).toBeNull();
    expect(running.parentSessionId).toBe('s_parent');
    expect(running.openedBySessionId).toBe('s_opener');
    expect(running.pinSectionId).toBe('sec_1');
    expect(running.orderKey).toBe('a0');
    expect(running.snoozedUntil).toBe(1_700_010_000_000);
    expect(running.settledAt).toBe(1_700_005_000_000);
    expect(running.lastReadAt).toBe(1_700_000_200_000);
    expect(running.awaitingUserSince).toBe(1_700_000_150_000);
    expect(running.repoFullName).toBe('org/repo');
    expect(running.branchName).toBe('feat/next-sidebar');
    expect(running.historyBackend).toBe('roost');
    expect(running.project).toEqual({
      kind: 'local',
      localProjectId: 'local_proj_1',
      branch: 'feat/next-sidebar',
      githubRepoFullName: 'org/repo',
    });

    expect(
      projectNextSessionRowToMeta(makeSessionRow('s_init', { status: 'initializing' })).status
    ).toEqual({
      type: 'initializing',
    });
    expect(
      projectNextSessionRowToMeta(makeSessionRow('s_busy', { status: 'busy' })).status
    ).toEqual({
      type: 'running',
    });
    expect(
      projectNextSessionRowToMeta(makeSessionRow('s_err', { status: 'error' })).status
    ).toEqual({
      type: 'idle',
    });
    expect(
      projectNextSessionRowToMeta(makeSessionRow('s_bad_ts', { createdAt: -1 })).createdAt
    ).toBe(new Date(0).toISOString());
  });

  it('keeps unreadMessageAt strictly ahead of lastReadAt when unread is true', () => {
    const meta = projectNextSessionRowToMeta(
      makeSessionRow('s_unread_gt', {
        updatedAt: 1_000,
        lastReadAt: 5_000,
        unread: true,
      })
    );
    expect(meta.lastReadAt).toBe(5_000);
    expect(meta.unreadMessageAt).toBe(5_001);
  });
});

describe('createNextSessionsCacheAdapter', () => {
  it('batches incremental page updates and preserves referential equality for unchanged rows', () => {
    const store = createStore();
    const adapter = createNextSessionsCacheAdapter({
      store,
      workspaceId: WORKSPACE_ID,
      scopeId: 7,
    });

    const rowA = makeSessionRow('s_a', { body: 'Alpha' });
    const rowB = makeSessionRow('s_b', { body: 'Beta' });
    const rowC = makeSessionRow('s_c', { body: 'Gamma' });

    expect(adapter.applyPage(makePage(1, [rowA, rowB, rowC], { scopeId: 7 }))).toBe(true);

    const before = store.get(sessionMetaCacheAtom);
    const metaABefore = before[getSessionRoomId('s_a' as SessionId)];
    const metaBBefore = before[getSessionRoomId('s_b' as SessionId)];
    const metaCBefore = before[getSessionRoomId('s_c' as SessionId)];

    const onRowA = vi.fn();
    const onRowB = vi.fn();
    const onRowC = vi.fn();
    const onRowD = vi.fn();
    const onCache = vi.fn();

    const unsubs = [
      store.sub(sessionMetaAtomFamily(getSessionRoomId('s_a' as SessionId)), onRowA),
      store.sub(sessionMetaAtomFamily(getSessionRoomId('s_b' as SessionId)), onRowB),
      store.sub(sessionMetaAtomFamily(getSessionRoomId('s_c' as SessionId)), onRowC),
      store.sub(sessionMetaAtomFamily(getSessionRoomId('s_d' as SessionId)), onRowD),
      store.sub(sessionMetaCacheAtom, onCache),
    ];

    try {
      const rowBUpdated = makeSessionRow('s_b', { body: 'Beta v2', status: 'running', version: 2 });
      const rowD = makeSessionRow('s_d', { body: 'Delta' });

      // Update rowB and add rowD while keeping rowA and rowC identical in one batched write.
      expect(adapter.applyPage(makePage(2, [rowA, rowBUpdated, rowC, rowD], { scopeId: 7 }))).toBe(
        true
      );

      const after = store.get(sessionMetaCacheAtom);
      expect(after[getSessionRoomId('s_a' as SessionId)]).toBe(metaABefore);
      expect(after[getSessionRoomId('s_c' as SessionId)]).toBe(metaCBefore);
      expect(after[getSessionRoomId('s_b' as SessionId)]).not.toBe(metaBBefore);
      expect(after[getSessionRoomId('s_b' as SessionId)]?.title).toBe('Beta v2');
      expect(after[getSessionRoomId('s_d' as SessionId)]?.title).toBe('Delta');

      expect(onRowA).toHaveBeenCalledTimes(0);
      expect(onRowC).toHaveBeenCalledTimes(0);
      expect(onRowB).toHaveBeenCalledTimes(1);
      expect(onRowD).toHaveBeenCalledTimes(1);
      // One batched commit notifies cache subscribers once, not once per row.
      expect(onCache).toHaveBeenCalledTimes(1);
    } finally {
      for (const unsub of unsubs) unsub();
      adapter.dispose();
    }
  });

  it('clears removed IDs when a replacement page drops previously watched rows', () => {
    const store = createStore();
    const adapter = createNextSessionsCacheAdapter({
      store,
      workspaceId: WORKSPACE_ID,
      scopeId: 11,
    });

    const row1 = makeSessionRow('s_1');
    const row2 = makeSessionRow('s_2');
    const row3 = makeSessionRow('s_3');

    expect(adapter.applyPage(makePage(1, [row1, row2, row3]))).toBe(true);
    const meta2 = getCachedSessionMeta(store.get, getSessionRoomId('s_2' as SessionId));
    expect(adapter.getWatchedIds()).toEqual(new Set(['s_1', 's_2', 's_3']));

    expect(adapter.applyPage(makePage(2, [row2]))).toBe(true);

    const cache = store.get(sessionMetaCacheAtom);
    expect(cache[getSessionRoomId('s_1' as SessionId)]).toBeUndefined();
    expect(cache[getSessionRoomId('s_3' as SessionId)]).toBeUndefined();
    expect(cache[getSessionRoomId('s_2' as SessionId)]).toBe(meta2);
    expect(adapter.getWatchedIds()).toEqual(new Set(['s_2']));

    // Empty page clears the remaining owned row.
    expect(adapter.applyPage(makePage(3, []))).toBe(true);
    expect(store.get(sessionMetaCacheAtom)[getSessionRoomId('s_2' as SessionId)]).toBeUndefined();
    expect(adapter.getWatchedIds().size).toBe(0);

    adapter.dispose();
  });

  it('applyRowReplace updates a single row in O(1) without touching other rows or confusing row version with page revision', () => {
    const store = createStore();
    const adapter = createNextSessionsCacheAdapter({
      store,
      workspaceId: WORKSPACE_ID,
      scopeId: 21,
    });

    const rowA = makeSessionRow('s_rep_a', { body: 'A1' });
    const rowB = makeSessionRow('s_rep_b', { body: 'B1' });
    expect(adapter.applyPage(makePage(10, [rowA, rowB]))).toBe(true);

    const metaABefore = getCachedSessionMeta(store.get, getSessionRoomId('s_rep_a' as SessionId));
    const onRowA = vi.fn();
    const onRowB = vi.fn();
    const unsubA = store.sub(
      sessionMetaAtomFamily(getSessionRoomId('s_rep_a' as SessionId)),
      onRowA
    );
    const unsubB = store.sub(
      sessionMetaAtomFamily(getSessionRoomId('s_rep_b' as SessionId)),
      onRowB
    );

    try {
      // row.version is 1 (per-row) while page revision is 10; must still apply!
      expect(
        adapter.applyRowReplace(
          makeSessionRow('s_rep_b', { body: 'B2', status: 'running', version: 1 }),
          { scopeId: 21, revision: 11 }
        )
      ).toBe(true);

      expect(getCachedSessionMeta(store.get, getSessionRoomId('s_rep_a' as SessionId))).toBe(
        metaABefore
      );
      expect(getCachedSessionMeta(store.get, getSessionRoomId('s_rep_b' as SessionId))?.title).toBe(
        'B2'
      );
      expect(onRowA).toHaveBeenCalledTimes(0);
      expect(onRowB).toHaveBeenCalledTimes(1);

      // Non-session rows are ignored without polluting the cache.
      expect(
        adapter.applyRowReplace({
          id: 's_unavail',
          version: 1,
          body: '',
          detail: { kind: 'unavailable' },
        })
      ).toBe(false);
      expect(
        getCachedSessionMeta(store.get, getSessionRoomId('s_unavail' as SessionId))
      ).toBeUndefined();

      // Stale page revision after replace (11) is rejected.
      expect(adapter.applyPage(makePage(10, [rowA]))).toBe(false);
      expect(getCachedSessionMeta(store.get, getSessionRoomId('s_rep_b' as SessionId))?.title).toBe(
        'B2'
      );
    } finally {
      unsubA();
      unsubB();
      adapter.dispose();
    }
  });

  it('ignores stale revisions and mismatched scopeId or workspaceId envelopes', () => {
    const store = createStore();
    const adapter = createNextSessionsCacheAdapter({
      store,
      workspaceId: WORKSPACE_ID,
      scopeId: 33,
    });

    expect(
      adapter.applyPage(
        makePage(5, [makeSessionRow('s_valid', { body: 'Valid' })], { scopeId: 33 })
      )
    ).toBe(true);

    // Stale revision
    expect(
      adapter.applyPage(
        makePage(4, [makeSessionRow('s_valid', { body: 'Stale' })], { scopeId: 33 })
      )
    ).toBe(false);
    // Mismatched scopeId
    expect(
      adapter.applyPage(
        makePage(6, [makeSessionRow('s_valid', { body: 'WrongScope' })], { scopeId: 99 })
      )
    ).toBe(false);
    // Mismatched workspaceId
    expect(
      adapter.applyPage(
        makePage(6, [makeSessionRow('s_valid', { body: 'WrongWs' })], {
          scopeId: 33,
          workspaceId: OTHER_WORKSPACE_ID,
        })
      )
    ).toBe(false);
    // Mismatched replace envelope
    expect(
      adapter.applyRowReplace(makeSessionRow('s_valid', { body: 'BadReplace' }), {
        scopeId: 99,
        revision: 6,
      })
    ).toBe(false);
    expect(
      adapter.applyRowReplace(makeSessionRow('s_valid', { body: 'StaleReplace' }), {
        scopeId: 33,
        revision: 4,
      })
    ).toBe(false);

    expect(getCachedSessionMeta(store.get, getSessionRoomId('s_valid' as SessionId))?.title).toBe(
      'Valid'
    );

    adapter.dispose();
  });

  it('tracks Query::Badge counts independently of offscreen rows and page revisions', () => {
    const store = createStore();
    const adapter = createNextSessionsCacheAdapter({
      store,
      workspaceId: WORKSPACE_ID,
      scopeId: 44,
    });

    const onBadge = vi.fn();
    const unsub = store.sub(adapter.badgeAtom, onBadge);

    try {
      expect(adapter.getBadge()).toBeNull();
      expect(adapter.applyPage(makePage(20, [makeSessionRow('s_only_one')]))).toBe(true);

      const badgeRow: NextBadgeRow = {
        id: 'badge',
        version: 1,
        body: '',
        detail: { kind: 'badge', unread: 12, waiting: 3 },
      };
      // Badge revision 1 is accepted even though Sessions page revision is 20.
      expect(adapter.applyBadge({ ...badgeRow, scopeId: 44 })).toBe(true);
      expect(adapter.getBadge()).toEqual({ unread: 12, waiting: 3, revision: 1 });
      expect(store.get(adapter.badgeAtom)).toEqual({ unread: 12, waiting: 3, revision: 1 });
      expect(onBadge).toHaveBeenCalledTimes(1);

      // Duplicate badge at same revision does not emit another update.
      expect(adapter.applyBadge({ ...badgeRow, scopeId: 44 })).toBe(true);
      expect(onBadge).toHaveBeenCalledTimes(1);

      // Flat badge update advances revision; stale revision is rejected.
      expect(adapter.applyBadge({ unread: 4, waiting: 1, revision: 3, scopeId: 44 })).toBe(true);
      expect(adapter.getBadge()).toEqual({ unread: 4, waiting: 1, revision: 3 });
      expect(onBadge).toHaveBeenCalledTimes(2);

      expect(adapter.applyBadge({ unread: 99, waiting: 99, revision: 2, scopeId: 44 })).toBe(false);
      expect(adapter.applyBadge({ unread: 99, waiting: 99, revision: 4, scopeId: 99 })).toBe(false);
      expect(adapter.applyBadge({ unread: -1, waiting: 0, revision: 4, scopeId: 44 })).toBe(false);
      expect(adapter.getBadge()).toEqual({ unread: 4, waiting: 1, revision: 3 });
    } finally {
      unsub();
      adapter.dispose();
    }
  });

  it('invalidateScope clears only owned rows and badge on matching scopeId and poisons against late deliveries (Protocol §6.5)', () => {
    const store = createStore();
    const otherAdapter = createNextSessionsCacheAdapter({
      store,
      workspaceId: WORKSPACE_ID,
      scopeId: 2,
    });
    const adapter = createNextSessionsCacheAdapter({
      store,
      workspaceId: WORKSPACE_ID,
      scopeId: 1,
    });

    const pendingPlaceholder = makePendingPlaceholder('s_pending');
    store.set(pendingSendSessionMetasAtom, {
      [getSessionRoomId('s_pending' as SessionId)]: pendingPlaceholder,
    });

    expect(otherAdapter.applyPage(makePage(1, [makeSessionRow('s_other_owner')]))).toBe(true);
    expect(
      adapter.applyPage(makePage(1, [makeSessionRow('s_owned_1'), makeSessionRow('s_owned_2')]))
    ).toBe(true);
    expect(adapter.applyBadge({ unread: 5, waiting: 2, revision: 1 })).toBe(true);

    // Invalidating a different scopeId leaves owned rows, badge, and active state intact.
    expect(adapter.invalidateScope(999)).toBe(false);
    expect(adapter.isActive()).toBe(true);
    expect(
      getCachedSessionMeta(store.get, getSessionRoomId('s_owned_1' as SessionId))
    ).toBeDefined();
    expect(adapter.getBadge()).toEqual({ unread: 5, waiting: 2, revision: 1 });

    // Invalidating the matching scopeId clears ONLY this adapter's owned rows & badge.
    expect(adapter.invalidateScope(1)).toBe(true);
    expect(adapter.isActive()).toBe(false);
    expect(adapter.getWatchedIds().size).toBe(0);
    expect(adapter.getBadge()).toBeNull();
    expect(
      getCachedSessionMeta(store.get, getSessionRoomId('s_owned_1' as SessionId))
    ).toBeUndefined();
    expect(
      getCachedSessionMeta(store.get, getSessionRoomId('s_owned_2' as SessionId))
    ).toBeUndefined();

    // Unrelated adapter rows and pendingSendSessionMetasAtom stay untouched.
    expect(
      getCachedSessionMeta(store.get, getSessionRoomId('s_other_owner' as SessionId))
    ).toBeDefined();
    expect(store.get(pendingSendSessionMetasAtom)[getSessionRoomId('s_pending' as SessionId)]).toBe(
      pendingPlaceholder
    );

    // Late deliveries after invalidation are rejected.
    expect(adapter.applyPage(makePage(2, [makeSessionRow('s_late')]))).toBe(false);
    expect(adapter.applyRowReplace(makeSessionRow('s_late_rep'))).toBe(false);
    expect(adapter.applyBadge({ unread: 1, waiting: 1, revision: 2 })).toBe(false);
    expect(
      getCachedSessionMeta(store.get, getSessionRoomId('s_late' as SessionId))
    ).toBeUndefined();
    expect(
      getCachedSessionMeta(store.get, getSessionRoomId('s_late_rep' as SessionId))
    ).toBeUndefined();
    expect(adapter.getBadge()).toBeNull();

    // Repeated invalidation returns false.
    expect(adapter.invalidateScope(1)).toBe(false);

    otherAdapter.dispose();
  });

  it('dispose clears only owned rows and badge and poisons against late deliveries', () => {
    const store = createStore();
    const pendingPlaceholder = makePendingPlaceholder('s_pending_dispose');
    store.set(pendingSendSessionMetasAtom, {
      [getSessionRoomId('s_pending_dispose' as SessionId)]: pendingPlaceholder,
    });

    const adapter = createNextSessionsCacheAdapter({
      store,
      workspaceId: WORKSPACE_ID,
      scopeId: 50,
    });
    expect(adapter.applyPage(makePage(1, [makeSessionRow('s_disp_1')]))).toBe(true);
    expect(adapter.applyBadge({ unread: 2, waiting: 0, revision: 1 })).toBe(true);

    adapter.dispose();

    expect(adapter.isActive()).toBe(false);
    expect(
      getCachedSessionMeta(store.get, getSessionRoomId('s_disp_1' as SessionId))
    ).toBeUndefined();
    expect(adapter.getBadge()).toBeNull();
    expect(
      store.get(pendingSendSessionMetasAtom)[getSessionRoomId('s_pending_dispose' as SessionId)]
    ).toBe(pendingPlaceholder);
    expect(adapter.applyPage(makePage(2, [makeSessionRow('s_disp_late')]))).toBe(false);
    expect(adapter.applyRowReplace(makeSessionRow('s_disp_late_rep'))).toBe(false);
    expect(adapter.applyBadge({ unread: 1, waiting: 0, revision: 2 })).toBe(false);
  });
});
