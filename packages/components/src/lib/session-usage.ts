import type { AcpCapabilityCacheEntry } from '@lody/shared';
import {
  CODEX_SPARK_LIMIT_ID,
  isSubscriptionQuotaEligible,
  normalizePersistedRateLimit,
  parseRateLimitEntryKey,
  type AgentConfigCliType,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineViewMeta,
  type SessionContextWindowUsage,
} from '@lody/shared';
import type { TFunction } from 'i18next';
import { clamp } from './clamp';

export const FIVE_HOUR_WINDOW_SECONDS = 5 * 60 * 60;
export const SEVEN_DAY_WINDOW_SECONDS = 7 * 24 * 60 * 60;

export type MachineRateLimits = MachineViewMeta['raceLimits'];
export type MachineRateLimitUsage = MachineRateLimits[string];

export type AgentRateLimitEntry = {
  key: string;
  limits: MachineRateLimitUsage;
  agentConfigId: AgentConfigId | null;
  cliType: string;
  limitId: string | null;
};

export type ContextWindowUsageData = {
  usedTokens: number;
  remainingTokens: number;
  contextWindow: number;
  usedPercentage: number;
  remainingPercentage: number;
};

export type AgentRateLimitWindow = {
  label?: string;
  usedPercent: number;
  /** Retained for arithmetic only; all UI surfaces must display `usedPercent`. */
  remainingPercent: number;
  windowDurationSeconds: number | null;
  resetsAtEpochSeconds: number | null;
};

export type QuotaTone = 'normal' | 'warning' | 'critical';

export type QuotaWindowSummary = AgentRateLimitWindow & {
  tone: QuotaTone;
};

export type AgentQuotaSummary = {
  entry: AgentRateLimitEntry;
  planName: string | null;
  limitName: string | null;
  fiveHour: QuotaWindowSummary | null;
  weekly: QuotaWindowSummary | null;
  windows: QuotaWindowSummary[];
  isGemini: boolean;
};

export const QUOTA_WARNING_USED_PERCENT = 75;
export const QUOTA_URGENT_REMAINING_PERCENT = 15;
export const QUOTA_URGENT_USED_PERCENT = 100 - QUOTA_URGENT_REMAINING_PERCENT;
export const QUOTA_CRITICAL_USED_PERCENT = 90;

export const DESKTOP_COMPOSER_COMPACT_FACE_MAX_PX = 280;
export const DESKTOP_STRIP_PLENTIFUL_BUFFER_PX = 72;
export const DESKTOP_STRIP_MIN_TRUNCATED_LABEL_PX = 40;
export const DESKTOP_STRIP_ROW_GAP_PX = 6;

const DESKTOP_STRIP_TRIGGER_PADDING_PX = 16;
const DESKTOP_STRIP_SEPARATOR_PX = 21;
const DESKTOP_STRIP_RING_AND_GAP_PX = 18;
const DESKTOP_STRIP_LABEL_VALUE_GAP_PX = 4;
const DESKTOP_STRIP_PILL_GAP_PX = 10;
const DESKTOP_STRIP_COMPACT_FALLBACK_PX = 56;
const DESKTOP_STRIP_CHAR_WIDTH_CJK_PX = 12;
const DESKTOP_STRIP_CHAR_WIDTH_LATIN_PX = 7;
const DESKTOP_STRIP_DIGIT_WIDTH_PX = 7;

export type DesktopComposerFooterBudget = {
  containerWidth: number;
  leftNaturalWidth: number;
  leftUnshrinkableWidth: number;
  hasTruncatingLeftLabel: boolean;
};

export type DesktopStripQuotaPill = {
  key: string;
  kind: 'five-hour' | 'weekly' | 'other';
  label: string;
  usedPercent: number;
  tone: QuotaTone;
};

export type DesktopStripUsagePlan =
  | { mode: 'hidden' }
  | { mode: 'compact-fallback'; percent: number; tone: QuotaTone }
  | { mode: 'strip'; showContext: boolean; pills: DesktopStripQuotaPill[] };

/** Strict `>` threshold (`< 15%` remaining ⇔ `> 85%` used). */
export function isQuotaWindowUrgent(usedPercent: number): boolean {
  return Number.isFinite(usedPercent) && usedPercent > QUOTA_URGENT_USED_PERCENT;
}

function estimateStripTextWidthPx(text: string): number {
  let width = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    const isWide =
      (codePoint >= 0x2e80 && codePoint <= 0x9fff) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60);
    width += isWide ? DESKTOP_STRIP_CHAR_WIDTH_CJK_PX : DESKTOP_STRIP_CHAR_WIDTH_LATIN_PX;
  }
  return width;
}

function estimateStripPillWidthPx(label: string, percent: number): number {
  const valueText = `${Math.round(clampPercentage(percent))}%`;
  return (
    DESKTOP_STRIP_RING_AND_GAP_PX +
    estimateStripTextWidthPx(label) +
    DESKTOP_STRIP_LABEL_VALUE_GAP_PX +
    valueText.length * DESKTOP_STRIP_DIGIT_WIDTH_PX
  );
}

/**
 * Estimates the desktop strip's intrinsic width from its text and rounded values
 * so layout decisions never depend on the popover trigger's own rendered width.
 */
export function estimateDesktopStripWidthPx({
  contextLabel,
  contextPercent,
  pills,
}: {
  contextLabel?: string;
  contextPercent?: number | null;
  pills: readonly DesktopStripQuotaPill[];
}): number {
  const hasContext = contextPercent != null && Number.isFinite(contextPercent);
  const pillWidths = pills.map((pill) => estimateStripPillWidthPx(pill.label, pill.usedPercent));
  if (!hasContext && pillWidths.length === 0) return 0;

  let contentWidth = 0;
  if (hasContext) {
    contentWidth += estimateStripPillWidthPx(contextLabel ?? 'Ctx', contextPercent);
  }
  if (hasContext && pillWidths.length > 0) {
    contentWidth += DESKTOP_STRIP_SEPARATOR_PX;
  }
  if (pillWidths.length > 0) {
    contentWidth +=
      pillWidths.reduce((sum, width) => sum + width, 0) +
      (pillWidths.length - 1) * DESKTOP_STRIP_PILL_GAP_PX;
  }
  return DESKTOP_STRIP_TRIGGER_PADDING_PX + contentWidth;
}

function pickMostUrgentPill(pills: readonly DesktopStripQuotaPill[]): DesktopStripQuotaPill {
  return [...pills].sort((left, right) => {
    if (right.usedPercent !== left.usedPercent) return right.usedPercent - left.usedPercent;
    if (left.kind === 'five-hour' && right.kind !== 'five-hour') return -1;
    if (right.kind === 'five-hour' && left.kind !== 'five-hour') return 1;
    return 0;
  })[0]!;
}

/**
 * Decides which items the desktop usage strip may display without crowding run-config controls:
 * - Very plentiful space: show Context (when present) and all reported quota pills.
 * - Tight space with urgent quota (`< 15%` remaining / `> 85%` used): show only urgent pill(s) that fit.
 * - Otherwise: fall back to Context only (or compact `%`, or hidden on new chats).
 */
export function resolveDesktopStripUsagePlan({
  contextLabel,
  contextPercent,
  quotaPills,
  budget,
}: {
  contextLabel: string;
  contextPercent: number | null;
  quotaPills: readonly DesktopStripQuotaPill[];
  budget?: DesktopComposerFooterBudget;
}): DesktopStripUsagePlan {
  const validContextPercent =
    contextPercent != null && Number.isFinite(contextPercent) ? contextPercent : null;
  const hasContext = validContextPercent !== null;
  if (!hasContext && quotaPills.length === 0) return { mode: 'hidden' };

  if (budget === undefined) {
    return { mode: 'strip', showContext: hasContext, pills: [...quotaPills] };
  }

  const urgentPills = quotaPills.filter((pill) => isQuotaWindowUrgent(pill.usedPercent));
  const rowGap = budget.leftNaturalWidth > 0 ? DESKTOP_STRIP_ROW_GAP_PX : 0;

  if (budget.containerWidth <= 0) {
    if (hasContext) {
      return { mode: 'strip', showContext: true, pills: urgentPills };
    }
    return urgentPills.length > 0
      ? { mode: 'strip', showContext: false, pills: urgentPills }
      : { mode: 'hidden' };
  }

  const fullWidth = estimateDesktopStripWidthPx({
    contextLabel,
    contextPercent: validContextPercent,
    pills: quotaPills,
  });
  if (
    budget.containerWidth > DESKTOP_COMPOSER_COMPACT_FACE_MAX_PX &&
    budget.leftNaturalWidth + rowGap + fullWidth + DESKTOP_STRIP_PLENTIFUL_BUFFER_PX <=
      budget.containerWidth
  ) {
    return { mode: 'strip', showContext: hasContext, pills: [...quotaPills] };
  }

  if (urgentPills.length > 0) {
    const leftUrgentFloor = Math.min(
      budget.leftNaturalWidth,
      budget.leftUnshrinkableWidth +
        (budget.hasTruncatingLeftLabel ? DESKTOP_STRIP_MIN_TRUNCATED_LABEL_PX : 0)
    );
    const availableForUrgent = budget.containerWidth - leftUrgentFloor - rowGap;
    const allUrgentWidth = estimateDesktopStripWidthPx({
      contextLabel,
      contextPercent: validContextPercent,
      pills: urgentPills,
    });
    if (allUrgentWidth <= availableForUrgent) {
      return { mode: 'strip', showContext: hasContext, pills: urgentPills };
    }
    if (urgentPills.length > 1) {
      const mostUrgent = pickMostUrgentPill(urgentPills);
      const singleUrgentWidth = estimateDesktopStripWidthPx({
        contextLabel,
        contextPercent: validContextPercent,
        pills: [mostUrgent],
      });
      if (singleUrgentWidth <= availableForUrgent) {
        return { mode: 'strip', showContext: hasContext, pills: [mostUrgent] };
      }
    }
  }

  if (validContextPercent !== null) {
    const availableForContext = budget.containerWidth - budget.leftUnshrinkableWidth - rowGap;
    const contextOnlyWidth = estimateDesktopStripWidthPx({
      contextLabel,
      contextPercent: validContextPercent,
      pills: [],
    });
    if (contextOnlyWidth <= availableForContext) {
      return { mode: 'strip', showContext: true, pills: [] };
    }
    return { mode: 'compact-fallback', percent: validContextPercent, tone: 'normal' };
  }

  if (urgentPills.length > 0) {
    const availableForCompact = budget.containerWidth - budget.leftUnshrinkableWidth - rowGap;
    if (DESKTOP_STRIP_COMPACT_FALLBACK_PX <= availableForCompact) {
      const mostUrgent = pickMostUrgentPill(urgentPills);
      return {
        mode: 'compact-fallback',
        percent: mostUrgent.usedPercent,
        tone: mostUrgent.tone,
      };
    }
  }

  return { mode: 'hidden' };
}

/** Strict `>` thresholds (`> 75` warning, `> 90` critical) shared across all quota surfaces. */
export function getQuotaUsedTone(usedPercent: number): QuotaTone {
  if (!Number.isFinite(usedPercent)) return 'normal';
  if (usedPercent > QUOTA_CRITICAL_USED_PERCENT) return 'critical';
  if (usedPercent > QUOTA_WARNING_USED_PERCENT) return 'warning';
  return 'normal';
}

const clampPercentage = (value: number): number => clamp(value, [0, 100]);

export function normalizeRateLimitUsedPercent(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  return clampPercentage(value);
}

export function getRateLimitRemainingPercent(value: number | null | undefined): number | null {
  const usedPercent = normalizeRateLimitUsedPercent(value);
  return usedPercent == null ? null : clampPercentage(100 - usedPercent);
}

export function getAgentRateLimitWindows(limits: MachineRateLimitUsage): AgentRateLimitWindow[] {
  return limits.windows.flatMap((window) => {
    const usedPercent = normalizeRateLimitUsedPercent(window.usedPercent);
    if (usedPercent === null) return [];
    return [
      {
        ...(window.label?.trim() ? { label: window.label.trim() } : {}),
        usedPercent,
        remainingPercent: clampPercentage(100 - usedPercent),
        windowDurationSeconds:
          window.windowDurationSeconds != null && Number.isFinite(window.windowDurationSeconds)
            ? window.windowDurationSeconds
            : null,
        resetsAtEpochSeconds: window.resetsAtEpochSeconds,
      },
    ];
  });
}

export function formatRateLimitWindowShortLabel(windowDurationSeconds: number | null): string {
  if (windowDurationSeconds == null || !Number.isFinite(windowDurationSeconds)) return 'Usage';
  if (windowDurationSeconds % (24 * 60 * 60) === 0) {
    return `${windowDurationSeconds / (24 * 60 * 60)}d`;
  }
  if (windowDurationSeconds % (60 * 60) === 0) {
    return `${windowDurationSeconds / (60 * 60)}h`;
  }
  return `${windowDurationSeconds / 60}m`;
}

/** "5 hours", "Weekly", or the short `3d` form for any other window the provider reports. */
export function formatRateLimitWindowDurationLabel(
  windowDurationSeconds: number | null,
  t: TFunction
): string {
  if (windowDurationSeconds === SEVEN_DAY_WINDOW_SECONDS) {
    return t('sessions.usage.weekly', 'Weekly');
  }
  if (windowDurationSeconds === FIVE_HOUR_WINDOW_SECONDS) {
    return t('sessions.usage.fiveHour', '5 hours');
  }
  if (windowDurationSeconds === null) {
    return t('sessions.usage.limit', 'Usage');
  }
  return formatRateLimitWindowShortLabel(windowDurationSeconds);
}

export function formatAgentRateLimitWindowLabel(
  window: AgentRateLimitWindow,
  durationLabel: string,
  t: TFunction
): string {
  return window.label
    ? t('machines.rateLimits.namedWindow', '{{duration}} · {{label}}', {
        duration: durationLabel,
        label: window.label,
      })
    : durationLabel;
}

export function getContextWindowUsageData(
  usage: SessionContextWindowUsage | null | undefined
): ContextWindowUsageData | null {
  if (!usage || !Number.isFinite(usage.size) || usage.size <= 0) return null;

  const contextWindow = usage.size;
  const usedTokens = Number.isFinite(usage.used) ? Math.max(0, usage.used) : 0;
  const remainingTokens = Math.max(0, contextWindow - usedTokens);
  const usedPercentage = clampPercentage((usedTokens / contextWindow) * 100);

  return {
    usedTokens,
    remainingTokens,
    contextWindow,
    usedPercentage,
    remainingPercentage: clampPercentage(100 - usedPercentage),
  };
}

export function canShowSubscriptionRateLimits({
  capability,
  cliType,
  agentType,
  config,
}: {
  cliType: AgentConfigCliType;
  agentType: string;
  config?: Pick<
    AgentConfigMeta,
    'brandId' | 'env' | 'codexAuth' | 'accountProfile' | 'magpieGatewayUrl' | 'accountKind'
  > | null;
  capability?: AcpCapabilityCacheEntry['rateLimits'];
}): boolean {
  return (
    capability?.version === 1 && isSubscriptionQuotaEligible({ ...config, cliType, agentType })
  );
}

export function resolveSessionRateLimits({
  cliType,
  agentType,
  agentConfigId,
  agentConfig,
  machine,
}: {
  cliType: AgentConfigCliType;
  agentType: string;
  agentConfigId?: AgentConfigId | null;
  agentConfig?: Pick<
    AgentConfigMeta,
    'brandId' | 'env' | 'codexAuth' | 'accountProfile' | 'magpieGatewayUrl' | 'accountKind'
  > | null;
  machine?: Pick<MachineViewMeta, 'acpCapabilities' | 'raceLimits'> | null;
}): MachineRateLimits | undefined {
  if (agentConfigId && !agentConfig) return undefined;
  return canShowSubscriptionRateLimits({
    cliType,
    agentType,
    config: agentConfig,
    capability: agentConfigId ? machine?.acpCapabilities?.[agentConfigId]?.rateLimits : undefined,
  })
    ? machine?.raceLimits
    : undefined;
}

const normalizeModelName = (value: string | null | undefined): string =>
  value?.toLowerCase().replace(/[^a-z0-9]+/g, '') ?? '';

function parseProviderPrefixedModelId(modelId: string | null | undefined): string | null {
  if (!modelId) return null;
  const slashIndex = modelId.indexOf('/');
  if (slashIndex <= 0) return null;
  const rawProvider = modelId.slice(0, slashIndex).trim();
  if (!rawProvider) return null;
  try {
    return decodeURIComponent(rawProvider).trim() || null;
  } catch {
    return rawProvider;
  }
}

const modelNamesMatch = (left: string, right: string): boolean => {
  if (!left || !right) return false;
  return (
    left === right ||
    (left.length >= 4 && right.includes(left)) ||
    (right.length >= 4 && left.includes(right))
  );
};

export function getAgentRateLimitEntries(
  rateLimits: MachineRateLimits | null | undefined,
  agentType: string,
  agentConfigId?: AgentConfigId | null
): AgentRateLimitEntry[] {
  return Object.entries(rateLimits ?? {})
    .flatMap(([key, value]) => {
      const parsed = parseRateLimitEntryKey(key);
      const limits = normalizePersistedRateLimit(parsed.cliType, parsed.limitId, value);
      return limits
        ? [
            {
              key,
              limits,
              agentConfigId: parsed.agentConfigId,
              cliType: parsed.cliType,
              limitId: parsed.limitId,
            },
          ]
        : [];
    })
    .filter(
      (entry) => entry.cliType === agentType && entry.agentConfigId === (agentConfigId ?? null)
    );
}

export function resolveAgentRateLimitForModel({
  rateLimits,
  agentType,
  agentConfigId,
  modelId,
}: {
  rateLimits: MachineRateLimits | null | undefined;
  agentType: string;
  agentConfigId?: AgentConfigId | null;
  modelId: string | null | undefined;
}): AgentRateLimitEntry | null {
  const entries = getAgentRateLimitEntries(rateLimits, agentType, agentConfigId);
  if (entries.length === 0) return null;

  const normalizedModelId = normalizeModelName(modelId);
  if (normalizedModelId) {
    const namedMatch = entries
      .map((entry) => ({ entry, name: normalizeModelName(entry.limits.limitName) }))
      .filter(({ name }) => modelNamesMatch(normalizedModelId, name))
      .sort((left, right) => right.name.length - left.name.length)[0]?.entry;
    if (namedMatch) return namedMatch;

    const exactLimitIdMatch = entries.find(
      (entry) => normalizeModelName(entry.limitId) === normalizedModelId
    );
    if (exactLimitIdMatch) return exactLimitIdMatch;

    const wantsCodexSpark = agentType === 'codex' && normalizedModelId.includes('spark');
    if (wantsCodexSpark) {
      return (
        entries.find(
          (entry) =>
            entry.limitId === CODEX_SPARK_LIMIT_ID ||
            normalizeModelName(entry.limits.limitName).includes('spark')
        ) ?? null
      );
    }

    const modelProviderId = parseProviderPrefixedModelId(modelId);
    if (modelProviderId) {
      const normalizedProviderId = normalizeModelName(modelProviderId);
      const providerEntry = entries.find((entry) => {
        if (entry.limitId !== null && normalizeModelName(entry.limitId) === normalizedProviderId) {
          return true;
        }
        const scopeProvider = entry.limits.scope?.providerId;
        return (
          Boolean(scopeProvider) &&
          normalizeModelName(scopeProvider) === normalizedProviderId &&
          !entry.limits.limitName?.trim()
        );
      });
      if (providerEntry) return providerEntry;
    }
  }

  const genericEntry = entries.find(
    (entry) => entry.limitId === null || entry.limitId === agentType
  );
  if (genericEntry) return genericEntry;

  // With no selected model, a single provider-reported tier is still useful.
  // Once a model is selected, avoid showing a model-specific tier that did not
  // match it (for example, Spark quota beside a standard Codex model).
  return normalizedModelId ? null : (entries[0] ?? null);
}

function isGeminiRateLimitContext({
  agentType,
  modelId,
  entry,
}: {
  agentType: string;
  modelId?: string | null;
  entry: AgentRateLimitEntry;
}): boolean {
  const loweredAgent = agentType.toLowerCase();
  if (loweredAgent.includes('gemini')) return true;
  const loweredModel = modelId?.toLowerCase() ?? '';
  if (loweredModel.includes('gemini')) return true;
  const loweredProvider = entry.limits.scope?.providerId?.toLowerCase() ?? '';
  if (loweredProvider.includes('gemini')) return true;
  return false;
}

function selectQuotaWindowByDuration(
  windows: readonly QuotaWindowSummary[],
  durationSeconds: number,
  preferGeminiLabel: boolean
): QuotaWindowSummary | null {
  const matches = windows.filter((window) => window.windowDurationSeconds === durationSeconds);
  if (matches.length === 0) return null;
  if (preferGeminiLabel) {
    const geminiMatch = matches.find((window) => window.label?.toLowerCase().includes('gemini'));
    if (geminiMatch) return geminiMatch;
  }
  const unlabeled = matches.find((window) => !window.label);
  if (unlabeled) return unlabeled;
  const canonicalLabel =
    durationSeconds === FIVE_HOUR_WINDOW_SECONDS
      ? 'five_hour'
      : durationSeconds === SEVEN_DAY_WINDOW_SECONDS
        ? 'seven_day'
        : null;
  if (canonicalLabel) {
    const canonicalMatch = matches.find(
      (window) => window.label?.toLowerCase() === canonicalLabel
    );
    if (canonicalMatch) return canonicalMatch;
  }
  return matches[0] ?? null;
}

export function resolveAgentQuotaSummary({
  rateLimits,
  agentType,
  agentConfigId,
  modelId,
}: {
  rateLimits: MachineRateLimits | null | undefined;
  agentType: string;
  agentConfigId?: AgentConfigId | null;
  modelId?: string | null;
}): AgentQuotaSummary | null {
  const entry = resolveAgentRateLimitForModel({
    rateLimits,
    agentType,
    agentConfigId,
    modelId,
  });
  if (!entry) return null;

  const windows: QuotaWindowSummary[] = getAgentRateLimitWindows(entry.limits).map((window) => ({
    ...window,
    tone: getQuotaUsedTone(window.usedPercent),
  }));
  const isGemini = isGeminiRateLimitContext({ agentType, modelId, entry });
  const fiveHour = selectQuotaWindowByDuration(windows, FIVE_HOUR_WINDOW_SECONDS, isGemini);
  const weekly = selectQuotaWindowByDuration(windows, SEVEN_DAY_WINDOW_SECONDS, isGemini);

  return {
    entry,
    planName: entry.limits.planName?.trim() || null,
    limitName: entry.limits.limitName?.trim() || null,
    fiveHour,
    weekly,
    windows,
    isGemini,
  };
}

export function resolveAgentConfigQuotaSummary({
  config,
  machine,
  modelId,
}: {
  config: Pick<
    AgentConfigMeta,
    | 'id'
    | 'cliType'
    | 'agentType'
    | 'brandId'
    | 'env'
    | 'codexAuth'
    | 'accountProfile'
    | 'magpieGatewayUrl'
  >;
  machine: Pick<MachineViewMeta, 'acpCapabilities' | 'raceLimits'> | null | undefined;
  modelId?: string | null;
}): AgentQuotaSummary | null {
  if (!machine) return null;
  if (
    !canShowSubscriptionRateLimits({
      cliType: config.cliType,
      agentType: config.agentType,
      config,
      capability: machine.acpCapabilities?.[config.id]?.rateLimits,
    })
  ) {
    return null;
  }
  return resolveAgentQuotaSummary({
    rateLimits: machine.raceLimits,
    agentType: config.agentType,
    agentConfigId: config.id,
    modelId,
  });
}

export type AgentQuotaDisplayWindow = {
  key: string;
  label: string;
  searchToken: string;
  window: QuotaWindowSummary;
};

/**
 * Builds ordered Used % display windows without fabricating missing 5h/weekly buckets;
 * falls back to provider-reported durations only when neither 5h nor weekly exists.
 */
export function buildAgentQuotaDisplayWindows(
  summary: AgentQuotaSummary,
  t: TFunction
): AgentQuotaDisplayWindow[] {
  const rows: AgentQuotaDisplayWindow[] = [];
  if (summary.fiveHour) {
    rows.push({
      key: 'five-hour',
      label: summary.isGemini
        ? t('sessions.usage.fiveHourGemini', '5-hour Gemini')
        : t('sessions.usage.fiveHourLimit', '5-hour limit'),
      searchToken: '5h',
      window: summary.fiveHour,
    });
  }
  if (summary.weekly) {
    rows.push({
      key: 'weekly',
      label: summary.isGemini
        ? t('sessions.usage.weeklyGemini', 'Weekly Gemini')
        : t('sessions.usage.weeklyLimit', 'Weekly limit'),
      searchToken: 'weekly',
      window: summary.weekly,
    });
  }
  if (rows.length === 0) {
    summary.windows.forEach((window, index) => {
      const durationLabel = formatRateLimitWindowDurationLabel(window.windowDurationSeconds, t);
      rows.push({
        key: `window-${window.windowDurationSeconds ?? 'unknown'}-${index}`,
        label: formatAgentRateLimitWindowLabel(window, durationLabel, t),
        searchToken: durationLabel,
        window,
      });
    });
  }
  return rows;
}

export function formatUsageSummaryLine(
  summary: AgentQuotaSummary | null,
  t: TFunction
): string | null {
  if (!summary) return null;
  const parts: string[] = [];
  if (summary.fiveHour) {
    parts.push(
      t('slashHub.usage.fiveHourShort', '5-hour {{percent}}% used', {
        percent: Math.round(summary.fiveHour.usedPercent),
      })
    );
  }
  if (summary.weekly) {
    parts.push(
      t('slashHub.usage.weeklyShort', 'Weekly {{percent}}% used', {
        percent: Math.round(summary.weekly.usedPercent),
      })
    );
  }
  if (parts.length === 0 && summary.windows[0]) {
    const first = summary.windows[0];
    const duration = formatRateLimitWindowDurationLabel(first.windowDurationSeconds, t);
    parts.push(
      `${duration} ${t('sessions.usage.usedPercent', '{{percent}}% used', {
        percent: Math.round(first.usedPercent),
      })}`
    );
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}
