import { memo, useCallback, useEffect, useState, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { ArrowLeftRight } from 'lucide-react';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { themeFontSize, themeLineHeight, themeSpace } from '../../style/theme-scale.stylex';
import { useTranslation } from 'react-i18next';
import type { AgentConfigId, SessionContextWindowUsage } from '@lody/shared';
import { Spinner } from '@lody/ui/spinner';

import { Button } from '@lody/ui/button';
import { CodexResetForecastDialogHost } from '@/components/codex-reset/codex-reset-forecast-dialog';
import { CodexResetForecastUsageRow } from '@/components/codex-reset/codex-reset-forecast-entry';
import { Popover } from '@lody/ui/popover';
import { Progress } from '@lody/ui/progress';
import { Separator } from '@lody/ui/separator';
import { Tooltip } from '@lody/ui/tooltip';
import { formatCompactNumber } from '@/lib/format-compact-number';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { colors } from '@lody/ui/tokens/colors.stylex';
import {
  FIVE_HOUR_WINDOW_SECONDS,
  SEVEN_DAY_WINDOW_SECONDS,
  formatAgentRateLimitWindowLabel,
  formatRateLimitWindowDurationLabel,
  formatRateLimitWindowShortLabel,
  getContextWindowUsageData,
  resolveAgentQuotaSummary,
  resolveDesktopStripUsagePlan,
  type DesktopComposerFooterBudget,
  type DesktopStripQuotaPill,
  type MachineRateLimits,
  type QuotaTone,
} from '@/lib/session-usage';
import { formatQuotaResetRelativeTime, QuotaRing } from './agent-quota-indicator';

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
  /**
   * Eligibility for the third-party Codex reset forecast, decided by the caller
   * from `canShowCodexResetForecast` with the provider's full config. False
   * keeps the row unmounted, so a non-Codex composer makes no request and pays
   * for no clock tick.
   */
  showCodexResetForecast?: boolean;
  /** `desktop-strip` shows explicit Ctx / 5h / Weekly rings side by side on desktop. */
  displayMode?: 'compact' | 'desktop-strip';
  /** Measured footer space for adaptive desktop-strip visibility. */
  stripLayoutBudget?: DesktopComposerFooterBudget;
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
  showCodexResetForecast = false,
  displayMode = 'compact',
  stripLayoutBudget,
  className,
  xstyle,
}: SessionUsagePopoverProps) {
  const { t, i18n } = useTranslation();
  const [isForecastOpen, setIsForecastOpen] = useState(false);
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
      if (!hasExplicitLabel && quotaSummary?.isGemini) {
        if (windowDurationSeconds === SEVEN_DAY_WINDOW_SECONDS) {
          return t('sessions.usage.weeklyGemini', 'Weekly Gemini');
        }
        if (windowDurationSeconds === FIVE_HOUR_WINDOW_SECONDS) {
          return t('sessions.usage.fiveHourGemini', '5-hour Gemini');
        }
      }
      return formatRateLimitWindowDurationLabel(windowDurationSeconds, t);
    },
    [quotaSummary?.isGemini, t]
  );

  const contextShortLabel = t('sessions.usage.contextShort', 'Ctx');
  const showStripQuota = Boolean(context || showRateLimitWithoutContext);
  const candidateStripPills: DesktopStripQuotaPill[] = [];
  if (displayMode === 'desktop-strip' && showStripQuota && quotaSummary) {
    if (quotaSummary.fiveHour) {
      candidateStripPills.push({
        key: 'five-hour',
        kind: 'five-hour',
        label: t('sessions.usage.fiveHourShort', '5h'),
        usedPercent: quotaSummary.fiveHour.usedPercent,
        tone: quotaSummary.fiveHour.tone,
      });
    }
    if (quotaSummary.weekly) {
      candidateStripPills.push({
        key: 'weekly',
        kind: 'weekly',
        label: t('sessions.usage.weekly', 'Weekly'),
        usedPercent: quotaSummary.weekly.usedPercent,
        tone: quotaSummary.weekly.tone,
      });
    }
    if (candidateStripPills.length === 0 && quotaSummary.windows[0]) {
      const fallback = quotaSummary.windows[0];
      candidateStripPills.push({
        key: 'fallback',
        kind: 'other',
        label: formatRateLimitWindowShortLabel(fallback.windowDurationSeconds),
        usedPercent: fallback.usedPercent,
        tone: fallback.tone,
      });
    }
  }

  const stripPlan =
    displayMode === 'desktop-strip'
      ? resolveDesktopStripUsagePlan({
          contextLabel: contextShortLabel,
          contextPercent: context?.usedPercentage ?? null,
          quotaPills: candidateStripPills,
          budget: stripLayoutBudget,
        })
      : null;

  if (displayMode === 'desktop-strip') {
    if (!isContextCompacting && stripPlan?.mode === 'hidden') return null;
  } else if (!isContextCompacting && triggerValue === undefined) {
    return null;
  }

  const effectiveDisplayMode: 'compact' | 'desktop-strip' =
    stripPlan?.mode === 'compact-fallback' ? 'compact' : displayMode;
  const displayPercent =
    stripPlan?.mode === 'compact-fallback' ? stripPlan.percent : (triggerValue ?? 0);
  const displayTone: QuotaTone = stripPlan?.mode === 'compact-fallback' ? stripPlan.tone : 'normal';
  const roundedTriggerValue = Math.round(displayPercent);
  const stripSummaryParts: string[] = [];
  if (stripPlan?.mode === 'strip') {
    if (stripPlan.showContext && context) {
      stripSummaryParts.push(`${contextShortLabel} ${Math.round(context.usedPercentage)}%`);
    }
    for (const pill of stripPlan.pills) {
      stripSummaryParts.push(`${pill.label} ${Math.round(pill.usedPercent)}%`);
    }
  }
  const triggerLabel = isContextCompacting
    ? t('sessions.usage.compactingContext', 'Compacting context')
    : stripPlan?.mode === 'strip' && stripSummaryParts.length > 0
      ? t('sessions.usage.openStripAria', 'Open usage details ({{summary}})', {
          summary: stripSummaryParts.join(' · '),
        })
      : t('sessions.usage.openWithUsed', 'Open usage details, {{percent}}% used', {
          percent: roundedTriggerValue,
        });
  const refreshingLabel = t('sessions.usage.refreshing', 'Refreshing usage…');
  // The slot outlives each refresh so starting or finishing one never moves the content.
  const refreshStatus = onRefreshQuota ? (
    <span role="status" {...stylex.props(styles.refreshSlot)}>
      {showRefreshFeedback ? (
        <Tooltip.Root>
          <Tooltip.Trigger
            delay={250}
            render={<span {...stylex.props(styles.refreshHoverTarget)} />}
          >
            <Spinner diameter="calc(var(--spacing) * 3)" label={null} />
            <span {...stylex.props(styles.srOnly)}>{refreshingLabel}</span>
          </Tooltip.Trigger>
          <Tooltip.Content>{refreshingLabel}</Tooltip.Content>
        </Tooltip.Root>
      ) : null}
    </span>
  ) : null;
  const contextRefreshStatus = hasRateLimitDetails ? null : refreshStatus;

  return (
    <>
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
            xstyle={[
              styles.trigger,
              effectiveDisplayMode === 'desktop-strip' && styles.stripTrigger,
              xstyle,
            ]}
            className={className}
            aria-label={triggerLabel}
            title={triggerLabel}
            data-usage-display={effectiveDisplayMode}
          >
            {isContextCompacting ? (
              <>
                <Spinner diameter="calc(var(--spacing) * 3.5)" aria-hidden="true" />
                <span {...stylex.props(styles.tiny)}>
                  {t('sessions.usage.compacting', 'Compacting')}
                </span>
              </>
            ) : stripPlan?.mode === 'strip' ? (
              <span {...stylex.props(styles.strip)}>
                {stripPlan.showContext && context ? (
                  <span {...stylex.props(styles.stripPill)} data-usage-pill="context">
                    <QuotaRing percent={context.usedPercentage} tone="normal" size={13} />
                    <span {...stylex.props(styles.stripPair)}>
                      <span {...stylex.props(styles.stripLabel)}>{contextShortLabel}</span>
                      <span {...stylex.props(styles.stripValue)}>
                        {Math.round(context.usedPercentage)}%
                      </span>
                    </span>
                  </span>
                ) : null}
                {stripPlan.showContext && context && stripPlan.pills.length > 0 ? (
                  <span {...stylex.props(styles.stripSep)} aria-hidden="true" />
                ) : null}
                {stripPlan.pills.map((pill) => (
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
                <QuotaRing percent={displayPercent} tone={displayTone} size={14} strokeWidth={2} />
                <span
                  {...stylex.props(
                    styles.mono,
                    styles.tiny,
                    displayTone === 'warning' && styles.toneWarning,
                    displayTone === 'critical' && styles.toneCritical
                  )}
                >
                  {roundedTriggerValue}%
                </span>
              </>
            )}
          </Button>
        }
      />
      <Popover.Content
        side="top"
        align="start"
        sideOffset={8}
        width="min(17rem, calc(100vw - 24px))"
        aria-label={t('sessions.usage.title', 'Usage')}
      >
        {isContextCompacting ? (
          <div {...stylex.props(styles.section)}>
            <div {...stylex.props(styles.sectionHeader)}>
              <span {...stylex.props(styles.sectionLabel)}>
                {t('sessions.usage.context', 'Context')}
              </span>
              {contextRefreshStatus}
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
            status={contextRefreshStatus}
            value={context.usedPercentage}
            detail={`${formatCompactNumber(context.usedTokens, intlLocale)} / ${formatCompactNumber(
              context.contextWindow,
              intlLocale
            )}`}
          />
        ) : null}

        {(context || isContextCompacting) && hasRateLimitDetails ? <Separator /> : null}

        {hasRateLimitDetails ? (
          <div {...stylex.props(styles.section)}>
            <div {...stylex.props(styles.sectionHeader)}>
              <span {...stylex.props(styles.sectionLabel, styles.truncate)}>
                {resolvedModelLabel}
              </span>
              {refreshStatus}
            </div>
            {hasRateLimit ? (
              <div {...stylex.props(styles.meterList)}>
                {rateLimitWindows.map((window, index) => (
                  <UsageMeter
                    key={`${window.windowDurationSeconds ?? 'unknown'}-${index}`}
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
                ))}
              </div>
            ) : (
              <div {...stylex.props(styles.unavailable)}>
                {t('sessions.usage.unavailable', 'The provider did not report usage for this plan')}
              </div>
            )}
            {wallet ? (
              <div {...stylex.props(styles.wallet)}>
                <div {...stylex.props(styles.walletRow)}>
                  <span {...stylex.props(styles.muted)}>
                    {t('sessions.usage.extraBalance', 'Extra usage balance')}
                  </span>
                  <span {...stylex.props(styles.mono)}>
                    {formatMoney(wallet.balanceCents, wallet.currency, intlLocale)}
                  </span>
                </div>
                <div {...stylex.props(styles.walletRow)}>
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

        {/* Codex only, and only while a forecast is in force: why the limits
          above may reset sooner than their own countdown suggests. */}
        {showCodexResetForecast ? (
          <CodexResetForecastUsageRow enabled onOpen={() => setIsForecastOpen(true)} />
        ) : null}
      </Popover.Content>
    </Popover.Root>
      {/* Hosted outside the popover on purpose: opening the dialog dismisses the
          popover, which would unmount a dialog rendered inside its content. */}
      {showCodexResetForecast ? (
        <CodexResetForecastDialogHost
          enabled
          open={isForecastOpen}
          onOpenChange={setIsForecastOpen}
        />
      ) : null}
    </>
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

function UsageMeter({
  label,
  value,
  tone = 'normal',
  status,
  detail,
}: {
  label: string;
  value: number;
  tone?: QuotaTone;
  status?: ReactNode;
  detail?: ReactNode;
}) {
  const { t } = useTranslation();
  const roundedValue = Math.round(value);
  const valueLabel = t('sessions.usage.usedPercent', '{{percent}}% used', {
    percent: roundedValue,
  });
  const progressTone = tone === 'critical' ? 'danger' : tone === 'warning' ? 'warning' : 'neutral';

  return (
    <div {...stylex.props(styles.meter)} data-usage-tone={tone}>
      <div {...stylex.props(styles.meterRow)}>
        <span {...stylex.props(styles.meterLabel)}>{label}</span>
        {status}
        <span
          {...stylex.props(
            styles.meterValue,
            tone === 'warning' && styles.toneWarning,
            tone === 'critical' && styles.toneCritical
          )}
        >
          {valueLabel}
        </span>
      </div>
      <Progress value={value} tone={progressTone} aria-label={`${label}: ${valueLabel}`} />
      {detail ? <div {...stylex.props(styles.detail)}>{detail}</div> : null}
    </div>
  );
}

const styles = stylex.create({
  spinnerMuted: { color: colors.secondaryLabel },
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
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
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
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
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
  tiny: { fontSize: text.captionSize },
  mono: {
    fontFamily: 'var(--font-mono)',
    fontVariantLigatures: 'var(--lody-font-ligatures, contextual)',
    fontVariantNumeric: 'tabular-nums',
  },
  muted: { color: colors.secondaryLabel },
  truncate: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  section: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    minWidth: 0,
  },
  meterList: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[2.5],
    minWidth: 0,
  },
  sectionHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  sectionLabel: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 560,
    color: colors.secondaryLabel,
  },
  refreshSlot: {
    display: 'inline-flex',
    flexShrink: 0,
    width: 'calc(var(--spacing) * 3)',
    height: 'calc(var(--spacing) * 3)',
    color: colors.secondaryLabel,
  },
  refreshHoverTarget: {
    display: 'inline-flex',
    position: 'relative',
    padding: '4px',
    margin: '-4px',
  },
  srOnly: {
    position: 'absolute',
    width: 1,
    height: 1,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  },
  compacting: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: colors.label,
  },
  unavailable: {
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: colors.secondaryLabel,
  },
  wallet: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    paddingTop: space[2],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
  },
  walletRow: { display: 'flex', justifyContent: 'space-between', gap: space[3] },
  meter: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    minWidth: 0,
  },
  meterRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
  },
  meterLabel: {
    flexGrow: 1,
    fontWeight: 500,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  meterValue: {
    flexShrink: 0,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  detail: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
});
const resetTimeStyles = stylex.create({
  row: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[1.5],
    minHeight: '18px',
  },
  text: {
    minWidth: 0,
    whiteSpace: 'normal',
  },
  toggle: {
    color: {
      default: colors.tertiaryLabel,
      ':hover': colors.label,
      ':focus-visible': colors.label,
    },
  },
});

function ResetTime({ epochSeconds }: { epochSeconds: number }) {
  const { t, i18n } = useTranslation();
  const [absolute, setAbsolute] = useState(false);
  const language = i18n.resolvedLanguage ?? i18n.language;
  const resetTime = absolute
    ? new Intl.DateTimeFormat(toIntlLocaleOrEn(language), {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date(epochSeconds * 1_000))
    : formatQuotaResetRelativeTime(epochSeconds, language);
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
        width={18}
        height={18}
        xstyle={resetTimeStyles.toggle}
        aria-label={toggleLabel}
        title={toggleLabel}
        onClick={() => setAbsolute((value) => !value)}
      >
        <ArrowLeftRight size={11} aria-hidden="true" />
      </Button>
    </div>
  );
}
