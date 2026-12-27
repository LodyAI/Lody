// @vitest-environment jsdom

import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { isSidebarBucketCollapsed } from '@/lib/sidebar-status-group';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { runtimeAtom } from '@/atoms/runtime';
import { useStatusViewWritable } from '@/hooks/use-status-view-writable';
import { TestCloudPlatformProvider } from './test-platform';
import {
  buildSidebarUpdatedBuckets,
  SidebarUpdatedSessionList,
  SIDEBAR_UPDATED_OPENED_BY_TREE_ACCESSORS,
  toStatusViewSession,
  type SidebarUpdatedItem,
} from '@/components/sidebar-updated-session-list';
import { CustomSnoozeDialog } from '@/components/sidebar-status-snooze-dialog';
import { SidebarRowEndSlot, sidebarIdleSessionIdsAtom } from '@/components/sidebar-row-shared';
import { sidebarIdleSessionIds } from '@/lib/sidebar-status-group';
import { pinnedDropBeforeId } from '@/lib/status-view-state';
import { buildOpenedBySessionTree } from '@/lib/session-opened-by-tree';
import { sessionHasUnreadMessages } from '@/lib/session-read-receipt';
import { initI18n } from '@/i18n';
import {
  buildStatusViewLayout,
  planManualOrderMove,
  sortByManualOrder,
  type StatusViewLayout,
} from '@lody/shared';

const NOW = Date.parse('2026-11-20T10:00:00.000Z');
const DAY = 86_400_000;

/** The sidebar's shared layout over these rows, as `loro-app-sidebar` builds it. */
function layoutOf(items: SidebarUpdatedItem[], nowMs = NOW): StatusViewLayout {
  return buildStatusViewLayout({
    sessions: items.map(toStatusViewSession),
    sections: [],
    sectionsLoaded: true,
    canManageSections: true,
    nowMs,
  });
}

const chatItem = (id: string, extra: Partial<SidebarUpdatedItem> = {}): SidebarUpdatedItem => ({
  id,
  kind: 'chat',
  title: id,
  sectionLabel: 'Chats',
  latestMessageAt: NOW - 60_000,
  ...extra,
});

describe('sidebar Status tiers come from the shared layout', () => {
  // Settled newest settle first even when an older settle saw newer activity.
  const settledItems = [
    chatItem('settled-recently', { latestMessageAt: NOW - 10 * DAY, settledAt: NOW - DAY }),
    chatItem('settled-earlier', { latestMessageAt: NOW - 4 * DAY, settledAt: NOW - 3 * DAY }),
  ];
  const quiet = chatItem('quiet-for-ten-days', { latestMessageAt: NOW - 10 * DAY });

  it('keeps a conversation quiet for seven days in Focus and orders Settled by settle time', () => {
    const items = [...settledItems, quiet];
    const layout = layoutOf(items);
    const buckets = buildSidebarUpdatedBuckets(items, 'status', NOW, layout);
    expect(buckets.map((bucket) => [bucket.key, bucket.items.map((item) => item.id)])).toEqual([
      ['focus', ['quiet-for-ten-days']],
      ['settled', ['settled-recently', 'settled-earlier']],
    ]);
  });

  it('renders Settled in the layout order instead of re-ranking it by activity', () => {
    const items = [...settledItems, quiet];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const listRoot = createRoot(container);
    flushSync(() => {
      listRoot.render(
        React.createElement(SidebarUpdatedSessionList, {
          items,
          now: new Date(NOW),
          grouping: 'status',
          statusTiers: layoutOf(items),
          collapsedBuckets: { settled: false },
        })
      );
    });
    const ids = Array.from(container.querySelectorAll('[data-sidebar-updated-id]')).map((row) =>
      row.getAttribute('data-sidebar-updated-id')
    );
    expect(ids).toEqual(['quiet-for-ten-days', 'settled-recently', 'settled-earlier']);
    flushSync(() => listRoot.unmount());
    container.remove();
  });

  it('moves snoozed and settled conversations out of the Updated list into Later and Settled sections at the end', () => {
    const snoozedSoon = chatItem('snoozed-soon', {
      latestMessageAt: NOW - 2 * 3_600_000,
      snoozedUntil: NOW + 3_600_000,
    });
    const snoozedLater = chatItem('snoozed-later', {
      latestMessageAt: NOW - 3_600_000,
      snoozedUntil: NOW + 2 * 86_400_000,
    });
    const items = [
      chatItem('fresh', { latestMessageAt: NOW }),
      snoozedLater,
      snoozedSoon,
      ...settledItems,
      quiet,
    ];
    const layout = layoutOf(items);
    expect(
      buildSidebarUpdatedBuckets(items, 'recency', NOW, layout).map((bucket) => [
        bucket.key,
        bucket.items.map((item) => item.id),
      ])
    ).toEqual([
      ['all', ['fresh', 'quiet-for-ten-days']],
      ['later', ['snoozed-soon', 'snoozed-later']],
      ['settled', ['settled-recently', 'settled-earlier']],
    ]);
    // The Workspace organize mode renders Later and Settled on their own.
    expect(
      buildSidebarUpdatedBuckets(items, 'status-tail', NOW, layout).map((bucket) => [
        bucket.key,
        bucket.items.map((item) => item.id),
      ])
    ).toEqual([
      ['later', ['snoozed-soon', 'snoozed-later']],
      ['settled', ['settled-recently', 'settled-earlier']],
    ]);

    // When nothing is snoozed, Later is omitted while Settled remains mounted.
    const withoutSnooze = [chatItem('fresh', { latestMessageAt: NOW }), ...settledItems];
    expect(
      buildSidebarUpdatedBuckets(withoutSnooze, 'status-tail', NOW, layoutOf(withoutSnooze)).map(
        (bucket) => [bucket.key, bucket.items.map((item) => item.id)]
      )
    ).toEqual([['settled', ['settled-recently', 'settled-earlier']]]);
  });

  it('marks idle rows from the layout in every organize mode, excluding Later and stale-snoozed children', () => {
    const working = chatItem('quiet-but-working', {
      latestMessageAt: NOW - 10 * DAY,
      isWorking: true,
    });
    const snoozedQuiet = chatItem('snoozed-quiet', {
      latestMessageAt: NOW - 10 * DAY,
      snoozedUntil: NOW + DAY,
    });
    const activeChildStaleSnooze = chatItem('active-child-stale-snooze', {
      latestMessageAt: NOW - 10 * DAY,
      openedBySessionId: 'quiet-for-ten-days',
      snoozedUntil: NOW + DAY,
    });
    const items = [
      ...settledItems,
      quiet,
      working,
      snoozedQuiet,
      activeChildStaleSnooze,
      chatItem('fresh', { latestMessageAt: NOW }),
    ];
    const layout = layoutOf(items);
    const sessions = items.map(toStatusViewSession);
    expect([...sidebarIdleSessionIds(layout, sessions, 'status', NOW)].sort()).toEqual([
      'active-child-stale-snooze',
      'quiet-for-ten-days',
    ]);
    expect([...sidebarIdleSessionIds(layout, sessions, 'workspace', NOW)].sort()).toEqual([
      'active-child-stale-snooze',
      'quiet-for-ten-days',
    ]);
    expect([...sidebarIdleSessionIds(layout, sessions, 'updated', NOW)].sort()).toEqual([
      'active-child-stale-snooze',
      'quiet-for-ten-days',
    ]);
  });
});

// Tier rules and their order are the shared golden vectors
// (packages/shared/src/status-view/vectors); these cover the sidebar adapter.
describe('sidebar Status buckets', () => {
  it('keeps opened-by child sessions under their parent and indexes Focus moves over roots only', () => {
    const mk = (id: string, extra: Partial<SidebarUpdatedItem> = {}): SidebarUpdatedItem => ({
      id,
      kind: 'chat',
      title: id,
      sectionLabel: 'Chats',
      latestMessageAt: NOW - 60_000,
      ...extra,
    });
    const items: SidebarUpdatedItem[] = [
      mk('root-a', { orderKey: '80' }),
      mk('child-a1', { openedBySessionId: 'root-a', openedByRowSessionId: 'root-a' }),
      // Its own Later was stored before the parent placed it.
      mk('child-a2-snoozed', {
        openedBySessionId: 'root-a',
        openedByRowSessionId: 'root-a',
        snoozedUntil: NOW + 7_200_000,
      }),
      mk('root-b', { orderKey: '82' }),
    ];

    const buckets = buildSidebarUpdatedBuckets(items, 'status', NOW);
    const focus = buckets.find((b) => b.key === 'focus')!;
    expect(buckets.find((b) => b.key === 'later')).toBeUndefined();

    const focusTree = buildOpenedBySessionTree(
      focus.items,
      SIDEBAR_UPDATED_OPENED_BY_TREE_ACCESSORS
    );
    expect(focusTree.map((n) => ({ id: n.item.id, depth: n.depth }))).toEqual([
      { id: 'root-a', depth: 0 },
      { id: 'child-a1', depth: 1 },
      { id: 'child-a2-snoozed', depth: 1 },
      { id: 'root-b', depth: 0 },
    ]);

    const focusRoots = focusTree.filter((node) => node.depth === 0).map((node) => node.item);
    expect(focusRoots.map((r) => r.id)).toEqual(['root-a', 'root-b']);
    const writes = planManualOrderMove(
      focusRoots.map((r) => ({ id: r.id, orderKey: r.orderKey ?? null, recency: NOW })),
      { sessionId: 'root-b', toIndex: 0 }
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]?.sessionId).toBe('root-b');
    const reordered = sortByManualOrder(
      focusRoots.map((r) => (r.id === 'root-b' ? { ...r, orderKey: writes[0]!.orderKey } : r)),
      (r) => ({ id: r.id, orderKey: r.orderKey ?? null, recency: NOW })
    );
    expect(reordered.map((r) => r.id)).toEqual(['root-b', 'root-a']);
  });

  it('indexes a drop into a section over its top-level rows, not the children nested in it', () => {
    const layout = buildStatusViewLayout({
      sessions: [
        { id: 'parent', orderKey: '80' },
        { id: 'child', orderKey: '8080', openedById: 'parent' },
        { id: 'next', orderKey: '8180' },
      ].map((row) => ({
        ...toStatusViewSession(chatItem(row.id)),
        ...row,
        isPinned: true,
        pinSectionId: 'work',
      })),
      sections: [{ id: 'work', name: 'Work', orderKey: '80' }],
      sectionsLoaded: true,
      canManageSections: true,
      nowMs: NOW,
    });
    expect(pinnedDropBeforeId(layout, 'work', 'dragged', 1)).toBe('next');
    expect(pinnedDropBeforeId(layout, 'work', 'dragged', 2)).toBeNull();
  });

  it('defaults later and settled to collapsed while focus starts expanded', () => {
    expect(isSidebarBucketCollapsed('focus', {})).toBe(false);
    expect(isSidebarBucketCollapsed('later', {})).toBe(true);
    expect(isSidebarBucketCollapsed('settled', {})).toBe(true);
    expect(isSidebarBucketCollapsed('later', { later: false })).toBe(false);
    expect(isSidebarBucketCollapsed('focus', { focus: true })).toBe(true);
  });
});

describe('Focus wake-up', () => {
  it('derives snooze wake-up unread state and Focus top placement without mutating lastMessageAt or orderKey', () => {
    const tenDaysAgo = NOW - 10 * 86_400_000;
    const snoozeTarget = NOW - 5_000; // already elapsed

    // Older >7d session surfaces in Focus once its snooze elapses, and sorts to the top of Focus.
    const items: SidebarUpdatedItem[] = [
      {
        id: 'focus-a',
        kind: 'chat',
        title: 'A',
        sectionLabel: 'Chats',
        latestMessageAt: NOW,
        orderKey: '80',
      },
      {
        id: 'focus-b',
        kind: 'chat',
        title: 'B',
        sectionLabel: 'Chats',
        latestMessageAt: NOW,
        orderKey: '82',
      },
      {
        id: 'woken-old',
        kind: 'chat',
        title: 'Woken',
        sectionLabel: 'Chats',
        latestMessageAt: tenDaysAgo,
        orderKey: '99',
        snoozedUntil: snoozeTarget,
      },
    ];
    const focus = buildSidebarUpdatedBuckets(items, 'status', NOW).find((b) => b.key === 'focus')!;
    expect(focus.items.map((i) => i.id)).toEqual(['focus-a', 'focus-b', 'woken-old']);

    // Expired snoozes never mark unread.
    expect(
      sessionHasUnreadMessages(
        { lastMessageAt: tenDaysAgo, lastReadAt: tenDaysAgo, snoozedUntil: snoozeTarget },
        NOW
      )
    ).toBe(false);
    // Reading after snoozeTarget clears unread and stays read.
    expect(
      sessionHasUnreadMessages(
        {
          lastMessageAt: tenDaysAgo,
          lastReadAt: snoozeTarget + 10_000,
          snoozedUntil: snoozeTarget,
        },
        NOW
      )
    ).toBe(false);
    // A newer real reply after reading marks unread again.
    expect(
      sessionHasUnreadMessages(
        {
          lastMessageAt: snoozeTarget + 30_000,
          lastReadAt: snoozeTarget + 10_000,
          snoozedUntil: snoozeTarget,
        },
        NOW + 60_000
      )
    ).toBe(true);
  });

  it('keeps a woken row placed by a Focus reorder at its key and still unread', () => {
    const tenDaysAgo = NOW - 10 * 86_400_000;
    const wokeAt = NOW - 5_000;
    const items: SidebarUpdatedItem[] = [
      {
        id: 'focus-a',
        kind: 'chat',
        title: 'A',
        sectionLabel: 'Chats',
        latestMessageAt: NOW,
        orderKey: '80',
      },
      {
        id: 'placed-woken',
        kind: 'chat',
        title: 'Placed',
        sectionLabel: 'Chats',
        latestMessageAt: tenDaysAgo,
        orderKey: '82',
        snoozedUntil: wokeAt,
        focusRestoredAt: wokeAt,
      },
    ];
    const focus = buildSidebarUpdatedBuckets(items, 'status', NOW).find((b) => b.key === 'focus')!;
    expect(focus.items.map((i) => i.id)).toEqual(['focus-a', 'placed-woken']);
    expect(
      sessionHasUnreadMessages(
        { lastMessageAt: tenDaysAgo, lastReadAt: tenDaysAgo, snoozedUntil: wokeAt },
        NOW
      )
    ).toBe(false);
  });
});

describe('Status view row actions', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      flushSync(() => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const statusItems: SidebarUpdatedItem[] = [
    {
      id: 'focus-row',
      kind: 'chat',
      title: 'Focus conversation',
      sectionLabel: 'Chats',
      latestMessageAt: NOW,
      orderKey: '80',
    },
    {
      id: 'later-row',
      kind: 'github',
      title: 'Snoozed conversation',
      sectionLabel: 'loro-dev/lody',
      latestMessageAt: NOW,
      snoozedUntil: NOW + 3 * 86_400_000,
      prUrl: 'https://github.com/loro-dev/lody/pull/42',
      prStatus: 'open',
    },
    {
      id: 'settled-row',
      kind: 'chat',
      title: 'Settled conversation',
      sectionLabel: 'Chats',
      latestMessageAt: NOW - 2_000,
      settledAt: NOW - 1_000,
    },
  ];

  function renderList(extraProps: Record<string, unknown> = {}) {
    flushSync(() => {
      root?.render(
        React.createElement(SidebarUpdatedSessionList, {
          items: statusItems,
          now: new Date(NOW),
          grouping: 'status',
          collapsedBuckets: { later: false, settled: false },
          onArchiveItem: vi.fn(),
          onSettleItem: vi.fn(),
          ...extraProps,
        })
      );
    });
  }

  function rowOf(id: string): HTMLElement {
    const row = container?.querySelector<HTMLElement>(`[data-sidebar-updated-id="${id}"]`);
    expect(row).not.toBeNull();
    return row!;
  }

  it('shows activity on folded Focus and keeps Later and Settled activity on the rows', () => {
    const items = statusItems.map((item) => ({
      ...item,
      isWorking: item.id === 'later-row',
      hasUnreadMessages: item.id === 'focus-row' || item.id === 'settled-row',
    }));
    renderList({ items, collapsedBuckets: { focus: true }, onToggleBucket: () => {} });

    const headers = Array.from(container!.querySelectorAll('[data-sidebar-section-header]'));
    expect(headers.map((header) => header.textContent)).toEqual(['Focus', 'Later1', 'Settled1']);
    expect(headers[0]?.querySelector('[data-session-unread-dot]')).not.toBeNull();
    for (const header of headers.slice(1)) {
      expect(header.querySelector('[data-sidebar-group-activity]')).toBeNull();
    }

    renderList({ items });
    expect(rowOf('later-row').querySelector('[data-working-grid]')).not.toBeNull();
    expect(rowOf('settled-row').querySelector('[data-session-unread-dot]')).not.toBeNull();
  });

  it('dismisses the session info card while the row menu is open', async () => {
    vi.useFakeTimers();
    renderList({ onSnoozeItem: vi.fn() });
    const row = rowOf('focus-row');
    const infoCardTitle = () => document.body.querySelector('span[title="Focus conversation"]');
    const hoverRow = () =>
      row.dispatchEvent(
        new MouseEvent('pointerover', { bubbles: true, relatedTarget: document.body })
      );

    // `act` also commits a card that opens at once because another was just shown.
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    await act(async () => {
      hoverRow();
      vi.advanceTimersByTime(700);
    });
    vi.unstubAllGlobals();
    expect(infoCardTitle()).not.toBeNull();

    flushSync(() => {
      row.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
      );
    });
    const menu = document.body.querySelector('[role="menu"]');
    expect(menu?.textContent).toContain('Later');
    expect(infoCardTitle()).toBeNull();

    flushSync(hoverRow);
    flushSync(() => vi.advanceTimersByTime(700));
    expect(infoCardTitle()).toBeNull();
  });

  it('offers a row its parent places no Pin, Later or section of its own', () => {
    const menuOf = (followsParent: boolean) => {
      renderList({
        items: statusItems.map((item) =>
          item.id === 'focus-row' ? { ...item, followsParent } : item
        ),
        onSnoozeItem: vi.fn(),
        onTogglePinItem: vi.fn(),
        pinSectionMenu: {
          sections: [{ id: null, name: 'Pinned' }],
          currentSectionId: undefined,
          onMove: vi.fn(),
          labels: { moveToSection: 'Move to Section', newSection: 'New Section…' },
        },
      });
      flushSync(() => {
        rowOf('focus-row').dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
        );
      });
      const text = document.body.querySelector('[role="menu"]')?.textContent ?? '';
      flushSync(() => root?.render(null));
      return ['Pin Session', 'Later', 'Move to Section', 'Settle'].filter((label) =>
        text.includes(label)
      );
    };
    expect(menuOf(false)).toEqual(['Pin Session', 'Later', 'Move to Section', 'Settle']);
    expect(menuOf(true)).toEqual(['Settle']);
  });

  it('shows a one-click settle button on Focus and Later rows and keeps Archive on Settled rows', () => {
    const onSettleItem = vi.fn();
    const onArchiveItem = vi.fn();
    renderList({ onSettleItem, onArchiveItem });

    for (const id of ['focus-row', 'later-row']) {
      const row = rowOf(id);
      expect(row.querySelector('button[aria-label="Settle"]')).not.toBeNull();
      expect(row.querySelector('button[aria-label="Archive session"]')).toBeNull();
    }

    const settledRow = rowOf('settled-row');
    expect(settledRow.querySelector('button[aria-label="Archive session"]')).not.toBeNull();
    expect(settledRow.querySelector('button[aria-label="Settle"]')).toBeNull();

    flushSync(() => {
      rowOf('focus-row')
        .querySelector('button[aria-label="Settle"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(onSettleItem).toHaveBeenCalledTimes(1);
    expect(onSettleItem).toHaveBeenCalledWith('focus-row');
    expect(onArchiveItem).not.toHaveBeenCalled();
  });

  it('offers one-click Settle in the Updated view', () => {
    const onSettleItem = vi.fn();
    renderList({
      grouping: 'recency',
      collapsedBuckets: undefined,
      onSettleItem,
      onArchiveItem: vi.fn(),
    });
    const row = rowOf('focus-row');
    expect(row.querySelector('button[aria-label="Archive session"]')).toBeNull();
    row.querySelector<HTMLButtonElement>('button[aria-label="Settle"]')!.click();
    expect(onSettleItem).toHaveBeenCalledWith('focus-row');
  });

  it('gives the Updated list collapsed Later and Settled sections with Status row actions', () => {
    const items = statusItems.map((item) =>
      item.id === 'settled-row'
        ? { ...item, subtitle: 'lody-app' }
        : item.id === 'later-row'
          ? { ...item, subtitle: 'loro-dev/lody' }
          : item
    );
    const statusTiers = layoutOf(items);
    const onToggleBucket = vi.fn();
    renderList({
      items,
      grouping: 'recency',
      collapsedBuckets: undefined,
      statusTiers,
      onToggleBucket,
    });
    const headers = Array.from(container!.querySelectorAll('[data-sidebar-section-header]'));
    expect(headers.map((header) => header.textContent)).toEqual(['Chats', 'Later1', 'Settled1']);
    expect(container!.querySelector('[data-sidebar-updated-id="later-row"]')).toBeNull();
    expect(container!.querySelector('[data-sidebar-updated-id="settled-row"]')).toBeNull();

    renderList({
      items,
      grouping: 'recency',
      collapsedBuckets: { later: false, settled: false },
      statusTiers,
      onSnoozeItem: vi.fn(),
      onSettleItem: vi.fn(),
      onMoveItemToFocus: vi.fn(),
    });
    const laterRow = rowOf('later-row');
    expect(laterRow.textContent).toContain('loro-dev/lody');
    expect(laterRow.querySelector('[data-snooze-countdown]')?.textContent).toBe('3d');
    expect(laterRow.querySelector('button[aria-label="Settle"]')).not.toBeNull();
    expect(laterRow.querySelector('button[aria-label="Archive session"]')).toBeNull();
    flushSync(() => {
      laterRow.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
      );
    });
    const laterMenuText = document.body.querySelector('[role="menu"]')?.textContent ?? '';
    expect(laterMenuText).toContain('Move to Focus');
    expect(laterMenuText).toContain('Later');
    expect(laterMenuText).toContain('Settle');

    const settledRow = rowOf('settled-row');
    expect(settledRow.textContent).toContain('lody-app');
    expect(settledRow.querySelector('button[aria-label="Archive session"]')).not.toBeNull();
    expect(settledRow.querySelector('button[aria-label="Settle"]')).toBeNull();
    flushSync(() => {
      settledRow.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })
      );
    });
    expect(document.body.querySelector('[role="menu"]')?.textContent).toContain('Move to Focus');
  });

  it('shows Snoozed and Settled status in the hover info card, including children following a snoozed parent', async () => {
    vi.useFakeTimers();
    const items: SidebarUpdatedItem[] = [
      ...statusItems,
      {
        id: 'later-child',
        kind: 'chat',
        title: 'Child following snoozed parent',
        sectionLabel: 'Chats',
        latestMessageAt: NOW,
        openedBySessionId: 'later-row',
        openedByRowSessionId: 'later-row',
        followsParent: true,
        snoozedUntil: null,
      },
      {
        id: 'woken-row',
        kind: 'chat',
        title: 'Woken conversation',
        sectionLabel: 'Chats',
        latestMessageAt: NOW - 10_000,
        snoozedUntil: NOW - 1_000,
      },
    ];
    renderList({
      items,
      statusTiers: layoutOf(items),
      collapsedBuckets: { later: false, settled: false },
    });

    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const hoverStatus = async (id: string) => {
      const row = rowOf(id);
      await act(async () => {
        row.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true, relatedTarget: document.body })
        );
        vi.advanceTimersByTime(700);
      });
      const status = document.body
        .querySelector('[data-session-info-status]')
        ?.getAttribute('data-session-info-status');
      await act(async () => {
        row.dispatchEvent(
          new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })
        );
        vi.advanceTimersByTime(200);
      });
      return status ?? null;
    };

    try {
      expect(await hoverStatus('later-row')).toBe('snoozed');
      expect(await hoverStatus('later-child')).toBe('snoozed');
      expect(await hoverStatus('settled-row')).toBe('settled');
      expect(await hoverStatus('woken-row')).toBe('woken');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('draws a quiet idle mark only while the row shows no status', () => {
    const store = createStore();
    store.set(sidebarIdleSessionIdsAtom, new Set(['focus-row', 'later-row']));
    const items = statusItems.map((item) =>
      item.id === 'later-row' ? { ...item, hasUnreadMessages: true } : item
    );
    flushSync(() => {
      root?.render(
        React.createElement(
          JotaiProvider,
          { store },
          React.createElement(SidebarUpdatedSessionList, {
            items,
            now: new Date(NOW),
            grouping: 'status',
            collapsedBuckets: { later: false },
          })
        )
      );
    });
    const idle = rowOf('focus-row').querySelector('[data-session-idle]');
    expect(idle?.getAttribute('aria-label')).toBe('Idle');
    expect(idle?.getAttribute('title')).toBe('Quiet for 7 days');
    expect(rowOf('later-row').querySelector('[data-session-idle]')).toBeNull();
    expect(rowOf('later-row').querySelector('[data-session-unread-dot]')).not.toBeNull();
  });

  it('scopes idle-atom updates strictly to rows whose idle state changed', async () => {
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const store = createStore();
    store.set(sidebarIdleSessionIdsAtom, new Set(['focus-row']));
    const renders: Record<string, number> = {
      'focus-row': 0,
      'later-row': 0,
      'settled-row': 0,
    };
    const ProbeRow = React.memo(function ProbeRow({ id }: { id: string }) {
      return React.createElement(
        'div',
        { 'data-probe-id': id },
        React.createElement(
          React.Profiler,
          {
            id,
            onRender: () => {
              renders[id] = (renders[id] ?? 0) + 1;
            },
          },
          React.createElement(SidebarRowEndSlot, { sessionId: id })
        )
      );
    });
    try {
      await act(async () => {
        root?.render(
          React.createElement(
            JotaiProvider,
            { store },
            React.createElement(ProbeRow, { id: 'focus-row' }),
            React.createElement(ProbeRow, { id: 'later-row' }),
            React.createElement(ProbeRow, { id: 'settled-row' })
          )
        );
      });
      const baseline = { ...renders };
      expect(
        container?.querySelector('[data-probe-id="focus-row"] [data-session-idle]')
      ).not.toBeNull();
      expect(
        container?.querySelector('[data-probe-id="settled-row"] [data-session-idle]')
      ).toBeNull();

      // Flipping `settled-row` into the idle Set must only re-render `settled-row`'s end slot.
      await act(async () => {
        store.set(sidebarIdleSessionIdsAtom, new Set(['focus-row', 'settled-row']));
      });
      expect(renders).toEqual({
        'focus-row': baseline['focus-row'],
        'later-row': baseline['later-row'],
        'settled-row': (baseline['settled-row'] ?? 0) + 1,
      });
      expect(
        container?.querySelector('[data-probe-id="settled-row"] [data-session-idle]')
      ).not.toBeNull();
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  it('parks the snooze countdown last in the row trailing cluster', () => {
    renderList();

    const countdown = rowOf('later-row').querySelector('[data-snooze-countdown]');
    expect(countdown).not.toBeNull();
    // The PR icon must sit left of the countdown — the wake-up time owns the
    // row's right edge.
    expect(countdown?.parentElement?.lastElementChild).toBe(countdown);
  });
});

describe('Status view write gate', () => {
  let gateRoot: Root | undefined;
  let gateContainer: HTMLDivElement | undefined;

  afterEach(() => {
    flushSync(() => gateRoot?.unmount());
    gateRoot = undefined;
    gateContainer?.remove();
    gateContainer = undefined;
  });

  function writableFor(runtime: unknown, workspaceRole?: string): () => boolean {
    const store = createStore();
    store.set(runtimeAtom, runtime as never);
    const seen: boolean[] = [];
    function Probe() {
      seen.push(useStatusViewWritable(workspaceRole));
      return null;
    }
    gateContainer = document.createElement('div');
    document.body.append(gateContainer);
    gateRoot = createRoot(gateContainer);
    flushSync(() =>
      gateRoot!.render(
        React.createElement(
          TestCloudPlatformProvider,
          null,
          React.createElement(JotaiProvider, { store }, React.createElement(Probe))
        )
      )
    );
    return () => seen.at(-1)!;
  }

  it('withholds status and section actions from an encrypted Guest until the ledger grants write', () => {
    let role: 'read' | 'write' = 'read';
    const listeners = new Set<() => void>();
    const latest = writableFor({
      workspaceId: 'ws-e2ee',
      contentMode: 'e2ee',
      protectedCodeCollabRole: {
        get: () => role,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    expect(latest()).toBe(false);

    role = 'write';
    flushSync(() => {
      for (const listener of listeners) listener();
    });
    expect(latest()).toBe(true);
  });

  it('withholds them from a known read-only membership of an ordinary workspace only', () => {
    const ordinary = { workspaceId: 'ws-plain', contentMode: 'plaintext' };
    expect(writableFor(ordinary, 'guest')()).toBe(false);
  });

  it('keeps them for members and while the membership is still unknown', () => {
    const ordinary = { workspaceId: 'ws-plain', contentMode: 'plaintext' };
    expect(writableFor(ordinary, 'member')()).toBe(true);
    flushSync(() => gateRoot?.unmount());
    gateContainer?.remove();
    expect(writableFor(ordinary)()).toBe(true);
  });
});

// Wait for the dialog's field itself: a frame wait hangs whenever an earlier file in the
// shared worker leaves requestAnimationFrame replaced.
async function waitForSnoozeInput() {
  await vi.waitFor(() => {
    if (!document.body.querySelector('input[type="datetime-local"]')) {
      throw new Error('Snooze dialog has not mounted its time field yet');
    }
  });
}

describe('CustomSnoozeDialog', () => {
  let dialogRoot: Root | undefined;
  let dialogContainer: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    dialogContainer = document.createElement('div');
    document.body.appendChild(dialogContainer);
    dialogRoot = createRoot(dialogContainer);
  });

  afterEach(async () => {
    if (dialogRoot) {
      await act(async () => {
        dialogRoot?.unmount();
      });
    }
    dialogRoot = undefined;
    dialogContainer?.remove();
    dialogContainer = undefined;
    document.documentElement.classList.remove('dark', 'light');
  });

  it('wires label and live feedback, tracks active icon-free presets, and validates future times', async () => {
    const now = new Date('2026-12-22T10:00:00');
    const onClose = vi.fn();
    const onConfirm = vi.fn();

    await act(async () => {
      dialogRoot?.render(
        React.createElement(CustomSnoozeDialog, {
          target: { sessionId: 'sess-1', title: 'Refactor sidebar' },
          now,
          onClose,
          onConfirm,
        })
      );
    });
    await waitForSnoozeInput();

    const input = document.body.querySelector<HTMLInputElement>('input[type="datetime-local"]');
    expect(input).not.toBeNull();
    const label = document.body.querySelector<HTMLLabelElement>(`label[for="${input?.id}"]`);
    expect(label?.textContent).toContain('Return to Focus at');
    expect(input?.getAttribute('aria-invalid')).toBe('false');

    const describedBy = input?.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const feedback = document.getElementById(describedBy!);
    expect(feedback?.getAttribute('role')).toBe('status');
    expect(feedback?.getAttribute('aria-live')).toBe('polite');

    const presetButtons = [...document.body.querySelectorAll<HTMLButtonElement>('button')].filter(
      (btn) => ['1h', '4h', '2d', '1w'].includes(btn.textContent?.trim() ?? '')
    );
    expect(presetButtons.map((b) => b.textContent?.trim())).toEqual(['1h', '4h', '2d', '1w']);
    for (const btn of presetButtons) {
      expect(btn.querySelector('svg')).toBeNull();
      expect(btn.getAttribute('aria-pressed')).toBe('false');
    }

    await act(async () => {
      presetButtons[1]?.click();
    });
    expect(presetButtons[1]?.getAttribute('aria-pressed')).toBe('true');
    expect(presetButtons[1]?.getAttribute('data-variant')).toBe('primary');
    expect(presetButtons[0]?.getAttribute('aria-pressed')).toBe('false');

    const nativeValueSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )?.set;
    await act(async () => {
      nativeValueSetter?.call(input, '2026-12-22T09:00');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(presetButtons[1]?.getAttribute('aria-pressed')).toBe('false');
    expect(input?.getAttribute('aria-invalid')).toBe('true');
    const alertFeedback = document.getElementById(input?.getAttribute('aria-describedby') ?? '');
    expect(alertFeedback?.getAttribute('role')).toBe('alert');
    expect(alertFeedback?.textContent).toContain('Choose a time in the future.');

    const submitBtn = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Snooze'
    );
    expect(submitBtn?.disabled).toBe(true);

    await act(async () => {
      presetButtons[0]?.click();
    });
    expect(submitBtn?.disabled).toBe(false);
    await act(async () => {
      submitBtn?.click();
    });
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onConfirm.mock.calls[0]?.[0]).toBe('sess-1');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('switches the datetime input color-scheme class when dark mode is active', async () => {
    const now = new Date('2026-12-22T10:00:00');
    const target = { sessionId: 'sess-2', title: 'Dark theme snooze' };

    await act(async () => {
      dialogRoot?.render(
        React.createElement(CustomSnoozeDialog, {
          target,
          now,
          onClose: vi.fn(),
          onConfirm: vi.fn(),
        })
      );
    });
    await waitForSnoozeInput();
    const lightClassName = document.body.querySelector<HTMLInputElement>(
      'input[type="datetime-local"]'
    )?.className;

    document.documentElement.classList.add('dark');
    await act(async () => {
      dialogRoot?.render(
        React.createElement(CustomSnoozeDialog, {
          target: { sessionId: 'sess-2', title: 'Dark theme snooze' },
          now,
          onClose: vi.fn(),
          onConfirm: vi.fn(),
        })
      );
    });
    await waitForSnoozeInput();
    const darkClassName = document.body.querySelector<HTMLInputElement>(
      'input[type="datetime-local"]'
    )?.className;

    expect(lightClassName).toBeTruthy();
    expect(darkClassName).toBeTruthy();
    expect(darkClassName).not.toBe(lightClassName);
  });
});
