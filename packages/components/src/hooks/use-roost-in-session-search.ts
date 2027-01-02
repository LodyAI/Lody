import { useEffect, useState } from 'react';
import type { SessionHistory } from '@lody/shared';
import { loadedStart, subscribeOnFrame, type ConversationView } from '@/lib/conversation-view';
import { getElectronIpcBridgeOverride } from '@/lib/electron-ipc-client';
import { extractSearchBlocksForMessage, type SessionSearchBlock } from '@/lib/session-chat-search';

const INDEX_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000] as const;
const MAX_INDEX_RETRY_ATTEMPTS = 12;
const TRANSIENT_READ_RETRY_DELAYS_MS = [100, 200, 300, 500, 800, 1_000, 1_500, 2_000] as const;
const LIVE_RECHECK_DEBOUNCE_MS = 250;
const READ_TURNS_CHUNK = 64;
const EMPTY_BLOCKS: SessionSearchBlock[] = [];

const isRetryableSearchError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { code?: unknown; message?: unknown; data?: { class?: unknown } };
  if (
    rec.code === 'busy' ||
    rec.code === 'catchingUp' ||
    rec.code === -32001 ||
    rec.code === -32005
  ) {
    return true;
  }
  if (rec.data?.class === 'retryable') return true;
  return (
    typeof rec.message === 'string' &&
    /\b(busy|catchingup|catching up|temporarily unavailable)\b/i.test(rec.message)
  );
};

type BackendSearchResponse = {
  status?: 'ready' | 'indexing' | 'stale' | 'disabled' | 'unsupported';
  matches?: Array<{ messageId?: string; timeMs?: number }>;
  truncated?: boolean;
  indexedCursor?: number | null;
  supplementalCursor?: number | null;
  targetCursor?: number | null;
};

export interface RoostInSessionSearchResult {
  readonly blocks: SessionSearchBlock[];
  readonly isSearching: boolean;
  /** True when the desktop local FTS5 index is unavailable/disabled/truncated and caller should fall back. */
  readonly fallbackToFullScan: boolean;
}

const timestampMsOf = (turn: SessionHistory): number => {
  const raw = (turn as { timestamp?: unknown }).timestamp;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
};

function collectHydratedTurns(
  view: ConversationView
): Map<string, { turn: SessionHistory; index: number }> {
  const out = new Map<string, { turn: SessionHistory; index: number }>();
  for (let i = loadedStart(view); i < view.turnCount; i += 1) {
    const turn = view.turn(i);
    if (turn) out.set(turn.id, { turn, index: i });
  }
  return out;
}

function buildMergedBlocks(
  view: ConversationView,
  fetched: ReadonlyMap<string, SessionHistory>,
  candidateTime: ReadonlyMap<string, number>,
  candidateOrder: ReadonlyMap<string, number>
): SessionSearchBlock[] {
  const hydrated = collectHydratedTurns(view);
  const combined = new Map<
    string,
    { turn: SessionHistory; index: number; timeMs: number; order: number }
  >();
  for (const [id, { turn, index }] of hydrated) {
    combined.set(id, {
      turn,
      index,
      timeMs: candidateTime.get(id) ?? timestampMsOf(turn),
      order: candidateOrder.get(id) ?? Number.MAX_SAFE_INTEGER,
    });
  }
  for (const [id, turn] of fetched) {
    if (combined.has(id)) continue;
    combined.set(id, {
      turn,
      index: view.indexOf(id),
      timeMs: candidateTime.get(id) ?? timestampMsOf(turn),
      order: candidateOrder.get(id) ?? Number.MAX_SAFE_INTEGER,
    });
  }

  const sorted = [...combined.entries()].sort((a, b) => {
    const ai = a[1].index;
    const bi = b[1].index;
    if (ai >= 0 && bi >= 0 && ai !== bi) return ai - bi;
    if (a[1].timeMs !== b[1].timeMs) return a[1].timeMs - b[1].timeMs;
    if (a[1].order !== b[1].order) return a[1].order - b[1].order;
    return a[0].localeCompare(b[0]);
  });

  const nextBlocks: SessionSearchBlock[] = [];
  for (const [, entry] of sorted) {
    nextBlocks.push(...extractSearchBlocksForMessage(entry.turn, entry.index));
  }
  return nextBlocks;
}

/**
 * In-session search for plaintext Roost sessions backed by the desktop's local
 * SQLite FTS5 index plus an ephemeral in-memory `thought`/`bot_message` cache
 * (`desktopWorkspace.searchSessionMessages`).
 *
 * The backend returns chronological candidate `messageId`s; this hook
 * re-extracts matching turns through `extractSearchBlocksForMessage` so
 * substring, case, CJK, markdown stripping, counts, order, and highlights match
 * Stable identically without hydrating non-matching turns.
 *
 * - `indexing`: shows hydrated tail hits and stays `isSearching` with bounded retry.
 * - `stale`: shows already-indexed + hydrated tail hits and stays `isSearching`
 *   while single-session background sync catches up (bounded retry).
 * - `truncated`, `disabled`, `unsupported`, exhausted retries, or non-retryable
 *   errors: falls back cleanly to `useIncrementalSearchBlocks`.
 * - Subscribes to `view` updates via `subscribeOnFrame` so streaming replies
 *   and newly arriving messages refresh results live while search stays open.
 */
export function useRoostInSessionSearch(args: {
  readonly enabled: boolean;
  readonly isSearchOpen: boolean;
  readonly workspaceId: string | null | undefined;
  readonly sessionId: string;
  readonly view: ConversationView | null | undefined;
  readonly normalizedQuery: string;
}): RoostInSessionSearchResult {
  const { enabled, isSearchOpen, workspaceId, sessionId, view, normalizedQuery } = args;
  const [blocks, setBlocks] = useState<SessionSearchBlock[]>(EMPTY_BLOCKS);
  const [isSearching, setIsSearching] = useState(false);
  const [settledQuery, setSettledQuery] = useState('');
  const [fallbackToFullScan, setFallbackToFullScan] = useState(false);

  useEffect(() => {
    const bridge = getElectronIpcBridgeOverride();
    if (!enabled || !isSearchOpen || !view || !workspaceId || !bridge) {
      setBlocks(EMPTY_BLOCKS);
      setIsSearching(false);
      setSettledQuery('');
      setFallbackToFullScan(false);
      return undefined;
    }
    if (!normalizedQuery) {
      setBlocks(EMPTY_BLOCKS);
      setIsSearching(false);
      setSettledQuery('');
      setFallbackToFullScan(false);
      return undefined;
    }
    if (!view.readTurnsById) {
      setBlocks(EMPTY_BLOCKS);
      setIsSearching(false);
      setSettledQuery(normalizedQuery);
      setFallbackToFullScan(true);
      return undefined;
    }

    let cancelled = false;
    let fallenBack = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let recheckTimer: ReturnType<typeof setTimeout> | undefined;
    let indexAttempt = 0;
    let readAttempt = 0;
    let queryInFlight = false;
    let recheckQueued = false;
    let lastIndexedCursor: number | null = null;
    let lastSupplementalCursor: number | null = null;
    let initialTargetCursor: number | null = null;

    const latestFetched = new Map<string, SessionHistory>();
    let latestCandidateTime = new Map<string, number>();
    let latestCandidateOrder = new Map<string, number>();

    setFallbackToFullScan(false);
    setIsSearching(true);

    const failToFullScan = () => {
      if (cancelled || fallenBack) return;
      fallenBack = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (recheckTimer) clearTimeout(recheckTimer);
      retryTimer = undefined;
      recheckTimer = undefined;
      setIsSearching(false);
      setSettledQuery(normalizedQuery);
      setFallbackToFullScan(true);
    };

    const scheduleRetry = (delays: readonly number[], attempt: number) => {
      if (retryTimer) clearTimeout(retryTimer);
      const delay = delays[Math.min(attempt, delays.length - 1)]!;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void run();
      }, delay);
    };

    const refreshTailOnly = () => {
      if (cancelled || fallenBack) return;
      setBlocks(buildMergedBlocks(view, latestFetched, latestCandidateTime, latestCandidateOrder));
    };

    const scheduleRecheck = () => {
      if (cancelled || fallenBack || recheckTimer) return;
      recheckTimer = setTimeout(() => {
        recheckTimer = undefined;
        if (cancelled || fallenBack) return;
        if (queryInFlight) {
          recheckQueued = true;
          return;
        }
        indexAttempt = 0;
        readAttempt = 0;
        initialTargetCursor = null;
        void run();
      }, LIVE_RECHECK_DEBOUNCE_MS);
    };

    const loadMissingCandidates = async (
      matches: BackendSearchResponse['matches']
    ): Promise<boolean> => {
      const candidateOrder = new Map<string, number>();
      const candidateTime = new Map<string, number>();
      const candidateIds: string[] = [];
      for (const hit of matches ?? []) {
        const id = hit?.messageId;
        if (typeof id !== 'string' || !id || candidateOrder.has(id)) continue;
        candidateOrder.set(id, candidateIds.length);
        candidateTime.set(id, typeof hit.timeMs === 'number' ? hit.timeMs : 0);
        candidateIds.push(id);
      }

      const hydrated = collectHydratedTurns(view);
      // Evict cached turns that are no longer in the latest candidate set so
      // recalled or edited-out unhydrated messages vanish on recheck.
      for (const id of latestFetched.keys()) {
        if (!candidateOrder.has(id)) {
          latestFetched.delete(id);
        }
      }
      const missingIds = candidateIds.filter((id) => !hydrated.has(id) && !latestFetched.has(id));
      for (let start = 0; start < missingIds.length; start += READ_TURNS_CHUNK) {
        if (cancelled || fallenBack) return false;
        const slice = missingIds.slice(start, start + READ_TURNS_CHUNK);
        try {
          const loaded = await view.readTurnsById!(slice);
          if (cancelled || fallenBack) return false;
          for (const [id, turn] of loaded) latestFetched.set(id, turn);
        } catch (error) {
          if (cancelled || fallenBack) return false;
          if (
            isRetryableSearchError(error) &&
            readAttempt < TRANSIENT_READ_RETRY_DELAYS_MS.length
          ) {
            setIsSearching(true);
            scheduleRetry(TRANSIENT_READ_RETRY_DELAYS_MS, readAttempt);
            readAttempt += 1;
            return false;
          }
          failToFullScan();
          return false;
        }
      }
      if (cancelled || fallenBack) return false;
      latestCandidateTime = candidateTime;
      latestCandidateOrder = candidateOrder;
      setBlocks(buildMergedBlocks(view, latestFetched, candidateTime, candidateOrder));
      return true;
    };

    const run = async () => {
      if (cancelled || fallenBack || queryInFlight) return;
      queryInFlight = true;
      try {
        let res: BackendSearchResponse;
        try {
          res = (await bridge.invoke('nativeWorkspaceMeta.searchSessionMessages', {
            workspaceId,
            sessionId,
            query: normalizedQuery,
          })) as BackendSearchResponse;
        } catch (error) {
          if (cancelled || fallenBack) return;
          if (
            isRetryableSearchError(error) &&
            readAttempt < TRANSIENT_READ_RETRY_DELAYS_MS.length
          ) {
            setIsSearching(true);
            scheduleRetry(TRANSIENT_READ_RETRY_DELAYS_MS, readAttempt);
            readAttempt += 1;
            return;
          }
          failToFullScan();
          return;
        }
        if (cancelled || fallenBack) return;
        if (
          res?.status === 'disabled' ||
          res?.status === 'unsupported' ||
          res?.truncated === true
        ) {
          failToFullScan();
          return;
        }
        if (res?.status === 'indexing' || res?.status === 'stale') {
          const nextIndexed =
            typeof res.indexedCursor === 'number' && Number.isFinite(res.indexedCursor)
              ? res.indexedCursor
              : null;
          const nextSupp =
            typeof res.supplementalCursor === 'number' && Number.isFinite(res.supplementalCursor)
              ? res.supplementalCursor
              : null;
          const nextTarget =
            typeof res.targetCursor === 'number' && Number.isFinite(res.targetCursor)
              ? res.targetCursor
              : null;
          if (initialTargetCursor === null && nextTarget !== null) {
            initialTargetCursor = nextTarget;
          }
          const madeProgress =
            (nextIndexed !== null &&
              (lastIndexedCursor === null || nextIndexed > lastIndexedCursor)) ||
            (nextSupp !== null &&
              (lastSupplementalCursor === null || nextSupp > lastSupplementalCursor));
          if (nextIndexed !== null) lastIndexedCursor = nextIndexed;
          if (nextSupp !== null) lastSupplementalCursor = nextSupp;
          if (madeProgress) {
            indexAttempt = 0;
          }

          if (res.status === 'stale' && Array.isArray(res.matches)) {
            await loadMissingCandidates(res.matches);
          } else {
            refreshTailOnly();
          }
          if (cancelled || fallenBack) return;

          const caughtUpToInitial =
            res.status === 'stale' &&
            initialTargetCursor !== null &&
            nextIndexed !== null &&
            nextIndexed >= initialTargetCursor &&
            nextSupp !== null &&
            nextSupp >= initialTargetCursor;
          if (caughtUpToInitial) {
            // Live streaming tail is advancing past the initial search target;
            // old content is completely indexed and hydrated tail updates live
            // via subscribeOnFrame, so clear the spinner while keeping quiet sync.
            setSettledQuery(normalizedQuery);
            setIsSearching(false);
            scheduleRetry(INDEX_RETRY_DELAYS_MS, indexAttempt);
            if (!madeProgress) indexAttempt += 1;
            return;
          }

          if (indexAttempt >= MAX_INDEX_RETRY_ATTEMPTS) {
            failToFullScan();
            return;
          }
          setIsSearching(true);
          scheduleRetry(INDEX_RETRY_DELAYS_MS, indexAttempt);
          if (!madeProgress) indexAttempt += 1;
          return;
        }

        const loaded = await loadMissingCandidates(res?.matches);
        if (!loaded || cancelled || fallenBack) return;
        indexAttempt = 0;
        readAttempt = 0;
        if (typeof res?.indexedCursor === 'number' && Number.isFinite(res.indexedCursor)) {
          lastIndexedCursor = res.indexedCursor;
        }
        if (
          typeof res?.supplementalCursor === 'number' &&
          Number.isFinite(res.supplementalCursor)
        ) {
          lastSupplementalCursor = res.supplementalCursor;
        }
        initialTargetCursor =
          typeof res?.targetCursor === 'number' && Number.isFinite(res.targetCursor)
            ? res.targetCursor
            : null;
        setSettledQuery(normalizedQuery);
        setIsSearching(false);
      } finally {
        queryInFlight = false;
        if (recheckQueued && !cancelled && !fallenBack) {
          recheckQueued = false;
          scheduleRecheck();
        }
      }
    };

    const unsubscribeFrame = subscribeOnFrame(
      (listener) => view.subscribe(listener),
      () => {
        refreshTailOnly();
      }
    );
    const unsubscribeStructure = view.subscribe((change) => {
      if (change.kind === 'structure') scheduleRecheck();
    });

    void run();

    return () => {
      cancelled = true;
      unsubscribeFrame();
      unsubscribeStructure();
      if (retryTimer) clearTimeout(retryTimer);
      if (recheckTimer) clearTimeout(recheckTimer);
    };
  }, [enabled, isSearchOpen, normalizedQuery, sessionId, view, workspaceId]);

  const active = enabled && isSearchOpen && !fallbackToFullScan;
  const pendingQuery =
    Boolean(normalizedQuery) && (isSearching || settledQuery !== normalizedQuery);
  return {
    blocks: active ? blocks : EMPTY_BLOCKS,
    isSearching: active && pendingQuery,
    fallbackToFullScan,
  };
}
