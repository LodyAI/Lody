// @vitest-environment jsdom
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import {
  countUpdatedItemRoots,
  getVisibleUpdatedItems,
  UPDATED_BUCKET_PREVIEW_MAX,
  SidebarUpdatedSessionList,
  sortUpdatedItems,
  updatedBucketOverflowsPreview,
  type SidebarUpdatedItem,
} from '../src/components/sidebar-updated-session-list';
import { sidebarCollapsedOpenedBySessionsAtom } from '../src/atoms/focus-layer';
import { sidebarShowBranchNamesAtom } from '../src/atoms/sidebar-state';
import { initI18n } from '../src/i18n';

function makeItem(overrides: Partial<SidebarUpdatedItem> & { id: string }): SidebarUpdatedItem {
  return {
    kind: 'chat',
    title: `Session ${overrides.id}`,
    sectionLabel: 'Chats',
    latestMessageAt: '2026-04-22T00:00:00.000Z',
    ...overrides,
  };
}

/** Opener + three opened independent Sessions, plus one unrelated row. */
function makeOpenerItems(): SidebarUpdatedItem[] {
  return [
    makeItem({ id: 'opener', latestMessageAt: '2026-04-22T10:00:00.000Z' }),
    makeItem({
      id: 'opened-1',
      openedBySessionId: 'opener',
      isWorking: true,
      latestMessageAt: '2026-04-22T09:30:00.000Z',
    }),
    makeItem({
      id: 'opened-2',
      openedBySessionId: 'opener',
      hasUnreadMessages: true,
      latestMessageAt: '2026-04-22T09:20:00.000Z',
    }),
    makeItem({
      id: 'opened-3',
      openedBySessionId: 'opener',
      latestMessageAt: '2026-04-22T09:10:00.000Z',
    }),
    makeItem({ id: 'unrelated', latestMessageAt: '2026-04-22T08:00:00.000Z' }),
  ];
}

describe('updated bucket opened-by tree', () => {
  it('ranks an opener by its freshest opened session, keeping Updated truly recency-ordered', () => {
    // The opener itself is the oldest row in the list, but it opened the newest
    // one — the whole group must still sort above the mid-aged standalone row.
    const ordered = sortUpdatedItems([
      makeItem({ id: 'standalone', latestMessageAt: '2026-04-22T09:00:00.000Z' }),
      makeItem({ id: 'stale-opener', latestMessageAt: '2026-04-20T00:00:00.000Z' }),
      makeItem({
        id: 'fresh-opened',
        openedBySessionId: 'stale-opener',
        latestMessageAt: '2026-04-22T11:00:00.000Z',
      }),
    ]);

    expect(getVisibleUpdatedItems(ordered, true, 0).map((item) => item.id)).toEqual([
      'stale-opener',
      'fresh-opened',
      'standalone',
    ]);
  });

  it('leaves an opened session top-level when its opener is in another section', () => {
    // Mirrors the pinned/updated split: this list holds the opened Session only.
    const ordered = sortUpdatedItems([
      makeItem({ id: 'opened', openedBySessionId: 'pinned-opener' }),
      makeItem({ id: 'other' }),
    ]);
    expect(getVisibleUpdatedItems(ordered, true, 0).map((item) => item.id)).toEqual([
      'opened',
      'other',
    ]);
    expect(countUpdatedItemRoots(ordered)).toBe(2);
  });

  it('measures the preview threshold in top-level rows', () => {
    const openerGroup = sortUpdatedItems([
      makeItem({ id: 'opener' }),
      ...Array.from({ length: UPDATED_BUCKET_PREVIEW_MAX }, (_unused, index) =>
        makeItem({ id: `opened-${index}`, openedBySessionId: 'opener' })
      ),
    ]);
    expect(updatedBucketOverflowsPreview(openerGroup)).toBe(false);
    expect(getVisibleUpdatedItems(openerGroup, true, 0)).toHaveLength(
      UPDATED_BUCKET_PREVIEW_MAX + 1
    );

    const flat = sortUpdatedItems(
      Array.from({ length: UPDATED_BUCKET_PREVIEW_MAX + 1 }, (_unused, index) =>
        makeItem({ id: `flat-${index}` })
      )
    );
    expect(updatedBucketOverflowsPreview(flat)).toBe(true);
    expect(getVisibleUpdatedItems(flat, true, 0)).toHaveLength(UPDATED_BUCKET_PREVIEW_MAX);
  });
});

describe('SidebarUpdatedSessionList opened-by rendering', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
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
    vi.restoreAllMocks();
  });

  it('exposes loading instead of presenting an empty sidebar to assistive technology', () => {
    render([], { isLoading: true });
    expect(container?.querySelector('[role="status"]')?.textContent?.trim()).toBeTruthy();
    flushSync(() =>
      root?.render(
        <SidebarUpdatedSessionList
          items={[]}
          now={new Date('2026-04-22T12:00:00.000Z')}
          selectedItemId={null}
          onSelectItem={() => {}}
        />
      )
    );
    expect(container?.querySelector('[role="status"]')).toBeNull();
  });

  function render(
    items: SidebarUpdatedItem[],
    options: {
      isLoading?: boolean;
      collapsed?: Record<string, boolean>;
      selectedItemId?: string;
      showBranchNames?: boolean;
      showProjectContext?: boolean;
      grouping?: 'status';
      collapsedBuckets?: { settled?: boolean };
    } = {}
  ) {
    const store = createStore();
    store.set(sidebarCollapsedOpenedBySessionsAtom, options.collapsed ?? {});
    store.set(sidebarShowBranchNamesAtom, options.showBranchNames ?? false);
    const onSelectItem = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        React.createElement(
          Provider,
          { store },
          React.createElement(SidebarUpdatedSessionList, {
            items,
            isLoading: options.isLoading,
            grouping: options.grouping,
            collapsedBuckets: options.collapsedBuckets,
            now: new Date('2026-04-22T12:00:00.000Z'),
            selectedItemId: options.selectedItemId ?? null,
            showProjectContext: options.showProjectContext,
            onSelectItem,
          })
        )
      );
    });

    return { onSelectItem, store };
  }

  function trunkVariantOf(id: string): string | null | undefined {
    const row = container?.querySelector(`[data-sidebar-updated-id="${id}"]`);
    return row
      ?.querySelector('[data-session-tree-connector="trunk"]')
      ?.getAttribute('data-session-tree-connector-variant');
  }

  function depthOf(id: string): string | null | undefined {
    const row = container?.querySelector(`[data-sidebar-updated-id="${id}"]`);
    return row?.closest('[data-session-tree-depth]')?.getAttribute('data-session-tree-depth');
  }

  it('stands an unsettled parent in for itself above its settled children', async () => {
    const settled = (id: string, parent: string, at: string) =>
      makeItem({ id, openedBySessionId: parent, settledAt: Date.parse(at) });
    const { onSelectItem } = render(
      [
        makeItem({ id: 'parent', title: 'Parent', machineName: 'Synthetic machine' }),
        settled('done-1', 'parent', '2026-04-22T11:59:00.000Z'),
        settled('done-2', 'parent', '2026-04-22T11:58:00.000Z'),
      ],
      { grouping: 'status', collapsedBuckets: { settled: false }, showProjectContext: true }
    );
    const rows = Array.from(
      container!.querySelectorAll('[data-sidebar-updated-id], [data-sidebar-placeholder-for]'),
      (row) =>
        row.getAttribute('data-sidebar-updated-id') ??
        `(${row.getAttribute('data-sidebar-placeholder-for')})`
    );
    expect(rows).toEqual(['parent', '(parent)', 'done-1', 'done-2']);
    expect([depthOf('done-1'), depthOf('done-2')]).toEqual(['1', '1']);
    // The placeholder is one line tall, so its connector never climbs a meta line.
    expect(trunkVariantOf('done-1')).toBe('row');
    // The count and keyboard navigation know only the real conversations.
    expect(container?.textContent).toContain('Settled2');

    const placeholder = container!.querySelector('[data-sidebar-placeholder-for] a')!;
    // Hovering it opens the same info card as any conversation, with one line on why it is here.
    // `act` also commits a card that opens at once because another was just shown.
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    await act(async () => {
      placeholder.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(700);
    });
    vi.useRealTimers();
    vi.unstubAllGlobals();
    expect(document.body.textContent).toContain('Synthetic machine');
    expect(document.body.textContent).toContain('The real conversation is not settled yet');

    flushSync(() => {
      placeholder.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(onSelectItem).toHaveBeenCalledWith('parent');
  });

  it('indents opened sessions under their opener', () => {
    render(makeOpenerItems());
    expect(depthOf('opener')).toBe('0');
    expect(depthOf('opened-1')).toBe('1');
    expect(depthOf('opened-3')).toBe('1');
    expect(depthOf('unrelated')).toBe('0');
  });

  it('renders one disclosure toggle on the opener and collapses on click', () => {
    const { onSelectItem } = render(makeOpenerItems());
    const toggles = container?.querySelectorAll('[data-session-opened-by-toggle]') ?? [];
    expect(toggles).toHaveLength(1);

    flushSync(() => {
      toggles[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });

    expect(container?.querySelector('[data-sidebar-updated-id="opener"]')).not.toBeNull();
    expect(container?.querySelector('[data-sidebar-updated-id="opened-1"]')).toBeNull();
    // Toggling the tree must never navigate.
    expect(onSelectItem).not.toHaveBeenCalled();
  });

  it('keeps the connectors on a working or unread child and puts status at the row end', () => {
    // `opened-1` is working and `opened-2` is unread: the rows most likely to be
    // watched are exactly the ones that used to lose their ├/└ to a status mark.
    render(makeOpenerItems());

    const rowOf = (id: string) => container?.querySelector(`[data-sidebar-updated-id="${id}"]`);

    // Every child carries the line; only the last one turns it into its title.
    const connectorsOf = (id: string) =>
      Array.from(
        rowOf(id)?.querySelectorAll(
          '[data-session-row-leading-slot] [data-session-tree-connector]'
        ) ?? [],
        (part) => part.getAttribute('data-session-tree-connector')
      );
    expect(connectorsOf('opened-1')).toEqual(['trunk']);
    expect(connectorsOf('opened-2')).toEqual(['trunk']);
    expect(connectorsOf('opened-3')).toEqual(['trunk', 'elbow']);

    expect(
      rowOf('opened-1')?.querySelector(
        '[data-session-row-end-slot] [data-session-working-indicator]'
      )
    ).not.toBeNull();
    expect(
      rowOf('opened-2')?.querySelector('[data-session-row-end-slot] [data-session-row-indicator]')
    ).not.toBeNull();
    expect(
      rowOf('opened-3')?.querySelector('[data-session-row-end-slot] [data-session-row-indicator]')
    ).toBeNull();
  });

  it('offers collapse from the opener context menu', () => {
    render(makeOpenerItems());
    const opener = container?.querySelector('[data-sidebar-updated-id="opener"]');

    flushSync(() => {
      opener?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });

    const collapseItem = Array.from(document.querySelectorAll('[role="menuitem"]')).find((item) =>
      item.textContent?.includes('Hide opened sessions')
    );
    expect(collapseItem).toBeDefined();

    flushSync(() => {
      collapseItem?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });

    expect(container?.querySelector('[data-sidebar-updated-id="opened-1"]')).toBeNull();
  });

  it('routes an opener action through the root Session and restores its child Tab', () => {
    const { onSelectItem } = render([
      makeItem({ id: 'root' }),
      makeItem({
        id: 'opened-from-tab',
        openedBySessionId: 'child-tab',
        openedByRowSessionId: 'root',
      }),
    ]);
    const opened = container?.querySelector('[data-sidebar-updated-id="opened-from-tab"]');

    flushSync(() => {
      opened?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const openerItem = Array.from(document.querySelectorAll('[role="menuitem"]')).find((item) =>
      item.textContent?.includes('Go to Opener Session')
    );
    flushSync(() => {
      openerItem?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });

    expect(onSelectItem).toHaveBeenCalledWith('root', 'child-tab');
  });

  it("sizes the first child's connector to the opener's rendered height under Show Branch", () => {
    // Show Branch is on, but the chat opener draws no meta line: the trunk
    // stays at the row boundary. The worktree opener's branch does draw one.
    render(
      [
        makeItem({ id: 'worktree-opener', kind: 'github', branchName: 'feat/tall' }),
        makeItem({ id: 'opened-tall', openedBySessionId: 'worktree-opener' }),
        makeItem({ id: 'chat-opener' }),
        makeItem({ id: 'opened-short', openedBySessionId: 'chat-opener' }),
      ],
      { showBranchNames: true }
    );
    expect(trunkVariantOf('opened-tall')).toBe('tall-opener');
    expect(trunkVariantOf('opened-short')).toBe('row');
  });

  it('climbs the second line when the opener renders a project line', () => {
    render([makeItem({ id: 'opener' }), makeItem({ id: 'opened', openedBySessionId: 'opener' })], {
      showProjectContext: true,
    });
    expect(trunkVariantOf('opened')).toBe('tall-opener');
  });

  it('renders an orphan opened session as a top-level row with no gutter', () => {
    render([makeItem({ id: 'orphan', openedBySessionId: 'elsewhere' }), makeItem({ id: 'plain' })]);
    expect(container?.querySelector('[data-session-tree-depth]')).toBeNull();
    expect(container?.querySelector('[data-sidebar-updated-id="orphan"]')).not.toBeNull();
  });
});
