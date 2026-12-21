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
/**
 * Active sessions churn `updatedAt` continuously; without a freshness floor the
 * sampler refetches them every render pass and the recap numbers flap as the
 * trailing 80-turn window slides. Active entries are re-read at most this often;
 * idle entries revalidate on any `updatedAt` change because they rarely move.
 */
const ACTIVE_SAMPLE_FRESH_MS = 15_000;

type CacheEntry = {
  readonly updatedAt: number;
  readonly status: SessionSummary['status'];
  readonly fetchedAt: number;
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

/**
 * Folds a freshly fetched page into the cached turns, keyed by `turnId`.
 * Refreshed copies replace the stale record in place; genuinely new turns append.
 * This makes the sample grow monotonically instead of sliding — turns that age
 * out of the fetched 80-turn window stay in the sample, so aggregate hours
 * cannot shrink between refetches.
 */
export function mergeSampledTurns(
  cached: readonly SessionTurnRecord[],
  fresh: readonly SessionTurnRecord[]
): readonly SessionTurnRecord[] {
  if (cached.length === 0) return fresh;
  if (fresh.length === 0) return cached;
  const freshById = new Map(fresh.map((t) => [t.turnId, t]));
  const merged = cached.map((t) => freshById.get(t.turnId) ?? t);
  const cachedIds = new Set(cached.map((t) => t.turnId));
  for (const t of fresh) {
    if (!cachedIds.has(t.turnId)) merged.push(t);
  }
  return merged;
}

/** Whether a cached entry must be re-read for the given session summary. */
export function sampleEntryStale(
  entry: CacheEntry | undefined,
  session: Pick<SessionSummary, 'updatedAt' | 'status'>,
  nowMs: number
): boolean {
  if (!entry) return true;
  if (entry.updatedAt === session.updatedAt && entry.status === session.status) return false;
  const active = session.status === 'busy' || session.status === 'waiting';
  if (!active) return true;
  return nowMs - entry.fetchedAt >= ACTIVE_SAMPLE_FRESH_MS;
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

  // The scan keys off this fingerprint rather than the array identity:
  // callers rebuild the candidate list on every clock tick, and keying on
  // membership alone would miss status/updatedAt transitions. The TTL gate in
  // sampleEntryStale is what keeps this from thrashing — scans are cheap, and
  // only stale entries are actually refetched.
  const fingerprint = useMemo(
    () =>
      targetSessions
        .map((s) => s.session.sessionId + ':' + s.status + ':' + s.updatedAt)
        .join('|'),
    [targetSessions]
  );

  useEffect(() => {
    if (!enabled || targetSessions.length === 0) {
      setIsSampling(false);
      return;
    }

    const nowMs = Date.now();
    const queue = targetSessions.filter((s) =>
      sampleEntryStale(
        turnSampleCache.get(makeCacheKey(workspaceId, s.session.sessionId)),
        s,
        nowMs
      )
    );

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
          const key = makeCacheKey(workspaceId, target.session.sessionId);
          const prior = turnSampleCache.get(key);
          writeCache(key, {
            updatedAt: target.updatedAt,
            status: target.status,
            fetchedAt: Date.now(),
            turns: mergeSampledTurns(prior?.turns ?? [], page.items),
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fingerprint captures target state; version intentionally excluded so completing one fetch does not restart in-flight workers
  }, [enabled, lody, fingerprint, workspaceId]);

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