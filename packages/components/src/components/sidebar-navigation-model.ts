import type { SidebarNavItem } from '@/atoms/focus-layer';
import type { SidebarOrganizeMode } from '@/atoms/sidebar-state';
import {
  navRowEffectiveActivity,
  navSessionRowToSidebarUpdatedItem,
  type NavigationSidebarSource,
  type NavCountKind,
  type NavGroupRow,
  type NavSessionRow,
  type NavSliceState,
} from '@/hooks/use-navigation-view';
import type {
  LocalProjectId,
  MachineId,
  PinSection,
  SessionId,
  SessionMeta,
  StatusViewLayoutInput,
  StatusViewRow,
  StatusViewRowTier,
  StatusViewSession,
} from '@lody/shared';
import type { SidebarPinnedSection } from '@/components/sidebar-pinned-sections';
import type { SessionSharingState } from '@/lib/session-sharing';
import {
  buildGroups,
  getVisibleSessionGroupRows,
  MAX_VISIBLE_SESSIONS,
  SESSION_ROW_OPENED_BY_TREE_ACCESSORS,
  sessionGroupOverflowsPreview,
  type SessionRowGroup,
  type SessionListProjectGroupState,
  type SessionListRepoState,
  type SessionListRow,
} from '@/components/session-list';
import { buildOpenedBySessionTree, countOpenedByTreeRoots } from '@/lib/session-opened-by-tree';
import { isSidebarBucketCollapsed } from '@/lib/sidebar-status-group';
import { pinSectionKey } from '@/components/pinned-rows-dnd';
import {
  buildSidebarUpdatedBuckets,
  getVisibleUpdatedItems,
  sortUpdatedItems,
  SIDEBAR_UPDATED_OPENED_BY_TREE_ACCESSORS,
  updatedBucketCanFold,
  type SidebarStatusTiers,
  type SidebarUpdatedBucketKey,
  type SidebarUpdatedGrouping,
  type SidebarUpdatedItem,
} from '@/components/sidebar-updated-session-list';

type SidebarNavigationLocalProject = {
  machineId: string;
  localProjectId: string;
  collapsed: boolean;
  /** Extra top-level rows revealed beyond the preview, like the render. */
  revealedRows: number;
  sessions: Array<{
    id: string;
    /** Sidebar row to nest under; resolved by the sidebar (child Tab → root). */
    openedByRowSessionId?: string | null;
    /** Effective latest activity, so nav ranks groups exactly like the render. */
    rootRankMs?: number;
  }>;
};

export function getLocalProjectSessionGroupKey(machineId: string, localProjectId: string): string {
  return `local-project:${machineId}:${localProjectId}`;
}

export type SidebarNavigationLocalSection = {
  collapsed: boolean;
  projects: SidebarNavigationLocalProject[];
  /**
   * Multi-repository projects that need this machine, listed after its
   * folders, with the conversations filed under them.
   */
  projectGroups?: SessionListProjectGroupState[];
  projectGroupSessions?: SessionListRow[];
  /**
   * Repositories whose conversations run on a machine with no registered
   * folders, listed after its project groups.
   */
  repos?: SessionListRepoState[];
  repoSessions?: SessionListRow[];
};

export type SidebarNavigationModelOptions = {
  organizeMode: SidebarOrganizeMode;
  /** Extra top-level rows each capped group reveals beyond the preview. */
  revealedRowsByGroup: Record<string, number>;
  /**
   * Opener session ids whose opened Sessions are collapsed in the sidebar tree.
   * Keyboard navigation must skip rows the user cannot see.
   */
  collapsedOpenedBySessions?: Record<string, boolean>;
  pinnedItems?: SidebarUpdatedItem[];
  pinnedSectionCollapsed?: boolean;
  /**
   * Pin sections as rendered (default first, rows in manual order). When
   * present it replaces {@link pinnedItems}/{@link pinnedSectionCollapsed}.
   */
  pinnedSections?: readonly SidebarNavPinSection[];
  workspace: {
    localSections: SidebarNavigationLocalSection[];
    githubSectionCollapsed: boolean;
    /** Includes the conversations of the multi-repository projects listed here. */
    repoSessions: SessionListRow[];
    repos: SessionListRepoState[];
    /** Multi-repository projects that run on any machine, listed with GitHub. */
    projectGroups?: SessionListProjectGroupState[];
    chatSessions: SessionListRow[];
    chatsCollapsed: boolean;
  };
  /**
   * Rows of the Updated and Status organize modes, which split them differently,
   * and of the Later and Settled sections every organize mode ends with.
   */
  updated: {
    items: SidebarUpdatedItem[];
    /** The shared layout's tiers, exactly as the sidebar renders them. */
    statusTiers?: SidebarStatusTiers;
    /** Per-section collapse state; missing keys are expanded. */
    collapsedBuckets: Partial<Record<SidebarUpdatedBucketKey, boolean>>;
    /** Per-section incremental reveal; missing keys show the preview. */
    revealedRowsByBucket: Partial<Record<SidebarUpdatedBucketKey, number>>;
  };
};

function emitSessionGroup(
  items: SidebarNavItem[],
  group: SessionRowGroup,
  revealedRowsByGroup: Record<string, number>,
  collapsedOpenedBySessions: Record<string, boolean>
): void {
  items.push({ kind: 'group-header', groupKey: group.key, collapsed: group.collapsed });
  if (group.collapsed) return;

  const revealedRows = revealedRowsByGroup[group.key] ?? 0;
  for (const session of getVisibleSessionGroupRows(
    group,
    revealedRows,
    collapsedOpenedBySessions
  )) {
    items.push({ kind: 'session', sessionId: session.sessionId, groupKey: group.key });
  }

  if (sessionGroupOverflowsPreview(group)) {
    if (
      countOpenedByTreeRoots(group.sessions, SESSION_ROW_OPENED_BY_TREE_ACCESSORS) >
      MAX_VISIBLE_SESSIONS + revealedRows
    ) {
      items.push({ kind: 'show-more', groupKey: group.key });
    }
    if (revealedRows > 0) {
      items.push({ kind: 'show-less', groupKey: group.key });
    }
  }
}

function emitLocalSections(
  items: SidebarNavItem[],
  sections: SidebarNavigationLocalSection[],
  revealedRowsByGroup: Record<string, number>,
  collapsedOpenedBySessions: Record<string, boolean>
): void {
  for (const section of sections) {
    if (section.collapsed) continue;
    emitLocalProjects(items, section, collapsedOpenedBySessions);
    if (section.projectGroups?.length) {
      for (const group of buildGroups(
        section.projectGroupSessions ?? [],
        [],
        false,
        undefined,
        section.projectGroups
      )) {
        emitSessionGroup(items, group, revealedRowsByGroup, collapsedOpenedBySessions);
      }
    }
    if (section.repos?.length) {
      for (const group of buildGroups(section.repoSessions ?? [], section.repos, false)) {
        emitSessionGroup(items, group, revealedRowsByGroup, collapsedOpenedBySessions);
      }
    }
  }
}

function emitLocalProjects(
  items: SidebarNavItem[],
  section: SidebarNavigationLocalSection,
  collapsedOpenedBySessions: Record<string, boolean>
): void {
  for (const project of section.projects) {
    const projectKey = getLocalProjectSessionGroupKey(project.machineId, project.localProjectId);
    items.push({
      kind: 'local-project',
      machineId: project.machineId,
      localProjectId: project.localProjectId,
      collapsed: project.collapsed,
    });
    if (project.collapsed) continue;
    // Same opened-by tree the local project section renders, so arrow keys
    // never land on a row hidden behind a collapsed opener.
    const nodes = buildOpenedBySessionTree(project.sessions, {
      getId: (session) => session.id,
      getOpenedBySessionId: (session) => session.openedByRowSessionId ?? null,
      isCollapsed: (openerId) => collapsedOpenedBySessions[openerId] === true,
      rootRank: (session) => session.rootRankMs ?? 0,
      maxRoots: MAX_VISIBLE_SESSIONS + project.revealedRows,
    });
    for (const node of nodes) {
      items.push({ kind: 'session', sessionId: node.item.id, groupKey: projectKey });
    }
    const rootCount = countOpenedByTreeRoots(project.sessions, {
      getId: (session) => session.id,
      getOpenedBySessionId: (session) => session.openedByRowSessionId ?? null,
    });
    if (rootCount > MAX_VISIBLE_SESSIONS) {
      if (rootCount > MAX_VISIBLE_SESSIONS + project.revealedRows) {
        items.push({ kind: 'show-more', groupKey: projectKey });
      }
      if (project.revealedRows > 0) {
        items.push({ kind: 'show-less', groupKey: projectKey });
      }
    }
  }
}

export type SidebarNavPinSection = {
  id: string | null;
  items: SidebarUpdatedItem[];
  collapsed: boolean;
  revealedRows?: number;
};

export function buildSidebarNavigationItems({
  organizeMode,
  revealedRowsByGroup,
  collapsedOpenedBySessions = {},
  pinnedItems = [],
  pinnedSectionCollapsed = false,
  pinnedSections,
  workspace,
  updated,
}: SidebarNavigationModelOptions): SidebarNavItem[] {
  const items: SidebarNavItem[] = [];

  if (pinnedSections) {
    for (const section of pinnedSections) {
      if (section.collapsed) continue;
      const groupKey = `pin-section:${pinSectionKey(section.id)}`;
      const revealedRows = section.revealedRows ?? revealedRowsByGroup[groupKey] ?? 0;
      const rootCount = countOpenedByTreeRoots(
        section.items,
        SIDEBAR_UPDATED_OPENED_BY_TREE_ACCESSORS
      );
      const overflows = rootCount > MAX_VISIBLE_SESSIONS;
      const hasMore = rootCount > MAX_VISIBLE_SESSIONS + revealedRows;
      // Manual order: roots stay where the user put them, nesting as rendered.
      const nodes = buildOpenedBySessionTree(section.items, {
        ...SIDEBAR_UPDATED_OPENED_BY_TREE_ACCESSORS,
        isCollapsed: (openerId) => collapsedOpenedBySessions[openerId] === true,
        ...(overflows ? { maxRoots: MAX_VISIBLE_SESSIONS + revealedRows } : {}),
      });
      for (const node of nodes) {
        items.push({ kind: 'session', sessionId: node.item.id, groupKey: '__pinned__' });
      }
      if (overflows && hasMore) {
        items.push({ kind: 'show-more', groupKey });
      }
      if (overflows && revealedRows > 0) {
        items.push({ kind: 'show-less', groupKey });
      }
    }
  } else if (!pinnedSectionCollapsed) {
    const groupKey = `pin-section:${pinSectionKey(null)}`;
    const revealedRows = revealedRowsByGroup[groupKey] ?? 0;
    const sortedPinned = sortUpdatedItems(pinnedItems);
    const rootCount = countOpenedByTreeRoots(
      sortedPinned,
      SIDEBAR_UPDATED_OPENED_BY_TREE_ACCESSORS
    );
    const overflows = rootCount > MAX_VISIBLE_SESSIONS;
    const hasMore = rootCount > MAX_VISIBLE_SESSIONS + revealedRows;
    // The Pinned section renders through the same list component, so it gets the
    // same opened-by tree, including descendants placed here with a pinned opener.
    const pinnedNodes = buildOpenedBySessionTree(sortedPinned, {
      ...SIDEBAR_UPDATED_OPENED_BY_TREE_ACCESSORS,
      isCollapsed: (openerId) => collapsedOpenedBySessions[openerId] === true,
      ...(overflows ? { maxRoots: MAX_VISIBLE_SESSIONS + revealedRows } : {}),
    });
    for (const node of pinnedNodes) {
      items.push({ kind: 'session', sessionId: node.item.id, groupKey: '__pinned__' });
    }
    if (overflows && hasMore) {
      items.push({ kind: 'show-more', groupKey });
    }
    if (overflows && revealedRows > 0) {
      items.push({ kind: 'show-less', groupKey });
    }
  }

  const emitUpdatedBuckets = (grouping: SidebarUpdatedGrouping) => {
    for (const bucket of buildSidebarUpdatedBuckets(
      updated.items,
      grouping,
      undefined,
      updated.statusTiers
    )) {
      if (isSidebarBucketCollapsed(bucket.key, updated.collapsedBuckets)) continue;
      const groupKey = bucket.key === 'all' ? '__updated__' : `__status:${bucket.key}__`;
      for (const item of getVisibleUpdatedItems(
        bucket.items,
        updatedBucketCanFold(bucket.key),
        updated.revealedRowsByBucket[bucket.key] ?? 0,
        collapsedOpenedBySessions,
        // Status tiers keep the shared layout's order; only the recency list ranks.
        bucket.key !== 'all'
      )) {
        // The conversation it stands for has its own row.
        if (item.placeholderFor !== undefined) continue;
        items.push({ kind: 'session', sessionId: item.id, groupKey });
      }
    }
  };

  if (organizeMode === 'updated' || organizeMode === 'status') {
    emitUpdatedBuckets(organizeMode === 'updated' ? 'recency' : 'status');
    return items;
  }

  emitLocalSections(items, workspace.localSections, revealedRowsByGroup, collapsedOpenedBySessions);

  if (!workspace.githubSectionCollapsed) {
    for (const group of buildGroups(
      workspace.repoSessions,
      workspace.repos,
      false,
      undefined,
      workspace.projectGroups
    )) {
      emitSessionGroup(items, group, revealedRowsByGroup, collapsedOpenedBySessions);
    }
  }

  for (const group of buildGroups(workspace.chatSessions, [], workspace.chatsCollapsed)) {
    emitSessionGroup(items, group, revealedRowsByGroup, collapsedOpenedBySessions);
  }

  emitUpdatedBuckets('status-tail');
  return items;
}

export type SidebarNavigationFromNavigationOptions = {
  navigation: NavigationSidebarSource;
  organizeMode: SidebarOrganizeMode;
  collapsedBuckets?: Partial<Record<string, boolean>>;
  collapsedParents?: Readonly<Record<string, boolean>>;
  revealedRowsByGroup?: Record<string, number>;
  hiddenPinSections?: Readonly<Record<string, boolean>>;
  githubWorktreesCollapsed?: boolean;
};

/**
 * Builds the flat keyboard-navigation list directly from a paged canonical
 * `NavigationSidebarSource`.
 *
 * Invariants:
 * - Visual-only placeholders (`placeholderForId != null`) are never emitted.
 * - Children are emitted only for expanded parents whose `childrenByParent`
 *   slice is already loaded at the active `layoutRevision`; this never calls
 *   `buildOpenedBySessionTree` or scans unloaded sessions.
 * - Emits `show-more` when `roots.hasAfter` is true.
 */
export function buildSidebarNavigationItemsFromNavigation({
  navigation,
  organizeMode: _organizeMode,
  collapsedBuckets = {},
  collapsedParents = {},
  revealedRowsByGroup = {},
  hiddenPinSections = {},
  githubWorktreesCollapsed = false,
}: SidebarNavigationFromNavigationOptions): SidebarNavItem[] {
  const items: SidebarNavItem[] = [];
  const groups = navigation.groups?.items;
  if (!groups || navigation.isInvalidated) return items;

  const activeLayout = navigation.layoutRevision;

  const emitRow = (row: NavSessionRow, groupKey: string, visited: Set<string>) => {
    if (row.placeholderForId != null) return;
    if (visited.has(row.id)) return;
    visited.add(row.id);

    items.push({ kind: 'session', sessionId: row.id, groupKey });

    if (!row.hasChildren) return;
    const parentCollapsed =
      collapsedParents[row.id] === true || !navigation.expandedParents.has(row.id);
    if (parentCollapsed) return;

    const childrenSlice = navigation.childrenByParent[row.id];
    if (!childrenSlice) return;
    if (activeLayout !== null && childrenSlice.layoutRevision !== activeLayout) return;

    for (const child of childrenSlice.items) {
      emitRow(child, groupKey, visited);
    }
  };

  for (const group of groups) {
    if (group.kind === 'pinned' && hiddenPinSections[pinSectionKey(null)] === true) continue;
    if (
      group.kind === 'pinSection' &&
      group.pinSectionId &&
      hiddenPinSections[pinSectionKey(group.pinSectionId)] === true
    ) {
      continue;
    }
    if (githubWorktreesCollapsed && (group.kind === 'repo' || group.kind === 'projectGroup')) {
      continue;
    }
    const explicitCollapse = collapsedBuckets[group.key];
    const collapsed =
      typeof explicitCollapse === 'boolean'
        ? explicitCollapse
        : !navigation.expandedGroups.has(group.key);

    const groupKey =
      group.kind === 'localProject' && group.machineId && group.localProjectId
        ? getLocalProjectSessionGroupKey(group.machineId, group.localProjectId)
        : group.key;

    if (group.kind === 'localProject' && group.machineId && group.localProjectId) {
      items.push({
        kind: 'local-project',
        machineId: group.machineId,
        localProjectId: group.localProjectId,
        collapsed,
      });
    } else {
      items.push({
        kind: 'group-header',
        groupKey,
        collapsed,
      });
    }

    if (collapsed) continue;

    const rootsSlice = navigation.rootsByGroup[group.key];
    if (!rootsSlice) continue;
    if (activeLayout !== null && rootsSlice.layoutRevision !== activeLayout) continue;

    const visited = new Set<string>();
    for (const row of rootsSlice.items) {
      emitRow(row, groupKey, visited);
    }

    if (rootsSlice.hasAfter) {
      items.push({ kind: 'show-more', groupKey });
    }
    if ((revealedRowsByGroup[groupKey] ?? 0) > 0) {
      items.push({ kind: 'show-less', groupKey });
    }
  }

  return items;
}

export interface CanonicalSidebarBucketCount {
  readonly count: number;
  readonly countKind: NavCountKind;
}

export interface CanonicalSidebarProjection {
  readonly pinnedSections: SidebarPinnedSection[];
  readonly pinnedItems: SidebarUpdatedItem[];
  readonly pinnedHasMore: Readonly<Record<string, boolean>>;
  readonly pinnedRevealedRowsOverride: Readonly<Record<string, number>>;
  readonly updatedItems: SidebarUpdatedItem[];
  readonly statusTiers: SidebarStatusTiers;
  readonly updatedHasMoreByBucket: Partial<Record<SidebarUpdatedBucketKey, boolean>>;
  readonly updatedRevealedRowsOverride: Partial<Record<SidebarUpdatedBucketKey, number>>;
  readonly bucketCountByKey: Partial<Record<SidebarUpdatedBucketKey, CanonicalSidebarBucketCount>>;
  readonly groupKeyByBucket: Partial<Record<SidebarUpdatedBucketKey, string>>;
  readonly groupKeyByPinSectionKey: Readonly<Record<string, string>>;
  readonly workspaceLocalProjectSessionsByKey: Map<string, SessionMeta[]>;
  readonly localProjectGroups: readonly NavGroupRow[];
  readonly localProjectGroupsByKey: Readonly<Record<string, NavGroupRow>>;
  readonly localProjectHasMoreByKey: Readonly<Record<string, boolean>>;
  readonly localProjectGroupKeyByProjectKey: Readonly<Record<string, string>>;
  readonly workspaceRepos: SessionListRepoState[];
  readonly workspaceProjectGroups: SessionListProjectGroupState[];
  readonly workspaceRepoSessions: SessionListRow[];
  readonly workspaceChatSessions: SessionListRow[];
  readonly hasUnread: boolean;
  readonly hasAnyGroups: boolean;
  readonly unreadItems: ReadonlyArray<{ id: string; latestMessageAt: number }>;
  readonly navRowById: ReadonlyMap<string, NavSessionRow>;
  readonly pinSectionIdBySessionId: ReadonlyMap<string, string | null>;
}

function navSessionRowToLocalProjectSessionMeta(
  row: NavSessionRow,
  group: NavGroupRow
): SessionMeta {
  const machineId = (row.machineId ?? group.machineId ?? '') as MachineId;
  const localProjectId = (row.localProjectId ?? group.localProjectId ?? '') as LocalProjectId;
  const activity = navRowEffectiveActivity(row);
  const pullRequests = row.pr?.url
    ? [
        {
          url: row.pr.url,
          ...(row.pr.number != null ? { number: row.pr.number } : {}),
          status: row.pr.status === 'queued' ? 'open' : (row.pr.status ?? undefined),
        },
      ]
    : undefined;
  const prMergeCode =
    row.pr?.status === 'queued'
      ? 'q'
      : row.pr?.readiness === 'y'
        ? 'c'
        : row.pr?.readiness === 'n'
          ? 'b'
          : undefined;
  const pullRequestState =
    row.pr?.url && (row.pr.ciState || prMergeCode)
      ? {
          [row.pr.url]: {
            ...(row.pr.ciState ? { s: row.pr.ciState } : {}),
            ...(prMergeCode ? { m: prMergeCode } : {}),
          },
        }
      : undefined;
  const hasExplicitParentConversation =
    row.openedByRowSessionId != null || row.openedBySessionId != null;
  const parentConversationId =
    row.openedByRowSessionId != null ? (row.openedByRowSessionId as SessionId) : null;
  return {
    id: row.id as SessionId,
    title: row.title,
    machineId,
    project: {
      kind: 'local',
      localProjectId,
      name: group.label,
    },
    branchName: row.branchName ?? '',
    createdAt: row.latestMessageAt,
    updatedAt: row.latestMessageAt,
    lastMessageAt: row.latestMessageAt,
    lastActivityAt: row.latestMessageAt,
    status: activity.isWorking ? 'running' : 'idle',
    userId: row.owner?.id ?? '',
    cliType: row.externalHistoryProvider?.cliType ?? '',
    agentType: row.externalHistoryProvider?.agentType ?? '',
    ...(row.historyBackend ? { historyBackend: row.historyBackend } : {}),
    ...(row.openedBySessionId ? { openedBySessionId: row.openedBySessionId as SessionId } : {}),
    ...(row.openerRootSessionId
      ? { openedByRootSessionId: row.openerRootSessionId as SessionId }
      : {}),
    ...(hasExplicitParentConversation ? { parentConversationId } : {}),
    ...(row.isPinned !== undefined ? { isPinned: row.isPinned } : {}),
    ...(row.snoozedUntil !== undefined ? { snoozedUntil: row.snoozedUntil } : {}),
    ...(row.settledAt !== undefined ? { settledAt: row.settledAt } : {}),
    ...(row.focusRestoredAt !== undefined ? { focusRestoredAt: row.focusRestoredAt } : {}),
    ...(row.lastReadAt !== undefined ? { lastReadAt: row.lastReadAt } : {}),
    ...(activity.hasUnreadMessages ? { unreadMessageAt: row.latestMessageAt } : {}),
    ...(activity.isWaitingPermission ? { awaitingUserSince: row.latestMessageAt } : {}),
    ...(row.isWorktree !== undefined ? { isWorktree: row.isWorktree } : {}),
    ...(row.externalHistoryProvider
      ? { externalHistoryProvider: row.externalHistoryProvider }
      : {}),
    ...(pullRequests ? { pullRequests } : {}),
    ...(pullRequestState ? { pullRequestState } : {}),
    ...(row.diffStats
      ? {
          diff: {
            addedLines: row.diffStats.addedLines,
            deletedLines: row.diffStats.deletedLines,
          },
        }
      : {}),
  } as unknown as SessionMeta;
}

function navSessionRowToSessionListRow(row: NavSessionRow): SessionListRow {
  const activity = navRowEffectiveActivity(row);
  return {
    sessionId: row.id,
    title: row.title,
    repoFullName: row.repoFullName ?? undefined,
    repoProvider: row.repoProvider ?? undefined,
    branchName: row.branchName ?? '',
    machineId: (row.machineId ?? undefined) as SessionListRow['machineId'],
    machineName: row.machineName ?? null,
    historyBackend: row.historyBackend,
    openedBySessionId: row.openedBySessionId ?? null,
    openerRootSessionId: row.openerRootSessionId ?? null,
    openedByRowSessionId: row.openedByRowSessionId ?? null,
    isPinned: row.isPinned ?? false,
    followsParent: row.followsParent ?? false,
    snoozedUntil: row.snoozedUntil ?? undefined,
    settledAt: row.settledAt ?? undefined,
    focusRestoredAt: row.focusRestoredAt ?? null,
    lastReadAt: row.lastReadAt ?? null,
    latestMessageAt: row.latestMessageAt,
    addedLines: row.diffStats?.addedLines ?? 0,
    deletedLines: row.diffStats?.deletedLines ?? 0,
    isWorking: activity.isWorking,
    hasUnreadMessages: activity.hasUnreadMessages,
    isOffline: row.isOffline === true,
    isWaitingPermission: activity.isWaitingPermission,
    hasFailedTurn: row.hasFailedTurn === true,
    deliveryStalled: row.deliveryStalled === true,
    isWorktree: row.isWorktree === true,
    externalHistoryProvider: row.externalHistoryProvider ?? null,
    prStatus: row.pr?.status ?? null,
    prCiState: row.pr?.ciState ?? null,
    prReadiness: row.pr?.readiness ?? null,
    prNumber: row.pr?.number ?? null,
    prUrl: row.pr?.url ?? null,
    owner: row.owner ?? null,
    sharing: row.sharing,
  };
}

function navSessionRowToStatusViewRow(
  row: NavSessionRow,
  tier: StatusViewRowTier,
  childrenByParent: Readonly<Record<string, NavSliceState<NavSessionRow>>>,
  activeLayout: number | null,
  visited: Set<string> = new Set()
): StatusViewRow {
  visited.add(row.id);
  const activity = navRowEffectiveActivity(row);
  const childSlice = childrenByParent[row.id];
  const children =
    row.hasChildren &&
    childSlice &&
    (activeLayout === null || childSlice.layoutRevision === activeLayout)
      ? childSlice.items
          .filter((child) => child.placeholderForId == null && !visited.has(child.id))
          .map((child) =>
            navSessionRowToStatusViewRow(child, tier, childrenByParent, activeLayout, visited)
          )
      : [];
  return {
    id: row.id,
    tier,
    children,
    activityAt: row.latestMessageAt,
    unread: activity.hasUnreadMessages,
    snoozedUntil: row.snoozedUntil ?? null,
    woken: row.woken === true,
    idle: row.idle === true,
    canManage: row.canManage ?? false,
    canPrefer: row.canPrefer ?? false,
    followsParent: row.followsParent === true,
    placeholderParentId: row.placeholderParentRowId ?? null,
  };
}

/**
 * Projects a paged canonical `NavigationSidebarSource` directly onto the
 * existing `LoroSidebar` / `SidebarPinnedSections` / `SidebarUpdatedSessionList`
 * / `SessionList` props with zero `SessionMeta[]` materialization.
 */
export function buildCanonicalSidebarProjection(
  navigation: NavigationSidebarSource,
  excludedSessionIds?: ReadonlyMap<string, unknown> | ReadonlySet<string>
): CanonicalSidebarProjection {
  const isExcludedSession = (id: string) =>
    excludedSessionIds !== undefined && excludedSessionIds.has(id);
  const activeLayout = navigation.layoutRevision;
  const groups = navigation.isInvalidated ? [] : (navigation.groups?.items ?? []);

  const pinnedSections: SidebarPinnedSection[] = [];
  const pinnedItems: SidebarUpdatedItem[] = [];
  const pinnedHasMore: Record<string, boolean> = {};
  const pinnedRevealedRowsOverride: Record<string, number> = {};
  const groupKeyByPinSectionKey: Record<string, string> = {};

  const updatedItems: SidebarUpdatedItem[] = [];
  const updatedById = new Map<string, SidebarUpdatedItem>();
  const placeholderParents = new Map<string, SidebarUpdatedItem>();
  const focusRows: StatusViewRow[] = [];
  const laterRows: StatusViewRow[] = [];
  const settledRows: StatusViewRow[] = [];
  const updatedHasMoreByBucket: Partial<Record<SidebarUpdatedBucketKey, boolean>> = {};
  const updatedRevealedRowsOverride: Partial<Record<SidebarUpdatedBucketKey, number>> = {};
  const bucketCountByKey: Partial<Record<SidebarUpdatedBucketKey, CanonicalSidebarBucketCount>> =
    {};
  const groupKeyByBucket: Partial<Record<SidebarUpdatedBucketKey, string>> = {};

  const workspaceLocalProjectSessionsByKey = new Map<string, SessionMeta[]>();
  const localProjectGroups: NavGroupRow[] = [];
  const localProjectGroupsByKey: Record<string, NavGroupRow> = {};
  const localProjectHasMoreByKey: Record<string, boolean> = {};
  const localProjectGroupKeyByProjectKey: Record<string, string> = {};

  const workspaceRepos: SessionListRepoState[] = [];
  const workspaceProjectGroups: SessionListProjectGroupState[] = [];
  const workspaceRepoSessions: SessionListRow[] = [];
  const workspaceChatSessions: SessionListRow[] = [];

  let hasUnread = false;
  let hasAnyGroups = false;
  const navRowById = new Map<string, NavSessionRow>();
  const pinSectionIdBySessionId = new Map<string, string | null>();
  const unreadItems: Array<{ id: string; latestMessageAt: number }> = [];
  const seenUnreadIds = new Set<string>();
  const recordCanonicalRow = (row: NavSessionRow, pinSectionId?: string | null) => {
    if (row.placeholderForId != null) return;
    if (!navRowById.has(row.id)) navRowById.set(row.id, row);
    if (pinSectionId !== undefined) pinSectionIdBySessionId.set(row.id, pinSectionId);
    const activity = navRowEffectiveActivity(row);
    if (activity.hasUnreadMessages) {
      hasUnread = true;
      if (!seenUnreadIds.has(row.id)) {
        seenUnreadIds.add(row.id);
        unreadItems.push({ id: row.id, latestMessageAt: row.latestMessageAt });
      }
    }
  };

  const getValidRootsSlice = (groupKey: string): NavSliceState<NavSessionRow> | null => {
    const slice = navigation.rootsByGroup[groupKey];
    if (!slice) return null;
    if (activeLayout !== null && slice.layoutRevision !== activeLayout) return null;
    return slice;
  };

  const collectItemsWithChildren = (
    rows: readonly NavSessionRow[],
    into: SidebarUpdatedItem[],
    seen: Set<string>,
    pinSectionId?: string | null
  ) => {
    for (const row of rows) {
      if (row.placeholderForId != null) {
        placeholderParents.set(row.placeholderForId, navSessionRowToSidebarUpdatedItem(row));
        continue;
      }
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      if (row.hasUnreadMessages) hasUnread = true;
      recordCanonicalRow(row, pinSectionId);
      const mapped = navSessionRowToSidebarUpdatedItem(row);
      into.push(mapped);
      updatedById.set(row.id, mapped);

      const childSlice = navigation.childrenByParent[row.id];
      if (
        row.hasChildren &&
        childSlice &&
        (activeLayout === null || childSlice.layoutRevision === activeLayout)
      ) {
        collectItemsWithChildren(childSlice.items, into, seen, pinSectionId);
      }
    }
  };

  const seenUpdatedIds = new Set<string>();
  const seenPinnedIds = new Set<string>();

  for (const group of groups) {
    const rootsSlice = getValidRootsSlice(group.key);
    const rawRootRows = rootsSlice?.items ?? [];
    const rootRows = excludedSessionIds
      ? rawRootRows.filter((row) => row.placeholderForId != null || !isExcludedSession(row.id))
      : rawRootRows;
    const excludedCount = rawRootRows.length - rootRows.length;
    const effectiveGroupCount = Math.max(0, group.count - excludedCount);
    if (effectiveGroupCount > 0) hasAnyGroups = true;
    if (group.hasUnread && excludedCount === 0) hasUnread = true;

    if (group.kind === 'pinned' || group.kind === 'pinSection') {
      const sectionId = group.kind === 'pinned' ? null : (group.pinSectionId ?? group.key);
      const sectionKey = pinSectionKey(sectionId);
      groupKeyByPinSectionKey[sectionKey] = group.key;
      const sectionItems: SidebarUpdatedItem[] = [];
      collectItemsWithChildren(rootRows, sectionItems, seenPinnedIds, sectionId);
      pinnedSections.push({ id: sectionId, name: group.label, items: sectionItems });
      for (const item of sectionItems) pinnedItems.push(item);
      if (rootsSlice?.hasAfter) pinnedHasMore[sectionKey] = true;
      if (sectionItems.length > MAX_VISIBLE_SESSIONS) {
        pinnedRevealedRowsOverride[sectionKey] = sectionItems.length;
      }
      continue;
    }

    if (
      group.kind === 'focus' ||
      group.kind === 'later' ||
      group.kind === 'settled' ||
      group.kind === 'recent'
    ) {
      const bucketKey: SidebarUpdatedBucketKey = group.kind === 'recent' ? 'all' : group.kind;
      bucketCountByKey[bucketKey] = { count: effectiveGroupCount, countKind: group.countKind };
      groupKeyByBucket[bucketKey] = group.key;
      const bucketItems: SidebarUpdatedItem[] = [];
      collectItemsWithChildren(rootRows, bucketItems, seenUpdatedIds);
      for (const item of bucketItems) updatedItems.push(item);
      if (rootsSlice?.hasAfter) updatedHasMoreByBucket[bucketKey] = true;
      if (bucketItems.length > 0) {
        updatedRevealedRowsOverride[bucketKey] = bucketItems.length;
      }
      if (group.kind === 'focus' || group.kind === 'later' || group.kind === 'settled') {
        const tier: StatusViewRowTier = group.kind;
        const targetRows =
          group.kind === 'focus' ? focusRows : group.kind === 'later' ? laterRows : settledRows;
        const visited = new Set<string>();
        for (const row of rootRows) {
          if (row.placeholderForId != null || visited.has(row.id)) continue;
          targetRows.push(
            navSessionRowToStatusViewRow(
              row,
              tier,
              navigation.childrenByParent,
              activeLayout,
              visited
            )
          );
        }
      }
      continue;
    }

    if (group.kind === 'localProject' && group.machineId && group.localProjectId) {
      const projectKey = `${group.machineId}:${group.localProjectId}`;
      localProjectGroups.push(group);
      localProjectGroupsByKey[projectKey] = group;
      localProjectGroupKeyByProjectKey[projectKey] = group.key;
      if (rootsSlice?.hasAfter) localProjectHasMoreByKey[projectKey] = true;

      const projectSessions: SessionMeta[] = [];
      const seenLocalIds = new Set<string>();
      const collectLocalRows = (rows: readonly NavSessionRow[]) => {
        for (const row of rows) {
          if (row.placeholderForId != null || seenLocalIds.has(row.id)) continue;
          seenLocalIds.add(row.id);
          if (row.hasUnreadMessages) hasUnread = true;
          recordCanonicalRow(row);
          projectSessions.push(navSessionRowToLocalProjectSessionMeta(row, group));
          const childSlice = navigation.childrenByParent[row.id];
          if (
            row.hasChildren &&
            childSlice &&
            (activeLayout === null || childSlice.layoutRevision === activeLayout)
          ) {
            collectLocalRows(childSlice.items);
          }
        }
      };
      collectLocalRows(rootRows);
      workspaceLocalProjectSessionsByKey.set(projectKey, projectSessions);
      continue;
    }

    if (group.kind === 'repo' && group.repoFullName) {
      workspaceRepos.push({
        repoFullName: group.repoFullName,
        collapsed: !navigation.expandedGroups.has(group.key),
      });
      for (const row of rootRows) {
        if (row.placeholderForId != null) continue;
        if (row.hasUnreadMessages) hasUnread = true;
        recordCanonicalRow(row);
        workspaceRepoSessions.push(navSessionRowToSessionListRow(row));
      }
      continue;
    }

    if (group.kind === 'projectGroup') {
      workspaceProjectGroups.push({
        projectId: group.key,
        name: group.label,
        collapsed: !navigation.expandedGroups.has(group.key),
      });
      for (const row of rootRows) {
        if (row.placeholderForId != null) continue;
        if (row.hasUnreadMessages) hasUnread = true;
        recordCanonicalRow(row);
        workspaceRepoSessions.push(navSessionRowToSessionListRow(row));
      }
      continue;
    }

    if (group.kind === 'chats') {
      for (const row of rootRows) {
        if (row.placeholderForId != null) continue;
        if (row.hasUnreadMessages) hasUnread = true;
        recordCanonicalRow(row);
        workspaceChatSessions.push(navSessionRowToSessionListRow(row));
      }
    }
  }

  return {
    pinnedSections,
    pinnedItems,
    pinnedHasMore,
    pinnedRevealedRowsOverride,
    updatedItems,
    statusTiers: {
      focus: focusRows,
      later: laterRows,
      settled: settledRows,
      placeholderParents,
    },
    updatedHasMoreByBucket,
    updatedRevealedRowsOverride,
    bucketCountByKey,
    groupKeyByBucket,
    groupKeyByPinSectionKey,
    workspaceLocalProjectSessionsByKey,
    localProjectGroups,
    localProjectGroupsByKey,
    localProjectHasMoreByKey,
    localProjectGroupKeyByProjectKey,
    workspaceRepos,
    workspaceProjectGroups,
    workspaceRepoSessions,
    workspaceChatSessions,
    hasUnread,
    hasAnyGroups,
    unreadItems,
    navRowById,
    pinSectionIdBySessionId,
  };
}

export function navSessionRowToSharingMeta(row: NavSessionRow): SessionMeta {
  return {
    id: row.id as SessionId,
    machineId: (row.machineId ?? '') as MachineId,
    userId: row.owner?.id ?? '',
    ...(row.localProjectId
      ? {
          project: { kind: 'local' as const, localProjectId: row.localProjectId as LocalProjectId },
        }
      : {}),
    ...(row.openedBySessionId ? { openedBySessionId: row.openedBySessionId as SessionId } : {}),
    ...(row.openerRootSessionId
      ? { openerRootSessionId: row.openerRootSessionId as SessionId }
      : {}),
  } as unknown as SessionMeta;
}

export interface CanonicalSidebarOverlay {
  readonly onlineMachineIds?: ReadonlySet<string>;
  readonly liveSessionStatuses?: ReadonlyMap<string, { readonly type?: string }>;
  readonly isRowVisible?: (row: NavSessionRow) => boolean;
}

export function applyCanonicalSidebarSharing(
  projection: CanonicalSidebarProjection,
  sharingById: ReadonlyMap<string, SessionSharingState>,
  overlay?: CanonicalSidebarOverlay
): CanonicalSidebarProjection {
  const onlineMachineIds = overlay?.onlineMachineIds;
  const liveSessionStatuses = overlay?.liveSessionStatuses;
  const isRowVisible = overlay?.isRowVisible;
  if (
    sharingById.size === 0 &&
    !onlineMachineIds &&
    (!liveSessionStatuses || liveSessionStatuses.size === 0) &&
    !isRowVisible
  ) {
    return projection;
  }

  let hiddenIds: Set<string> | null = null;
  if (isRowVisible) {
    for (const [id, row] of projection.navRowById) {
      if (!isRowVisible(row)) {
        hiddenIds ??= new Set();
        hiddenIds.add(id);
      }
    }
  }

  let changed = false;
  const mapUpdated = (items: SidebarUpdatedItem[]): SidebarUpdatedItem[] => {
    let localChanged = false;
    const next: SidebarUpdatedItem[] = [];
    for (const item of items) {
      if (hiddenIds?.has(item.id)) {
        localChanged = true;
        continue;
      }
      const sharing = sharingById.get(item.id);
      const navRow = projection.navRowById.get(item.id);
      const machineId = item.machineId ?? navRow?.machineId;
      const nextOffline =
        onlineMachineIds && machineId ? !onlineMachineIds.has(machineId) : item.isOffline;
      const liveStatus = liveSessionStatuses?.get(item.id);
      const nextWorking = liveStatus != null ? true : item.isWorking;
      const nextWaiting =
        liveStatus?.type === 'requestPermission' ? true : item.isWaitingPermission;
      if (
        (!sharing || sharing === item.sharing) &&
        nextOffline === item.isOffline &&
        nextWorking === item.isWorking &&
        nextWaiting === item.isWaitingPermission
      ) {
        next.push(item);
        continue;
      }
      localChanged = true;
      next.push({
        ...item,
        ...(sharing ? { sharing } : {}),
        ...(nextOffline !== undefined ? { isOffline: nextOffline } : {}),
        ...(nextWorking !== undefined ? { isWorking: nextWorking } : {}),
        ...(nextWaiting !== undefined ? { isWaitingPermission: nextWaiting } : {}),
      });
    }
    if (localChanged) changed = true;
    return localChanged ? next : items;
  };
  const mapList = (rows: SessionListRow[]): SessionListRow[] => {
    let localChanged = false;
    const next: SessionListRow[] = [];
    for (const row of rows) {
      if (hiddenIds?.has(row.sessionId)) {
        localChanged = true;
        continue;
      }
      const sharing = sharingById.get(row.sessionId);
      const navRow = projection.navRowById.get(row.sessionId);
      const machineId = row.machineId ?? navRow?.machineId;
      const nextOffline =
        onlineMachineIds && machineId ? !onlineMachineIds.has(machineId) : row.isOffline;
      const liveStatus = liveSessionStatuses?.get(row.sessionId);
      const nextWorking = liveStatus != null ? true : row.isWorking;
      const nextWaiting = liveStatus?.type === 'requestPermission' ? true : row.isWaitingPermission;
      if (
        (!sharing || sharing === row.sharing) &&
        nextOffline === row.isOffline &&
        nextWorking === row.isWorking &&
        nextWaiting === row.isWaitingPermission
      ) {
        next.push(row);
        continue;
      }
      localChanged = true;
      next.push({
        ...row,
        ...(sharing ? { sharing } : {}),
        isOffline: nextOffline,
        isWorking: nextWorking,
        isWaitingPermission: nextWaiting,
      });
    }
    if (localChanged) changed = true;
    return localChanged ? next : rows;
  };
  const filterStatusRows = (rows: readonly StatusViewRow[]): StatusViewRow[] => {
    if (!hiddenIds) return rows as StatusViewRow[];
    let localChanged = false;
    const next: StatusViewRow[] = [];
    for (const row of rows) {
      if (hiddenIds.has(row.id)) {
        localChanged = true;
        continue;
      }
      const nextChildren = filterStatusRows(row.children);
      if (nextChildren !== row.children) {
        localChanged = true;
        next.push({ ...row, children: nextChildren });
      } else {
        next.push(row);
      }
    }
    if (localChanged) changed = true;
    return localChanged ? next : (rows as StatusViewRow[]);
  };

  const pinnedSections = projection.pinnedSections.map((section) => {
    const items = mapUpdated(section.items);
    return items === section.items ? section : { ...section, items };
  });
  const pinnedItems = mapUpdated(projection.pinnedItems);
  const updatedItems = mapUpdated(projection.updatedItems);
  const workspaceRepoSessions = mapList(projection.workspaceRepoSessions);
  const workspaceChatSessions = mapList(projection.workspaceChatSessions);

  let workspaceLocalProjectSessionsByKey = projection.workspaceLocalProjectSessionsByKey;
  if (hiddenIds) {
    let localMapChanged = false;
    const nextMap = new Map<string, SessionMeta[]>();
    for (const [key, list] of projection.workspaceLocalProjectSessionsByKey) {
      const filtered = list.filter((s) => !hiddenIds!.has(s.id));
      if (filtered.length !== list.length) localMapChanged = true;
      nextMap.set(key, filtered);
    }
    if (localMapChanged) {
      changed = true;
      workspaceLocalProjectSessionsByKey = nextMap;
    }
  }

  let unreadItems = projection.unreadItems;
  let hasUnread = projection.hasUnread;
  if (hiddenIds) {
    const filteredUnread = projection.unreadItems.filter((item) => !hiddenIds!.has(item.id));
    if (filteredUnread.length !== projection.unreadItems.length) {
      changed = true;
      unreadItems = filteredUnread;
      hasUnread = filteredUnread.length > 0;
    }
  }

  const nextFocus = filterStatusRows(projection.statusTiers.focus);
  const nextLater = filterStatusRows(projection.statusTiers.later);
  const nextSettled = filterStatusRows(projection.statusTiers.settled);
  const statusTiers =
    nextFocus === projection.statusTiers.focus &&
    nextLater === projection.statusTiers.later &&
    nextSettled === projection.statusTiers.settled
      ? projection.statusTiers
      : {
          ...projection.statusTiers,
          focus: nextFocus,
          later: nextLater,
          settled: nextSettled,
        };

  if (!changed) return projection;
  return {
    ...projection,
    pinnedSections,
    pinnedItems,
    updatedItems,
    statusTiers,
    workspaceLocalProjectSessionsByKey,
    workspaceRepoSessions,
    workspaceChatSessions,
    unreadItems,
    hasUnread,
  };
}

/**
 * Projects a canonical sidebar snapshot into the `StatusViewLayoutInput` used
 * by `planStatusViewCommand` and drop-neighbor helpers when `useVisibleSessionMetas`
 * is disabled on the canonical navigation path.
 */
export function buildCanonicalStatusViewInput(
  projection: CanonicalSidebarProjection,
  options: {
    readonly sections: readonly PinSection[];
    readonly sectionsLoaded: boolean;
    readonly canManageSections: boolean;
    readonly nowMs: number;
  }
): StatusViewLayoutInput {
  const sessions: StatusViewSession[] = [];
  for (const row of projection.navRowById.values()) {
    const pinSectionId = projection.pinSectionIdBySessionId.has(row.id)
      ? (projection.pinSectionIdBySessionId.get(row.id) ?? null)
      : null;
    sessions.push({
      id: row.id,
      title: row.title,
      lastMessageAt: typeof row.latestMessageAt === 'number' ? row.latestMessageAt : null,
      activityAt: typeof row.latestMessageAt === 'number' ? row.latestMessageAt : null,
      lastReadAt: typeof row.lastReadAt === 'number' ? row.lastReadAt : null,
      isPinned: row.isPinned === true,
      pinSectionId,
      orderKey: row.orderKey ?? null,
      snoozedUntil: typeof row.snoozedUntil === 'number' ? row.snoozedUntil : null,
      settledAt: typeof row.settledAt === 'number' ? row.settledAt : null,
      focusRestoredAt: typeof row.focusRestoredAt === 'number' ? row.focusRestoredAt : null,
      openedById: row.openedByRowSessionId ?? row.openedBySessionId ?? null,
      isWorking: row.isWorking === true,
      isWaitingPermission: row.isWaitingPermission === true,
      canManage: row.canManage ?? options.canManageSections,
      canPrefer: row.canPrefer ?? true,
    });
  }
  return {
    sessions,
    sections: [...options.sections],
    sectionsLoaded: options.sectionsLoaded,
    canManageSections: options.canManageSections,
    nowMs: options.nowMs,
  };
}
