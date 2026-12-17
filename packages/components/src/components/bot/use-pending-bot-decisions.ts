import type { SessionHistory, SessionHistoryParsed, SessionId } from '@lody/shared';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buildSupersededBotCardKeys,
  collectPendingBotDecisions,
  streamItemsFromBotHistory,
  type PendingBotDecisionItem,
} from './bot-action-engine';
import { useBotConversation } from './bot-conversation';

const EMPTY_PENDING_DECISIONS: readonly PendingBotDecisionItem[] = [];

export function usePendingBotDecisions(options: {
  enabled: boolean;
  sessionId: SessionId;
  history: readonly (SessionHistory | SessionHistoryParsed)[];
  hasPendingLocalUserMessage?: boolean;
}): readonly PendingBotDecisionItem[] {
  const { enabled, sessionId, history, hasPendingLocalUserMessage = false } = options;
  const { t } = useTranslation();
  const coordinator = useBotConversation();

  return useMemo<readonly PendingBotDecisionItem[]>(() => {
    if (!enabled || !coordinator) return EMPTY_PENDING_DECISIONS;
    const streamItems = streamItemsFromBotHistory(sessionId, history);
    const superseded = buildSupersededBotCardKeys({
      items: streamItems,
      tasksById: coordinator.tasks,
      hasPendingLocalUserMessage,
    });
    return collectPendingBotDecisions({
      items: streamItems,
      supersededCardKeys: superseded,
      tasksById: coordinator.tasks,
      supportedCommands: coordinator.supportedActionCommands,
      activeThreadRootId: coordinator.activeThreadRootId,
      translate: (key, fallback, opts) =>
        String(t(key as never, { defaultValue: fallback, ...opts } as never)),
    });
  }, [coordinator, enabled, hasPendingLocalUserMessage, history, sessionId, t]);
}
