import type { BotInboxCardDoc } from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useEffect, useState } from 'react';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  acquireBotInboxRoom,
  EMPTY_BOT_INBOX_CARDS,
  peekBotInboxRoom,
} from '@/lib/bot-flock-rooms';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';

export function useBotInboxCards(options: { enabled?: boolean } = {}): {
  cards: Readonly<Record<string, BotInboxCardDoc>>;
  loaded: boolean;
} {
  const enabled = options.enabled ?? true;
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const userId = useWorkspaceLocalAccountId();
  const [state, setState] = useState<{
    runtime: typeof runtime;
    userId: string | null;
    cards: Readonly<Record<string, BotInboxCardDoc>>;
    loaded: boolean;
  }>(() => ({
    runtime,
    userId: userId ?? null,
    cards: (enabled ? peekBotInboxRoom(runtime, userId) : null) ?? EMPTY_BOT_INBOX_CARDS,
    loaded: Boolean((enabled ? peekBotInboxRoom(runtime, userId) : null) !== null),
  }));

  useEffect(() => {
    if (!runtime || !enabled || !userId) {
      setState((prev) =>
        prev.runtime === null && prev.userId === null && prev.cards === EMPTY_BOT_INBOX_CARDS
          ? prev
          : {
              runtime: null,
              userId: null,
              cards: EMPTY_BOT_INBOX_CARDS,
              loaded: false,
            }
      );
      return undefined;
    }
    const lease = acquireBotInboxRoom(runtime, userId, (cards) => {
      setState((prev) => ({
        ...prev,
        runtime,
        userId,
        cards,
        loaded: true,
      }));
    });
    setState((prev) => ({
      ...prev,
      runtime,
      userId,
      cards: lease.snapshot,
    }));
    return lease.release;
  }, [enabled, runtime, userId]);

  if (!runtime || !enabled || !userId) {
    return { cards: EMPTY_BOT_INBOX_CARDS, loaded: false };
  }
  return {
    cards:
      state.runtime === runtime && state.userId === userId
        ? state.cards
        : (peekBotInboxRoom(runtime, userId) ?? EMPTY_BOT_INBOX_CARDS),
    loaded: state.runtime === runtime && state.userId === userId ? state.loaded : false,
  };
}
