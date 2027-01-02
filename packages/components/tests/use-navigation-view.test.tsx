// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NAVIGATION_MAX_PAGE_LIMIT,
  navSessionRowToSidebarUpdatedItem,
  useNavigationView,
  type CanonicalNavigationTransport,
  type NavGroupRow,
  type NavLocateRow,
  type NavPage,
  type NavSessionRow,
  type NavigationList,
  type NavigationMoveTarget,
  type NavigationSidebarSource,
  type NavigationWatchEvent,
  type NavigationWatchHandle,
} from '../src/hooks/use-navigation-view';
import type { SidebarUpdatedItem } from '../src/components/sidebar-updated-session-list';

type FakeWatch<T, P> = {
  params: P;
  emit: (event: NavigationWatchEvent<T>) => void;
  close: ReturnType<typeof vi.fn<() => void>>;
  closed: boolean;
};

type FakeNavigationHarness = {
  transport: CanonicalNavigationTransport;
  groupWatches: Array<FakeWatch<NavGroupRow, { list: NavigationList; limit: number }>>;
  rootWatches: Array<
    FakeWatch<
      NavSessionRow,
      {
        list: NavigationList;
        part: { kind: 'roots'; group: string; layout: number };
        limit: number;
      }
    >
  >;
  childWatches: Array<
    FakeWatch<
      NavSessionRow,
      {
        list: NavigationList;
        part: { kind: 'children'; parent: string; layout: number };
        limit: number;
      }
    >
  >;
  readMoreGroups: ReturnType<typeof vi.fn<CanonicalNavigationTransport['readMoreGroups']>>;
  readMoreRoots: ReturnType<typeof vi.fn<CanonicalNavigationTransport['readMoreRoots']>>;
  readMoreChildren: ReturnType<typeof vi.fn<CanonicalNavigationTransport['readMoreChildren']>>;
  locate: ReturnType<typeof vi.fn<CanonicalNavigationTransport['locate']>>;
  moveSession: ReturnType<typeof vi.fn<CanonicalNavigationTransport['moveSession']>>;
  moveSection: ReturnType<typeof vi.fn<CanonicalNavigationTransport['moveSection']>>;
};

function createFakeNavigationTransport(): FakeNavigationHarness {
  const groupWatches: FakeNavigationHarness['groupWatches'] = [];
  const rootWatches: FakeNavigationHarness['rootWatches'] = [];
  const childWatches: FakeNavigationHarness['childWatches'] = [];

  const registerWatch = <T, P>(
    store: Array<FakeWatch<T, P>>,
    params: P,
    onEvent: (event: NavigationWatchEvent<T>) => void
  ): Promise<NavigationWatchHandle> => {
    const entry: FakeWatch<T, P> = {
      params,
      emit: onEvent,
      closed: false,
      close: vi.fn(() => {
        entry.closed = true;
      }),
    };
    store.push(entry);
    return Promise.resolve({ close: entry.close });
  };

  const readMoreGroups = vi.fn<CanonicalNavigationTransport['readMoreGroups']>();
  const readMoreRoots = vi.fn<CanonicalNavigationTransport['readMoreRoots']>();
  const readMoreChildren = vi.fn<CanonicalNavigationTransport['readMoreChildren']>();
  const locate = vi.fn<CanonicalNavigationTransport['locate']>(
    async (): Promise<NavLocateRow | null> => null
  );
  const moveSession = vi.fn<CanonicalNavigationTransport['moveSession']>(async () => undefined);
  const moveSection = vi.fn<CanonicalNavigationTransport['moveSection']>(async () => undefined);

  const transport: CanonicalNavigationTransport = {
    watchGroups: (params, onEvent) => registerWatch(groupWatches, params, onEvent),
    watchRoots: (params, onEvent) => registerWatch(rootWatches, params, onEvent),
    watchChildren: (params, onEvent) => registerWatch(childWatches, params, onEvent),
    readMoreGroups,
    readMoreRoots,
    readMoreChildren,
    locate,
    moveSession,
    moveSection,
  };

  return {
    transport,
    groupWatches,
    rootWatches,
    childWatches,
    readMoreGroups,
    readMoreRoots,
    readMoreChildren,
    locate,
    moveSession,
    moveSection,
  };
}

function makeGroup(overrides: Partial<NavGroupRow> & { key: string }): NavGroupRow {
  return {
    kind: 'focus',
    label: overrides.key,
    count: 1,
    countKind: 'exact',
    ...overrides,
  };
}

function makeSession(
  overrides: Partial<NavSessionRow> & { id: string; groupKey?: string }
): NavSessionRow {
  return {
    kind: 'chat',
    title: `Session ${overrides.id}`,
    groupKey: overrides.groupKey ?? 'focus',
    latestMessageAt: 1_700_000_000_000,
    hasChildren: false,
    ...overrides,
  };
}

function makePage<T>(
  layoutRevision: number,
  items: readonly T[],
  after: string | null = null,
  hasAfter = false
): NavPage<T> {
  return { layoutRevision, items, after, hasAfter };
}

const DEFAULT_LIST: NavigationList = {
  kind: 'active',
  scope: 'mine',
  groupBy: 'status',
  zone: 'UTC',
};

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

afterEach(async () => {
  if (mountedRoot) {
    await act(async () => {
      mountedRoot?.unmount();
    });
    mountedRoot = null;
  }
  if (mountedContainer) {
    mountedContainer.remove();
    mountedContainer = null;
  }
});

async function mountNavigationView(props: {
  transport: CanonicalNavigationTransport;
  list: NavigationList;
  initialExpandedGroups?: Iterable<string>;
  initialExpandedParents?: Iterable<string>;
  pageSize?: number;
}) {
  let latest: NavigationSidebarSource | null = null;

  function Harness(currentProps: typeof props) {
    latest = useNavigationView(currentProps);
    return null;
  }

  mountedContainer = document.createElement('div');
  document.body.appendChild(mountedContainer);
  mountedRoot = createRoot(mountedContainer);

  await act(async () => {
    mountedRoot?.render(createElement(Harness, props));
  });

  const rerender = async (nextProps: typeof props) => {
    await act(async () => {
      mountedRoot?.render(createElement(Harness, nextProps));
    });
  };

  const getCurrent = (): NavigationSidebarSource => {
    if (!latest) throw new Error('useNavigationView has not rendered yet');
    return latest;
  };

  return { rerender, getCurrent };
}

describe('useNavigationView', () => {
  it('mounts zero Roots/Children watches when collapsed, mounts on expand, and closes immediately on collapse', async () => {
    const harness = createFakeNavigationTransport();
    const { getCurrent } = await mountNavigationView({
      transport: harness.transport,
      list: DEFAULT_LIST,
      pageSize: 999,
    });

    expect(harness.groupWatches).toHaveLength(1);
    expect(harness.groupWatches[0]!.params.limit).toBe(NAVIGATION_MAX_PAGE_LIMIT);
    expect(harness.rootWatches).toHaveLength(0);
    expect(harness.childWatches).toHaveLength(0);

    await act(async () => {
      harness.groupWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(10, [makeGroup({ key: 'focus' }), makeGroup({ key: 'later' })]),
      });
    });

    // Groups loaded, still collapsed -> zero Roots/Children watches.
    expect(harness.rootWatches).toHaveLength(0);
    expect(harness.childWatches).toHaveLength(0);

    // Expanding a group mounts exactly one Roots watch pinned to layout 10.
    await act(async () => {
      getCurrent().setGroupExpanded('focus', true);
    });
    expect(harness.rootWatches).toHaveLength(1);
    expect(harness.rootWatches[0]!.params.part).toEqual({
      kind: 'roots',
      group: 'focus',
      layout: 10,
    });
    expect(harness.rootWatches[0]!.params.limit).toBe(NAVIGATION_MAX_PAGE_LIMIT);

    await act(async () => {
      harness.rootWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(10, [
          makeSession({ id: 'leaf', hasChildren: false }),
          makeSession({ id: 'parent', hasChildren: true }),
        ]),
      });
    });

    // Expanding a leaf (hasChildren: false) mounts zero Children watches.
    await act(async () => {
      getCurrent().setParentExpanded('leaf', true);
    });
    expect(harness.childWatches).toHaveLength(0);

    // Expanding a parent (hasChildren: true) mounts exactly one Children watch at layout 10.
    await act(async () => {
      getCurrent().setParentExpanded('parent', true);
    });
    expect(harness.childWatches).toHaveLength(1);
    expect(harness.childWatches[0]!.params.part).toEqual({
      kind: 'children',
      parent: 'parent',
      layout: 10,
    });

    await act(async () => {
      harness.childWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(10, [makeSession({ id: 'child-1', openedByRowSessionId: 'parent' })]),
      });
    });
    expect(getCurrent().childrenByParent.parent?.items.map((r) => r.id)).toEqual(['child-1']);

    // Collapsing parent immediately closes its watch and drops its slice.
    await act(async () => {
      getCurrent().setParentExpanded('parent', false);
    });
    expect(harness.childWatches[0]!.closed).toBe(true);
    expect(getCurrent().childrenByParent.parent).toBeUndefined();

    // Collapsing group immediately closes its watch and drops its slice.
    await act(async () => {
      getCurrent().setGroupExpanded('focus', false);
    });
    expect(harness.rootWatches[0]!.closed).toBe(true);
    expect(getCurrent().rootsByGroup.focus).toBeUndefined();
  });

  it('closes stale watches and never splices old-layout rows when layoutRevision or list changes', async () => {
    const harness = createFakeNavigationTransport();
    const { getCurrent, rerender } = await mountNavigationView({
      transport: harness.transport,
      list: DEFAULT_LIST,
      initialExpandedGroups: ['focus'],
    });

    await act(async () => {
      harness.groupWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(1, [makeGroup({ key: 'focus' })]),
      });
    });

    expect(harness.rootWatches).toHaveLength(1);
    const oldRootWatch = harness.rootWatches[0]!;
    await act(async () => {
      oldRootWatch.emit({
        kind: 'snapshot',
        page: makePage(1, [makeSession({ id: 'old-row' })]),
      });
    });
    expect(getCurrent().rootsByGroup.focus?.items.map((r) => r.id)).toEqual(['old-row']);

    // Layout advances to 2 -> old root watch closes, slice clears, new watch binds to layout 2.
    await act(async () => {
      harness.groupWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(2, [makeGroup({ key: 'focus' })]),
      });
    });

    expect(oldRootWatch.closed).toBe(true);
    expect(getCurrent().layoutRevision).toBe(2);
    expect(getCurrent().rootsByGroup.focus).toBeUndefined();
    expect(harness.rootWatches).toHaveLength(2);
    const newRootWatch = harness.rootWatches[1]!;
    expect(newRootWatch.params.part).toEqual({ kind: 'roots', group: 'focus', layout: 2 });

    // Late push on old watch AND mismatched layoutRevision on new watch are both rejected.
    await act(async () => {
      oldRootWatch.emit({
        kind: 'upsert',
        layoutRevision: 1,
        items: [makeSession({ id: 'stale-late-row' })],
      });
      newRootWatch.emit({
        kind: 'snapshot',
        page: makePage(1, [makeSession({ id: 'mismatched-layout-row' })]),
      });
    });
    expect(getCurrent().rootsByGroup.focus).toBeUndefined();

    // Matching layout 2 snapshot is accepted.
    await act(async () => {
      newRootWatch.emit({
        kind: 'snapshot',
        page: makePage(2, [makeSession({ id: 'new-row' })]),
      });
    });
    expect(getCurrent().rootsByGroup.focus?.items.map((r) => r.id)).toEqual(['new-row']);

    // Changing list filter closes stale watches and starts a fresh groups watch.
    const teamList: NavigationList = {
      kind: 'active',
      scope: 'team',
      groupBy: 'project',
      zone: 'America/Los_Angeles',
    };
    await rerender({
      transport: harness.transport,
      list: teamList,
      initialExpandedGroups: ['focus'],
    });

    expect(harness.groupWatches[0]!.closed).toBe(true);
    expect(newRootWatch.closed).toBe(true);
    expect(harness.groupWatches).toHaveLength(2);
    expect(getCurrent().groups).toBeNull();
    expect(getCurrent().rootsByGroup).toEqual({});
    expect(getCurrent().layoutRevision).toBeNull();

    // Late push on previous list's watch is ignored.
    await act(async () => {
      harness.groupWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(3, [makeGroup({ key: 'stale-group' })]),
      });
    });
    expect(getCurrent().groups).toBeNull();
  });

  it('clears all slices and ignores late pushes and reads on scope/invalidated', async () => {
    const harness = createFakeNavigationTransport();
    const { getCurrent } = await mountNavigationView({
      transport: harness.transport,
      list: DEFAULT_LIST,
      initialExpandedGroups: ['focus'],
      initialExpandedParents: ['parent'],
    });

    await act(async () => {
      harness.groupWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(5, [makeGroup({ key: 'focus' })]),
      });
    });
    await act(async () => {
      harness.rootWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(5, [makeSession({ id: 'parent', hasChildren: true })], 'parent', true),
      });
    });
    await act(async () => {
      harness.childWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(5, [makeSession({ id: 'child-1' })]),
      });
    });

    let resolveLatePage!: (page: NavPage<NavSessionRow>) => void;
    harness.readMoreRoots.mockReturnValueOnce(
      new Promise<NavPage<NavSessionRow>>((resolve) => {
        resolveLatePage = resolve;
      })
    );
    let pendingLoad!: Promise<void>;
    await act(async () => {
      pendingLoad = getCurrent().loadMoreRoots('focus');
    });

    // Invalidate from a child watch -> immediately clears everything and closes all watches.
    await act(async () => {
      harness.childWatches[0]!.emit({ kind: 'invalidated', scopeId: 42, reason: 'revoked' });
    });

    expect(getCurrent().isInvalidated).toBe(true);
    expect(getCurrent().groups).toBeNull();
    expect(getCurrent().rootsByGroup).toEqual({});
    expect(getCurrent().childrenByParent).toEqual({});
    expect(getCurrent().layoutRevision).toBeNull();
    expect(harness.groupWatches[0]!.closed).toBe(true);
    expect(harness.rootWatches[0]!.closed).toBe(true);
    expect(harness.childWatches[0]!.closed).toBe(true);

    // Late pushes AND late readMore resolution cannot restore data.
    await act(async () => {
      harness.groupWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(6, [makeGroup({ key: 'resurrected' })]),
      });
      harness.rootWatches[0]!.emit({
        kind: 'upsert',
        layoutRevision: 5,
        items: [makeSession({ id: 'ghost' })],
      });
      resolveLatePage(makePage(5, [makeSession({ id: 'late-page-row' })]));
      await pendingLoad;
    });

    expect(getCurrent().groups).toBeNull();
    expect(getCurrent().rootsByGroup).toEqual({});
    expect(getCurrent().childrenByParent).toEqual({});
  });

  it('advances loadMoreRoots and loadMoreChildren exclusively via after cursor and deduplicates by id', async () => {
    const harness = createFakeNavigationTransport();
    const { getCurrent } = await mountNavigationView({
      transport: harness.transport,
      list: DEFAULT_LIST,
      initialExpandedGroups: ['focus'],
      initialExpandedParents: ['p1'],
      pageSize: 2,
    });

    await act(async () => {
      harness.groupWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(7, [makeGroup({ key: 'focus' })]),
      });
    });
    await act(async () => {
      harness.rootWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(
          7,
          [makeSession({ id: 'p1', hasChildren: true }), makeSession({ id: 'r2' })],
          'cursor-r2',
          true
        ),
      });
    });
    await act(async () => {
      harness.childWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(7, [makeSession({ id: 'c1' })], 'cursor-c1', true),
      });
    });

    harness.readMoreRoots.mockResolvedValueOnce(
      makePage(
        7,
        [makeSession({ id: 'r2', title: 'Updated r2' }), makeSession({ id: 'r3' })],
        'cursor-r3',
        false
      )
    );
    harness.readMoreChildren.mockResolvedValueOnce(
      makePage(7, [makeSession({ id: 'c1' }), makeSession({ id: 'c2' })], null, false)
    );

    await act(async () => {
      await getCurrent().loadMoreRoots('focus');
      await getCurrent().loadMoreChildren('p1');
    });

    expect(harness.readMoreRoots).toHaveBeenCalledWith({
      list: DEFAULT_LIST,
      part: { kind: 'roots', group: 'focus', layout: 7 },
      after: 'cursor-r2',
      limit: 2,
    });
    expect(harness.readMoreChildren).toHaveBeenCalledWith({
      list: DEFAULT_LIST,
      part: { kind: 'children', parent: 'p1', layout: 7 },
      after: 'cursor-c1',
      limit: 2,
    });
    expect(getCurrent().rootsByGroup.focus?.items.map((r) => r.id)).toEqual(['p1', 'r2', 'r3']);
    expect(getCurrent().rootsByGroup.focus?.items[1]?.title).toBe('Updated r2');
    expect(getCurrent().rootsByGroup.focus?.hasAfter).toBe(false);
    expect(getCurrent().childrenByParent.p1?.items.map((r) => r.id)).toEqual(['c1', 'c2']);
    expect(getCurrent().childrenByParent.p1?.hasAfter).toBe(false);
  });

  it('forwards neighbor beforeId directly for moveSession and moveSection', async () => {
    const harness = createFakeNavigationTransport();
    const { getCurrent } = await mountNavigationView({
      transport: harness.transport,
      list: DEFAULT_LIST,
    });

    const target: NavigationMoveTarget = { area: 'pinned', sectionId: 'sec-1' };
    await act(async () => {
      await getCurrent().moveSession('sess-b', target, 'sess-a');
      await getCurrent().moveSection('sec-2', 'sec-1');
    });

    expect(harness.moveSession).toHaveBeenCalledWith('sess-b', target, 'sess-a');
    expect(harness.moveSection).toHaveBeenCalledWith('sec-2', 'sec-1');
  });

  it('maps NavSessionRow directly onto SidebarUpdatedItem preserving all canonical fields', () => {
    const row = makeSession({
      id: 'placeholder:p1',
      groupKey: 'settled',
      kind: 'github',
      title: 'Parent PR',
      sectionLabel: 'Settled',
      subtitle: 'loro-dev/lody',
      repoFullName: 'loro-dev/lody',
      repoProvider: 'github',
      branchName: 'feat/nav',
      machineName: 'MacBook',
      placeholderForId: 'p1',
      woken: true,
      idle: true,
      followsParent: true,
      tabSummary: { count: 3, waitingPermissionCount: 1, workingCount: 1, unreadCount: 1 },
      foldedActivity: { failed: 0, waiting: 1, working: 2, sending: 0, failedTurn: 0, unread: 1 },
      pr: {
        status: 'open',
        ciState: 's',
        readiness: 'y',
        number: 42,
        url: 'https://github.com/loro-dev/lody/pull/42',
      },
      diffStats: { addedLines: 120, deletedLines: 34 },
      owner: { id: 'u1', name: 'Alice', image: 'https://example.com/a.png' },
      canManage: true,
      canPrefer: false,
      readOnly: true,
    });

    const mapped = navSessionRowToSidebarUpdatedItem(row);
    const asSidebarItem: SidebarUpdatedItem = mapped;

    expect(asSidebarItem.id).toBe('placeholder:p1');
    expect(asSidebarItem.sectionLabel).toBe('Settled');
    expect(asSidebarItem.followsParent).toBe(true);
    expect(asSidebarItem.placeholderFor?.id).toBe('p1');
    expect(asSidebarItem.prStatus).toBe('open');
    expect(asSidebarItem.prCiState).toBe('s');
    expect(asSidebarItem.prReadiness).toBe('y');
    expect(asSidebarItem.prNumber).toBe(42);
    expect(asSidebarItem.prUrl).toBe('https://github.com/loro-dev/lody/pull/42');
    expect(asSidebarItem.addedLines).toBe(120);
    expect(asSidebarItem.deletedLines).toBe(34);
    expect(asSidebarItem.owner).toEqual({
      id: 'u1',
      name: 'Alice',
      image: 'https://example.com/a.png',
    });
    expect(mapped.placeholderForId).toBe('p1');
    expect(mapped.woken).toBe(true);
    expect(mapped.idle).toBe(true);
    expect(mapped.tabSummary).toEqual({
      count: 3,
      waitingPermissionCount: 1,
      workingCount: 1,
      unreadCount: 1,
    });
    expect(mapped.foldedActivity).toEqual({
      failed: 0,
      waiting: 1,
      working: 2,
      sending: 0,
      failedTurn: 0,
      unread: 1,
    });
    expect(mapped.canManage).toBe(true);
    expect(mapped.canPrefer).toBe(false);
    expect(mapped.readOnly).toBe(true);
  });

  it('re-syncs cleanly from groups watch when roots fails with -32004 (stale) and caps retries to avoid infinite loops', async () => {
    const harness = createFakeNavigationTransport();
    const staleErr = Object.assign(new Error('layout changed'), { code: -32004 });
    let failCount = 0;

    const baseWatchRoots = harness.transport.watchRoots;
    harness.transport.watchRoots = async (params, onEvent) => {
      if (params.part.layout === 1 && failCount < 1) {
        failCount += 1;
        throw staleErr;
      }
      return baseWatchRoots(params, onEvent);
    };

    const { getCurrent } = await mountNavigationView({
      transport: harness.transport,
      list: DEFAULT_LIST,
      initialExpandedGroups: ['focus'],
    });

    await act(async () => {
      harness.groupWatches[0]!.emit({
        kind: 'snapshot',
        page: makePage(1, [makeGroup({ key: 'focus' })]),
      });
    });

    // Stale -32004 triggers a single fresh groups watch (closing the stale one).
    expect(harness.groupWatches[0]!.closed).toBe(true);
    expect(harness.groupWatches).toHaveLength(2);
    expect(getCurrent().error).toBeNull();

    // Server replies with updated layout 2 -> roots watch succeeds at layout 2.
    await act(async () => {
      harness.groupWatches[1]!.emit({
        kind: 'snapshot',
        page: makePage(2, [makeGroup({ key: 'focus' })]),
      });
    });
    expect(getCurrent().layoutRevision).toBe(2);
    expect(harness.rootWatches).toHaveLength(1);
    expect(harness.rootWatches[0]!.params.part).toEqual({
      kind: 'roots',
      group: 'focus',
      layout: 2,
    });

    // If the server keeps returning stale on the same layout, retries stop at the bounded ceiling.
    harness.transport.watchRoots = async () => {
      throw staleErr;
    };
    const beforeLoopGroups = harness.groupWatches.length;
    await act(async () => {
      getCurrent().setGroupExpanded('focus', false);
    });
    await act(async () => {
      getCurrent().setGroupExpanded('focus', true);
    });
    for (let i = 0; i < 6; i += 1) {
      const latestGroupWatch = harness.groupWatches[harness.groupWatches.length - 1]!;
      if (latestGroupWatch.closed || getCurrent().error !== null) break;
      await act(async () => {
        latestGroupWatch.emit({
          kind: 'snapshot',
          page: makePage(2, [makeGroup({ key: 'focus' })]),
        });
      });
    }
    expect(harness.groupWatches.length - beforeLoopGroups).toBe(3);
    expect(getCurrent().error).toBe(staleErr);
  });

  it('mounts zero watches and stays idle when transport is null or enabled is false', async () => {
    const harness = createFakeNavigationTransport();
    const { getCurrent } = await mountNavigationView({
      transport: null as unknown as CanonicalNavigationTransport,
      list: DEFAULT_LIST,
    });
    expect(getCurrent().isLoading).toBe(false);
    expect(getCurrent().groups).toBeNull();
    expect(harness.groupWatches).toHaveLength(0);

    await act(async () => {
      mountedRoot?.unmount();
    });
    mountedRoot = null;
    mountedContainer?.remove();
    mountedContainer = null;

    mountedContainer = document.createElement('div');
    document.body.appendChild(mountedContainer);
    mountedRoot = createRoot(mountedContainer);
    let latest: NavigationSidebarSource | null = null;
    function DisabledHarness() {
      latest = useNavigationView({
        transport: harness.transport,
        list: DEFAULT_LIST,
        enabled: false,
      });
      return null;
    }
    await act(async () => {
      mountedRoot?.render(createElement(DisabledHarness));
    });
    expect(latest!.isLoading).toBe(false);
    expect(harness.groupWatches).toHaveLength(0);
  });

  it('reconnects navigation watches with bounded backoff after a recoverable closed event and stops on unauthorized', async () => {
    vi.useFakeTimers();
    try {
      const harness = createFakeNavigationTransport();
      const { getCurrent } = await mountNavigationView({
        transport: harness.transport,
        list: DEFAULT_LIST,
        initialExpandedGroups: ['focus'],
      });

      await act(async () => {
        harness.groupWatches[0]!.emit({
          kind: 'snapshot',
          page: makePage(1, [makeGroup({ key: 'focus' })]),
        });
      });
      expect(harness.groupWatches).toHaveLength(1);
      expect(harness.rootWatches).toHaveLength(1);

      // Recoverable close (e.g. bridge restart / port reissue) must schedule reconnect.
      await act(async () => {
        harness.groupWatches[0]!.emit({ kind: 'closed', reason: 'bridge_disconnected' });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(harness.groupWatches).toHaveLength(2);

      // New watch delivers fresh snapshot and restores live groups/roots.
      await act(async () => {
        harness.groupWatches[1]!.emit({
          kind: 'snapshot',
          page: makePage(2, [makeGroup({ key: 'focus' })]),
        });
      });
      expect(getCurrent().layoutRevision).toBe(2);
      expect(getCurrent().isInvalidated).toBe(false);

      // Unauthorized close must invalidate without reconnecting.
      await act(async () => {
        harness.groupWatches[1]!.emit({ kind: 'closed', reason: 'unauthorized' });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(harness.groupWatches).toHaveLength(2);
      expect(getCurrent().isInvalidated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves existing groups/roots and retries watchGroups with bounded backoff when reopen fails', async () => {
    vi.useFakeTimers();
    try {
      const harness = createFakeNavigationTransport();
      const origWatchGroups = harness.transport.watchGroups;
      let failRemaining = 0;
      let attempts = 0;
      harness.transport.watchGroups = async (params, onEvent) => {
        attempts += 1;
        if (failRemaining > 0) {
          failRemaining -= 1;
          throw new Error('busy');
        }
        return origWatchGroups(params, onEvent);
      };

      const { getCurrent } = await mountNavigationView({
        transport: harness.transport,
        list: DEFAULT_LIST,
        initialExpandedGroups: ['focus'],
      });
      await act(async () => {
        harness.groupWatches[0]!.emit({
          kind: 'snapshot',
          page: makePage(1, [makeGroup({ key: 'focus', label: 'Focus v1' })]),
        });
      });
      await act(async () => {
        harness.rootWatches[0]!.emit({
          kind: 'snapshot',
          page: makePage(1, [makeSession({ id: 's-1', title: 'Kept session' })]),
        });
      });
      expect(getCurrent().groups?.items[0]?.label).toBe('Focus v1');
      expect(getCurrent().rootsByGroup.focus?.items[0]?.id).toBe('s-1');

      // Transient close followed by 6 consecutive open failures (> backoff table length 4).
      failRemaining = 6;
      const beforeClose = attempts;
      await act(async () => {
        harness.groupWatches[0]!.emit({ kind: 'closed', reason: 'bridge_disconnected' });
      });
      // Old content must stay visible while waiting to reopen.
      expect(getCurrent().groups?.items[0]?.label).toBe('Focus v1');
      expect(getCurrent().rootsByGroup.focus?.items[0]?.id).toBe('s-1');

      for (const delay of [250, 750, 2_000, 5_000, 5_000, 5_000]) {
        const before = attempts;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(delay - 1);
        });
        expect(attempts).toBe(before);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(attempts).toBe(before + 1);
        expect(getCurrent().groups?.items[0]?.label).toBe('Focus v1');
        expect(getCurrent().rootsByGroup.focus?.items[0]?.id).toBe('s-1');
      }
      expect(attempts).toBe(beforeClose + 6);

      // 7th attempt succeeds (unlimited retries) and delivers updated rows on same layout.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(attempts).toBe(beforeClose + 7);
      const latestGroupWatch = harness.groupWatches[harness.groupWatches.length - 1]!;
      await act(async () => {
        latestGroupWatch.emit({
          kind: 'snapshot',
          page: makePage(1, [makeGroup({ key: 'focus', label: 'Focus v2' })]),
        });
      });
      expect(getCurrent().groups?.items[0]?.label).toBe('Focus v2');
      expect(getCurrent().error).toBeNull();
      expect(harness.rootWatches.length).toBeGreaterThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops retrying watchGroups on unauthorized, unsupported, or unmount', async () => {
    vi.useFakeTimers();
    try {
      // 1. Rejected with unauthorized code.
      const unauthHarness = createFakeNavigationTransport();
      const unauthSpy = vi.fn(async () => {
        throw Object.assign(new Error('denied'), { code: 'unauthorized' });
      });
      unauthHarness.transport.watchGroups = unauthSpy;
      const unauthView = await mountNavigationView({
        transport: unauthHarness.transport,
        list: DEFAULT_LIST,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(unauthSpy).toHaveBeenCalledTimes(1);
      expect(unauthView.getCurrent().isInvalidated).toBe(true);
      await act(async () => {
        mountedRoot?.unmount();
      });
      mountedRoot = null;
      mountedContainer?.remove();
      mountedContainer = null;

      // 2. Rejected with unsupported code.
      const unsupHarness = createFakeNavigationTransport();
      const unsupSpy = vi.fn(async () => {
        throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
      });
      unsupHarness.transport.watchGroups = unsupSpy;
      const unsupView = await mountNavigationView({
        transport: unsupHarness.transport,
        list: DEFAULT_LIST,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(unsupSpy).toHaveBeenCalledTimes(1);
      expect(unsupView.getCurrent().error).toBeTruthy();
      await act(async () => {
        mountedRoot?.unmount();
      });
      mountedRoot = null;
      mountedContainer?.remove();
      mountedContainer = null;

      // 3. Transient failure followed by caller unmount cancels pending retry timer.
      const cancelHarness = createFakeNavigationTransport();
      const cancelSpy = vi.fn(async () => {
        throw new Error('busy');
      });
      cancelHarness.transport.watchGroups = cancelSpy;
      await mountNavigationView({
        transport: cancelHarness.transport,
        list: DEFAULT_LIST,
      });
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        mountedRoot?.unmount();
      });
      mountedRoot = null;
      mountedContainer?.remove();
      mountedContainer = null;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
