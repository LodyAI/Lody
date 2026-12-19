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
  | {
      readonly kind: 'cancel';
      readonly cancelTurnId: string;
      readonly pauseGoal: TGoal | null;
    }
  | {
      readonly kind: 'pause_goal';
      readonly pauseGoal: TGoal;
    };

export type ResolveSessionStopActionOptions<TGoal extends { turnId?: string | null }> = {
  activeAssistantTurnId: string | null | undefined;
  isSessionActive?: boolean;
  pausableGoal?: TGoal | null;
  history: ReadonlyArray<Pick<SessionHistory, 'id' | 'role'> | undefined>;
  fallbackSessionId: string;
};

const normalizeNonEmptyId = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

const findLatestAssistantTurnId = (
  history: ReadonlyArray<Pick<SessionHistory, 'id' | 'role'> | undefined>
): string | null => {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (entry?.role === 'assistant') {
      const id = normalizeNonEmptyId(entry.id);
      if (id) return id;
    }
  }
  return null;
};

/**
 * Single source of truth for both Stop availability (`action !== null`) and
 * execution target so visibility and dispatch cannot drift.
 *
 * Invariants:
 * - An unfinished assistant turn stays stoppable even without presence so the
 *   daemon can close a dead turn.
 * - Live out-of-turn presence targets the latest finalized assistant turn first
 *   (matching a warm agent's retained turn even across multi-turn goals),
 *   falling back to `pausableGoal.turnId` and then `fallbackSessionId`.
 * - A quiescent pausable goal cancels its `turnId` if present, or pauses directly.
 */
export const resolveSessionStopAction = <TGoal extends { turnId?: string | null }>({
  activeAssistantTurnId,
  isSessionActive = false,
  pausableGoal = null,
  history,
  fallbackSessionId,
}: ResolveSessionStopActionOptions<TGoal>): SessionStopAction<TGoal> | null => {
  const activeTurnId = normalizeNonEmptyId(activeAssistantTurnId);
  if (activeTurnId) {
    return { kind: 'cancel', cancelTurnId: activeTurnId, pauseGoal: pausableGoal };
  }

  const goalTurnId = normalizeNonEmptyId(pausableGoal?.turnId);
  if (isSessionActive) {
    const cancelTurnId =
      findLatestAssistantTurnId(history) ?? goalTurnId ?? normalizeNonEmptyId(fallbackSessionId);
    if (cancelTurnId) {
      return { kind: 'cancel', cancelTurnId, pauseGoal: pausableGoal };
    }
  }

  if (goalTurnId) {
    return { kind: 'cancel', cancelTurnId: goalTurnId, pauseGoal: pausableGoal };
  }
  if (pausableGoal) {
    return { kind: 'pause_goal', pauseGoal: pausableGoal };
  }
  return null;
};
