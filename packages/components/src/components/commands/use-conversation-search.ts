import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionId } from '@lody/shared';
import {
  cancelWorkspaceConversationSearch,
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
  readonly flatHits: readonly FlatConversationSearchHit[];
  readonly activeHitIndex: number;
  readonly activeHit: FlatConversationSearchHit | null;
  readonly selectHit: (sessionId: string, messageId: string) => void;
  readonly stepNext: () => void;
  readonly stepPrev: () => void;
}

const DEFAULT_DEBOUNCE_MS = 150;

let queryCounter = 0;
const nextQueryId = () => `cs-${Date.now()}-${++queryCounter}`;

export function useConversationSearch({
  open,
  workspaceId,
  query,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  onNavigateHit,
}: UseConversationSearchOptions): UseConversationSearchResult {
  const available = isConversationSearchAvailable();
  const [order, setOrder] = useState<ConversationSearchOrder>('recent');
  const [groups, setGroups] = useState<readonly ConversationSearchGroup[]>([]);
  const [status, setStatus] = useState<ConversationSearchStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [activeHitIndex, setActiveHitIndex] = useState(-1);

  const inFlightQueryIdRef = useRef<string | null>(null);
  const latestRequestIdRef = useRef<string | null>(null);
  const lastWorkspaceIdRef = useRef<string | null>(null);
  const onNavigateHitRef = useRef(onNavigateHit);
  onNavigateHitRef.current = onNavigateHit;

  const trimmedQuery = query.trim();

  const cancelInFlight = useCallback((wsId: string | null | undefined) => {
    const prevId = inFlightQueryIdRef.current;
    if (!prevId) return;
    inFlightQueryIdRef.current = null;
    if (wsId) {
      void cancelWorkspaceConversationSearch(wsId, prevId);
    }
  }, []);

  // Load index status whenever the palette opens for a workspace.
  useEffect(() => {
    if (!available || !open || !workspaceId) {
      if (!open) {
        cancelInFlight(lastWorkspaceIdRef.current);
        setGroups([]);
        setLoading(false);
        setActiveHitIndex(-1);
      }
      return undefined;
    }
    lastWorkspaceIdRef.current = workspaceId;
    let active = true;
    void getWorkspaceConversationSearchStatus(workspaceId)
      .then((nextStatus) => {
        if (active && nextStatus) setStatus(nextStatus);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [available, open, workspaceId, cancelInFlight]);

  // Debounced, cancellable search query.
  useEffect(() => {
    if (!available || !open || !workspaceId) return undefined;
    if (!trimmedQuery) {
      cancelInFlight(workspaceId);
      latestRequestIdRef.current = null;
      setGroups([]);
      setLoading(false);
      setActiveHitIndex(-1);
      return undefined;
    }

    cancelInFlight(workspaceId);
    const requestId = nextQueryId();
    latestRequestIdRef.current = requestId;
    setLoading(true);

    const timer = setTimeout(() => {
      inFlightQueryIdRef.current = requestId;
      void searchWorkspaceConversations({
        workspaceId,
        query: trimmedQuery,
        queryId: requestId,
        order,
        typing: true,
        snippetsPerSession: 2,
      })
        .then((result) => {
          if (inFlightQueryIdRef.current === requestId) {
            inFlightQueryIdRef.current = null;
          }
          if (latestRequestIdRef.current !== requestId) return;
          setLoading(false);
          if (!result) return;
          setStatus(result.status);
          if (result.cancelled) return;
          setGroups(result.groups);
          setActiveHitIndex(-1);
        })
        .catch(() => {
          if (inFlightQueryIdRef.current === requestId) {
            inFlightQueryIdRef.current = null;
          }
          if (latestRequestIdRef.current !== requestId) return;
          setLoading(false);
        });
    }, debounceMs);

    return () => {
      clearTimeout(timer);
      if (inFlightQueryIdRef.current === requestId) {
        cancelInFlight(workspaceId);
      }
    };
  }, [available, open, workspaceId, trimmedQuery, order, debounceMs, cancelInFlight]);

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

  const selectHit = useCallback(
    (sessionId: string, messageId: string) => {
      const idx = flatHits.findIndex(
        (item) => item.sessionId === sessionId && item.messageId === messageId
      );
      const hit: FlatConversationSearchHit =
        idx >= 0
          ? flatHits[idx]!
          : {
              sessionId: sessionId as SessionId,
              messageId,
              groupIndex: -1,
              hitIndex: -1,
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
    flatHits,
    activeHitIndex,
    activeHit,
    selectHit,
    stepNext,
    stepPrev,
  };
}
