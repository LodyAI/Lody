import {
  evaluateBotBudgetCap,
  getServerNow,
  resolveBotBudgetState,
  type BotId,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { mutateBotBudgetsInRepo, readBotBudgetsFromRepo } from './bot-catalog';

export interface BotBudgetCheckResult {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly budgetId?: string;
  readonly remainingUsd?: number;
  readonly remainingTokens?: number;
}

/**
 * Enforces an owner-approved `BotBudgetDoc` cap before a Bot dispatches new
 * child work. Automatically treats rolled-over weekly/monthly cycles as fresh.
 */
export async function checkBotBudgetForDispatch(args: {
  readonly manager: LoroDocumentManager;
  readonly workspaceId: WorkspaceId;
  readonly botId: BotId;
  readonly now?: number;
}): Promise<BotBudgetCheckResult> {
  const now = args.now ?? getServerNow();
  const budgets = await readBotBudgetsFromRepo(args.manager.repo, args.workspaceId, args.botId);
  const { approved } = resolveBotBudgetState(Object.values(budgets));
  if (!approved) return { allowed: true };
  const evaluation = evaluateBotBudgetCap(approved, now);
  if (evaluation.exhausted) {
    return {
      allowed: false,
      budgetId: approved.id,
      reason:
        evaluation.reason ??
        'Approved Bot budget cap reached. Call lody_bot_metric(action="propose_budget") to request a top-up.',
      remainingUsd: evaluation.remainingUsd,
      remainingTokens: evaluation.remainingTokens,
    };
  }
  return {
    allowed: true,
    budgetId: approved.id,
    remainingUsd: evaluation.remainingUsd,
    remainingTokens: evaluation.remainingTokens,
  };
}

/**
 * Records observed turn cost/token deltas onto the Bot's active approved
 * budget (if any), rolling over weekly/monthly cycle counters when elapsed.
 */
export async function recordBotBudgetUsageInRepo(args: {
  readonly manager: LoroDocumentManager;
  readonly workspaceId: WorkspaceId;
  readonly botId: BotId;
  readonly deltaUsd: number;
  readonly deltaTokens: number;
  readonly now?: number;
}): Promise<void> {
  const addUsd = Number.isFinite(args.deltaUsd) && args.deltaUsd > 0 ? args.deltaUsd : 0;
  const addTokens =
    Number.isFinite(args.deltaTokens) && args.deltaTokens > 0 ? Math.floor(args.deltaTokens) : 0;
  if (addUsd === 0 && addTokens === 0) return;

  const now = args.now ?? getServerNow();
  await mutateBotBudgetsInRepo(
    args.manager.repo,
    args.workspaceId,
    args.botId,
    (existing, write) => {
      const { approved } = resolveBotBudgetState(Object.values(existing));
      if (!approved) return;
      const evaluation = evaluateBotBudgetCap(approved, now);
      const nextCycleStartedAt = evaluation.cycleRolledOver
        ? now
        : (approved.cycleStartedAt ?? approved.approvedAt ?? now);
      write({
        ...approved,
        cycleStartedAt: nextCycleStartedAt,
        spentUsd: Number((evaluation.effectiveSpentUsd + addUsd).toFixed(6)),
        spentTokens: evaluation.effectiveSpentTokens + addTokens,
        updatedAt: now,
      });
    }
  );
}
