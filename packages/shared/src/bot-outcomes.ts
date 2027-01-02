import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
} from './bot-normalize';
import type { BotId, SessionId } from './ids';

export const BOT_METRIC_VERSION = 1 as const;
export const BOT_BUDGET_VERSION = 1 as const;

export const BOT_METRIC_DIRECTIONS = ['higher_is_better', 'lower_is_better'] as const;
export type BotMetricDirection = (typeof BOT_METRIC_DIRECTIONS)[number];

export const BOT_METRIC_CADENCES = ['hourly', 'daily', 'weekly'] as const;
export type BotMetricCadence = (typeof BOT_METRIC_CADENCES)[number];

export const BOT_METRIC_STATUSES = ['proposed', 'tracking', 'completed', 'dismissed'] as const;
export type BotMetricStatus = (typeof BOT_METRIC_STATUSES)[number];

export const BOT_METRIC_TASK_STATUSES = ['proposed', 'in_progress', 'done', 'dropped'] as const;
export type BotMetricTaskStatus = (typeof BOT_METRIC_TASK_STATUSES)[number];

export const BOT_BUDGET_CYCLES = ['weekly', 'monthly', 'total'] as const;
export type BotBudgetCycle = (typeof BOT_BUDGET_CYCLES)[number];

export const BOT_BUDGET_STATUSES = ['pending', 'approved', 'declined', 'superseded'] as const;
export type BotBudgetStatus = (typeof BOT_BUDGET_STATUSES)[number];

export const BOT_METRIC_MAX_READINGS = 500;
export const BOT_METRIC_MAX_TASKS = 100;

const ENTITY_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface BotMetricReading {
  readonly id: string;
  readonly value: number;
  readonly recordedAt: number;
  readonly note?: string;
  readonly sourcePrUrl?: string;
}

export interface BotMetricOpportunityTask {
  readonly title: string;
  readonly estimatedImpact: string;
  readonly estimatedCostUsd: number;
  readonly status: BotMetricTaskStatus;
  readonly ticketId?: string;
}

export interface BotMetricDoc {
  readonly v: 1;
  readonly id: string;
  readonly botId: BotId;
  readonly sourceSessionId?: SessionId;
  readonly name: string;
  readonly unit: string;
  readonly direction: BotMetricDirection;
  readonly target: number;
  readonly cadence: BotMetricCadence;
  readonly info?: string;
  readonly status: BotMetricStatus;
  readonly readings: readonly BotMetricReading[];
  readonly opportunityPlan: readonly BotMetricOpportunityTask[];
  readonly proposalCardId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface BotBudgetDoc {
  readonly v: 1;
  readonly id: string;
  readonly botId: BotId;
  readonly sourceSessionId?: SessionId;
  readonly revision: number;
  readonly status: BotBudgetStatus;
  readonly budgetUsd?: number;
  readonly budgetTokens?: number;
  readonly cycle: BotBudgetCycle;
  readonly reason: string;
  readonly cycleStartedAt?: number;
  readonly spentUsd: number;
  readonly spentTokens: number;
  readonly proposalCardId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly approvedAt?: number;
}

export const normalizeBotOutcomeEntityId = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return ENTITY_ID_RE.test(trimmed) ? trimmed : undefined;
};

export const buildMetricProposalSubjectRef = (metricId: string): string =>
  `metric_proposal:${metricId}`;

export const parseMetricProposalSubjectRef = (
  subjectRef: string | null | undefined
): string | null => {
  if (!subjectRef || !subjectRef.startsWith('metric_proposal:')) return null;
  return normalizeBotOutcomeEntityId(subjectRef.slice('metric_proposal:'.length)) ?? null;
};

export const buildMetricBudgetSubjectRef = (budgetId: string): string =>
  `metric_budget:${budgetId}`;

export const parseMetricBudgetSubjectRef = (
  subjectRef: string | null | undefined
): string | null => {
  if (!subjectRef || !subjectRef.startsWith('metric_budget:')) return null;
  return normalizeBotOutcomeEntityId(subjectRef.slice('metric_budget:'.length)) ?? null;
};

const normalizeSafeHttpUrl = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password
    ) {
      return undefined;
    }
    return trimmed;
  } catch {
    return undefined;
  }
};

export const normalizeBotMetricReading = (raw: unknown): BotMetricReading | undefined => {
  if (!isPlainRecord(raw)) return undefined;
  const id = normalizeBotOutcomeEntityId(raw.id);
  const value = typeof raw.value === 'number' && Number.isFinite(raw.value) ? raw.value : undefined;
  if (!id || value === undefined) return undefined;
  const recordedAt = normalizeNonNegativeTimestamp(raw.recordedAt, 0);
  const note = normalizeBoundedText(raw.note, 400);
  const sourcePrUrl = normalizeSafeHttpUrl(raw.sourcePrUrl);
  return {
    id,
    value,
    recordedAt,
    ...(note ? { note } : {}),
    ...(sourcePrUrl ? { sourcePrUrl } : {}),
  };
};

export const normalizeBotMetricOpportunityTask = (
  raw: unknown
): BotMetricOpportunityTask | undefined => {
  if (!isPlainRecord(raw)) return undefined;
  const title = normalizeBoundedText(raw.title, 200);
  const estimatedImpact = normalizeBoundedText(raw.estimatedImpact, 200) ?? '';
  const estimatedCostUsd =
    typeof raw.estimatedCostUsd === 'number' &&
    Number.isFinite(raw.estimatedCostUsd) &&
    raw.estimatedCostUsd >= 0
      ? raw.estimatedCostUsd
      : 0;
  const status: BotMetricTaskStatus | undefined =
    raw.status === 'proposed' ||
    raw.status === 'in_progress' ||
    raw.status === 'done' ||
    raw.status === 'dropped'
      ? raw.status
      : undefined;
  if (!title || !status) return undefined;
  const ticketId = normalizeBotOutcomeEntityId(raw.ticketId);
  return {
    title,
    estimatedImpact,
    estimatedCostUsd,
    status,
    ...(ticketId ? { ticketId } : {}),
  };
};

export const normalizeBotMetricDoc = (
  raw: unknown,
  fallbackId?: string
): BotMetricDoc | undefined => {
  if (!isPlainRecord(raw)) return undefined;
  if (raw.v !== undefined && raw.v !== BOT_METRIC_VERSION) return undefined;
  const id = normalizeBotOutcomeEntityId(raw.id ?? fallbackId);
  const botId = normalizeBoundedText(raw.botId, 200) as BotId | undefined;
  const name = normalizeBoundedText(raw.name, 140);
  const unit = typeof raw.unit === 'string' ? raw.unit.trim().slice(0, 40) : '';
  const direction: BotMetricDirection | undefined =
    raw.direction === 'higher_is_better' || raw.direction === 'lower_is_better'
      ? raw.direction
      : undefined;
  const target =
    typeof raw.target === 'number' && Number.isFinite(raw.target) ? raw.target : undefined;
  const cadence: BotMetricCadence =
    raw.cadence === 'hourly' || raw.cadence === 'daily' || raw.cadence === 'weekly'
      ? raw.cadence
      : 'daily';
  const status: BotMetricStatus | undefined =
    raw.status === 'proposed' ||
    raw.status === 'tracking' ||
    raw.status === 'completed' ||
    raw.status === 'dismissed'
      ? raw.status
      : undefined;
  if (!id || !botId || !name || !direction || target === undefined || !status) return undefined;

  const sourceSessionId = normalizeBoundedText(raw.sourceSessionId, 200) as SessionId | undefined;
  const info = normalizeBoundedText(raw.info, 160);
  const proposalCardId = normalizeBotOutcomeEntityId(raw.proposalCardId);
  const createdAt = normalizeNonNegativeTimestamp(raw.createdAt, 0);
  const updatedAt = normalizeNonNegativeTimestamp(raw.updatedAt, createdAt);

  const readings: BotMetricReading[] = [];
  if (Array.isArray(raw.readings)) {
    for (const item of raw.readings) {
      const normalized = normalizeBotMetricReading(item);
      if (normalized) readings.push(normalized);
      if (readings.length >= BOT_METRIC_MAX_READINGS) break;
    }
  }
  readings.sort((a, b) => a.recordedAt - b.recordedAt || a.id.localeCompare(b.id));

  const opportunityPlan: BotMetricOpportunityTask[] = [];
  if (Array.isArray(raw.opportunityPlan)) {
    for (const item of raw.opportunityPlan) {
      const normalized = normalizeBotMetricOpportunityTask(item);
      if (normalized) opportunityPlan.push(normalized);
      if (opportunityPlan.length >= BOT_METRIC_MAX_TASKS) break;
    }
  }

  return {
    v: BOT_METRIC_VERSION,
    id,
    botId,
    ...(sourceSessionId ? { sourceSessionId } : {}),
    name,
    unit,
    direction,
    target,
    cadence,
    ...(info ? { info } : {}),
    status,
    readings,
    opportunityPlan,
    ...(proposalCardId ? { proposalCardId } : {}),
    createdAt,
    updatedAt,
  };
};

export const normalizeBotBudgetDoc = (
  raw: unknown,
  fallbackId?: string
): BotBudgetDoc | undefined => {
  if (!isPlainRecord(raw)) return undefined;
  if (raw.v !== undefined && raw.v !== BOT_BUDGET_VERSION) return undefined;
  const id = normalizeBotOutcomeEntityId(raw.id ?? fallbackId);
  const botId = normalizeBoundedText(raw.botId, 200) as BotId | undefined;
  const revision =
    typeof raw.revision === 'number' && Number.isInteger(raw.revision) && raw.revision >= 1
      ? raw.revision
      : 1;
  const status: BotBudgetStatus | undefined =
    raw.status === 'pending' ||
    raw.status === 'approved' ||
    raw.status === 'declined' ||
    raw.status === 'superseded'
      ? raw.status
      : undefined;
  const cycle: BotBudgetCycle | undefined =
    raw.cycle === 'weekly' || raw.cycle === 'monthly' || raw.cycle === 'total'
      ? raw.cycle
      : undefined;
  const budgetUsd =
    typeof raw.budgetUsd === 'number' && Number.isFinite(raw.budgetUsd) && raw.budgetUsd > 0
      ? raw.budgetUsd
      : undefined;
  const budgetTokens =
    typeof raw.budgetTokens === 'number' &&
    Number.isFinite(raw.budgetTokens) &&
    raw.budgetTokens > 0
      ? Math.floor(raw.budgetTokens)
      : undefined;
  const reason = normalizeBoundedText(raw.reason, 600);
  if (!id || !botId || !status || !cycle || !reason) return undefined;
  if (budgetUsd === undefined && budgetTokens === undefined) return undefined;

  const sourceSessionId = normalizeBoundedText(raw.sourceSessionId, 200) as SessionId | undefined;
  const proposalCardId = normalizeBotOutcomeEntityId(raw.proposalCardId);
  const createdAt = normalizeNonNegativeTimestamp(raw.createdAt, 0);
  const updatedAt = normalizeNonNegativeTimestamp(raw.updatedAt, createdAt);
  const cycleStartedAt =
    typeof raw.cycleStartedAt === 'number' &&
    Number.isFinite(raw.cycleStartedAt) &&
    raw.cycleStartedAt > 0
      ? raw.cycleStartedAt
      : undefined;
  const approvedAt =
    typeof raw.approvedAt === 'number' && Number.isFinite(raw.approvedAt) && raw.approvedAt > 0
      ? raw.approvedAt
      : undefined;
  const spentUsd =
    typeof raw.spentUsd === 'number' && Number.isFinite(raw.spentUsd) && raw.spentUsd >= 0
      ? raw.spentUsd
      : 0;
  const spentTokens =
    typeof raw.spentTokens === 'number' && Number.isFinite(raw.spentTokens) && raw.spentTokens >= 0
      ? Math.floor(raw.spentTokens)
      : 0;

  return {
    v: BOT_BUDGET_VERSION,
    id,
    botId,
    ...(sourceSessionId ? { sourceSessionId } : {}),
    revision,
    status,
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    ...(budgetTokens !== undefined ? { budgetTokens } : {}),
    cycle,
    reason,
    ...(cycleStartedAt !== undefined ? { cycleStartedAt } : {}),
    spentUsd,
    spentTokens,
    ...(proposalCardId ? { proposalCardId } : {}),
    createdAt,
    updatedAt,
    ...(approvedAt !== undefined ? { approvedAt } : {}),
  };
};

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

export const getBotBudgetCycleDurationMs = (cycle: BotBudgetCycle): number | null => {
  if (cycle === 'weekly') return WEEK_MS;
  if (cycle === 'monthly') return MONTH_MS;
  return null;
};

export interface BotBudgetEvaluation {
  readonly exhausted: boolean;
  readonly cycleRolledOver: boolean;
  readonly effectiveSpentUsd: number;
  readonly effectiveSpentTokens: number;
  readonly remainingUsd?: number;
  readonly remainingTokens?: number;
  readonly reason?: string;
}

/**
 * Evaluates whether an approved `BotBudgetDoc` has reached its USD or token cap
 * for the current cycle, accounting for automatic weekly/monthly cycle rollover.
 */
export function evaluateBotBudgetCap(
  budget: BotBudgetDoc | null | undefined,
  now: number
): BotBudgetEvaluation {
  if (!budget || budget.status !== 'approved') {
    return {
      exhausted: false,
      cycleRolledOver: false,
      effectiveSpentUsd: 0,
      effectiveSpentTokens: 0,
    };
  }
  const durationMs = getBotBudgetCycleDurationMs(budget.cycle);
  const startedAt = budget.cycleStartedAt ?? budget.approvedAt ?? budget.createdAt;
  const cycleRolledOver = durationMs !== null && startedAt > 0 && now - startedAt >= durationMs;
  const effectiveSpentUsd = cycleRolledOver ? 0 : budget.spentUsd;
  const effectiveSpentTokens = cycleRolledOver ? 0 : budget.spentTokens;

  const remainingUsd =
    budget.budgetUsd !== undefined ? Math.max(0, budget.budgetUsd - effectiveSpentUsd) : undefined;
  const remainingTokens =
    budget.budgetTokens !== undefined
      ? Math.max(0, budget.budgetTokens - effectiveSpentTokens)
      : undefined;

  const usdExhausted = budget.budgetUsd !== undefined && effectiveSpentUsd >= budget.budgetUsd;
  const tokensExhausted =
    budget.budgetTokens !== undefined && effectiveSpentTokens >= budget.budgetTokens;

  let reason: string | undefined;
  if (usdExhausted && budget.budgetUsd !== undefined) {
    reason = `USD budget cap reached ($${effectiveSpentUsd.toFixed(2)} / $${budget.budgetUsd.toFixed(2)} ${budget.cycle})`;
  } else if (tokensExhausted && budget.budgetTokens !== undefined) {
    reason = `Token budget cap reached (${effectiveSpentTokens.toLocaleString()} / ${budget.budgetTokens.toLocaleString()} ${budget.cycle})`;
  }

  return {
    exhausted: usdExhausted || tokensExhausted,
    cycleRolledOver,
    effectiveSpentUsd,
    effectiveSpentTokens,
    ...(remainingUsd !== undefined ? { remainingUsd } : {}),
    ...(remainingTokens !== undefined ? { remainingTokens } : {}),
    ...(reason ? { reason } : {}),
  };
}

/** Picks the active approved budget and latest pending proposal from a Bot's budget rows. */
export function resolveBotBudgetState(budgets: readonly BotBudgetDoc[]): {
  readonly approved: BotBudgetDoc | null;
  readonly pending: BotBudgetDoc | null;
  readonly maxRevision: number;
} {
  let approved: BotBudgetDoc | null = null;
  let pending: BotBudgetDoc | null = null;
  let maxRevision = 0;

  for (const doc of budgets) {
    if (doc.revision > maxRevision) maxRevision = doc.revision;
    if (doc.status === 'approved') {
      if (!approved || doc.revision > approved.revision || doc.updatedAt > approved.updatedAt) {
        approved = doc;
      }
    } else if (doc.status === 'pending') {
      if (!pending || doc.revision > pending.revision || doc.updatedAt > pending.updatedAt) {
        pending = doc;
      }
    }
  }

  return { approved, pending, maxRevision };
}
