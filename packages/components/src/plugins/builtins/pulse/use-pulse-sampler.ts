import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  lodyQueries,
  type LodyClient,
  type SessionSummary,
  type SessionTurnRecord,
} from '@lody/plugin-sdk/client';

const MAX_CONCURRENT_SESSION_READS = 3;
const MAX_CACHE_ENTRIES = 240;
const TURNS_PER_SESSION_SAMPLE = 80;

type CacheEntry = {
  readonly updatedAt: number;
  readonly status: SessionSummary['status'];
  readonly turns: readonly SessionTurnRecord[];
};

const turnSampleCache = new Map<string, CacheEntry>();

function makeCacheKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}:${sessionId}`;
}

function writeCache(key: string, entry: CacheEntry): void {
  if (turnSampleCache.has(key)) {
    turnSampleCache.delete(key);
  } else if (turnSampleCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = turnSampleCache.keys().next().value;
    if (oldestKey !== undefined) turnSampleCache.delete(oldestKey);
  }
  turnSampleCache.set(key, entry);
}

export function clearPulseTurnSampleCache(): void {
  turnSampleCache.clear();
}

export function usePulseTurnSampler(options: {
  readonly workspaceId: string;
  readonly lody: LodyClient;
  readonly candidateSessions: readonly SessionSummary[];
  readonly initialLimit: number;
  readonly enabled: boolean;
}): {
  readonly sampledTurnsBySessionId: ReadonlyMap<string, readonly SessionTurnRecord[]>;
  readonly isSampling: boolean;
  readonly capReached: boolean;
  readonly remainingCount: number;
  readonly expandAll: () => void;
} {
  const { workspaceId, lody, candidateSessions, initialLimit, enabled } = options;
  const [expandedAll, setExpandedAll] = useState(false);
  const [version, setVersion] = useState(0);
  const [isSampling, setIsSampling] = useState(false);

  useEffect(() => {
    setExpandedAll(false);
  }, [workspaceId]);

  const orderedCandidates = useMemo(() => {
    return [...candidateSessions].sort((a, b) => {
      const aActive = a.status === 'waiting' ? 2 : a.status === 'busy' ? 1 : 0;
      const bActive = b.status === 'waiting' ? 2 : b.status === 'busy' ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return b.updatedAt - a.updatedAt;
    });
  }, [candidateSessions]);

  const effectiveLimit = expandedAll ? orderedCandidates.length : initialLimit;
  const targetSessions = useMemo(
    () => orderedCandidates.slice(0, effectiveLimit),
    [orderedCandidates, effectiveLimit]
  );

  useEffect(() => {
    if (!enabled || targetSessions.length === 0) {
      setIsSampling(false);
      return;
    }

    const queue = targetSessions.filter((s) => {
      const cached = turnSampleCache.get(makeCacheKey(workspaceId, s.session.sessionId));
      if (!cached) return true;
      return cached.updatedAt !== s.updatedAt || cached.status !== s.status;
    });

    if (queue.length === 0) {
      setIsSampling(false);
      return;
    }

    let cancelled = false;
    let cursor = 0;
    setIsSampling(true);

    const worker = async () => {
      while (!cancelled) {
        const index = cursor;
        cursor += 1;
        const target = queue[index];
        if (!target) return;
        try {
          const page = await lody.read(target.session, lodyQueries.sessionTurns, {
            limit: TURNS_PER_SESSION_SAMPLE,
          });
          if (cancelled) return;
          writeCache(makeCacheKey(workspaceId, target.session.sessionId), {
            updatedAt: target.updatedAt,
            status: target.status,
            turns: page.items,
          });
          setVersion((v) => v + 1);
        } catch {
          continue;
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(MAX_CONCURRENT_SESSION_READS, queue.length) },
      () => worker()
    );
    void Promise.all(workers).finally(() => {
      if (!cancelled) setIsSampling(false);
    });

    return () => {
      cancelled = true;
    };
  }, [enabled, lody, targetSessions, workspaceId]);

  const sampledTurnsBySessionId = useMemo(() => {
    void version;
    const map = new Map<string, readonly SessionTurnRecord[]>();
    for (const s of orderedCandidates) {
      const cached = turnSampleCache.get(makeCacheKey(workspaceId, s.session.sessionId));
      if (cached) {
        map.set(s.session.sessionId, cached.turns);
      }
    }
    return map;
  }, [orderedCandidates, version, workspaceId]);

  const remainingCount = Math.max(0, orderedCandidates.length - targetSessions.length);
  const expandAll = useCallback(() => setExpandedAll(true), []);

  return {
    sampledTurnsBySessionId,
    isSampling,
    capReached: remainingCount > 0,
    remainingCount,
    expandAll,
  };
}
