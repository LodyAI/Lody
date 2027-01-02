import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionId } from '@lody/shared';
import {
  cancelWorkspaceConversationSearch,
  checkWorkspaceConversationSearchAvailable,
  getWorkspaceConversationSearchStatus,
  isConversationSearchAvailable,
  searchWorkspaceConversations,
  type ConversationSearchGroup,
  type ConversationSearchStatus,
} from '@/lib/conversation-search-native';

export type ConversationSearchOrder = 'recent' | 'relevant';

export interface FlatConversationSearchHit {
  readonly sessionId: SessionId;
  readonly messageId: string;
  readonly groupIndex: number;
  readonly hitIndex: number;
}

export interface UseConversationSearchOptions {
  readonly open: boolean;
  readonly workspaceId: string | null | undefined;
  readonly query: string;
  readonly debounceMs?: number;
  readonly onNavigateHit?: (hit: FlatConversationSearchHit) => void;
}

export interface UseConversationSearchResult {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly order: ConversationSearchOrder;
  readonly setOrder: (order: ConversationSearchOrder) => void;
  readonly groups: readonly ConversationSearchGroup[];
  readonly status: ConversationSearchStatus | null;
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly hasMore: boolean;
  readonly loadMore: () => void;
  readonly flatHits: readonly FlatConversationSearchHit[];
  readonly activeHitIndex: number;
  readonly activeHit: FlatConversationSearchHit | null;
  readonly selectHit: (sessionId: string, messageId: string, hitIndex?: number) => void;
  readonly stepNext: () => void;
  readonly stepPrev: () => void;
}

const DEFAULT_DEBOUNCE_MS = 150;
const STATUS_POLL_INTERVAL_MS = 2000;
const AUTO_REFRESH_MIN_INTERVAL_MS = 2000;

interface IndexingProgressSnapshot {
  readonly indexedSessions: number;
  readonly pendingSessions: number;
  readonly building: boolean;
}

function snapshotProgress(status: ConversationSearchStatus): IndexingProgressSnapshot {
  return {
    indexedSessions: status.indexedSessions,
    pendingSessions: status.pendingSessions,
    building: status.building,
  };
}

function hasIndexingProgressed(
  prev: IndexingProgressSnapshot | null,
  next: ConversationSearchStatus
): boolean {
  if (!prev) return false;
  if (next.indexedSessions !== prev.indexedSessions) return true;
  if (next.pendingSessions < prev.pendingSessions) return true;
  if (prev.building && !next.building) return true;
  if (prev.pendingSessions > 0 && next.pendingSessions === 0) return true;
  return false;
}

function findMatchingHitIndex(
  groups: readonly ConversationSearchGroup[],
  target: FlatConversationSearchHit | null
): number {
  if (!target) return -1;
  let flatIdx = 0;
  for (const group of groups) {
    const visibleHits = group.hits.slice(0, 2);
    for (let hitIndex = 0; hitIndex < visibleHits.length; hitIndex += 1) {
      const hit = visibleHits[hitIndex]!;
      if (
        group.sessionId === target.sessionId &&
        hit.messageId === target.messageId &&
        hitIndex === target.hitIndex
      ) {
        return flatIdx;
      }
      flatIdx += 1;
    }
  }
  return -1;
}

let queryCounter = 0;
const nextQueryId = () => `cs-${Date.now()}-${++queryCounter}`;

export function useConversationSearch({
  open,
  workspaceId,
  query,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  onNavigateHit,
}: UseConversationSearchOptions): UseConversationSearchResult {
  const bridgeAvailable = isConversationSearchAvailable();
  const [availability, setAvailability] = useState<{
    readonly workspaceId: string;
    readonly available: boolean;
  } | null>(null);
  const [order, setOrder] = useState<ConversationSearchOrder>('recent');
  const [groups, setGroups] = useState<readonly ConversationSearchGroup[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [status, setStatus] = useState<ConversationSearchStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [activeHitIndex, setActiveHitIndex] = useState(-1);

  const inFlightQueryIdRef = useRef<string | null>(null);
  const latestRequestIdRef = useRef<string | null>(null);
  const lastWorkspaceIdRef = useRef<string | null>(null);
  const lastQueriedTextRef = useRef<string>('');
  const lastQueriedProgressRef = useRef<IndexingProgressSnapshot | null>(null);
  const lastSearchAtRef = useRef<number>(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeHitRef = useRef<FlatConversationSearchHit | null>(null);
  const hasLoadedMoreRef = useRef(false);
  const availabilityCheckRef = useRef<{
    readonly workspaceId: string;
    readonly promise: Promise<boolean>;
  } | null>(null);
  const onNavigateHitRef = useRef(onNavigateHit);
  onNavigateHitRef.current = onNavigateHit;

  const trimmedQuery = query.trim();
  const workspaceAvailable =
    workspaceId != null && availability?.workspaceId === workspaceId
      ? availability.available
      : true;
  const available = bridgeAvailable && workspaceAvailable;

  const clearRefreshTimer = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, []);

  const cancelInFlight = useCallback((wsId: string | null | undefined) => {
    const prevId = inFlightQueryIdRef.current;
    if (!prevId) return;
    inFlightQueryIdRef.current = null;
    if (wsId) {
      void cancelWorkspaceConversationSearch(wsId, prevId);
    }
  }, []);

  // Verify per-workspace native availability and load status whenever the palette opens.
  useEffect(() => {
    if (!bridgeAvailable || !open || !workspaceId) {
      if (!open) {
        clearRefreshTimer();
        cancelInFlight(lastWorkspaceIdRef.current);
        setGroups([]);
        setNextCursor(undefined);
        setLoading(false);
        setLoadingMore(false);
        setActiveHitIndex(-1);
        lastQueriedTextRef.current = '';
        lastQueriedProgressRef.current = null;
        hasLoadedMoreRef.current = false;
      }
      return undefined;
    }
    lastWorkspaceIdRef.current = workspaceId;
    let active = true;
    const check =
      typeof checkWorkspaceConversationSearchAvailable === 'function'
        ? checkWorkspaceConversationSearchAvailable(workspaceId)
        : Promise.resolve(true);
    availabilityCheckRef.current = { workspaceId, promise: check };
    void check
      .then((wsAvailable) => {
        if (!active) return;
        setAvailability({ workspaceId, available: wsAvailable });
        if (!wsAvailable) {
          setStatus(null);
          setGroups([]);
          setNextCursor(undefined);
          return;
        }
        return getWorkspaceConversationSearchStatus(workspaceId).then((nextStatus) => {
          if (active && nextStatus) setStatus(nextStatus);
        });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [bridgeAvailable, open, workspaceId, cancelInFlight, clearRefreshTimer]);

  // Live-refresh indexing coverage while the palette is open and background indexing is active.
  const isIndexing = Boolean(status?.enabled && (status.building || status.pendingSessions > 0));
  useEffect(() => {
    if (!available || !open || !workspaceId || !isIndexing) return undefined;
    let active = true;
    const timer = setInterval(() => {
      void getWorkspaceConversationSearchStatus(workspaceId)
        .then((nextStatus) => {
          if (active && nextStatus) setStatus(nextStatus);
        })
        .catch(() => {});
    }, STATUS_POLL_INTERVAL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [available, open, workspaceId, isIndexing]);

  // Debounced, cancellable search query.
  useEffect(() => {
    if (!available || !open || !workspaceId) return undefined;
    clearRefreshTimer();
    if (!trimmedQuery) {
      cancelInFlight(workspaceId);
      latestRequestIdRef.current = null;
      lastQueriedTextRef.current = '';
      lastQueriedProgressRef.current = null;
      hasLoadedMoreRef.current = false;
      setGroups([]);
      setNextCursor(undefined);
      setLoading(false);
      setLoadingMore(false);
      setActiveHitIndex(-1);
      return undefined;
    }

    const isQueryTypingChange = lastQueriedTextRef.current !== trimmedQuery;
    lastQueriedTextRef.current = trimmedQuery;
    const typing = isQueryTypingChange;
    const delay = isQueryTypingChange ? debounceMs : 0;

    cancelInFlight(workspaceId);
    hasLoadedMoreRef.current = false;
    const requestId = nextQueryId();
    latestRequestIdRef.current = requestId;
    setLoading(true);
    setLoadingMore(false);

    const runQuery = () => {
      const execute = () => {
        if (latestRequestIdRef.current !== requestId) return;
        inFlightQueryIdRef.current = requestId;
        lastSearchAtRef.current = Date.now();
        void searchWorkspaceConversations({
          workspaceId,
          query: trimmedQuery,
          queryId: requestId,
          order,
          typing,
          snippetsPerSession: 2,
        })
          .then((result) => {
            if (inFlightQueryIdRef.current === requestId) {
              inFlightQueryIdRef.current = null;
            }
            if (latestRequestIdRef.current !== requestId) return;
            setLoading(false);
            if (!result) return;
            lastQueriedProgressRef.current = snapshotProgress(result.status);
            setStatus(result.status);
            if (result.cancelled) return;
            setGroups(result.groups);
            setNextCursor(result.nextCursor);
            setActiveHitIndex(-1);
          })
          .catch(() => {
            if (inFlightQueryIdRef.current === requestId) {
              inFlightQueryIdRef.current = null;
            }
            if (latestRequestIdRef.current !== requestId) return;
            setLoading(false);
          });
      };

      const pendingCheck = availabilityCheckRef.current;
      if (
        availability?.workspaceId !== workspaceId &&
        pendingCheck &&
        pendingCheck.workspaceId === workspaceId
      ) {
        void pendingCheck.promise.then((wsAvailable) => {
          if (!wsAvailable || latestRequestIdRef.current !== requestId) {
            if (latestRequestIdRef.current === requestId) setLoading(false);
            return;
          }
          execute();
        });
        return;
      }
      execute();
    };

    const timer = delay > 0 ? setTimeout(runQuery, delay) : undefined;
    if (delay === 0) runQuery();

    return () => {
      if (timer !== undefined) clearTimeout(timer);
      if (inFlightQueryIdRef.current === requestId) {
        cancelInFlight(workspaceId);
      }
    };
  }, [
    available,
    open,
    workspaceId,
    trimmedQuery,
    order,
    debounceMs,
    cancelInFlight,
    clearRefreshTimer,
  ]);

  // Quietly refresh open results when background indexing advances, throttled
  // and preserving the currently selected hit.
  useEffect(() => {
    if (!available || !open || !workspaceId || !trimmedQuery || !status?.enabled) {
      return undefined;
    }
    if (!hasIndexingProgressed(lastQueriedProgressRef.current, status)) {
      return undefined;
    }
    if (inFlightQueryIdRef.current !== null || loadingMore || hasLoadedMoreRef.current) {
      return undefined;
    }
    clearRefreshTimer();
    const waitMs = Math.max(
      0,
      AUTO_REFRESH_MIN_INTERVAL_MS - (Date.now() - lastSearchAtRef.current)
    );
    const expectedQuery = trimmedQuery;
    const expectedOrder = order;
    const expectedWorkspace = workspaceId;

    const runRefresh = () => {
      refreshTimerRef.current = null;
      if (inFlightQueryIdRef.current !== null) return;
      if (lastQueriedTextRef.current !== expectedQuery) return;
      const requestId = nextQueryId();
      latestRequestIdRef.current = requestId;
      inFlightQueryIdRef.current = requestId;
      lastSearchAtRef.current = Date.now();
      void searchWorkspaceConversations({
        workspaceId: expectedWorkspace,
        query: expectedQuery,
        queryId: requestId,
        order: expectedOrder,
        typing: false,
        snippetsPerSession: 2,
      })
        .then((result) => {
          if (inFlightQueryIdRef.current === requestId) {
            inFlightQueryIdRef.current = null;
          }
          if (latestRequestIdRef.current !== requestId) return;
          if (!result) return;
          lastQueriedProgressRef.current = snapshotProgress(result.status);
          setStatus(result.status);
          if (result.cancelled) return;
          setGroups(result.groups);
          setNextCursor(result.nextCursor);
          setActiveHitIndex(findMatchingHitIndex(result.groups, activeHitRef.current));
        })
        .catch(() => {
          if (inFlightQueryIdRef.current === requestId) {
            inFlightQueryIdRef.current = null;
          }
        });
    };

    if (waitMs === 0) {
      runRefresh();
      return undefined;
    }
    refreshTimerRef.current = setTimeout(runRefresh, waitMs);
    return clearRefreshTimer;
  }, [available, open, workspaceId, trimmedQuery, order, status, loadingMore, clearRefreshTimer]);

  const loadMore = useCallback(() => {
    if (
      !available ||
      !open ||
      !workspaceId ||
      !trimmedQuery ||
      !nextCursor ||
      loading ||
      loadingMore
    ) {
      return;
    }
    const requestId = nextQueryId();
    hasLoadedMoreRef.current = true;
    latestRequestIdRef.current = requestId;
    inFlightQueryIdRef.current = requestId;
    setLoadingMore(true);

    void searchWorkspaceConversations({
      workspaceId,
      query: trimmedQuery,
      queryId: requestId,
      order,
      typing: false,
      cursor: nextCursor,
      snippetsPerSession: 2,
    })
      .then((result) => {
        if (inFlightQueryIdRef.current === requestId) {
          inFlightQueryIdRef.current = null;
        }
        if (latestRequestIdRef.current !== requestId) return;
        setLoadingMore(false);
        if (!result) return;
        setStatus(result.status);
        if (result.cancelled) return;
        setGroups((prev) => {
          const seen = new Set(prev.map((group) => group.sessionId));
          const appended = result.groups.filter((group) => !seen.has(group.sessionId));
          return appended.length > 0 ? [...prev, ...appended] : prev;
        });
        setNextCursor(result.nextCursor);
      })
      .catch(() => {
        if (inFlightQueryIdRef.current === requestId) {
          inFlightQueryIdRef.current = null;
        }
        if (latestRequestIdRef.current !== requestId) return;
        setLoadingMore(false);
      });
  }, [available, open, workspaceId, trimmedQuery, nextCursor, loading, loadingMore, order]);

  const flatHits = useMemo<FlatConversationSearchHit[]>(() => {
    const hits: FlatConversationSearchHit[] = [];
    groups.forEach((group, groupIndex) => {
      group.hits.slice(0, 2).forEach((hit, hitIndex) => {
        hits.push({
          sessionId: group.sessionId as SessionId,
          messageId: hit.messageId,
          groupIndex,
          hitIndex,
        });
      });
    });
    return hits;
  }, [groups]);

  const activeHit = activeHitIndex >= 0 ? (flatHits[activeHitIndex] ?? null) : null;
  activeHitRef.current = activeHit;

  const selectHit = useCallback(
    (sessionId: string, messageId: string, hitIndex?: number) => {
      const idx = flatHits.findIndex(
        (item) =>
          item.sessionId === sessionId &&
          item.messageId === messageId &&
          (hitIndex === undefined || item.hitIndex === hitIndex)
      );
      const hit: FlatConversationSearchHit =
        idx >= 0
          ? flatHits[idx]!
          : {
              sessionId: sessionId as SessionId,
              messageId,
              groupIndex: -1,
              hitIndex: hitIndex ?? -1,
            };
      if (idx >= 0) setActiveHitIndex(idx);
      onNavigateHitRef.current?.(hit);
    },
    [flatHits]
  );

  const stepNext = useCallback(() => {
    if (flatHits.length === 0) return;
    const nextIndex = activeHitIndex < 0 ? 0 : (activeHitIndex + 1) % flatHits.length;
    setActiveHitIndex(nextIndex);
    onNavigateHitRef.current?.(flatHits[nextIndex]!);
  }, [activeHitIndex, flatHits]);

  const stepPrev = useCallback(() => {
    if (flatHits.length === 0) return;
    const prevIndex =
      activeHitIndex <= 0 ? flatHits.length - 1 : (activeHitIndex - 1) % flatHits.length;
    setActiveHitIndex(prevIndex);
    onNavigateHitRef.current?.(flatHits[prevIndex]!);
  }, [activeHitIndex, flatHits]);

  const enabled = available && (status?.enabled ?? true);

  return {
    available,
    enabled,
    order,
    setOrder,
    groups,
    status,
    loading,
    loadingMore,
    hasMore: Boolean(nextCursor),
    loadMore,
    flatHits,
    activeHitIndex,
    activeHit,
    selectHit,
    stepNext,
    stepPrev,
  };
}
