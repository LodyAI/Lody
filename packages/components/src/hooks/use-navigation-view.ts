import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  GitHostKind,
  LocalProjectHistoryProvider,
  PrDisplayStatus,
  SessionHistoryBackendKind,
  SessionPullRequestCiState,
  SessionPullRequestReadiness,
} from '@lody/shared';
import { isCanonicalUnsupportedError } from '@/providers/canonical-app-server-registry';
import type { SessionSharingState } from '@/lib/session-sharing';
import type {
  SidebarUpdatedItem,
  SidebarUpdatedItemKind,
} from '@/components/sidebar-updated-session-list';

/** Hard ceiling matching `specs/rust-app-server-views.md` page bounds. */
export const NAVIGATION_MAX_PAGE_LIMIT = 128;
export const DEFAULT_NAVIGATION_PAGE_LIMIT = 50;

/** Canonical `Query::Navigation` scope. */
export type NavigationScope = 'mine' | 'team';

/** Canonical `Query::Navigation` grouping mode. */
export type NavigationGroupBy = 'status' | 'recent' | 'project' | 'localTime';

/** Canonical `Query::Navigation` archive sort order. */
export type ArchiveSort = 'updatedDesc' | 'updatedAsc' | 'titleAsc';

/** Canonical `Query::Navigation` list selector. */
export type NavigationList =
  | {
      readonly kind: 'active';
      readonly scope: NavigationScope;
      readonly owners?: readonly string[];
      readonly machines?: readonly string[];
      readonly projects?: readonly string[];
      readonly groupBy: NavigationGroupBy;
      readonly zone: string;
      readonly search?: string;
    }
  | {
      readonly kind: 'archive';
      readonly scope: NavigationScope;
      readonly projectGroup: string;
      readonly search?: string;
      readonly sort: ArchiveSort;
    };

/** Canonical `Query::Navigation` part selector. */
export type NavigationPart =
  | { readonly kind: 'groups' }
  | { readonly kind: 'roots'; readonly group: string; readonly layout: number }
  | { readonly kind: 'children'; readonly parent: string; readonly layout: number }
  | { readonly kind: 'locate'; readonly sessionId: string; readonly layout?: number };

export type NavGroupKind =
  | 'pinned'
  | 'pinSection'
  | 'focus'
  | 'later'
  | 'settled'
  | 'recent'
  | 'localProject'
  | 'projectGroup'
  | 'repo'
  | 'chats'
  | 'localTime'
  | 'archive';

export type NavCountKind = 'exact' | 'atLeast';

export interface NavTabSummary {
  readonly count: number;
  readonly waitingPermissionCount?: number;
  readonly workingCount?: number;
  readonly failedCount?: number;
  readonly failedTurnCount?: number;
  readonly unreadCount?: number;
}

export interface NavFoldedActivity {
  readonly failed: number;
  readonly waiting: number;
  readonly working: number;
  readonly sending: number;
  readonly failedTurn: number;
  readonly unread: number;
}

export interface NavPrSummary {
  readonly status?: PrDisplayStatus | null;
  readonly ciState?: SessionPullRequestCiState | null;
  readonly readiness?: SessionPullRequestReadiness | null;
  readonly number?: number | null;
  readonly url?: string | null;
}

export interface NavDiffStats {
  readonly addedLines: number;
  readonly deletedLines: number;
}

export interface NavOwner {
  readonly id?: string | null;
  readonly name?: string | null;
  readonly image?: string | null;
}

export interface NavGroupRow {
  readonly key: string;
  readonly kind: NavGroupKind;
  readonly label: string;
  readonly count: number;
  readonly countKind: NavCountKind;
  readonly collapsedByDefault?: boolean;
  readonly machineId?: string | null;
  readonly localProjectId?: string | null;
  readonly repoFullName?: string | null;
  readonly pinSectionId?: string | null;
  readonly orderKey?: string | null;
  readonly hasWaitingPermission?: boolean;
  readonly hasUnread?: boolean;
  readonly canManage?: boolean;
}

export interface NavSessionRow {
  readonly id: string;
  readonly kind: SidebarUpdatedItemKind;
  readonly title: string;
  readonly groupKey: string;
  readonly sectionLabel?: string | null;
  readonly subtitle?: string | null;
  readonly repoFullName?: string | null;
  readonly repoProvider?: GitHostKind | null;
  readonly branchName?: string | null;
  readonly machineId?: string | null;
  readonly machineName?: string | null;
  readonly localProjectId?: string | null;
  readonly historyBackend?: SessionHistoryBackendKind;
  readonly latestMessageAt: number;
  readonly openedBySessionId?: string | null;
  readonly openerRootSessionId?: string | null;
  readonly openedByRowSessionId?: string | null;
  readonly hasChildren: boolean;
  readonly childCount?: number;
  readonly childCountKind?: NavCountKind;
  readonly isPinned?: boolean;
  readonly followsParent?: boolean;
  readonly placeholderForId?: string | null;
  readonly placeholderParentRowId?: string | null;
  readonly orderKey?: string | null;
  readonly snoozedUntil?: number | null;
  readonly settledAt?: number | null;
  readonly focusRestoredAt?: number | null;
  readonly lastReadAt?: number | null;
  readonly isWorking?: boolean;
  readonly hasUnreadMessages?: boolean;
  readonly isOffline?: boolean;
  readonly isWaitingPermission?: boolean;
  readonly hasFailedTurn?: boolean;
  readonly deliveryStalled?: boolean;
  readonly woken?: boolean;
  readonly idle?: boolean;
  readonly tabSummary?: NavTabSummary | null;
  readonly foldedActivity?: NavFoldedActivity | null;
  readonly pr?: NavPrSummary | null;
  readonly diffStats?: NavDiffStats | null;
  readonly owner?: NavOwner | null;
  readonly isWorktree?: boolean;
  readonly externalHistoryProvider?: LocalProjectHistoryProvider | null;
  readonly sharing?: SessionSharingState;
  readonly projectGroup?: boolean;
  readonly canManage?: boolean;
  readonly canPrefer?: boolean;
  readonly readOnly?: boolean;
}

export interface NavLocateRow {
  readonly sessionId: string;
  readonly groupKey: string;
  readonly parentId: string | null;
  readonly layoutRevision: number;
  readonly isPlaceholder?: boolean;
}

export interface NavPage<T> {
  readonly layoutRevision: number;
  readonly items: readonly T[];
  readonly after: string | null;
  readonly hasAfter: boolean;
  readonly consistency?: 'snapshot' | 'live';
  readonly scopeId?: number;
}

export type NavigationWatchEvent<T> =
  | { readonly kind: 'snapshot'; readonly page: NavPage<T> }
  | { readonly kind: 'replace'; readonly page: NavPage<T> }
  | { readonly kind: 'upsert'; readonly layoutRevision: number; readonly items: readonly T[] }
  | { readonly kind: 'remove'; readonly layoutRevision: number; readonly ids: readonly string[] }
  | { readonly kind: 'layoutChanged'; readonly layoutRevision: number }
  | { readonly kind: 'invalidated'; readonly scopeId?: number; readonly reason?: string }
  | { readonly kind: 'closed'; readonly reason?: string };

export interface NavigationWatchHandle {
  close(): void | Promise<void>;
}

export type NavigationMoveTarget =
  | { readonly area: 'focus' }
  | { readonly area: 'pinned'; readonly sectionId: string | null };

/**
 * Injected canonical `Query::Navigation` transport over `view/watch`,
 * `view/read`, and `watch/close` (zero `client/execute`, zero `SessionMeta[]`).
 */
export interface CanonicalNavigationTransport {
  watchGroups(
    params: { readonly list: NavigationList; readonly limit: number },
    onEvent: (event: NavigationWatchEvent<NavGroupRow>) => void
  ): Promise<NavigationWatchHandle>;
  watchRoots(
    params: {
      readonly list: NavigationList;
      readonly part: { readonly kind: 'roots'; readonly group: string; readonly layout: number };
      readonly limit: number;
    },
    onEvent: (event: NavigationWatchEvent<NavSessionRow>) => void
  ): Promise<NavigationWatchHandle>;
  watchChildren(
    params: {
      readonly list: NavigationList;
      readonly part: {
        readonly kind: 'children';
        readonly parent: string;
        readonly layout: number;
      };
      readonly limit: number;
    },
    onEvent: (event: NavigationWatchEvent<NavSessionRow>) => void
  ): Promise<NavigationWatchHandle>;
  readMoreGroups(params: {
    readonly list: NavigationList;
    readonly layout: number;
    readonly after: string;
    readonly limit: number;
  }): Promise<NavPage<NavGroupRow>>;
  readMoreRoots(params: {
    readonly list: NavigationList;
    readonly part: { readonly kind: 'roots'; readonly group: string; readonly layout: number };
    readonly after: string;
    readonly limit: number;
  }): Promise<NavPage<NavSessionRow>>;
  readMoreChildren(params: {
    readonly list: NavigationList;
    readonly part: {
      readonly kind: 'children';
      readonly parent: string;
      readonly layout: number;
    };
    readonly after: string;
    readonly limit: number;
  }): Promise<NavPage<NavSessionRow>>;
  locate(params: {
    readonly list: NavigationList;
    readonly part: {
      readonly kind: 'locate';
      readonly sessionId: string;
      readonly layout?: number;
    };
  }): Promise<NavLocateRow | null>;
  moveSession(sessionId: string, to: NavigationMoveTarget, beforeId: string | null): Promise<void>;
  moveSection(sectionId: string, beforeId: string | null): Promise<void>;
}

export interface NavSliceState<T> {
  readonly layoutRevision: number;
  readonly items: readonly T[];
  readonly after: string | null;
  readonly hasAfter: boolean;
  readonly isLoadingMore: boolean;
}

export interface NavigationSidebarSource {
  readonly groups: NavSliceState<NavGroupRow> | null;
  readonly rootsByGroup: Readonly<Record<string, NavSliceState<NavSessionRow>>>;
  readonly childrenByParent: Readonly<Record<string, NavSliceState<NavSessionRow>>>;
  readonly layoutRevision: number | null;
  readonly expandedGroups: ReadonlySet<string>;
  readonly expandedParents: ReadonlySet<string>;
  readonly isInvalidated: boolean;
  readonly isLoading: boolean;
  readonly error: unknown;
  setGroupExpanded(groupKey: string, expanded: boolean): void;
  toggleGroup(groupKey: string): void;
  setParentExpanded(parentId: string, expanded: boolean): void;
  toggleParent(parentId: string): void;
  loadMoreGroups(): Promise<void>;
  loadMoreRoots(groupKey: string): Promise<void>;
  loadMoreChildren(parentId: string): Promise<void>;
  locate(sessionId: string): Promise<NavLocateRow | null>;
  moveSession(sessionId: string, to: NavigationMoveTarget, beforeId: string | null): Promise<void>;
  moveSection(sectionId: string, beforeId: string | null): Promise<void>;
}

export type NavigationSidebarUpdatedItem = SidebarUpdatedItem & {
  placeholderForId?: string | null;
  woken?: boolean;
  idle?: boolean;
  tabSummary?: NavTabSummary | null;
  foldedActivity?: NavFoldedActivity | null;
  pr?: NavPrSummary | null;
  diffStats?: NavDiffStats | null;
  canManage?: boolean;
  canPrefer?: boolean;
  readOnly?: boolean;
};

export function navRowEffectiveActivity(row: NavSessionRow): {
  readonly isWorking: boolean;
  readonly isWaitingPermission: boolean;
  readonly hasUnreadMessages: boolean;
} {
  return {
    isWorking: row.isWorking === true || (row.tabSummary?.workingCount ?? 0) > 0,
    isWaitingPermission:
      row.isWaitingPermission === true || (row.tabSummary?.waitingPermissionCount ?? 0) > 0,
    hasUnreadMessages: row.hasUnreadMessages === true || (row.tabSummary?.unreadCount ?? 0) > 0,
  };
}

/**
 * Maps a canonical `NavSessionRow` directly onto `SidebarUpdatedItem` without
 * any `SessionMeta` cache lookup.
 */
export function navSessionRowToSidebarUpdatedItem(
  row: NavSessionRow
): NavigationSidebarUpdatedItem {
  const sectionLabel = row.sectionLabel ?? '';
  const activity = navRowEffectiveActivity(row);
  const item: NavigationSidebarUpdatedItem = {
    id: row.id,
    kind: row.kind,
    title: row.title,
    sectionLabel,
    latestMessageAt: row.latestMessageAt,
    ...(row.subtitle !== undefined ? { subtitle: row.subtitle } : {}),
    ...(row.repoFullName !== undefined ? { repoFullName: row.repoFullName } : {}),
    ...(row.repoProvider !== undefined ? { repoProvider: row.repoProvider } : {}),
    ...(row.branchName !== undefined ? { branchName: row.branchName } : {}),
    ...(row.machineName !== undefined ? { machineName: row.machineName } : {}),
    ...(row.historyBackend !== undefined ? { historyBackend: row.historyBackend } : {}),
    ...(row.openedBySessionId !== undefined ? { openedBySessionId: row.openedBySessionId } : {}),
    ...(row.openerRootSessionId !== undefined
      ? { openerRootSessionId: row.openerRootSessionId }
      : {}),
    ...(row.openedByRowSessionId !== undefined
      ? { openedByRowSessionId: row.openedByRowSessionId }
      : {}),
    ...(row.isPinned !== undefined ? { isPinned: row.isPinned } : {}),
    ...(row.followsParent !== undefined ? { followsParent: row.followsParent } : {}),
    ...(row.placeholderParentRowId != null
      ? { placeholderParentRowId: row.placeholderParentRowId }
      : {}),
    ...(row.orderKey !== undefined ? { orderKey: row.orderKey } : {}),
    ...(row.snoozedUntil !== undefined ? { snoozedUntil: row.snoozedUntil } : {}),
    ...(row.settledAt !== undefined ? { settledAt: row.settledAt } : {}),
    ...(row.focusRestoredAt !== undefined ? { focusRestoredAt: row.focusRestoredAt } : {}),
    ...(row.lastReadAt !== undefined ? { lastReadAt: row.lastReadAt } : {}),
    ...(activity.isWorking || row.isWorking !== undefined ? { isWorking: activity.isWorking } : {}),
    ...(activity.hasUnreadMessages || row.hasUnreadMessages !== undefined
      ? { hasUnreadMessages: activity.hasUnreadMessages }
      : {}),
    ...(row.isOffline !== undefined ? { isOffline: row.isOffline } : {}),
    ...(activity.isWaitingPermission || row.isWaitingPermission !== undefined
      ? { isWaitingPermission: activity.isWaitingPermission }
      : {}),
    ...(row.hasFailedTurn !== undefined ? { hasFailedTurn: row.hasFailedTurn } : {}),
    ...(row.deliveryStalled !== undefined ? { deliveryStalled: row.deliveryStalled } : {}),
    ...(row.isWorktree !== undefined ? { isWorktree: row.isWorktree } : {}),
    ...(row.externalHistoryProvider !== undefined
      ? { externalHistoryProvider: row.externalHistoryProvider }
      : {}),
    ...(row.sharing !== undefined ? { sharing: row.sharing } : {}),
    ...(row.projectGroup !== undefined ? { projectGroup: row.projectGroup } : {}),
    ...(row.placeholderForId !== undefined ? { placeholderForId: row.placeholderForId } : {}),
    ...(row.woken !== undefined ? { woken: row.woken } : {}),
    ...(row.idle !== undefined ? { idle: row.idle } : {}),
    ...(row.tabSummary !== undefined ? { tabSummary: row.tabSummary } : {}),
    ...(row.foldedActivity !== undefined ? { foldedActivity: row.foldedActivity } : {}),
    ...(row.pr !== undefined ? { pr: row.pr } : {}),
    ...(row.diffStats !== undefined ? { diffStats: row.diffStats } : {}),
    ...(row.owner !== undefined ? { owner: row.owner } : {}),
    ...(row.canManage !== undefined ? { canManage: row.canManage } : {}),
    ...(row.canPrefer !== undefined ? { canPrefer: row.canPrefer } : {}),
    ...(row.readOnly !== undefined ? { readOnly: row.readOnly } : {}),
  };

  if (row.pr) {
    item.prStatus = row.pr.status ?? null;
    item.prCiState = row.pr.ciState ?? null;
    item.prReadiness = row.pr.readiness ?? null;
    item.prNumber = row.pr.number ?? null;
    item.prUrl = row.pr.url ?? null;
  }
  if (row.diffStats) {
    item.addedLines = row.diffStats.addedLines;
    item.deletedLines = row.diffStats.deletedLines;
  }
  if (row.placeholderForId != null) {
    item.placeholderFor = {
      id: row.placeholderForId,
      kind: row.kind,
      title: row.title,
      sectionLabel,
      latestMessageAt: row.latestMessageAt,
    };
  }

  return item;
}

export interface UseNavigationViewOptions {
  readonly transport: CanonicalNavigationTransport | null;
  readonly list: NavigationList;
  readonly enabled?: boolean;
  readonly initialExpandedGroups?: Iterable<string>;
  readonly initialExpandedParents?: Iterable<string>;
  readonly pageSize?: number;
}

const MAX_STALE_LAYOUT_RESYNCS = 3;

function isStaleLayoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return code === 'stale' || code === -32004;
}

type ActiveWatchEntry = {
  epoch: number;
  layoutRevision: number;
  closed: boolean;
  handle: NavigationWatchHandle | null;
};

function clampPageLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return DEFAULT_NAVIGATION_PAGE_LIMIT;
  }
  return Math.max(1, Math.min(NAVIGATION_MAX_PAGE_LIMIT, Math.floor(limit)));
}

function serializeList(list: NavigationList): string {
  if (list.kind === 'active') {
    return JSON.stringify([
      'active',
      list.scope,
      list.owners ?? null,
      list.machines ?? null,
      list.projects ?? null,
      list.groupBy,
      list.zone,
      list.search ?? null,
    ]);
  }
  return JSON.stringify(['archive', list.scope, list.projectGroup, list.search ?? null, list.sort]);
}

function dedupeMerge<T>(
  existing: readonly T[],
  incoming: readonly T[],
  getId: (item: T) => string
): T[] {
  const result = existing.slice();
  const indexById = new Map<string, number>();
  for (let i = 0; i < result.length; i += 1) {
    indexById.set(getId(result[i]!), i);
  }
  for (const item of incoming) {
    const id = getId(item);
    const existingIndex = indexById.get(id);
    if (existingIndex !== undefined) {
      result[existingIndex] = item;
    } else {
      indexById.set(id, result.length);
      result.push(item);
    }
  }
  return result;
}

function safeClose(handle: NavigationWatchHandle | null): void {
  if (!handle) return;
  try {
    const maybePromise = handle.close();
    if (maybePromise && typeof maybePromise.then === 'function') {
      void maybePromise.catch(() => undefined);
    }
  } catch {
    // Watch teardown is best-effort after local invalidation/release.
  }
}

function closeEntry(entry: ActiveWatchEntry | undefined): void {
  if (!entry || entry.closed) return;
  entry.closed = true;
  const handle = entry.handle;
  entry.handle = null;
  safeClose(handle);
}

function omitKey<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

function collectParentsWithChildren(
  rootsByGroup: Readonly<Record<string, NavSliceState<NavSessionRow>>>,
  childrenByParent: Readonly<Record<string, NavSliceState<NavSessionRow>>>
): Set<string> {
  const parents = new Set<string>();
  for (const slice of Object.values(rootsByGroup)) {
    for (const row of slice.items) {
      if (row.hasChildren) parents.add(row.id);
    }
  }
  for (const slice of Object.values(childrenByParent)) {
    for (const row of slice.items) {
      if (row.hasChildren) parents.add(row.id);
    }
  }
  return parents;
}

export function useNavigationView({
  transport,
  list,
  enabled = true,
  initialExpandedGroups,
  initialExpandedParents,
  pageSize,
}: UseNavigationViewOptions): NavigationSidebarSource {
  const clampedLimit = clampPageLimit(pageSize);
  const listKey = useMemo(() => serializeList(list), [list]);
  const isActive = Boolean(transport) && enabled;

  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(
    () => new Set(initialExpandedGroups)
  );
  const [expandedParents, setExpandedParents] = useState<ReadonlySet<string>>(
    () => new Set(initialExpandedParents)
  );
  const [groups, setGroups] = useState<NavSliceState<NavGroupRow> | null>(null);
  const [rootsByGroup, setRootsByGroup] = useState<
    Readonly<Record<string, NavSliceState<NavSessionRow>>>
  >({});
  const [childrenByParent, setChildrenByParent] = useState<
    Readonly<Record<string, NavSliceState<NavSessionRow>>>
  >({});
  const [layoutRevision, setLayoutRevision] = useState<number | null>(null);
  const [isInvalidated, setIsInvalidated] = useState(false);
  const [isLoading, setIsLoading] = useState(isActive);
  const [error, setError] = useState<unknown>(null);
  const [resyncNonce, setResyncNonce] = useState(0);
  const [groupsReconnectTick, setGroupsReconnectTick] = useState(0);

  const listRef = useRef<NavigationList>(list);
  listRef.current = list;
  const transportRef = useRef<CanonicalNavigationTransport | null>(transport);
  transportRef.current = transport;

  const epochRef = useRef(0);
  const layoutRevisionRef = useRef<number | null>(null);
  const invalidatedRef = useRef(false);
  const mountedRef = useRef(true);
  const staleResyncCountRef = useRef(0);
  const resyncedLayoutRef = useRef<number | null>(null);
  const lastQueryKeyRef = useRef<string>('');
  const lastTransportRef = useRef<CanonicalNavigationTransport | null>(null);
  const lastEnabledRef = useRef<boolean>(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptRef = useRef(0);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const groupsWatchRef = useRef<ActiveWatchEntry | null>(null);
  const rootsWatchesRef = useRef<Map<string, ActiveWatchEntry>>(new Map());
  const childrenWatchesRef = useRef<Map<string, ActiveWatchEntry>>(new Map());

  const groupsStateRef = useRef<NavSliceState<NavGroupRow> | null>(null);
  groupsStateRef.current = groups;
  const rootsStateRef = useRef<Readonly<Record<string, NavSliceState<NavSessionRow>>>>({});
  rootsStateRef.current = rootsByGroup;
  const childrenStateRef = useRef<Readonly<Record<string, NavSliceState<NavSessionRow>>>>({});
  childrenStateRef.current = childrenByParent;
  const expandedGroupsRef = useRef<ReadonlySet<string>>(expandedGroups);
  expandedGroupsRef.current = expandedGroups;
  const expandedParentsRef = useRef<ReadonlySet<string>>(expandedParents);
  expandedParentsRef.current = expandedParents;

  const closeAllChildWatches = useCallback(() => {
    for (const entry of rootsWatchesRef.current.values()) {
      closeEntry(entry);
    }
    rootsWatchesRef.current.clear();
    for (const entry of childrenWatchesRef.current.values()) {
      closeEntry(entry);
    }
    childrenWatchesRef.current.clear();
  }, []);

  const closeAllWatches = useCallback(() => {
    if (groupsWatchRef.current) {
      closeEntry(groupsWatchRef.current);
      groupsWatchRef.current = null;
    }
    closeAllChildWatches();
  }, [closeAllChildWatches]);

  const handleInvalidated = useCallback(() => {
    clearReconnectTimer();
    if (invalidatedRef.current) return;
    invalidatedRef.current = true;
    epochRef.current += 1;
    layoutRevisionRef.current = null;
    closeAllWatches();
    groupsStateRef.current = null;
    rootsStateRef.current = {};
    childrenStateRef.current = {};
    if (!mountedRef.current) return;
    setGroups(null);
    setRootsByGroup({});
    setChildrenByParent({});
    setLayoutRevision(null);
    setIsInvalidated(true);
    setIsLoading(false);
  }, [clearReconnectTimer, closeAllWatches]);

  const handleWatchClosed = useCallback(
    (reason?: string) => {
      if (
        typeof reason === 'string' &&
        /\bunauthorized\b|\bforbidden\b|\boutside the window scope\b|\brevoked\b/i.test(reason)
      ) {
        handleInvalidated();
        return;
      }
      if (typeof reason === 'string' && /\bunsupported\b/i.test(reason)) {
        clearReconnectTimer();
        return;
      }
      if (!mountedRef.current || invalidatedRef.current || reconnectTimerRef.current !== null) {
        return;
      }
      const delays = [250, 750, 2_000, 5_000] as const;
      const delayMs =
        reason === 'scope_rebound'
          ? delays[0]
          : delays[Math.min(reconnectAttemptRef.current, delays.length - 1)]!;
      reconnectAttemptRef.current += 1;
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        if (!mountedRef.current || invalidatedRef.current) return;
        setResyncNonce((n) => n + 1);
      }, delayMs);
    },
    [clearReconnectTimer, handleInvalidated]
  );

  const applyLayoutChange = useCallback(
    (nextLayout: number) => {
      if (invalidatedRef.current) return;
      if (layoutRevisionRef.current === nextLayout) return;
      if (resyncedLayoutRef.current !== null && resyncedLayoutRef.current !== nextLayout) {
        staleResyncCountRef.current = 0;
        resyncedLayoutRef.current = null;
      }
      closeAllChildWatches();
      layoutRevisionRef.current = nextLayout;
      rootsStateRef.current = {};
      childrenStateRef.current = {};
      if (!mountedRef.current) return;
      setRootsByGroup({});
      setChildrenByParent({});
      setLayoutRevision(nextLayout);
    },
    [closeAllChildWatches]
  );

  const requestStaleLayoutResync = useCallback(
    (staleLayout: number, err: unknown) => {
      if (!mountedRef.current || invalidatedRef.current) return;
      if (layoutRevisionRef.current !== staleLayout) return;
      if (resyncedLayoutRef.current === staleLayout) return;
      if (staleResyncCountRef.current >= MAX_STALE_LAYOUT_RESYNCS) {
        setError(err);
        return;
      }
      staleResyncCountRef.current += 1;
      resyncedLayoutRef.current = staleLayout;
      closeAllChildWatches();
      rootsStateRef.current = {};
      childrenStateRef.current = {};
      setRootsByGroup({});
      setChildrenByParent({});
      setResyncNonce((n) => n + 1);
    },
    [closeAllChildWatches]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      closeAllWatches();
    };
  }, [closeAllWatches]);

  // Mount exactly 1 bounded watch on NavigationPart::Groups per active list/transport.
  useEffect(() => {
    const queryKey = `${listKey}\0${clampedLimit}`;
    const queryChanged =
      lastQueryKeyRef.current !== queryKey ||
      lastTransportRef.current !== transport ||
      lastEnabledRef.current !== enabled;
    const isReconnect = !queryChanged && Boolean(transport) && enabled;
    if (lastQueryKeyRef.current !== queryKey) {
      lastQueryKeyRef.current = queryKey;
      staleResyncCountRef.current = 0;
      resyncedLayoutRef.current = null;
    }
    lastTransportRef.current = transport;
    lastEnabledRef.current = enabled;

    const epoch = (epochRef.current += 1);
    invalidatedRef.current = false;
    closeAllWatches();
    if (!isReconnect) {
      layoutRevisionRef.current = null;
      groupsStateRef.current = null;
      rootsStateRef.current = {};
      childrenStateRef.current = {};
      setGroups(null);
      setRootsByGroup({});
      setChildrenByParent({});
      setLayoutRevision(null);
      setIsInvalidated(false);
      setError(null);
    }

    if (!transport || !enabled) {
      clearReconnectTimer();
      reconnectAttemptRef.current = 0;
      setIsLoading(false);
      return;
    }

    setIsLoading(!isReconnect || groupsStateRef.current === null);

    const entry: ActiveWatchEntry = {
      epoch,
      layoutRevision: -1,
      closed: false,
      handle: null,
    };
    groupsWatchRef.current = entry;

    const isLive = () =>
      mountedRef.current && !entry.closed && !invalidatedRef.current && epochRef.current === epoch;

    transport
      .watchGroups({ list: listRef.current, limit: clampedLimit }, (event) => {
        if (event.kind === 'invalidated') {
          if (epochRef.current === epoch && !entry.closed) {
            handleInvalidated();
          }
          return;
        }
        if (!isLive()) return;

        switch (event.kind) {
          case 'snapshot':
          case 'replace': {
            clearReconnectTimer();
            reconnectAttemptRef.current = 0;
            const { page } = event;
            const prevLayout = layoutRevisionRef.current;
            if (prevLayout !== null && prevLayout !== page.layoutRevision) {
              closeAllChildWatches();
              rootsStateRef.current = {};
              childrenStateRef.current = {};
              setRootsByGroup({});
              setChildrenByParent({});
            }
            if (
              resyncedLayoutRef.current !== null &&
              resyncedLayoutRef.current !== page.layoutRevision
            ) {
              staleResyncCountRef.current = 0;
            }
            resyncedLayoutRef.current = null;
            layoutRevisionRef.current = page.layoutRevision;
            entry.layoutRevision = page.layoutRevision;
            const nextSlice: NavSliceState<NavGroupRow> = {
              layoutRevision: page.layoutRevision,
              items: dedupeMerge([], page.items, (g) => g.key),
              after: page.after,
              hasAfter: page.hasAfter,
              isLoadingMore: false,
            };
            groupsStateRef.current = nextSlice;
            setLayoutRevision(page.layoutRevision);
            setGroups(nextSlice);
            if (isReconnect && prevLayout === page.layoutRevision) {
              setGroupsReconnectTick((n) => n + 1);
            }
            setIsLoading(false);
            setError(null);
            break;
          }
          case 'upsert': {
            if (layoutRevisionRef.current !== event.layoutRevision) return;
            setGroups((prev) => {
              if (!prev || prev.layoutRevision !== event.layoutRevision) return prev;
              const next: NavSliceState<NavGroupRow> = {
                ...prev,
                items: dedupeMerge(prev.items, event.items, (g) => g.key),
              };
              groupsStateRef.current = next;
              return next;
            });
            break;
          }
          case 'remove': {
            if (layoutRevisionRef.current !== event.layoutRevision) return;
            const removed = new Set(event.ids);
            setGroups((prev) => {
              if (!prev || prev.layoutRevision !== event.layoutRevision) return prev;
              const next: NavSliceState<NavGroupRow> = {
                ...prev,
                items: prev.items.filter((g) => !removed.has(g.key)),
              };
              groupsStateRef.current = next;
              return next;
            });
            break;
          }
          case 'layoutChanged': {
            applyLayoutChange(event.layoutRevision);
            break;
          }
          case 'closed': {
            entry.closed = true;
            entry.handle = null;
            handleWatchClosed(event.reason);
            break;
          }
        }
      })
      .then((handle) => {
        if (!isLive()) {
          safeClose(handle);
          return;
        }
        entry.handle = handle;
      })
      .catch((err) => {
        if (!isLive()) return;
        const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
        if (
          code === 'unauthorized' ||
          code === 'forbidden' ||
          code === -32006 ||
          code === -32002 ||
          (err instanceof Error &&
            /\bunauthorized\b|\bforbidden\b|\boutside the window scope\b|\brevoked\b/i.test(
              err.message
            ))
        ) {
          handleInvalidated();
          return;
        }
        if (isCanonicalUnsupportedError(err)) {
          clearReconnectTimer();
          setError(err);
          setIsLoading(false);
          return;
        }
        setError(err);
        setIsLoading(false);
        handleWatchClosed();
      });

    return () => {
      entry.closed = true;
      clearReconnectTimer();
      if (groupsWatchRef.current === entry) {
        groupsWatchRef.current = null;
      }
      safeClose(entry.handle);
      entry.handle = null;
      closeAllChildWatches();
    };
  }, [
    transport,
    enabled,
    listKey,
    clampedLimit,
    resyncNonce,
    closeAllWatches,
    closeAllChildWatches,
    clearReconnectTimer,
    handleInvalidated,
    handleWatchClosed,
    applyLayoutChange,
  ]);

  // Reconcile Roots watches strictly for currently expanded groups at the active layoutRevision.
  useEffect(() => {
    const activeLayout = layoutRevision;
    const epoch = epochRef.current;

    if (!transport || !enabled || activeLayout === null || invalidatedRef.current) {
      for (const [key, entry] of rootsWatchesRef.current) {
        closeEntry(entry);
        rootsWatchesRef.current.delete(key);
      }
      return;
    }

    // Close watches for collapsed groups or mismatched layouts.
    for (const [key, entry] of Array.from(rootsWatchesRef.current.entries())) {
      if (
        !expandedGroups.has(key) ||
        entry.epoch !== epoch ||
        entry.layoutRevision !== activeLayout ||
        entry.closed
      ) {
        closeEntry(entry);
        rootsWatchesRef.current.delete(key);
      }
    }

    // Mount watches only for expanded groups without an active matching watch.
    for (const groupKey of expandedGroups) {
      if (rootsWatchesRef.current.has(groupKey)) continue;

      const entry: ActiveWatchEntry = {
        epoch,
        layoutRevision: activeLayout,
        closed: false,
        handle: null,
      };
      rootsWatchesRef.current.set(groupKey, entry);

      const isLive = () =>
        mountedRef.current &&
        !entry.closed &&
        !invalidatedRef.current &&
        epochRef.current === epoch &&
        layoutRevisionRef.current === activeLayout &&
        rootsWatchesRef.current.get(groupKey) === entry;

      transport
        .watchRoots(
          {
            list: listRef.current,
            part: { kind: 'roots', group: groupKey, layout: activeLayout },
            limit: clampedLimit,
          },
          (event) => {
            if (event.kind === 'invalidated') {
              if (epochRef.current === epoch && !entry.closed) {
                handleInvalidated();
              }
              return;
            }
            if (!isLive()) return;

            switch (event.kind) {
              case 'snapshot':
              case 'replace': {
                const { page } = event;
                if (page.layoutRevision !== activeLayout) return;
                const nextSlice: NavSliceState<NavSessionRow> = {
                  layoutRevision: page.layoutRevision,
                  items: dedupeMerge([], page.items, (r) => r.id),
                  after: page.after,
                  hasAfter: page.hasAfter,
                  isLoadingMore: false,
                };
                setRootsByGroup((prev) => {
                  if (layoutRevisionRef.current !== activeLayout || invalidatedRef.current) {
                    return prev;
                  }
                  const next = { ...prev, [groupKey]: nextSlice };
                  rootsStateRef.current = next;
                  return next;
                });
                break;
              }
              case 'upsert': {
                if (event.layoutRevision !== activeLayout) return;
                setRootsByGroup((prev) => {
                  const existing = prev[groupKey];
                  if (!existing || existing.layoutRevision !== activeLayout) return prev;
                  const nextSlice: NavSliceState<NavSessionRow> = {
                    ...existing,
                    items: dedupeMerge(existing.items, event.items, (r) => r.id),
                  };
                  const next = { ...prev, [groupKey]: nextSlice };
                  rootsStateRef.current = next;
                  return next;
                });
                break;
              }
              case 'remove': {
                if (event.layoutRevision !== activeLayout) return;
                const removed = new Set(event.ids);
                setRootsByGroup((prev) => {
                  const existing = prev[groupKey];
                  if (!existing || existing.layoutRevision !== activeLayout) return prev;
                  const nextSlice: NavSliceState<NavSessionRow> = {
                    ...existing,
                    items: existing.items.filter((r) => !removed.has(r.id)),
                  };
                  const next = { ...prev, [groupKey]: nextSlice };
                  rootsStateRef.current = next;
                  return next;
                });
                break;
              }
              case 'layoutChanged': {
                if (event.layoutRevision !== activeLayout) {
                  applyLayoutChange(event.layoutRevision);
                }
                break;
              }
              case 'closed': {
                entry.closed = true;
                entry.handle = null;
                handleWatchClosed(event.reason);
                break;
              }
            }
          }
        )
        .then((handle) => {
          if (!isLive()) {
            safeClose(handle);
            return;
          }
          entry.handle = handle;
        })
        .catch((err) => {
          if (!isLive()) return;
          if (isStaleLayoutError(err)) {
            requestStaleLayoutResync(activeLayout, err);
            return;
          }
          setError(err);
        });
    }
  }, [
    transport,
    enabled,
    listKey,
    clampedLimit,
    layoutRevision,
    expandedGroups,
    groupsReconnectTick,
    isInvalidated,
    handleInvalidated,
    handleWatchClosed,
    applyLayoutChange,
    requestStaleLayoutResync,
  ]);

  // Reconcile Children watches strictly for expanded parents with hasChildren === true.
  const parentsWithChildrenKey = useMemo(() => {
    const parents = collectParentsWithChildren(rootsByGroup, childrenByParent);
    const active: string[] = [];
    for (const parentId of expandedParents) {
      if (parents.has(parentId)) active.push(parentId);
    }
    active.sort();
    return active.join('\0');
  }, [expandedParents, rootsByGroup, childrenByParent]);

  useEffect(() => {
    const activeLayout = layoutRevision;
    const epoch = epochRef.current;
    const eligibleParents = new Set(
      parentsWithChildrenKey ? parentsWithChildrenKey.split('\0') : []
    );

    if (!transport || !enabled || activeLayout === null || invalidatedRef.current) {
      for (const [key, entry] of childrenWatchesRef.current) {
        closeEntry(entry);
        childrenWatchesRef.current.delete(key);
      }
      return;
    }

    // Close watches for collapsed parents, parents without children, or mismatched layouts.
    const removedParents: string[] = [];
    for (const [parentId, entry] of Array.from(childrenWatchesRef.current.entries())) {
      if (
        !eligibleParents.has(parentId) ||
        entry.epoch !== epoch ||
        entry.layoutRevision !== activeLayout ||
        entry.closed
      ) {
        closeEntry(entry);
        childrenWatchesRef.current.delete(parentId);
        if (!eligibleParents.has(parentId)) {
          removedParents.push(parentId);
        }
      }
    }
    if (removedParents.length > 0) {
      setChildrenByParent((prev) => {
        let next = prev;
        for (const parentId of removedParents) {
          next = omitKey(next, parentId);
        }
        childrenStateRef.current = next;
        return next;
      });
    }

    // Mount watches only for eligible expanded parents.
    for (const parentId of eligibleParents) {
      if (childrenWatchesRef.current.has(parentId)) continue;

      const entry: ActiveWatchEntry = {
        epoch,
        layoutRevision: activeLayout,
        closed: false,
        handle: null,
      };
      childrenWatchesRef.current.set(parentId, entry);

      const isLive = () =>
        mountedRef.current &&
        !entry.closed &&
        !invalidatedRef.current &&
        epochRef.current === epoch &&
        layoutRevisionRef.current === activeLayout &&
        childrenWatchesRef.current.get(parentId) === entry;

      transport
        .watchChildren(
          {
            list: listRef.current,
            part: { kind: 'children', parent: parentId, layout: activeLayout },
            limit: clampedLimit,
          },
          (event) => {
            if (event.kind === 'invalidated') {
              if (epochRef.current === epoch && !entry.closed) {
                handleInvalidated();
              }
              return;
            }
            if (!isLive()) return;

            switch (event.kind) {
              case 'snapshot':
              case 'replace': {
                const { page } = event;
                if (page.layoutRevision !== activeLayout) return;
                const nextSlice: NavSliceState<NavSessionRow> = {
                  layoutRevision: page.layoutRevision,
                  items: dedupeMerge([], page.items, (r) => r.id),
                  after: page.after,
                  hasAfter: page.hasAfter,
                  isLoadingMore: false,
                };
                setChildrenByParent((prev) => {
                  if (layoutRevisionRef.current !== activeLayout || invalidatedRef.current) {
                    return prev;
                  }
                  const next = { ...prev, [parentId]: nextSlice };
                  childrenStateRef.current = next;
                  return next;
                });
                break;
              }
              case 'upsert': {
                if (event.layoutRevision !== activeLayout) return;
                setChildrenByParent((prev) => {
                  const existing = prev[parentId];
                  if (!existing || existing.layoutRevision !== activeLayout) return prev;
                  const nextSlice: NavSliceState<NavSessionRow> = {
                    ...existing,
                    items: dedupeMerge(existing.items, event.items, (r) => r.id),
                  };
                  const next = { ...prev, [parentId]: nextSlice };
                  childrenStateRef.current = next;
                  return next;
                });
                break;
              }
              case 'remove': {
                if (event.layoutRevision !== activeLayout) return;
                const removed = new Set(event.ids);
                setChildrenByParent((prev) => {
                  const existing = prev[parentId];
                  if (!existing || existing.layoutRevision !== activeLayout) return prev;
                  const nextSlice: NavSliceState<NavSessionRow> = {
                    ...existing,
                    items: existing.items.filter((r) => !removed.has(r.id)),
                  };
                  const next = { ...prev, [parentId]: nextSlice };
                  childrenStateRef.current = next;
                  return next;
                });
                break;
              }
              case 'layoutChanged': {
                if (event.layoutRevision !== activeLayout) {
                  applyLayoutChange(event.layoutRevision);
                }
                break;
              }
              case 'closed': {
                entry.closed = true;
                entry.handle = null;
                handleWatchClosed(event.reason);
                break;
              }
            }
          }
        )
        .then((handle) => {
          if (!isLive()) {
            safeClose(handle);
            return;
          }
          entry.handle = handle;
        })
        .catch((err) => {
          if (!isLive()) return;
          if (isStaleLayoutError(err)) {
            requestStaleLayoutResync(activeLayout, err);
            return;
          }
          setError(err);
        });
    }
  }, [
    transport,
    enabled,
    listKey,
    clampedLimit,
    layoutRevision,
    parentsWithChildrenKey,
    groupsReconnectTick,
    isInvalidated,
    handleInvalidated,
    handleWatchClosed,
    applyLayoutChange,
    requestStaleLayoutResync,
  ]);

  const setGroupExpanded = useCallback((groupKey: string, expanded: boolean) => {
    if (!expanded) {
      const entry = rootsWatchesRef.current.get(groupKey);
      if (entry) {
        closeEntry(entry);
        rootsWatchesRef.current.delete(groupKey);
      }
      setRootsByGroup((prev) => {
        const next = omitKey(prev, groupKey);
        rootsStateRef.current = next;
        return next;
      });
    }
    const prev = expandedGroupsRef.current;
    if (prev.has(groupKey) === expanded) return;
    const next = new Set(prev);
    if (expanded) next.add(groupKey);
    else next.delete(groupKey);
    expandedGroupsRef.current = next;
    setExpandedGroups(next);
  }, []);

  const toggleGroup = useCallback(
    (groupKey: string) => {
      setGroupExpanded(groupKey, !expandedGroupsRef.current.has(groupKey));
    },
    [setGroupExpanded]
  );

  const setParentExpanded = useCallback((parentId: string, expanded: boolean) => {
    if (!expanded) {
      const entry = childrenWatchesRef.current.get(parentId);
      if (entry) {
        closeEntry(entry);
        childrenWatchesRef.current.delete(parentId);
      }
      setChildrenByParent((prev) => {
        const next = omitKey(prev, parentId);
        childrenStateRef.current = next;
        return next;
      });
    }
    const prev = expandedParentsRef.current;
    if (prev.has(parentId) === expanded) return;
    const next = new Set(prev);
    if (expanded) next.add(parentId);
    else next.delete(parentId);
    expandedParentsRef.current = next;
    setExpandedParents(next);
  }, []);

  const toggleParent = useCallback(
    (parentId: string) => {
      setParentExpanded(parentId, !expandedParentsRef.current.has(parentId));
    },
    [setParentExpanded]
  );

  const loadMoreGroups = useCallback(async () => {
    const activeTransport = transportRef.current;
    if (!activeTransport || invalidatedRef.current) return;
    const current = groupsStateRef.current;
    const activeLayout = layoutRevisionRef.current;
    if (
      !current ||
      activeLayout === null ||
      !current.hasAfter ||
      !current.after ||
      current.isLoadingMore
    ) {
      return;
    }
    const epoch = epochRef.current;
    const cursor = current.after;
    setGroups((prev) => {
      if (!prev || prev.layoutRevision !== activeLayout) return prev;
      const next = { ...prev, isLoadingMore: true };
      groupsStateRef.current = next;
      return next;
    });
    try {
      const page = await activeTransport.readMoreGroups({
        list: listRef.current,
        layout: activeLayout,
        after: cursor,
        limit: clampedLimit,
      });
      if (
        !mountedRef.current ||
        invalidatedRef.current ||
        epochRef.current !== epoch ||
        layoutRevisionRef.current !== activeLayout ||
        page.layoutRevision !== activeLayout
      ) {
        return;
      }
      setGroups((prev) => {
        if (!prev || prev.layoutRevision !== activeLayout) return prev;
        const next: NavSliceState<NavGroupRow> = {
          layoutRevision: activeLayout,
          items: dedupeMerge(prev.items, page.items, (g) => g.key),
          after: page.after,
          hasAfter: page.hasAfter,
          isLoadingMore: false,
        };
        groupsStateRef.current = next;
        return next;
      });
    } catch (err) {
      if (!mountedRef.current || invalidatedRef.current || epochRef.current !== epoch) return;
      setGroups((prev) => {
        if (!prev || prev.layoutRevision !== activeLayout) return prev;
        const next = { ...prev, isLoadingMore: false };
        groupsStateRef.current = next;
        return next;
      });
      setError(err);
    }
  }, [clampedLimit]);

  const loadMoreRoots = useCallback(
    async (groupKey: string) => {
      const activeTransport = transportRef.current;
      if (!activeTransport || invalidatedRef.current) return;
      const current = rootsStateRef.current[groupKey];
      const activeLayout = layoutRevisionRef.current;
      if (
        !current ||
        activeLayout === null ||
        current.layoutRevision !== activeLayout ||
        !current.hasAfter ||
        !current.after ||
        current.isLoadingMore
      ) {
        return;
      }
      const epoch = epochRef.current;
      const cursor = current.after;
      setRootsByGroup((prev) => {
        const existing = prev[groupKey];
        if (!existing || existing.layoutRevision !== activeLayout) return prev;
        const next = { ...prev, [groupKey]: { ...existing, isLoadingMore: true } };
        rootsStateRef.current = next;
        return next;
      });
      try {
        const page = await activeTransport.readMoreRoots({
          list: listRef.current,
          part: { kind: 'roots', group: groupKey, layout: activeLayout },
          after: cursor,
          limit: clampedLimit,
        });
        if (
          !mountedRef.current ||
          invalidatedRef.current ||
          epochRef.current !== epoch ||
          layoutRevisionRef.current !== activeLayout ||
          page.layoutRevision !== activeLayout ||
          !rootsWatchesRef.current.has(groupKey)
        ) {
          return;
        }
        setRootsByGroup((prev) => {
          const existing = prev[groupKey];
          if (!existing || existing.layoutRevision !== activeLayout) return prev;
          const nextSlice: NavSliceState<NavSessionRow> = {
            layoutRevision: activeLayout,
            items: dedupeMerge(existing.items, page.items, (r) => r.id),
            after: page.after,
            hasAfter: page.hasAfter,
            isLoadingMore: false,
          };
          const next = { ...prev, [groupKey]: nextSlice };
          rootsStateRef.current = next;
          return next;
        });
      } catch (err) {
        if (!mountedRef.current || invalidatedRef.current || epochRef.current !== epoch) return;
        if (isStaleLayoutError(err)) {
          requestStaleLayoutResync(activeLayout, err);
          return;
        }
        setRootsByGroup((prev) => {
          const existing = prev[groupKey];
          if (!existing || existing.layoutRevision !== activeLayout) return prev;
          const next = { ...prev, [groupKey]: { ...existing, isLoadingMore: false } };
          rootsStateRef.current = next;
          return next;
        });
        setError(err);
      }
    },
    [clampedLimit, requestStaleLayoutResync]
  );

  const loadMoreChildren = useCallback(
    async (parentId: string) => {
      const activeTransport = transportRef.current;
      if (!activeTransport || invalidatedRef.current) return;
      const current = childrenStateRef.current[parentId];
      const activeLayout = layoutRevisionRef.current;
      if (
        !current ||
        activeLayout === null ||
        current.layoutRevision !== activeLayout ||
        !current.hasAfter ||
        !current.after ||
        current.isLoadingMore
      ) {
        return;
      }
      const epoch = epochRef.current;
      const cursor = current.after;
      setChildrenByParent((prev) => {
        const existing = prev[parentId];
        if (!existing || existing.layoutRevision !== activeLayout) return prev;
        const next = { ...prev, [parentId]: { ...existing, isLoadingMore: true } };
        childrenStateRef.current = next;
        return next;
      });
      try {
        const page = await activeTransport.readMoreChildren({
          list: listRef.current,
          part: { kind: 'children', parent: parentId, layout: activeLayout },
          after: cursor,
          limit: clampedLimit,
        });
        if (
          !mountedRef.current ||
          invalidatedRef.current ||
          epochRef.current !== epoch ||
          layoutRevisionRef.current !== activeLayout ||
          page.layoutRevision !== activeLayout ||
          !childrenWatchesRef.current.has(parentId)
        ) {
          return;
        }
        setChildrenByParent((prev) => {
          const existing = prev[parentId];
          if (!existing || existing.layoutRevision !== activeLayout) return prev;
          const nextSlice: NavSliceState<NavSessionRow> = {
            layoutRevision: activeLayout,
            items: dedupeMerge(existing.items, page.items, (r) => r.id),
            after: page.after,
            hasAfter: page.hasAfter,
            isLoadingMore: false,
          };
          const next = { ...prev, [parentId]: nextSlice };
          childrenStateRef.current = next;
          return next;
        });
      } catch (err) {
        if (!mountedRef.current || invalidatedRef.current || epochRef.current !== epoch) return;
        if (isStaleLayoutError(err)) {
          requestStaleLayoutResync(activeLayout, err);
          return;
        }
        setChildrenByParent((prev) => {
          const existing = prev[parentId];
          if (!existing || existing.layoutRevision !== activeLayout) return prev;
          const next = { ...prev, [parentId]: { ...existing, isLoadingMore: false } };
          childrenStateRef.current = next;
          return next;
        });
        setError(err);
      }
    },
    [clampedLimit, requestStaleLayoutResync]
  );

  const locate = useCallback(async (sessionId: string): Promise<NavLocateRow | null> => {
    const activeTransport = transportRef.current;
    if (!activeTransport || invalidatedRef.current) return null;
    const activeLayout = layoutRevisionRef.current;
    const epoch = epochRef.current;
    const result = await activeTransport.locate({
      list: listRef.current,
      part: {
        kind: 'locate',
        sessionId,
        ...(activeLayout !== null ? { layout: activeLayout } : {}),
      },
    });
    if (!mountedRef.current || invalidatedRef.current || epochRef.current !== epoch) {
      return null;
    }
    return result;
  }, []);

  const moveSession = useCallback(
    async (sessionId: string, to: NavigationMoveTarget, beforeId: string | null) => {
      const activeTransport = transportRef.current;
      if (!activeTransport) return;
      await activeTransport.moveSession(sessionId, to, beforeId);
    },
    []
  );

  const moveSection = useCallback(async (sectionId: string, beforeId: string | null) => {
    const activeTransport = transportRef.current;
    if (!activeTransport) return;
    await activeTransport.moveSection(sectionId, beforeId);
  }, []);

  return useMemo<NavigationSidebarSource>(
    () => ({
      groups,
      rootsByGroup,
      childrenByParent,
      layoutRevision,
      expandedGroups,
      expandedParents,
      isInvalidated,
      isLoading,
      error,
      setGroupExpanded,
      toggleGroup,
      setParentExpanded,
      toggleParent,
      loadMoreGroups,
      loadMoreRoots,
      loadMoreChildren,
      locate,
      moveSession,
      moveSection,
    }),
    [
      groups,
      rootsByGroup,
      childrenByParent,
      layoutRevision,
      expandedGroups,
      expandedParents,
      isInvalidated,
      isLoading,
      error,
      setGroupExpanded,
      toggleGroup,
      setParentExpanded,
      toggleParent,
      loadMoreGroups,
      loadMoreRoots,
      loadMoreChildren,
      locate,
      moveSession,
      moveSection,
    ]
  );
}
