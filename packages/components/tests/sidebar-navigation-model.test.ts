import { describe, expect, it } from 'vitest';

import { ONLY_CHATS_KEY, type SidebarNavItem } from '../src/atoms/focus-layer';
import {
  applyCanonicalSidebarSharing,
  buildCanonicalSidebarProjection,
  buildCanonicalStatusViewInput,
  buildSidebarNavigationItems,
  buildSidebarNavigationItemsFromNavigation,
} from '../src/components/sidebar-navigation-model';
import { focusDropBeforeId, pinnedDropBeforeId } from '../src/lib/status-view-state';
import type {
  NavigationSidebarSource,
  NavGroupRow,
  NavSessionRow,
} from '../src/hooks/use-navigation-view';
import {
  toStatusViewSession,
  type SidebarUpdatedItem,
} from '../src/components/sidebar-updated-session-list';
import type { SessionListRow } from '../src/components/session-list';
import { placeProjectGroups } from '../src/lib/project-group-placement';
import {
  buildStatusViewLayout,
  type LocalProjectId,
  type MachineId,
  type ProjectMemberId,
  type WorkspaceProject,
} from '@lody/shared';

function tiersOf(items: SidebarUpdatedItem[], nowMs: number) {
  return buildStatusViewLayout({
    sessions: items.map(toStatusViewSession),
    sections: [],
    sectionsLoaded: true,
    canManageSections: true,
    nowMs,
  });
}

function sessionRow(
  sessionId: string,
  latestMessageAt: string,
  repoFullName?: string
): SessionListRow {
  return {
    sessionId,
    title: sessionId,
    repoFullName,
    branchName: '',
    latestMessageAt,
    addedLines: 0,
    deletedLines: 0,
    isWorking: false,
    hasUnreadMessages: false,
    isOffline: false,
    isWaitingPermission: false,
  };
}

function updatedItem(id: string, latestMessageAt: string): SidebarUpdatedItem {
  return {
    id,
    kind: 'chat',
    title: id,
    sectionLabel: 'Chats',
    latestMessageAt,
  };
}

function sessionIds(items: SidebarNavItem[]): string[] {
  return items.flatMap((item) => (item.kind === 'session' ? [item.sessionId] : []));
}

const baseOptions = {
  organizeMode: 'workspace' as const,
  revealedRowsByGroup: {},
  pinnedItems: [] as SidebarUpdatedItem[],
  pinnedSectionCollapsed: false,
  workspace: {
    localSections: [],
    githubSectionCollapsed: false,
    repoSessions: [] as SessionListRow[],
    repos: [],
    chatSessions: [] as SessionListRow[],
    chatsCollapsed: false,
  },
  updated: {
    items: [] as SidebarUpdatedItem[],
    collapsedBuckets: {},
    revealedRowsByBucket: {},
  },
};

describe('sidebar navigation model', () => {
  it("walks a machine group's repositories before the Repositories section", () => {
    const items = buildSidebarNavigationItems({
      ...baseOptions,
      workspace: {
        ...baseOptions.workspace,
        localSections: [
          {
            collapsed: false,
            projects: [],
            repos: [{ repoFullName: 'fe/ai-canvas', collapsed: false }],
            repoSessions: [sessionRow('cloud-repo', '2026-07-16T09:00:00Z', 'fe/ai-canvas')],
          },
          {
            collapsed: true,
            projects: [],
            repos: [{ repoFullName: 'fe/folded', collapsed: false }],
            repoSessions: [sessionRow('folded-repo', '2026-07-16T09:00:00Z', 'fe/folded')],
          },
        ],
        repoSessions: [sessionRow('laptop-repo', '2026-07-16T10:00:00Z', 'loro-dev/lody')],
        repos: [{ repoFullName: 'loro-dev/lody', collapsed: false }],
      },
    });

    expect(sessionIds(items)).toEqual(['cloud-repo', 'laptop-repo']);
  });

  it('follows the rendered Workspace order with Chats last', () => {
    const items = buildSidebarNavigationItems({
      ...baseOptions,
      pinnedItems: [updatedItem('pinned', '2026-07-16T12:00:00Z')],
      workspace: {
        localSections: [
          {
            collapsed: false,
            projects: [
              {
                machineId: 'machine',
                localProjectId: 'project',
                collapsed: false,
                revealedRows: 0,
                sessions: [{ id: 'local-new' }, { id: 'local-old' }],
              },
            ],
          },
        ],
        githubSectionCollapsed: false,
        repoSessions: [
          sessionRow('repo-old', '2026-07-16T08:00:00Z', 'loro-dev/lody'),
          sessionRow('repo-new', '2026-07-16T11:00:00Z', 'loro-dev/lody'),
        ],
        repos: [{ repoFullName: 'loro-dev/lody', collapsed: false }],
        chatSessions: [
          sessionRow('chat-old', '2026-07-16T07:00:00Z'),
          sessionRow('chat-new', '2026-07-16T10:00:00Z'),
        ],
        chatsCollapsed: false,
      },
    });

    expect(sessionIds(items)).toEqual([
      'pinned',
      'local-new',
      'local-old',
      'repo-new',
      'repo-old',
      'chat-new',
      'chat-old',
    ]);
    expect(items.at(-3)).toEqual({
      kind: 'group-header',
      groupKey: ONLY_CHATS_KEY,
      collapsed: false,
    });
  });

  it('uses the Updated projection instead of stale Workspace grouping', () => {
    const items = buildSidebarNavigationItems({
      ...baseOptions,
      organizeMode: 'updated',
      pinnedItems: [updatedItem('pinned', '2026-07-16T09:00:00Z')],
      workspace: {
        ...baseOptions.workspace,
        chatSessions: [sessionRow('workspace-only', '2026-07-16T12:00:00Z')],
      },
      updated: {
        items: [
          updatedItem('updated-old', '2026-07-16T08:00:00Z'),
          updatedItem('updated-new', '2026-07-16T11:00:00Z'),
        ],
        collapsedBuckets: {},
        revealedRowsByBucket: {},
      },
    });

    expect(sessionIds(items)).toEqual(['pinned', 'updated-new', 'updated-old']);
  });

  it('walks Status Focus in manual order and skips default-collapsed Later/Settled until expanded', () => {
    const nowMs = Date.now();
    const recent = (minutesAgo: number) => nowMs - minutesAgo * 60_000;
    const settledItems = Array.from({ length: 22 }, (_, index) => ({
      ...updatedItem(`settled-${index}`, nowMs - (10 + index) * 86_400_000),
      settledAt: nowMs - (9 + index) * 86_400_000,
    }));
    const statusItems: SidebarUpdatedItem[] = [
      ...settledItems,
      { ...updatedItem('focus-second', recent(1)), orderKey: '82' },
      { ...updatedItem('focus-first', recent(30)), orderKey: '80' },
      { ...updatedItem('focus-unkeyed', recent(5)) },
      { ...updatedItem('later-soon', recent(10)), snoozedUntil: nowMs + 2 * 3_600_000 },
      { ...updatedItem('later-far', recent(2)), snoozedUntil: nowMs + 3 * 86_400_000 },
    ];

    const defaultItems = buildSidebarNavigationItems({
      ...baseOptions,
      organizeMode: 'status',
      updated: {
        items: statusItems,
        statusTiers: tiersOf(statusItems, nowMs),
        collapsedBuckets: {},
        revealedRowsByBucket: {},
      },
    });
    // Later and Settled are collapsed by default; Focus preserves manual orderKey then unkeyed recency.
    expect(sessionIds(defaultItems)).toEqual(['focus-first', 'focus-second', 'focus-unkeyed']);
    expect(defaultItems[0]).toEqual({
      kind: 'session',
      sessionId: 'focus-first',
      groupKey: '__status:focus__',
    });

    const expanded = buildSidebarNavigationItems({
      ...baseOptions,
      organizeMode: 'status',
      updated: {
        items: statusItems,
        statusTiers: tiersOf(statusItems, nowMs),
        collapsedBuckets: { later: false, settled: false },
        revealedRowsByBucket: {},
      },
    });
    const expandedIds = sessionIds(expanded);
    // Focus (3), Later ascending by wake-up (2), Settled capped at 20.
    expect(expandedIds.slice(0, 5)).toEqual([
      'focus-first',
      'focus-second',
      'focus-unkeyed',
      'later-soon',
      'later-far',
    ]);
    expect(expandedIds.slice(5)).toHaveLength(20);
    expect(expandedIds[5]).toBe('settled-0');
  });

  it('ends the Workspace and Updated walks with Later and Settled once expanded', () => {
    const nowMs = Date.parse('2026-07-16T12:00:00Z');
    const items: SidebarUpdatedItem[] = [
      updatedItem('open-chat', '2026-07-16T11:00:00Z'),
      {
        ...updatedItem('later-far', '2026-07-16T10:30:00Z'),
        snoozedUntil: nowMs + 3 * 86_400_000,
      },
      {
        ...updatedItem('later-soon', '2026-07-16T10:00:00Z'),
        snoozedUntil: nowMs + 2 * 3_600_000,
      },
      {
        ...updatedItem('settled-early', '2026-07-01T09:00:00Z'),
        settledAt: Date.parse('2026-07-02T09:00:00Z'),
      },
      {
        ...updatedItem('settled-late', '2026-06-01T09:00:00Z'),
        settledAt: Date.parse('2026-07-10T09:00:00Z'),
      },
    ];
    const statusTiers = tiersOf(items, nowMs);
    const workspace = {
      ...baseOptions.workspace,
      chatSessions: [sessionRow('open-chat', '2026-07-16T11:00:00Z')],
    };
    const walk = (
      organizeMode: 'workspace' | 'updated',
      collapsedBuckets: Partial<Record<'later' | 'settled', boolean>> = {}
    ) =>
      sessionIds(
        buildSidebarNavigationItems({
          ...baseOptions,
          organizeMode,
          workspace,
          updated: {
            items,
            statusTiers,
            collapsedBuckets,
            revealedRowsByBucket: {},
          },
        })
      );
    expect(walk('workspace')).toEqual(['open-chat']);
    expect(walk('updated')).toEqual(['open-chat']);
    expect(walk('workspace', { later: false, settled: false })).toEqual([
      'open-chat',
      'later-soon',
      'later-far',
      'settled-late',
      'settled-early',
    ]);
    expect(walk('updated', { later: false, settled: false })).toEqual([
      'open-chat',
      'later-soon',
      'later-far',
      'settled-late',
      'settled-early',
    ]);
  });

  it('matches collapsed sections and each list preview limit', () => {
    const repoSessions = Array.from({ length: 6 }, (_, index) =>
      sessionRow(`repo-${index}`, `2026-07-16T${String(index).padStart(2, '0')}:00:00Z`, 'repo')
    );
    const updatedItems = Array.from({ length: 21 }, (_, index) =>
      updatedItem(`updated-${index}`, `2026-07-16T${String(index).padStart(2, '0')}:00:00Z`)
    );

    const workspaceItems = buildSidebarNavigationItems({
      ...baseOptions,
      workspace: {
        localSections: [
          {
            collapsed: true,
            projects: [
              {
                machineId: 'machine',
                localProjectId: 'hidden-project',
                collapsed: false,
                revealedRows: 0,
                sessions: [{ id: 'hidden-local' }],
              },
            ],
          },
        ],
        githubSectionCollapsed: false,
        repoSessions,
        repos: [{ repoFullName: 'repo', collapsed: false }],
        chatSessions: [sessionRow('hidden-chat', '2026-07-16T12:00:00Z')],
        chatsCollapsed: true,
      },
    });
    expect(sessionIds(workspaceItems)).toEqual(['repo-5', 'repo-4', 'repo-3', 'repo-2', 'repo-1']);

    const updatedPreview = buildSidebarNavigationItems({
      ...baseOptions,
      organizeMode: 'updated',
      updated: { items: updatedItems, collapsedBuckets: {}, revealedRowsByBucket: {} },
    });
    expect(sessionIds(updatedPreview)).toHaveLength(20);

    const updatedCollapsed = buildSidebarNavigationItems({
      ...baseOptions,
      organizeMode: 'updated',
      pinnedItems: [updatedItem('pinned', '2026-07-16T12:00:00Z')],
      updated: {
        items: updatedItems,
        collapsedBuckets: { all: true },
        revealedRowsByBucket: { all: 20 },
      },
    });
    expect(sessionIds(updatedCollapsed)).toEqual(['pinned']);
  });
});

describe('sidebar navigation model pin sections', () => {
  it('walks pin sections in their order and manual row order, skipping folded sections', () => {
    const items = buildSidebarNavigationItems({
      ...baseOptions,
      pinnedSections: [
        { id: null, items: [updatedItem('loose', '2026-07-16T12:00:00Z')], collapsed: false },
        {
          id: 'maintenance',
          // Manual order: the older conversation stays first.
          items: [
            updatedItem('weekly-mirror', '2026-07-01T12:00:00Z'),
            updatedItem('deps-bump', '2026-07-16T13:00:00Z'),
          ],
          collapsed: false,
        },
        { id: 'folded', items: [updatedItem('hidden', '2026-07-16T14:00:00Z')], collapsed: true },
      ],
    });
    expect(sessionIds(items)).toEqual(['loose', 'weekly-mirror', 'deps-bump']);
    expect(
      items.find((item) => item.kind === 'session' && item.sessionId === 'deps-bump')
    ).toMatchObject({ groupKey: '__pinned__' });
  });

  it('caps pin sections at five roots and emits show-more / show-less nav items', () => {
    const seven = Array.from({ length: 7 }, (_, i) =>
      updatedItem(`p-${i}`, `2026-07-16T1${i}:00:00Z`)
    );
    const collapsed = buildSidebarNavigationItems({
      ...baseOptions,
      pinnedSections: [{ id: null, items: seven, collapsed: false }],
    });
    expect(sessionIds(collapsed)).toEqual(['p-0', 'p-1', 'p-2', 'p-3', 'p-4']);
    expect(collapsed.at(-1)).toEqual({ kind: 'show-more', groupKey: 'pin-section:default' });

    const expanded = buildSidebarNavigationItems({
      ...baseOptions,
      pinnedSections: [{ id: null, items: seven, collapsed: false, revealedRows: 5 }],
    });
    expect(sessionIds(expanded)).toHaveLength(7);
    expect(expanded.at(-1)).toEqual({ kind: 'show-less', groupKey: 'pin-section:default' });
  });
});

describe('sidebar navigation model opened-by tree', () => {
  it('visits opened sessions right after their opener in Updated mode', () => {
    const items = buildSidebarNavigationItems({
      ...baseOptions,
      organizeMode: 'updated',
      updated: {
        items: [
          updatedItem('opener', '2026-04-22T10:00:00.000Z'),
          { ...updatedItem('other', '2026-04-22T09:00:00.000Z') },
          { ...updatedItem('opened', '2026-04-22T08:00:00.000Z'), openedBySessionId: 'opener' },
        ],
        collapsedBuckets: {},
        revealedRowsByBucket: {},
      },
    });

    expect(sessionIds(items)).toEqual(['opener', 'opened', 'other']);
  });

  it('skips opened sessions hidden behind a collapsed opener', () => {
    const items = buildSidebarNavigationItems({
      ...baseOptions,
      organizeMode: 'updated',
      collapsedOpenedBySessions: { opener: true },
      updated: {
        items: [
          updatedItem('opener', '2026-04-22T10:00:00.000Z'),
          { ...updatedItem('opened', '2026-04-22T08:00:00.000Z'), openedBySessionId: 'opener' },
          updatedItem('other', '2026-04-22T07:00:00.000Z'),
        ],
        collapsedBuckets: {},
        revealedRowsByBucket: {},
      },
    });

    expect(sessionIds(items)).toEqual(['opener', 'other']);
  });

  it('does not nest across the Pinned/Updated section boundary', () => {
    // Opener is pinned (its own section); the Session it opened is not. Neither
    // list contains both, so both rows stay top-level in their own section.
    const items = buildSidebarNavigationItems({
      ...baseOptions,
      organizeMode: 'updated',
      pinnedItems: [{ ...updatedItem('opener', '2026-04-22T10:00:00.000Z'), isPinned: true }],
      updated: {
        items: [
          { ...updatedItem('opened', '2026-04-22T08:00:00.000Z'), openedBySessionId: 'opener' },
          updatedItem('other', '2026-04-22T07:00:00.000Z'),
        ],
        collapsedBuckets: {},
        revealedRowsByBucket: {},
      },
    });

    expect(items.filter((item) => item.kind === 'session').map((item) => item.groupKey)).toEqual([
      '__pinned__',
      '__updated__',
      '__updated__',
    ]);
    expect(sessionIds(items)).toEqual(['opener', 'opened', 'other']);
  });

  it('nests inside the Pinned section when both rows are pinned', () => {
    const items = buildSidebarNavigationItems({
      ...baseOptions,
      pinnedItems: [
        { ...updatedItem('opener', '2026-04-22T10:00:00.000Z'), isPinned: true },
        { ...updatedItem('unrelated', '2026-04-22T09:00:00.000Z'), isPinned: true },
        {
          ...updatedItem('opened', '2026-04-22T08:00:00.000Z'),
          isPinned: true,
          openedBySessionId: 'opener',
        },
      ],
    });

    expect(sessionIds(items)).toEqual(['opener', 'opened', 'unrelated']);
  });

  it('lists a machine-bound project after the folders of its machine and the rest with GitHub', () => {
    const groupRow = (id: string, at: string, group: { id: string; name: string }) => ({
      ...sessionRow(id, at, 'acme/web'),
      projectGroup: group,
    });
    const shop = { id: 'shop', name: 'Shop' };
    const items = buildSidebarNavigationItems({
      ...baseOptions,
      workspace: {
        ...baseOptions.workspace,
        localSections: [
          {
            collapsed: false,
            projects: [
              {
                machineId: 'machine-1',
                localProjectId: 'notes',
                collapsed: true,
                revealedRows: 0,
                sessions: [],
              },
            ],
            // Shop holds a folder without a remote, so it needs this machine.
            projectGroups: [{ projectId: 'shop', name: 'Shop', collapsed: false }],
            projectGroupSessions: [
              groupRow('group-old', '2026-04-22T08:00:00.000Z', shop),
              groupRow('group-new', '2026-04-22T09:00:00.000Z', shop),
            ],
          },
        ],
        // Repository-only projects run anywhere and sit with GitHub; a
        // deleted project's conversations keep their snapshot name there.
        projectGroups: [{ projectId: 'empty', name: 'Empty', collapsed: false }],
        repoSessions: [
          groupRow('orphan', '2026-04-22T07:00:00.000Z', { id: 'gone', name: 'Gone' }),
        ],
        chatSessions: [sessionRow('chat', '2026-04-22T10:00:00.000Z')],
      },
    });

    expect(
      items.flatMap((item) =>
        item.kind === 'group-header'
          ? [item.groupKey]
          : item.kind === 'local-project'
            ? [`local:${item.localProjectId}`]
            : []
      )
    ).toEqual([
      'local:notes',
      'projectGroup:shop',
      'projectGroup:empty',
      'projectGroup:gone',
      ONLY_CHATS_KEY,
    ]);
    expect(sessionIds(items)).toEqual(['group-new', 'group-old', 'orphan', 'chat']);
  });

  it('skips a machine-bound project while its machine is folded', () => {
    const items = buildSidebarNavigationItems({
      ...baseOptions,
      workspace: {
        ...baseOptions.workspace,
        localSections: [
          {
            collapsed: true,
            projects: [],
            projectGroups: [{ projectId: 'shop', name: 'Shop', collapsed: false }],
            projectGroupSessions: [
              {
                ...sessionRow('group-row', '2026-04-22T08:00:00.000Z'),
                projectGroup: { id: 'shop', name: 'Shop' },
              },
            ],
          },
        ],
      },
    });
    expect(items).toEqual([]);
  });

  it('lists GitHub-side projects only while they have conversations, like repositories', () => {
    const row = (id: string, group: { id: string; name: string }) => ({
      ...sessionRow(id, '2026-04-22T08:00:00.000Z', 'acme/web'),
      projectGroup: group,
    });
    const folder = (machineId: string): WorkspaceProject['members'] => [
      {
        id: 'm1' as ProjectMemberId,
        source: {
          kind: 'local',
          machineId: machineId as MachineId,
          localProjectId: 'notes' as LocalProjectId,
        },
        placement: { kind: 'root', dir: 'notes' },
      },
    ];
    const placed = placeProjectGroups({
      projects: [
        { id: 'local', members: folder('machine-1') },
        { id: 'idle', members: [] },
        { id: 'busy', members: [] },
      ],
      states: [
        { projectId: 'local', name: 'Local', collapsed: false },
        { projectId: 'idle', name: 'Idle', collapsed: false },
        { projectId: 'busy', name: 'Busy', collapsed: false },
        // Deleted, its restored conversation still names it; folded by the user.
        { projectId: 'gone', name: 'Gone', collapsed: true, removed: true },
      ],
      sessions: [
        row('busy-row', { id: 'busy', name: 'Busy' }),
        row('gone-row', { id: 'gone', name: 'Gone' }),
      ],
      listedMachineIds: new Set(['machine-1' as MachineId]),
    });
    const local = placed.byMachine.get('machine-1' as MachineId);
    const items = buildSidebarNavigationItems({
      ...baseOptions,
      workspace: {
        ...baseOptions.workspace,
        localSections: [
          {
            collapsed: false,
            projects: [],
            projectGroups: local?.states,
            projectGroupSessions: local?.sessions,
          },
        ],
        projectGroups: placed.anywhere.states,
        repoSessions: placed.anywhere.sessions,
      },
    });

    // A machine's project stays like its folders; an idle GitHub-side one does not.
    expect(items.flatMap((item) => (item.kind === 'group-header' ? [item.groupKey] : []))).toEqual([
      'projectGroup:local',
      'projectGroup:busy',
      'projectGroup:gone',
    ]);
    // The deleted project's group honours its fold.
    expect(sessionIds(items)).toEqual(['busy-row']);
  });
});

function makeNavSource(
  overrides: Partial<NavigationSidebarSource> & {
    groups: NavGroupRow[];
    layoutRevision?: number;
  }
): NavigationSidebarSource {
  const layoutRevision = overrides.layoutRevision ?? 1;
  return {
    groups: {
      layoutRevision,
      items: overrides.groups,
      after: null,
      hasAfter: false,
      isLoadingMore: false,
    },
    rootsByGroup: overrides.rootsByGroup ?? {},
    childrenByParent: overrides.childrenByParent ?? {},
    layoutRevision,
    expandedGroups: overrides.expandedGroups ?? new Set(),
    expandedParents: overrides.expandedParents ?? new Set(),
    isInvalidated: overrides.isInvalidated ?? false,
    isLoading: overrides.isLoading ?? false,
    error: overrides.error ?? null,
    setGroupExpanded: () => undefined,
    toggleGroup: () => undefined,
    setParentExpanded: () => undefined,
    toggleParent: () => undefined,
    loadMoreGroups: async () => undefined,
    loadMoreRoots: async () => undefined,
    loadMoreChildren: async () => undefined,
    locate: async () => null,
    moveSession: async () => undefined,
    moveSection: async () => undefined,
  };
}

function makeNavSession(
  overrides: Partial<NavSessionRow> & { id: string; groupKey?: string }
): NavSessionRow {
  return {
    kind: 'chat',
    title: overrides.id,
    groupKey: overrides.groupKey ?? 'focus',
    latestMessageAt: 1_700_000_000_000,
    hasChildren: false,
    ...overrides,
  };
}

describe('buildSidebarNavigationItemsFromNavigation', () => {
  it('excludes placeholders, respects collapsed groups/parents, only walks loaded children, and emits show-more', () => {
    const navigation = makeNavSource({
      layoutRevision: 3,
      groups: [
        {
          key: 'local-proj',
          kind: 'localProject',
          label: 'Local App',
          count: 2,
          countKind: 'exact',
          machineId: 'm1',
          localProjectId: 'p1',
        },
        { key: 'settled', kind: 'settled', label: 'Settled', count: 2, countKind: 'atLeast' },
        { key: 'collapsed-group', kind: 'repo', label: 'Repo', count: 1, countKind: 'exact' },
      ],
      expandedGroups: new Set(['local-proj', 'settled']),
      expandedParents: new Set(['expanded-parent', 'unloaded-parent']),
      rootsByGroup: {
        'local-proj': {
          layoutRevision: 3,
          items: [
            makeNavSession({ id: 'expanded-parent', groupKey: 'local-proj', hasChildren: true }),
            makeNavSession({ id: 'collapsed-parent', groupKey: 'local-proj', hasChildren: true }),
            makeNavSession({ id: 'unloaded-parent', groupKey: 'local-proj', hasChildren: true }),
          ],
          after: 'unloaded-parent',
          hasAfter: true,
          isLoadingMore: false,
        },
        settled: {
          layoutRevision: 3,
          items: [
            makeNavSession({
              id: 'placeholder:live-parent',
              groupKey: 'settled',
              placeholderForId: 'live-parent',
            }),
            makeNavSession({
              id: 'settled-row',
              groupKey: 'settled',
              placeholderParentRowId: 'placeholder:live-parent',
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
        'collapsed-group': {
          layoutRevision: 3,
          items: [makeNavSession({ id: 'hidden-by-group', groupKey: 'collapsed-group' })],
          after: null,
          hasAfter: true,
          isLoadingMore: false,
        },
      },
      childrenByParent: {
        'expanded-parent': {
          layoutRevision: 3,
          items: [
            makeNavSession({ id: 'child-1', groupKey: 'local-proj' }),
            makeNavSession({
              id: 'placeholder:child',
              groupKey: 'local-proj',
              placeholderForId: 'real-child',
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
        'collapsed-parent': {
          layoutRevision: 3,
          items: [makeNavSession({ id: 'hidden-child', groupKey: 'local-proj' })],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
      },
    });

    const items = buildSidebarNavigationItemsFromNavigation({
      navigation,
      organizeMode: 'workspace',
      collapsedBuckets: { 'collapsed-group': true },
      collapsedParents: { 'collapsed-parent': true },
    });

    expect(items).toEqual([
      { kind: 'local-project', machineId: 'm1', localProjectId: 'p1', collapsed: false },
      { kind: 'session', sessionId: 'expanded-parent', groupKey: 'local-project:m1:p1' },
      { kind: 'session', sessionId: 'child-1', groupKey: 'local-project:m1:p1' },
      { kind: 'session', sessionId: 'collapsed-parent', groupKey: 'local-project:m1:p1' },
      { kind: 'session', sessionId: 'unloaded-parent', groupKey: 'local-project:m1:p1' },
      { kind: 'show-more', groupKey: 'local-project:m1:p1' },
      { kind: 'group-header', groupKey: 'settled', collapsed: false },
      { kind: 'session', sessionId: 'settled-row', groupKey: 'settled' },
      { kind: 'group-header', groupKey: 'collapsed-group', collapsed: true },
    ]);
  });

  it('drops mismatched-layout slices and returns empty when invalidated', () => {
    const staleSliceNav = makeNavSource({
      layoutRevision: 4,
      groups: [{ key: 'focus', kind: 'focus', label: 'Focus', count: 1, countKind: 'exact' }],
      expandedGroups: new Set(['focus']),
      rootsByGroup: {
        focus: {
          layoutRevision: 3,
          items: [makeNavSession({ id: 'stale-row' })],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
      },
    });
    expect(
      buildSidebarNavigationItemsFromNavigation({
        navigation: staleSliceNav,
        organizeMode: 'status',
      })
    ).toEqual([{ kind: 'group-header', groupKey: 'focus', collapsed: false }]);

    const invalidatedNav = makeNavSource({
      layoutRevision: 4,
      isInvalidated: true,
      groups: [{ key: 'focus', kind: 'focus', label: 'Focus', count: 1, countKind: 'exact' }],
      expandedGroups: new Set(['focus']),
    });
    expect(
      buildSidebarNavigationItemsFromNavigation({
        navigation: invalidatedNav,
        organizeMode: 'status',
      })
    ).toEqual([]);
  });
});

describe('buildCanonicalSidebarProjection', () => {
  it('maps pinned sections, status tiers, placeholder parents, hasMore flags, and workspace groups cleanly without SessionMeta[]', () => {
    const nav = makeNavSource({
      layoutRevision: 9,
      groups: [
        { key: 'pinned', kind: 'pinned', label: 'Pinned', count: 1, countKind: 'exact' },
        {
          key: 'pin:sec-1',
          kind: 'pinSection',
          pinSectionId: 'sec-1',
          label: 'Important',
          count: 1,
          countKind: 'exact',
        },
        {
          key: 'focus',
          kind: 'focus',
          label: 'Focus',
          count: 2,
          countKind: 'exact',
          hasUnread: true,
        },
        { key: 'settled', kind: 'settled', label: 'Settled', count: 2, countKind: 'atLeast' },
        {
          key: 'repo:loro-dev/lody',
          kind: 'repo',
          label: 'loro-dev/lody',
          repoFullName: 'loro-dev/lody',
          count: 1,
          countKind: 'exact',
        },
        { key: 'chats', kind: 'chats', label: 'Chats', count: 1, countKind: 'exact' },
      ],
      expandedGroups: new Set([
        'pinned',
        'pin:sec-1',
        'focus',
        'settled',
        'repo:loro-dev/lody',
        'chats',
      ]),
      expandedParents: new Set(['f1']),
      rootsByGroup: {
        pinned: {
          layoutRevision: 9,
          items: [makeNavSession({ id: 'p1', groupKey: 'pinned', isPinned: true })],
          after: 'p1',
          hasAfter: true,
          isLoadingMore: false,
        },
        'pin:sec-1': {
          layoutRevision: 9,
          items: [makeNavSession({ id: 'ps1', groupKey: 'pin:sec-1', isPinned: true })],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
        focus: {
          layoutRevision: 9,
          items: [
            makeNavSession({
              id: 'f1',
              groupKey: 'focus',
              hasChildren: true,
              hasUnreadMessages: true,
              canManage: true,
            }),
          ],
          after: 'f1',
          hasAfter: true,
          isLoadingMore: false,
        },
        settled: {
          layoutRevision: 9,
          items: [
            makeNavSession({
              id: 'placeholder:f1',
              groupKey: 'settled',
              placeholderForId: 'f1',
              title: 'Parent',
            }),
            makeNavSession({
              id: 'st1',
              groupKey: 'settled',
              placeholderParentRowId: 'f1',
              settledAt: 1_700_000_000_000,
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
        'repo:loro-dev/lody': {
          layoutRevision: 9,
          items: [
            makeNavSession({
              id: 'r1',
              groupKey: 'repo:loro-dev/lody',
              repoFullName: 'loro-dev/lody',
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
        chats: {
          layoutRevision: 9,
          items: [makeNavSession({ id: 'ch1', groupKey: 'chats' })],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
      },
      childrenByParent: {
        f1: {
          layoutRevision: 9,
          items: [makeNavSession({ id: 'f1-child', groupKey: 'focus' })],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
      },
    });

    const projection = buildCanonicalSidebarProjection(nav);

    expect(
      projection.pinnedSections.map((s) => ({ id: s.id, ids: s.items.map((i) => i.id) }))
    ).toEqual([
      { id: null, ids: ['p1'] },
      { id: 'sec-1', ids: ['ps1'] },
    ]);
    expect(projection.pinnedHasMore).toEqual({ default: true });
    expect(projection.groupKeyByPinSectionKey).toEqual({ default: 'pinned', 'sec-1': 'pin:sec-1' });
    expect(projection.updatedHasMoreByBucket).toEqual({ focus: true });
    expect(projection.groupKeyByBucket).toEqual({ focus: 'focus', settled: 'settled' });
    expect(
      projection.statusTiers.focus.map((r) => ({ id: r.id, children: r.children.map((c) => c.id) }))
    ).toEqual([{ id: 'f1', children: ['f1-child'] }]);
    expect(projection.statusTiers.settled.map((r) => r.id)).toEqual(['st1']);
    expect(projection.statusTiers.placeholderParents?.get('f1')?.title).toBe('Parent');
    expect(projection.workspaceRepos).toEqual([
      { repoFullName: 'loro-dev/lody', collapsed: false },
    ]);
    expect(projection.workspaceRepoSessions.map((r) => r.sessionId)).toEqual(['r1']);
    expect(projection.workspaceChatSessions.map((r) => r.sessionId)).toEqual(['ch1']);
    expect(projection.hasUnread).toBe(true);
    expect(projection.hasAnyGroups).toBe(true);
    expect(projection.bucketCountByKey).toEqual({
      focus: { count: 2, countKind: 'exact' },
      settled: { count: 2, countKind: 'atLeast' },
    });
  });

  it('projects LocalProject groups with children, pagination, collapsed Later/Settled counts, and hasAnyGroups', () => {
    const nav = makeNavSource({
      layoutRevision: 12,
      groups: [
        {
          key: 'localProject:m1:proj-other',
          kind: 'localProject',
          label: 'beta-repo',
          machineId: 'm1',
          localProjectId: 'proj-other',
          count: 15,
          countKind: 'exact',
        },
        {
          key: 'projectGroup:pg-1',
          kind: 'projectGroup',
          label: 'Multi Repo',
          count: 1,
          countKind: 'exact',
        },
        {
          key: 'later',
          kind: 'later',
          label: 'Later',
          count: 4,
          countKind: 'exact',
          collapsedByDefault: true,
        },
        {
          key: 'settled',
          kind: 'settled',
          label: 'Settled',
          count: 23,
          countKind: 'atLeast',
          collapsedByDefault: true,
        },
      ],
      expandedGroups: new Set(['localProject:m1:proj-other', 'projectGroup:pg-1']),
      expandedParents: new Set(['lp-1']),
      rootsByGroup: {
        'localProject:m1:proj-other': {
          layoutRevision: 12,
          items: [
            makeNavSession({
              id: 'lp-1',
              kind: 'local',
              title: 'Beta task',
              groupKey: 'localProject:m1:proj-other',
              machineId: 'm1',
              localProjectId: 'proj-other',
              branchName: 'feat/nav',
              hasChildren: true,
              hasUnreadMessages: true,
              isWorking: true,
              diffStats: { addedLines: 10, deletedLines: 2 },
            }),
          ],
          after: 'lp-1',
          hasAfter: true,
          isLoadingMore: false,
        },
        'projectGroup:pg-1': {
          layoutRevision: 12,
          items: [
            makeNavSession({
              id: 'pg-row-1',
              kind: 'github',
              title: 'PG row',
              groupKey: 'projectGroup:pg-1',
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
      },
      childrenByParent: {
        'lp-1': {
          layoutRevision: 12,
          items: [
            makeNavSession({
              id: 'lp-child-1',
              kind: 'local',
              title: 'Beta child',
              groupKey: 'localProject:m1:proj-other',
              openedBySessionId: 'lp-1',
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
      },
    });

    const projection = buildCanonicalSidebarProjection(nav);

    expect(projection.hasAnyGroups).toBe(true);
    expect(projection.hasUnread).toBe(true);
    expect(projection.localProjectGroups.map((g) => g.label)).toEqual(['beta-repo']);
    expect(projection.localProjectGroupsByKey['m1:proj-other']?.count).toBe(15);
    expect(projection.localProjectHasMoreByKey).toEqual({ 'm1:proj-other': true });
    expect(projection.localProjectGroupKeyByProjectKey).toEqual({
      'm1:proj-other': 'localProject:m1:proj-other',
    });
    const localRows = projection.workspaceLocalProjectSessionsByKey.get('m1:proj-other') ?? [];
    expect(localRows.map((r) => r.id)).toEqual(['lp-1', 'lp-child-1']);
    expect(localRows[0]?.project).toEqual({
      kind: 'local',
      localProjectId: 'proj-other',
      name: 'beta-repo',
    });
    expect(localRows[0]?.status).toBe('running');
    expect(localRows[0]?.branchName).toBe('feat/nav');
    expect(projection.workspaceProjectGroups).toEqual([
      { projectId: 'projectGroup:pg-1', name: 'Multi Repo', collapsed: false },
    ]);
    expect(projection.workspaceRepoSessions.map((r) => r.sessionId)).toEqual(['pg-row-1']);
    // Collapsed Later / Settled have no loaded roots yet, but counts are preserved.
    expect(projection.statusTiers.later).toEqual([]);
    expect(projection.statusTiers.settled).toEqual([]);
    expect(projection.bucketCountByKey).toEqual({
      later: { count: 4, countKind: 'exact' },
      settled: { count: 23, countKind: 'atLeast' },
    });
  });

  it('exposes unreadItems, navRowById, and pinSectionIdBySessionId for canonical sidebar actions and drag-reorder', () => {
    const nav = makeNavSource({
      layoutRevision: 15,
      groups: [
        { key: 'pinned', kind: 'pinned', label: 'Pinned', count: 2, countKind: 'exact' },
        {
          key: 'pin:sec-work',
          kind: 'pinSection',
          pinSectionId: 'sec-work',
          label: 'Work',
          count: 1,
          countKind: 'exact',
        },
        { key: 'focus', kind: 'focus', label: 'Focus', count: 2, countKind: 'exact' },
        { key: 'settled', kind: 'settled', label: 'Settled', count: 1, countKind: 'exact' },
      ],
      expandedGroups: new Set(['pinned', 'pin:sec-work', 'focus', 'settled']),
      rootsByGroup: {
        pinned: {
          layoutRevision: 15,
          items: [
            makeNavSession({
              id: 'pin-roost',
              groupKey: 'pinned',
              isPinned: true,
              orderKey: '80',
              historyBackend: 'roost',
              hasUnreadMessages: true,
              latestMessageAt: 500,
              canManage: true,
              canPrefer: true,
            }),
            makeNavSession({
              id: 'pin-loro',
              groupKey: 'pinned',
              isPinned: true,
              orderKey: '90',
              historyBackend: 'loro',
              hasUnreadMessages: false,
              latestMessageAt: 400,
              canManage: true,
              canPrefer: true,
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
        'pin:sec-work': {
          layoutRevision: 15,
          items: [
            makeNavSession({
              id: 'pin-sec-row',
              groupKey: 'pin:sec-work',
              isPinned: true,
              orderKey: '85',
              historyBackend: 'loro',
              canManage: true,
              canPrefer: true,
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
        focus: {
          layoutRevision: 15,
          items: [
            makeNavSession({
              id: 'focus-a',
              groupKey: 'focus',
              orderKey: '70',
              historyBackend: 'roost',
              hasUnreadMessages: true,
              latestMessageAt: 900,
              canManage: true,
              canPrefer: true,
            }),
            makeNavSession({
              id: 'focus-b',
              groupKey: 'focus',
              orderKey: '75',
              historyBackend: 'loro',
              latestMessageAt: 800,
              canManage: true,
              canPrefer: true,
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
        settled: {
          layoutRevision: 15,
          items: [
            makeNavSession({
              id: 'settled-1',
              groupKey: 'settled',
              settledAt: 1_000,
              latestMessageAt: 500,
              historyBackend: 'loro',
              canManage: true,
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
      },
    });

    const projection = buildCanonicalSidebarProjection(nav);

    expect(projection.unreadItems).toEqual([
      { id: 'pin-roost', latestMessageAt: 500 },
      { id: 'focus-a', latestMessageAt: 900 },
    ]);
    expect(projection.navRowById.get('pin-loro')?.historyBackend).toBe('loro');
    expect(projection.navRowById.get('pin-roost')?.historyBackend).toBe('roost');
    expect(projection.pinSectionIdBySessionId.get('pin-roost')).toBeNull();
    expect(projection.pinSectionIdBySessionId.get('pin-sec-row')).toBe('sec-work');

    const statusInput = buildCanonicalStatusViewInput(projection, {
      sections: [{ id: 'sec-work', name: 'Work', orderKey: '80' }],
      sectionsLoaded: true,
      canManageSections: true,
      nowMs: 2_000,
    });
    const layout = buildStatusViewLayout(statusInput);

    // Dragging pin-loro to index 0 of default Pinned must target pin-roost, not null.
    expect(pinnedDropBeforeId(layout, null, 'pin-loro', 0)).toBe('pin-roost');
    // Dragging focus-b to index 0 of Focus must target focus-a, not null.
    expect(focusDropBeforeId(layout, 'focus-b', 0)).toBe('focus-a');
    // Settled rows carry canManage so "Archive all settled" authorizes them.
    expect(layout.settled.map((r) => ({ id: r.id, canManage: r.canManage }))).toEqual([
      { id: 'settled-1', canManage: true },
    ]);
  });

  it('projects PR pullRequestState on Local Project rows from canonical nav rows', () => {
    const prUrl = 'https://github.com/acme/web/pull/77';
    const nav = makeNavSource({
      layoutRevision: 20,
      groups: [
        {
          key: 'localProject:m1:proj-1',
          kind: 'localProject',
          label: 'web',
          machineId: 'm1',
          localProjectId: 'proj-1',
          count: 1,
          countKind: 'exact',
        },
      ],
      expandedGroups: new Set(['localProject:m1:proj-1']),
      rootsByGroup: {
        'localProject:m1:proj-1': {
          layoutRevision: 20,
          items: [
            makeNavSession({
              id: 'lp-pr-1',
              kind: 'local',
              machineId: 'm1',
              localProjectId: 'proj-1',
              groupKey: 'localProject:m1:proj-1',
              pr: {
                url: prUrl,
                number: 77,
                status: 'queued',
                ciState: 's',
                readiness: 'y',
              },
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
      },
    });
    const projection = buildCanonicalSidebarProjection(nav);
    const localMeta = projection.workspaceLocalProjectSessionsByKey.get('m1:proj-1')?.[0];
    expect(localMeta?.pullRequests).toEqual([{ url: prUrl, number: 77, status: 'open' }]);
    expect(localMeta?.pullRequestState).toEqual({
      [prUrl]: { s: 's', m: 'q' },
    });
  });

  it('folds tabSummary activity, preserves Local Project opener-root/reparent/detach fields, and overlays live presence, status, and visibility', () => {
    const nav = makeNavSource({
      layoutRevision: 21,
      groups: [
        { key: 'focus', kind: 'focus', label: 'Focus', count: 2, countKind: 'exact' },
        {
          key: 'localProject:m-off:proj-1',
          kind: 'localProject',
          label: 'alpha',
          machineId: 'm-off',
          localProjectId: 'proj-1',
          count: 2,
          countKind: 'exact',
        },
        { key: 'chats', kind: 'chats', label: 'Chats', count: 1, countKind: 'exact' },
      ],
      expandedGroups: new Set(['focus', 'localProject:m-off:proj-1', 'chats']),
      rootsByGroup: {
        focus: {
          layoutRevision: 21,
          items: [
            makeNavSession({
              id: 's-tab-unread',
              machineId: 'm-off',
              groupKey: 'focus',
              hasUnreadMessages: false,
              isWorking: false,
              isWaitingPermission: false,
              isOffline: false,
              latestMessageAt: 1_000,
              tabSummary: {
                count: 2,
                unreadCount: 1,
                waitingPermissionCount: 1,
                workingCount: 1,
              },
            }),
            makeNavSession({
              id: 's-hidden-teammate',
              machineId: 'm-private-other',
              groupKey: 'focus',
              owner: { id: 'teammate-1', name: 'Bob', image: null },
              latestMessageAt: 900,
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
        'localProject:m-off:proj-1': {
          layoutRevision: 21,
          items: [
            makeNavSession({
              id: 'lp-detached',
              kind: 'local',
              machineId: 'm-off',
              localProjectId: 'proj-1',
              groupKey: 'localProject:m-off:proj-1',
              openedBySessionId: 'lp-opener',
              openerRootSessionId: 'lp-root',
              openedByRowSessionId: null,
            }),
            makeNavSession({
              id: 'lp-reparented',
              kind: 'local',
              machineId: 'm-off',
              localProjectId: 'proj-1',
              groupKey: 'localProject:m-off:proj-1',
              openedBySessionId: 'lp-opener',
              openerRootSessionId: 'lp-root',
              openedByRowSessionId: 'lp-new-parent',
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
        chats: {
          layoutRevision: 21,
          items: [
            makeNavSession({
              id: 'chat-live',
              kind: 'chat',
              machineId: 'm-on',
              groupKey: 'chats',
              isWorking: false,
              isOffline: false,
            }),
          ],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
      },
    });

    const baseProjection = buildCanonicalSidebarProjection(nav);

    // Child-tab unread/waiting/working must roll up onto sidebar row and unreadItems.
    expect(baseProjection.hasUnread).toBe(true);
    expect(baseProjection.unreadItems).toEqual([{ id: 's-tab-unread', latestMessageAt: 1_000 }]);
    const focusRow = baseProjection.updatedItems.find((item) => item.id === 's-tab-unread');
    expect(focusRow?.hasUnreadMessages).toBe(true);
    expect(focusRow?.isWaitingPermission).toBe(true);
    expect(focusRow?.isWorking).toBe(true);

    // Local Project rows preserve openedByRootSessionId and parentConversationId (detach & reparent).
    const localRows = baseProjection.workspaceLocalProjectSessionsByKey.get('m-off:proj-1') ?? [];
    const detached = localRows.find((r) => r.id === 'lp-detached');
    const reparented = localRows.find((r) => r.id === 'lp-reparented');
    expect(detached?.openedByRootSessionId).toBe('lp-root');
    expect(detached?.parentConversationId).toBeNull();
    expect(reparented?.openedByRootSessionId).toBe('lp-root');
    expect(reparented?.parentConversationId).toBe('lp-new-parent');

    // Ephemeral onlineMachineIds, liveSessionStatuses, and visibility filter apply cleanly.
    const overlaid = applyCanonicalSidebarSharing(baseProjection, new Map(), {
      onlineMachineIds: new Set(['m-on']),
      liveSessionStatuses: new Map([['chat-live', { type: 'requestPermission' } as never]]),
      isRowVisible: (row) => row.machineId !== 'm-private-other',
    });
    expect(overlaid.updatedItems.map((i) => i.id)).toEqual(['s-tab-unread']);
    expect(overlaid.updatedItems[0]?.isOffline).toBe(true);
    expect(overlaid.workspaceChatSessions[0]?.isOffline).toBe(false);
    expect(overlaid.workspaceChatSessions[0]?.isWorking).toBe(true);
    expect(overlaid.workspaceChatSessions[0]?.isWaitingPermission).toBe(true);
  });

  it('skips hidden pin sections and collapsed GitHub Worktrees during canonical keyboard navigation', () => {
    const nav = makeNavSource({
      layoutRevision: 30,
      groups: [
        { key: 'pinned', kind: 'pinned', label: 'Pinned', count: 1, countKind: 'exact' },
        {
          key: 'pin:sec-hidden',
          kind: 'pinSection',
          pinSectionId: 'sec-hidden',
          label: 'Hidden Pin',
          count: 1,
          countKind: 'exact',
        },
        {
          key: 'repo:acme/web',
          kind: 'repo',
          label: 'acme/web',
          repoFullName: 'acme/web',
          count: 1,
          countKind: 'exact',
        },
        { key: 'chats', kind: 'chats', label: 'Chats', count: 1, countKind: 'exact' },
      ],
      expandedGroups: new Set(['pinned', 'pin:sec-hidden', 'repo:acme/web', 'chats']),
      rootsByGroup: {
        pinned: {
          layoutRevision: 30,
          items: [makeNavSession({ id: 'pin-visible', groupKey: 'pinned' })],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
        'pin:sec-hidden': {
          layoutRevision: 30,
          items: [makeNavSession({ id: 'pin-hidden-row', groupKey: 'pin:sec-hidden' })],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
        'repo:acme/web': {
          layoutRevision: 30,
          items: [makeNavSession({ id: 'repo-collapsed-row', groupKey: 'repo:acme/web' })],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
        chats: {
          layoutRevision: 30,
          items: [makeNavSession({ id: 'chat-visible', groupKey: 'chats' })],
          after: null,
          hasAfter: false,
          isLoadingMore: false,
        },
      },
    });

    const items = buildSidebarNavigationItemsFromNavigation({
      navigation: nav,
      organizeMode: 'workspace',
      hiddenPinSections: { 'sec-hidden': true },
      githubWorktreesCollapsed: true,
    });
    expect(sessionIds(items)).toEqual(['pin-visible', 'chat-visible']);
  });
});
