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
  options?: { bot?: boolean }
): SessionSearchBlock[] {
  const bot = options?.bot === true;
  const [blocks, setBlocks] = useState<SessionSearchBlock[]>(EMPTY_BLOCKS);
  useEffect(() => {
    if (!isSearchOpen || !view) {
      setBlocks(EMPTY_BLOCKS);
      return undefined;
    }
    let cancelled = false;
    let range: ReturnType<ConversationView['acquireRange']> | undefined;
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
    const acquire = () => {
      if (cancelled) return;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      // Pin the new set before releasing the old one, keeping unchanged turns cached.
      const next = view.acquireRange(loadedStart(view), view.turnCount);
      range?.release();
      range = next;
      void next.ready.then(
        () => {
          if (range === next) rebuild();
        },
        (error) => {
          if (cancelled || range !== next) return;
          console.error('Failed to load conversation search', error);
          retryTimer = setTimeout(acquire, 500);
        }
      );
    };
    const unsubscribeStructure = view.subscribe((change) => {
      if (change.kind === 'structure') acquire();
    });
    acquire();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      unsubscribe();
      unsubscribeStructure();
      directory?.release();
      range?.release();
    };
  }, [bot, isSearchOpen, view]);

  return isSearchOpen ? blocks : EMPTY_BLOCKS;
}
