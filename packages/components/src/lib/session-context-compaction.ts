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
 * turn first while live presence reports activity without an unfinished assistant entry.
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
    let latestTurnId: string | null = null;
    for (let i = history.length - 1; i >= 0 && !latestTurnId; i -= 1) {
      const entry = history[i];
      const id = entry?.id?.trim();
      if (!id) continue;
      if (entry?.role === 'assistant') latestTurnId = id;
      // A just-sent turn has no assistant entry until its first chunk arrives.
      else if (entry?.role === 'user') latestTurnId = `assistant:${id}`;
    }
    const cancelTurnId = latestTurnId ?? goalTurnId ?? (fallbackSessionId.trim() || null);
    if (cancelTurnId) return { kind: 'cancel', cancelTurnId, pauseGoal: pausableGoal };
  }

  if (goalTurnId) return { kind: 'cancel', cancelTurnId: goalTurnId, pauseGoal: pausableGoal };
  return pausableGoal ? { kind: 'pause_goal', pauseGoal: pausableGoal } : null;
};

export const getSessionStopTargetKey = (
  action: SessionStopAction<{ threadId: string; turnId?: string | null }>
): string =>
  action.kind === 'cancel' ? `cancel:${action.cancelTurnId}` : `pause:${action.pauseGoal.threadId}`;
