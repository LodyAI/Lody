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

export type SessionStopAction<
  TGoal extends { turnId?: string | null } = { turnId?: string | null },
> =
  | { readonly kind: 'cancel'; readonly cancelTurnId: string; readonly pauseGoal: TGoal | null }
  | { readonly kind: 'pause_goal'; readonly pauseGoal: TGoal };

/**
 * Single source of truth for Stop availability (`action !== null`) and target turnId.
 * Keeps dead unfinished turns stoppable without presence, and targets the latest
 * finalized assistant turn first while live presence reports out-of-turn activity.
 */
export const resolveSessionStopAction = <TGoal extends { turnId?: string | null }>({
  activeAssistantTurnId,
  isSessionActive = false,
  pausableGoal = null,
  history,
  fallbackSessionId,
}: {
  activeAssistantTurnId: string | null | undefined;
  isSessionActive?: boolean;
  pausableGoal?: TGoal | null;
  history: ReadonlyArray<Pick<SessionHistory, 'id' | 'role'> | undefined>;
  fallbackSessionId: string;
}): SessionStopAction<TGoal> | null => {
  const activeTurnId = activeAssistantTurnId?.trim() || null;
  if (activeTurnId) return { kind: 'cancel', cancelTurnId: activeTurnId, pauseGoal: pausableGoal };

  const goalTurnId = pausableGoal?.turnId?.trim() || null;
  if (isSessionActive) {
    let latestAssistantId: string | null = null;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i]?.role === 'assistant') {
        latestAssistantId = history[i]?.id?.trim() || null;
        if (latestAssistantId) break;
      }
    }
    const cancelTurnId = latestAssistantId ?? goalTurnId ?? (fallbackSessionId.trim() || null);
    if (cancelTurnId) return { kind: 'cancel', cancelTurnId, pauseGoal: pausableGoal };
  }

  if (goalTurnId) return { kind: 'cancel', cancelTurnId: goalTurnId, pauseGoal: pausableGoal };
  return pausableGoal ? { kind: 'pause_goal', pauseGoal: pausableGoal } : null;
};
