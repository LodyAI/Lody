import { yieldConversationWork } from '@/lib/yield-conversation-work';
import { useEffect, useState } from 'react';
import type { SessionHistory } from '@lody/shared';
import { loadedStart, subscribeOnFrame, type ConversationView } from '@/lib/conversation-view';
import {
  extractSearchBlocksForMessage,
  isHiddenBotSearchTurn,
  searchBlockForItem,
  type SessionSearchBlock,
} from '@/lib/session-chat-search';

const EMPTY_BLOCKS: SessionSearchBlock[] = [];

/**
 * Builds the in-conversation search index lazily, only while search is open.
 *
 * Search is the one reader that genuinely needs every turn's prose, so while
 * it is open the whole conversation is hydrated — TEMPORARILY: the range is
 * pinned for the life of the open search and released when it closes, after
 * which the view's LRU evicts the turns again. Blocks are cached per turn
 * object, so streaming re-extracts only the turn that changed, and the index
 * is refreshed at most once per frame.
 */
export function useIncrementalSearchBlocks(
  view: ConversationView | null | undefined,
  isSearchOpen: boolean,
  options?: { bot?: boolean; disabled?: boolean }
): SessionSearchBlock[] {
  const bot = options?.bot === true;
  const disabled = options?.disabled === true;
  const [blocks, setBlocks] = useState<SessionSearchBlock[]>(EMPTY_BLOCKS);
  useEffect(() => {
    if (!isSearchOpen || !view || disabled) {
      setBlocks(EMPTY_BLOCKS);
      return undefined;
    }
    let cancelled = false;
    const ranges: ReturnType<ConversationView['acquireRange']>[] = [];
    const pinnedIds = new Set<string>();
    const directory = view.acquireDirectory?.();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    // Keep searchable strings only for the life of the open search. Streaming
    // replaces the turn array but normally reuses all except the last item.
    const cache = new WeakMap<SessionHistory, { index: number; blocks: SessionSearchBlock[] }>();
    const byItem = new WeakMap<
      object,
      {
        id: string;
        role: SessionHistory['role'];
        turn: number;
        item: number;
        block?: SessionSearchBlock;
      }
    >();
    let generation = 0;
    const rebuild = async () => {
      if (cancelled) return;
      const current = ++generation;
      let started = performance.now();
      const next: SessionSearchBlock[] = [];
      for (let i = loadedStart(view); i < view.turnCount; i += 1) {
        const turn = view.turn(i);
        if (!turn) continue;
        let cached = cache.get(turn);
        if (!cached || cached.index !== i) {
          const items = turn.items;
          if (bot && isHiddenBotSearchTurn(turn)) {
            cached = { index: i, blocks: [] };
          } else if (!Array.isArray(items) || items.length <= 128) {
            cached = { index: i, blocks: extractSearchBlocksForMessage(turn, i, { bot }) };
          } else {
            const found: SessionSearchBlock[] = [];
            for (let j = 0; j < items.length; j++) {
              const item = items[j];
              if (!item || typeof item !== 'object') continue;
              let hit = byItem.get(item);
              if (
                !hit ||
                hit.turn !== i ||
                hit.item !== j ||
                hit.id !== turn.id ||
                hit.role !== turn.role
              ) {
                hit = {
                  id: turn.id,
                  role: turn.role,
                  turn: i,
                  item: j,
                  block: searchBlockForItem(turn, i, item, j, { bot }),
                };
                byItem.set(item, hit);
              }
              if (hit.block) found.push(hit.block);
              if (j + 1 < items.length && performance.now() - started >= 4) {
                await yieldConversationWork();
                if (cancelled || generation !== current || view.turn(i) !== turn) return;
                started = performance.now();
              }
            }
            cached = { index: i, blocks: found };
          }
          cache.set(turn, cached);
        }
        for (const block of cached.blocks) next.push(block);
      }
      setBlocks(next);
    };
    // Hydration and streaming both rebuild at most once per frame.
    const unsubscribe = subscribeOnFrame((listener) => view.subscribe(listener), rebuild);
    const trackRange = (from: number, to: number) => {
      if (to <= from) return;
      const capturedIds: string[] = [];
      for (let i = from; i < to; i += 1) {
        const id = view.index(i)?.id;
        if (id) {
          capturedIds.push(id);
          pinnedIds.add(id);
        }
      }
      const next = view.acquireRange(from, to);
      ranges.push(next);
      void next.ready.then(
        () => {
          if (!cancelled) rebuild();
        },
        (error) => {
          if (cancelled) return;
          const idx = ranges.indexOf(next);
          if (idx >= 0) ranges.splice(idx, 1);
          next.release();
          for (const id of capturedIds) pinnedIds.delete(id);
          console.error('Failed to load conversation search', error);
          if (!retryTimer) {
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              acquireNewRanges();
            }, 500);
          }
        }
      );
    };
    // Acquire only newly uncovered contiguous runs so prepended directory pages
    // never release or restart in-flight hydration of already-pinned turns.
    const acquireNewRanges = () => {
      if (cancelled) return;
      const start = loadedStart(view);
      const end = view.turnCount;
      if (end <= start) return;
      if (ranges.length === 0) {
        trackRange(start, end);
        return;
      }
      let runStart = -1;
      for (let i = start; i < end; i += 1) {
        const id = view.index(i)?.id;
        const covered = id !== undefined ? pinnedIds.has(id) : false;
        if (!covered && runStart < 0) {
          runStart = i;
        } else if (covered && runStart >= 0) {
          trackRange(runStart, i);
          runStart = -1;
        }
      }
      if (runStart >= 0) trackRange(runStart, end);
    };
    const unsubscribeStructure = view.subscribe((change) => {
      if (change.kind === 'structure') acquireNewRanges();
    });
    acquireNewRanges();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      unsubscribe();
      unsubscribeStructure();
      directory?.release();
      for (const lease of ranges) lease.release();
    };
  }, [bot, disabled, isSearchOpen, view]);

  return isSearchOpen && !disabled ? blocks : EMPTY_BLOCKS;
}
