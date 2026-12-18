import { cn } from '@lody/views/lib/cn';
import { memo, useCallback, useEffect, useState, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { ArrowLeftRight } from 'lucide-react';
import { space } from '@lody/ui/tokens/scales.stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeSpace,
  themeShadow,
} from '../../style/theme-scale.stylex';
import { useTranslation } from 'react-i18next';
import { formatDistance, type Locale } from 'date-fns';
import { getDateFnsLocale } from '@/lib/date-fns-locale';
import { getServerNow, type AgentConfigId, type SessionContextWindowUsage } from '@lody/shared';
import { Spinner } from '@lody/ui/spinner';

import { Button } from '@lody/ui/button';
import { Popover } from '@lody/ui/popover';
import { Progress } from '@lody/ui/progress';
import { Separator } from '@lody/ui/separator';
import { formatCompactNumber } from '@/lib/format-compact-number';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { colors } from '@lody/ui/tokens/colors.stylex';
import {
  FIVE_HOUR_WINDOW_SECONDS,
  SEVEN_DAY_WINDOW_SECONDS,
  formatAgentRateLimitWindowLabel,
  formatRateLimitWindowShortLabel,
  getContextWindowUsageData,
  resolveAgentQuotaSummary,
  type MachineRateLimits,
  type QuotaTone,
} from '@/lib/session-usage';
import { QuotaRing } from './agent-quota-indicator';

export type SessionUsagePopoverProps = {
  onRefreshQuota?: () => Promise<boolean>;
  contextWindowUsage?: SessionContextWindowUsage | null;
  rateLimits?: MachineRateLimits | null;
  agentType: string;
  agentConfigId?: AgentConfigId | null;
  modelId?: string | null;
  modelLabel?: string | null;
  isContextCompacting?: boolean;
  showRateLimitWithoutContext?: boolean;
  /** `desktop-strip` shows explicit Ctx / 5h / Weekly rings side by side on desktop. */
  displayMode?: 'compact' | 'desktop-strip';
  className?: string;
  xstyle?: stylex.StyleXStyles;
};

export const SessionUsagePopover = memo(function SessionUsagePopover({
  onRefreshQuota,
  contextWindowUsage,
  rateLimits,
  agentType,
  agentConfigId,
  modelId,
  modelLabel,
  isContextCompacting = false,
  showRateLimitWithoutContext = false,
  displayMode = 'compact',
  className,
  xstyle,
}: SessionUsagePopoverProps) {
  const { t, i18n } = useTranslation();
  const [pendingRefresh, setPendingRefresh] = useState<{
    promise: Promise<boolean>;
    trigger: NonNullable<SessionUsagePopoverProps['onRefreshQuota']>;
  } | null>(null);
  useEffect(() => {
    if (!pendingRefresh) return undefined;
    let active = true;
    const clear = () => {
      if (active) setPendingRefresh((current) => (current === pendingRefresh ? null : current));
    };
    void pendingRefresh.promise.then(clear, clear);
    return () => {
      active = false;
    };
  }, [pendingRefresh]);
  const showRefreshFeedback = Boolean(onRefreshQuota) && pendingRefresh?.trigger === onRefreshQuota;
  const intlLocale = toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language);
  const context = getContextWindowUsageData(contextWindowUsage);
  const quotaSummary = resolveAgentQuotaSummary({
    rateLimits,
    agentType,
    agentConfigId,
    modelId,
  });
  const rateLimit = quotaSummary?.entry ?? null;
  const rateLimitWindows = quotaSummary
    ? [...quotaSummary.windows].sort(
        (left, right) => (right.windowDurationSeconds ?? 0) - (left.windowDurationSeconds ?? 0)
      )
    : [];
  const hasRateLimit = rateLimitWindows.length > 0;
  const wallet = rateLimit?.limits.wallet ?? null;
  const hasRateLimitDetails = rateLimit !== null;
  const triggerRateLimitWindow = quotaSummary?.fiveHour ?? rateLimitWindows[0];
  const triggerValue =
    context?.usedPercentage ??
    (showRateLimitWithoutContext ? triggerRateLimitWindow?.usedPercent : undefined);
  const resolvedModelLabel =
    modelLabel?.trim() ||
    rateLimit?.limits.limitName?.trim() ||
    modelId?.trim() ||
    t('sessions.usage.modelFallback', 'Model usage');

  const formatWindowLabel = useCallback(
    (windowDurationSeconds: number | null, hasExplicitLabel: boolean): string => {
      if (windowDurationSeconds === SEVEN_DAY_WINDOW_SECONDS) {
        if (!hasExplicitLabel && quotaSummary?.isGemini) {
          return t('sessions.usage.weeklyGemini', 'Weekly Gemini');
        }
        return t('sessions.usage.weekly', 'Weekly');
      }
      if (windowDurationSeconds === FIVE_HOUR_WINDOW_SECONDS) {
        if (!hasExplicitLabel && quotaSummary?.isGemini) {
          return t('sessions.usage.fiveHourGemini', '5-hour Gemini');
        }
        return t('sessions.usage.fiveHour', '5 hours');
      }
      if (windowDurationSeconds === null) {
        return t('sessions.usage.limit', 'Usage');
      }
      return formatRateLimitWindowShortLabel(windowDurationSeconds);
    },
    [quotaSummary?.isGemini, t]
  );

  const showStripQuota = Boolean(context || showRateLimitWithoutContext);
  const stripPills: Array<{
    key: string;
    kind: 'five-hour' | 'weekly' | 'other';
    label: string;
    usedPercent: number;
    tone: QuotaTone;
  }> = [];
  if (displayMode === 'desktop-strip' && showStripQuota && quotaSummary) {
    if (quotaSummary.fiveHour) {
      stripPills.push({
        key: 'five-hour',
        kind: 'five-hour',
        label: t('sessions.usage.fiveHourShort', '5h'),
        usedPercent: quotaSummary.fiveHour.usedPercent,
        tone: quotaSummary.fiveHour.tone,
      });
    }
    if (quotaSummary.weekly) {
      stripPills.push({
        key: 'weekly',
        kind: 'weekly',
        label: t('sessions.usage.weekly', 'Weekly'),
        usedPercent: quotaSummary.weekly.usedPercent,
        tone: quotaSummary.weekly.tone,
      });
    }
    if (stripPills.length === 0 && quotaSummary.windows[0]) {
      const fallback = quotaSummary.windows[0];
      stripPills.push({
        key: 'fallback',
        kind: 'other',
        label: formatRateLimitWindowShortLabel(fallback.windowDurationSeconds),
        usedPercent: fallback.usedPercent,
        tone: fallback.tone,
      });
    }
  }

  const hasStripTrigger = displayMode === 'desktop-strip' && (Boolean(context) || stripPills.length > 0);
  if (!isContextCompacting && triggerValue === undefined && !hasStripTrigger) return null;

  const roundedTriggerValue = Math.round(triggerValue ?? 0);
  const stripSummaryParts: string[] = [];
  if (context) {
    stripSummaryParts.push(
      `${t('sessions.usage.contextShort', 'Ctx')} ${Math.round(context.usedPercentage)}%`
    );
  }
  for (const pill of stripPills) {
    stripSummaryParts.push(`${pill.label} ${Math.round(pill.usedPercent)}%`);
  }
  const triggerLabel = isContextCompacting
    ? t('sessions.usage.compactingContext', 'Compacting context')
    : displayMode === 'desktop-strip' && stripSummaryParts.length > 0
      ? t('sessions.usage.openStripAria', 'Open usage details ({{summary}})', {
          summary: stripSummaryParts.join(' · '),
        })
      : t('sessions.usage.openWithUsed', 'Open usage details, {{percent}}% used', {
          percent: roundedTriggerValue,
        });

  return (
    <Popover.Root
      onOpenChange={(open) => {
        if (open && onRefreshQuota) {
          setPendingRefresh({ promise: onRefreshQuota(), trigger: onRefreshQuota });
        }
      }}
    >
      <Popover.Trigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="small"
            xstyle={[styles.trigger, displayMode === 'desktop-strip' && styles.stripTrigger, xstyle]}
            className={className}
            aria-label={triggerLabel}
            title={triggerLabel}
            data-usage-display={displayMode}
          >
            {isContextCompacting ? (
              <>
                <Spinner diameter="calc(var(--spacing) * 3.5)" aria-hidden="true" />
                <span {...stylex.props(styles.tiny)}>
                  {t('sessions.usage.compacting', 'Compacting')}
                </span>
              </>
            ) : displayMode === 'desktop-strip' ? (
              <span {...stylex.props(styles.strip)}>
                {context ? (
                  <span {...stylex.props(styles.stripPill)} data-usage-pill="context">
                    <QuotaRing percent={context.usedPercentage} tone="normal" size={13} />
                    <span {...stylex.props(styles.stripPair)}>
                      <span {...stylex.props(styles.stripLabel)}>
                        {t('sessions.usage.contextShort', 'Ctx')}
                      </span>
                      <span {...stylex.props(styles.stripValue)}>
                        {Math.round(context.usedPercentage)}%
                      </span>
                    </span>
                  </span>
                ) : null}
                {context && stripPills.length > 0 ? (
                  <span {...stylex.props(styles.stripSep)} aria-hidden="true" />
                ) : null}
                {stripPills.map((pill) => (
                  <span
                    key={pill.key}
                    {...stylex.props(styles.stripPill)}
                    data-usage-pill={pill.kind}
                    data-usage-tone={pill.tone}
                  >
                    <QuotaRing percent={pill.usedPercent} tone={pill.tone} size={13} />
                    <span {...stylex.props(styles.stripPair)}>
                      <span {...stylex.props(styles.stripLabel)}>{pill.label}</span>
                      <span
                        {...stylex.props(
                          styles.stripValue,
                          pill.tone === 'warning' && styles.toneWarning,
                          pill.tone === 'critical' && styles.toneCritical
                        )}
                      >
                        {Math.round(pill.usedPercent)}%
                      </span>
                    </span>
                  </span>
                ))}
              </span>
            ) : (
              <>
                <UsageRing value={triggerValue ?? 0} />
                <span {...stylex.props(styles.mono, styles.tiny)}>{roundedTriggerValue}%</span>
              </>
            )}
          </Button>
        }
      />
      <Popover.Content
        side="top"
        align="start"
        sideOffset={8}
        aria-label={t('sessions.usage.title', 'Usage')}
        xstyle={styles.content}
      >
        {isContextCompacting ? (
          <div>
            <div {...stylex.props(styles.sectionLabel, styles.stack2)}>
              {t('sessions.usage.context', 'Context')}
            </div>
            <div {...stylex.props(styles.compacting)}>
              <Spinner
                diameter="calc(var(--spacing) * 3.5)"
                {...stylex.props(styles.spinnerMuted)}
              />
              <span>{t('sessions.usage.compactingContext', 'Compacting context')}</span>
            </div>
          </div>
        ) : context ? (
          <UsageMeter
            label={t('sessions.usage.context', 'Context')}
            value={context.usedPercentage}
            detail={`${formatCompactNumber(context.usedTokens, intlLocale)} / ${formatCompactNumber(
              context.contextWindow,
              intlLocale
            )}`}
          />
        ) : null}

        {(context || isContextCompacting) && (hasRateLimitDetails || showRefreshFeedback) ? (
          <Separator {...stylex.props(styles.separator)} />
        ) : null}

        {hasRateLimitDetails ? (
          <div>
            <div {...stylex.props(styles.sectionLabel, styles.truncate, styles.stack25)}>
              {resolvedModelLabel}
            </div>
            {hasRateLimit ? (
              rateLimitWindows.map((window, index) => (
                <UsageMeter
                  key={`${window.windowDurationSeconds ?? 'unknown'}-${index}`}
                  className={stylex.props(styles.stack25).className}
                  label={formatAgentRateLimitWindowLabel(
                    window,
                    formatWindowLabel(window.windowDurationSeconds, Boolean(window.label)),
                    t
                  )}
                  value={window.usedPercent}
                  tone={window.tone}
                  detail={
                    window.resetsAtEpochSeconds ? (
                      <ResetTime epochSeconds={window.resetsAtEpochSeconds} />
                    ) : null
                  }
                />
              ))
            ) : (
              <div {...stylex.props(styles.unavailable, styles.stack25)}>
                {t('sessions.usage.unavailable', 'The provider did not report usage for this plan')}
              </div>
            )}
            {wallet ? (
              <div {...stylex.props(styles.wallet, styles.stack25)}>
                <div {...stylex.props(styles.walletRow, styles.stack1)}>
                  <span {...stylex.props(styles.muted)}>
                    {t('sessions.usage.extraBalance', 'Extra usage balance')}
                  </span>
                  <span {...stylex.props(styles.mono)}>
                    {formatMoney(wallet.balanceCents, wallet.currency, intlLocale)}
                  </span>
                </div>
                <div {...stylex.props(styles.walletRow, styles.stack1)}>
                  <span {...stylex.props(styles.muted)}>
                    {t('sessions.usage.monthlySpend', 'Monthly spend')}
                  </span>
                  <span {...stylex.props(styles.mono)}>
                    {formatMoney(wallet.monthlyUsedCents, wallet.currency, intlLocale)}
                    {wallet.monthlyChargeLimitEnabled
                      ? ` / ${formatMoney(
                          wallet.monthlyChargeLimitCents,
                          wallet.currency,
                          intlLocale
                        )}`
                      : ''}
                  </span>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        {showRefreshFeedback ? (
          <div
            role="status"
            {...stylex.props(styles.refreshInline, hasRateLimitDetails && styles.refreshStatus)}
          >
            <Spinner
              diameter="calc(var(--spacing) * 3)"
              {...stylex.props(styles.spinnerMuted)}
              aria-hidden="true"
            />
            <span>{t('sessions.usage.refreshing', 'Refreshing usage…')}</span>
          </div>
        ) : null}
      </Popover.Content>
    </Popover.Root>
  );
});

function formatMoney(cents: number, currency: string, locale?: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: currency || 'USD',
    }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency || 'USD'}`;
  }
}

function UsageRing({ value }: { value: number }) {
  const percentage = Math.min(100, Math.max(0, value));
  const radius = 5;
  const circumference = 2 * Math.PI * radius;

  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      {...stylex.props(styles.shrink)}
    >
      <circle
        cx="7"
        cy="7"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        {...stylex.props(styles.ringTrack)}
      />
      <circle
        cx="7"
        cy="7"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - percentage / 100)}
        transform="rotate(-90 7 7)"
      />
    </svg>
  );
}

function UsageMeter({
  label,
  value,
  tone = 'normal',
  detail,
  className,
}: {
  className?: string;
  label: string;
  value: number;
  tone?: QuotaTone;
  detail?: ReactNode;
}) {
  const { t } = useTranslation();
  const roundedValue = Math.round(value);
  const valueLabel = t('sessions.usage.usedPercent', '{{percent}}% used', {
    percent: roundedValue,
  });
  const progressTone =
    tone === 'critical' ? 'danger' : tone === 'warning' ? 'warning' : 'neutral';

  return (
    <div
      className={cn(stylex.props(styles.meter).className, className)}
      data-usage-tone={tone}
    >
      <div {...stylex.props(styles.meterRow)}>
        <span {...stylex.props(styles.meterLabel)}>{label}</span>
        <span
          {...stylex.props(
            styles.shrink,
            styles.mono,
            styles.muted,
            tone === 'warning' && styles.toneWarning,
            tone === 'critical' && styles.toneCritical
          )}
        >
          {valueLabel}
        </span>
      </div>
      <Progress
        value={value}
        tone={progressTone}
        aria-label={`${label}: ${valueLabel}`}
        {...stylex.props(styles.progress)}
      />
      {detail ? <div {...stylex.props(styles.detail)}>{detail}</div> : null}
    </div>
  );
}

const styles = stylex.create({
  spinnerMuted: { color: 'hsl(var(--muted-foreground) / 1)' },
  trigger: { userSelect: 'none', flexShrink: 0 },
  stripTrigger: {
    height: '24px',
    paddingInline: '6px',
  },
  strip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '10px',
    height: '20px',
    fontSize: '11.5px',
    lineHeight: '16px',
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  stripPill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    height: '20px',
    lineHeight: '16px',
    whiteSpace: 'nowrap',
  },
  stripPair: {
    display: 'inline-flex',
    alignItems: 'baseline',
    gap: '4px',
    fontSize: '11.5px',
    lineHeight: '16px',
  },
  stripLabel: {
    color: colors.secondaryLabel,
    fontWeight: 400,
  },
  stripValue: {
    color: colors.secondaryLabel,
    fontWeight: 500,
  },
  stripSep: {
    width: '1px',
    height: '11px',
    backgroundColor: colors.separator,
    flexShrink: 0,
  },
  toneWarning: { color: colors.warning },
  toneCritical: { color: colors.destructive },
  content: {
    width: 'min(17rem, calc(100vw - 1rem))',
    borderRadius: 'var(--radius-xl)',
    padding: 'calc(var(--spacing) * 3)',
    boxShadow: themeShadow.lg,
  },
  tiny: { fontSize: '11px' },
  mono: {
    fontFamily: 'var(--font-mono)',
    fontVariantLigatures: 'var(--lody-font-ligatures, contextual)',
    fontVariantNumeric: 'tabular-nums',
  },
  muted: { color: themeColors.mutedForeground },
  truncate: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  stack1: {
    marginBlockStart: { default: null, ':not(:last-child)': 0 },
    marginBlockEnd: { default: null, ':not(:last-child)': themeSpace[1] },
  },
  stack2: {
    marginBlockStart: { default: null, ':not(:last-child)': 0 },
    marginBlockEnd: { default: null, ':not(:last-child)': themeSpace[2] },
  },
  stack25: {
    marginBlockStart: { default: null, ':not(:last-child)': 0 },
    marginBlockEnd: { default: null, ':not(:last-child)': themeSpace[2.5] },
  },
  sectionLabel: {
    fontSize: '11px',
    fontWeight: themeFontWeight.medium,
    color: themeColors.mutedForeground,
  },
  refreshInline: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[1.5],
    fontSize: '11px',
    color: themeColors.mutedForeground,
    minWidth: 0,
  },
  refreshStatus: {
    marginTop: themeSpace[2],
  },
  compacting: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[2],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.foreground,
  },
  separator: { marginBlock: themeSpace[2.5] },
  unavailable: {
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
  },
  wallet: {
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'hsl(var(--border) / 0.6)',
    paddingTop: themeSpace[2],
    fontSize: '11px',
  },
  walletRow: { display: 'flex', justifyContent: 'space-between', gap: themeSpace[3] },
  shrink: { flexShrink: 0 },
  ringTrack: { opacity: 0.2 },
  meter: { minWidth: 0 },
  meterRow: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: themeSpace[3],
    fontSize: '11px',
    lineHeight: themeSpace[4],
  },
  meterLabel: { fontWeight: themeFontWeight.medium, color: 'hsl(var(--foreground) / 0.85)' },
  progress: { marginTop: themeSpace[1] },
  detail: {
    marginTop: themeSpace[1],
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '10px',
    lineHeight: themeSpace[3.5],
    color: 'hsl(var(--muted-foreground) / 0.75)',
  },
});
const resetTimeStyles = stylex.create({
  row: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[1],
  },
  text: {
    minWidth: 0,
    whiteSpace: 'normal',
  },
});

function ResetTime({ epochSeconds }: { epochSeconds: number }) {
  const { t, i18n } = useTranslation();
  const [absolute, setAbsolute] = useState(false);
  const locale: Locale = getDateFnsLocale(i18n.resolvedLanguage ?? i18n.language);
  const date = new Date(epochSeconds * 1_000);
  const time = absolute
    ? new Intl.DateTimeFormat(toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language), {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(date)
    : formatDistance(date, new Date(getServerNow()), { addSuffix: true, locale });
  const resetTime =
    (locale.code === 'zh-CN' || locale.code === 'zh-TW') && /^\d/.test(time) ? ` ${time}` : time;
  const toggleLabel = absolute
    ? t('sessions.usage.showRelativeTime', 'Show relative time')
    : t('sessions.usage.showAbsoluteTime', 'Show absolute time');

  return (
    <div {...stylex.props(resetTimeStyles.row)}>
      <span {...stylex.props(resetTimeStyles.text)}>
        {t('machines.rateLimits.resetsAt', 'Resets {{time}}', { time: resetTime })}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="mini"
        icon
        aria-label={toggleLabel}
        title={toggleLabel}
        onClick={() => setAbsolute((value) => !value)}
      >
        <ArrowLeftRight size={12} aria-hidden="true" />
      </Button>
    </div>
  );
}
