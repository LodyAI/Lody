import type { AcpCapabilityCacheEntry } from '@lody/shared';
import {
  CODEX_SPARK_LIMIT_ID,
  getServerNow,
  isSubscriptionQuotaEligible,
  normalizePersistedRateLimit,
  parseRateLimitEntryKey,
  type AgentConfigCliType,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineViewMeta,
  type SessionContextWindowUsage,
} from '@lody/shared';
import { formatDistance } from 'date-fns';
import type { TFunction } from 'i18next';
import { clamp } from './clamp';
import { getDateFnsLocale } from './date-fns-locale';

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
export const QUOTA_CRITICAL_USED_PERCENT = 90;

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
    'brandId' | 'env' | 'codexAuth' | 'accountProfile' | 'magpieGatewayUrl'
  > | null;
  capability?: AcpCapabilityCacheEntry['rateLimits'];
}): boolean {
  return (
    capability?.version === 1 && isSubscriptionQuotaEligible({ ...config, cliType, agentType })
  );
}

const normalizeModelName = (value: string | null | undefined): string =>
  value?.toLowerCase().replace(/[^a-z0-9]+/g, '') ?? '';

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
  return unlabeled ?? matches[0] ?? null;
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
    'id' | 'cliType' | 'agentType' | 'brandId' | 'env' | 'codexAuth' | 'accountProfile' | 'magpieGatewayUrl'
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

export function formatQuotaResetRelativeTime(epochSeconds: number, language: string): string {
  const locale = getDateFnsLocale(language);
  const time = formatDistance(new Date(epochSeconds * 1_000), new Date(getServerNow()), {
    addSuffix: true,
    locale,
  });
  return (locale.code === 'zh-CN' || locale.code === 'zh-TW') && /^\d/.test(time)
    ? ` ${time}`
    : time;
}
