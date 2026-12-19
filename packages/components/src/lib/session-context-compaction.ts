import type { SessionHistory } from '@lody/shared';

export const isSessionContextCompacting = (
  history: readonly Pick<SessionHistory, 'items'>[]
): boolean => {
  for (let entryIndex = history.length - 1; entryIndex >= 0; entryIndex -= 1) {
    const items = history[entryIndex]?.items ?? [];
    for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
      const item = items[itemIndex];
      if (item?.type !== 'tool_call' || item.activityKind !== 'context_compaction') continue;
      return item.status === 'pending' || item.status === 'in_progress';
    }
  }
  return false;
};

export type CanStopAgentOptions = {
  activeAssistantTurnId: string | null;
  isSessionActive?: boolean;
  isGoalActive: boolean;
  canPauseGoal: boolean;
};

/**
 * Stop is exposed while the last assistant turn is unfinished, while live
 * session presence reports out-of-turn activity, or while a goal can be paused.
 * Keeping `activeAssistantTurnId` independent of presence ensures a turn whose
 * agent died stays stoppable so the daemon closes it, while `isSessionActive`
 * prevents out-of-turn running activity from being stranded without Stop.
 */
export const canStopAgentEnabled = ({
  activeAssistantTurnId,
  isSessionActive = false,
  isGoalActive,
  canPauseGoal,
}: CanStopAgentOptions): boolean =>
  activeAssistantTurnId != null || isSessionActive || (isGoalActive && canPauseGoal);

export const resolveStopTurnId = ({
  activeAssistantTurnId,
  goalTurnId,
  isSessionActive = false,
  history,
  fallbackSessionId,
}: {
  activeAssistantTurnId: string | null | undefined;
  goalTurnId?: string | null;
  isSessionActive?: boolean;
  history: ReadonlyArray<Pick<SessionHistory, 'id' | 'role'> | undefined>;
  fallbackSessionId: string;
}): string | null => {
  if (activeAssistantTurnId) return activeAssistantTurnId;
  if (goalTurnId) return goalTurnId;
  if (!isSessionActive) return null;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (entry?.role === 'assistant' && entry.id) {
      return entry.id;
    }
  }
  return fallbackSessionId;
};
