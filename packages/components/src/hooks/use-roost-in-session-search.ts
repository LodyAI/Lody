import { useEffect, useState } from 'react';
import type { SessionHistory } from '@lody/shared';
import { loadedStart, type ConversationView } from '@/lib/conversation-view';
import { getElectronIpcBridgeOverride } from '@/lib/electron-ipc-client';
import { extractSearchBlocksForMessage, type SessionSearchBlock } from '@/lib/session-chat-search';

const INDEX_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000] as const;
const TRANSIENT_READ_RETRY_DELAYS_MS = [100, 200, 300, 500, 800, 1_000, 1_500, 2_000] as const;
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
  status?: 'ready' | 'indexing' | 'disabled' | 'unsupported';
  matches?: Array<{ messageId?: string; timeMs?: number }>;
  truncated?: boolean;
};

export interface RoostInSessionSearchResult {
  readonly blocks: SessionSearchBlock[];
  readonly isSearching: boolean;
  /** True when the desktop local FTS5 index is unavailable/disabled and caller should fall back. */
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

/**
 * In-session search for plaintext Roost sessions backed by the desktop's local
 * SQLite FTS5 index (`desktopWorkspace.searchSessionMessages`).
 *
 * The FTS5 index returns chronological candidate `messageId`s in milliseconds;
 * this hook re-extracts matching turns through `extractSearchBlocksForMessage`
 * so substring, case, CJK, markdown stripping, counts, order, and highlights
 * match the existing renderer search identically without hydrating non-matching
 * turns. Hydrated tail turns are always merged so unsynced new messages match
 * immediately. When the index is still building, `isSearching` stays true (never
 * showing "No results"). When disabled or unsupported, `fallbackToFullScan` turns
 * true so `useIncrementalSearchBlocks` takes over.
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
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let indexAttempt = 0;
    let readAttempt = 0;

    setFallbackToFullScan(false);
    setIsSearching(true);

    const scheduleRetry = (delays: readonly number[], attempt: number) => {
      const delay = delays[Math.min(attempt, delays.length - 1)]!;
      retryTimer = setTimeout(() => void run(), delay);
    };

    const run = async () => {
      if (cancelled) return;
      let res: BackendSearchResponse;
      try {
        res = (await bridge.invoke('nativeWorkspaceMeta.searchSessionMessages', {
          workspaceId,
          sessionId,
          query: normalizedQuery,
        })) as BackendSearchResponse;
      } catch (error) {
        if (cancelled) return;
        if (isRetryableSearchError(error) && readAttempt < TRANSIENT_READ_RETRY_DELAYS_MS.length) {
          setIsSearching(true);
          scheduleRetry(TRANSIENT_READ_RETRY_DELAYS_MS, readAttempt);
          readAttempt += 1;
          return;
        }
        setIsSearching(false);
        setSettledQuery(normalizedQuery);
        setFallbackToFullScan(true);
        return;
      }
      if (cancelled) return;
      if (res?.status === 'disabled' || res?.status === 'unsupported') {
        setIsSearching(false);
        setSettledQuery(normalizedQuery);
        setFallbackToFullScan(true);
        return;
      }
      if (res?.status === 'indexing') {
        // Keep hydrated tail hits visible while waiting, and never claim "No results".
        const hydrated = collectHydratedTurns(view);
        const tailBlocks: SessionSearchBlock[] = [];
        for (const { turn, index } of hydrated.values()) {
          tailBlocks.push(...extractSearchBlocksForMessage(turn, index));
        }
        setBlocks(tailBlocks);
        setIsSearching(true);
        scheduleRetry(INDEX_RETRY_DELAYS_MS, indexAttempt);
        indexAttempt += 1;
        return;
      }

      const candidateOrder = new Map<string, number>();
      const candidateTime = new Map<string, number>();
      const candidateIds: string[] = [];
      for (const hit of res?.matches ?? []) {
        const id = hit?.messageId;
        if (typeof id !== 'string' || !id || candidateOrder.has(id)) continue;
        candidateOrder.set(id, candidateIds.length);
        candidateTime.set(id, typeof hit.timeMs === 'number' ? hit.timeMs : 0);
        candidateIds.push(id);
      }

      const hydrated = collectHydratedTurns(view);
      const missingIds = candidateIds.filter((id) => !hydrated.has(id));
      const fetched = new Map<string, SessionHistory>();
      for (let start = 0; start < missingIds.length; start += READ_TURNS_CHUNK) {
        if (cancelled) return;
        const slice = missingIds.slice(start, start + READ_TURNS_CHUNK);
        try {
          const loaded = await view.readTurnsById!(slice);
          if (cancelled) return;
          for (const [id, turn] of loaded) fetched.set(id, turn);
        } catch (error) {
          if (cancelled) return;
          if (
            isRetryableSearchError(error) &&
            readAttempt < TRANSIENT_READ_RETRY_DELAYS_MS.length
          ) {
            setIsSearching(true);
            scheduleRetry(TRANSIENT_READ_RETRY_DELAYS_MS, readAttempt);
            readAttempt += 1;
            return;
          }
          setIsSearching(false);
          setSettledQuery(normalizedQuery);
          setFallbackToFullScan(true);
          return;
        }
      }
      if (cancelled) return;

      // Merge FTS candidates and hydrated turns (deduped by messageId), sorted chronologically.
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
      setBlocks(nextBlocks);
      setSettledQuery(normalizedQuery);
      setIsSearching(false);
    };

    void run();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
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
