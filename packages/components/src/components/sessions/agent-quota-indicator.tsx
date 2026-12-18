import * as stylex from '@stylexjs/stylex';
import { formatDistance } from 'date-fns';
import { useTranslation } from 'react-i18next';
import { getServerNow, type LodyMachinePresenceResources } from '@lody/shared';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space } from '@lody/ui/tokens/scales.stylex';
import { getDateFnsLocale } from '@/lib/date-fns-locale';
import {
  FIVE_HOUR_WINDOW_SECONDS,
  SEVEN_DAY_WINDOW_SECONDS,
  formatAgentRateLimitWindowLabel,
  formatRateLimitWindowDurationLabel,
  type AgentQuotaSummary,
  type QuotaTone,
  type QuotaWindowSummary,
} from '@/lib/session-usage';

const RING_RADIUS = 5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const styles = stylex.create({
  shrink: { flexShrink: 0, display: 'block' },
  ringTrack: { opacity: 0.18 },
  toneWarning: { color: colors.warning },
  toneCritical: { color: colors.destructive },

  chip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    height: '20px',
    lineHeight: '20px',
    fontSize: '12px',
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
    flexShrink: 0,
  },
  chipHighlighted: {
    color: colors.label,
  },
  chipPct: {
    minWidth: '28px',
    textAlign: 'right',
  },

  card: {
    boxSizing: 'border-box',
    width: '228px',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.popover,
    paddingBlock: '12px',
    paddingInline: '14px',
    display: 'flex',
    flexDirection: 'column',
    gap: '10px',
    color: colors.label,
  },
  cardBare: {
    backgroundColor: 'transparent',
    boxShadow: 'none',
  },
  cardHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    height: '20px',
    minWidth: 0,
  },
  cardTitle: {
    fontSize: '12.5px',
    lineHeight: '20px',
    fontWeight: 560,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  cardPlan: {
    fontSize: '11px',
    lineHeight: '20px',
    color: colors.tertiaryLabel,
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },
  meter: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
  },
  meterRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    height: '18px',
    fontSize: '11.5px',
    lineHeight: '18px',
    fontVariantNumeric: 'tabular-nums',
  },
  meterKey: {
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  meterVal: {
    color: colors.label,
    fontWeight: 500,
    flexShrink: 0,
  },
  track: {
    position: 'relative',
    width: '100%',
    height: '4px',
    borderRadius: '999px',
    backgroundColor: colors.trayBackground,
    overflow: 'hidden',
  },
  fill: {
    height: '100%',
    borderRadius: '999px',
    backgroundColor: colors.tertiaryLabel,
  },
  fillWarning: {
    backgroundColor: colors.warning,
  },
  fillCritical: {
    backgroundColor: colors.destructive,
  },
  fillWidth: (width: string) => ({ width }),
  reset: {
    fontSize: '10.5px',
    lineHeight: '15px',
    color: colors.tertiaryLabel,
  },
  cardFoot: {
    paddingTop: '8px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    fontSize: '11px',
    lineHeight: '16px',
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  cardFootMachine: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
  cardFootMetrics: {
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },
});

export function QuotaRing({
  percent,
  tone = 'normal',
  size = 14,
  strokeWidth = 1.8,
  xstyle,
}: {
  percent: number;
  tone?: QuotaTone;
  size?: number;
  strokeWidth?: number;
  xstyle?: stylex.StyleXStyles;
}) {
  const clamped = Number.isFinite(percent)
    ? percent <= 0
      ? 0
      : Math.max(2, Math.min(100, percent))
    : 0;
  const dashOffset = RING_CIRCUMFERENCE * (1 - clamped / 100);

  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 14 14"
      {...stylex.props(
        styles.shrink,
        tone === 'warning' && styles.toneWarning,
        tone === 'critical' && styles.toneCritical,
        xstyle
      )}
    >
      <circle
        cx="7"
        cy="7"
        r={RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        {...stylex.props(styles.ringTrack)}
      />
      <circle
        cx="7"
        cy="7"
        r={RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeDasharray={RING_CIRCUMFERENCE}
        strokeDashoffset={dashOffset}
        transform="rotate(-90 7 7)"
      />
    </svg>
  );
}

export function AgentWeeklyQuotaChip({
  remainingPercent,
  tone = 'normal',
  highlighted = false,
  ringSize = 14,
  xstyle,
}: {
  remainingPercent: number;
  tone?: QuotaTone;
  highlighted?: boolean;
  ringSize?: number;
  xstyle?: stylex.StyleXStyles;
}) {
  const rounded = Math.round(Math.max(0, Math.min(100, remainingPercent)));
  return (
    <span
      data-quota-tone={tone}
      {...stylex.props(
        styles.chip,
        highlighted && styles.chipHighlighted,
        tone === 'warning' && styles.toneWarning,
        tone === 'critical' && styles.toneCritical,
        xstyle
      )}
    >
      <span {...stylex.props(styles.chipPct)}>{rounded}%</span>
      <QuotaRing percent={remainingPercent} tone={tone} size={ringSize} />
    </span>
  );
}

export function formatCompactCpuRamText(resources: LodyMachinePresenceResources): string {
  const cpuCores = Math.max(1, Math.round(resources.cc));
  const cpuPct = Math.round(
    Math.min(100, Math.max(0, (Math.max(0, resources.cp) / (cpuCores * 100)) * 100))
  );
  const ramPct =
    resources.mt > 0
      ? Math.round(Math.min(100, Math.max(0, (resources.mu / resources.mt) * 100)))
      : 0;
  return `CPU ${cpuPct}% · RAM ${ramPct}%`;
}

function formatResetCountdown(epochSeconds: number, language: string): string {
  const locale = getDateFnsLocale(language);
  const time = formatDistance(new Date(epochSeconds * 1_000), new Date(getServerNow()), {
    addSuffix: true,
    locale,
  });
  return (locale.code === 'zh-CN' || locale.code === 'zh-TW') && /^\d/.test(time)
    ? ` ${time}`
    : time;
}

export function AgentQuotaHoverCard({
  agentName,
  summary,
  machineName,
  machineResources,
  bare = false,
  xstyle,
}: {
  agentName: string;
  summary: AgentQuotaSummary;
  machineName?: string | null;
  machineResources?: LodyMachinePresenceResources | null;
  bare?: boolean;
  xstyle?: stylex.StyleXStyles;
}) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;

  const meters: Array<{ key: string; label: string; window: QuotaWindowSummary }> = [];
  if (summary.fiveHour) {
    meters.push({
      key: 'five-hour',
      label: summary.isGemini
        ? t('sessions.usage.fiveHourGemini', '5-hour Gemini')
        : t('sessions.usage.fiveHourLimit', '5-hour limit'),
      window: summary.fiveHour,
    });
  }
  if (summary.weekly) {
    meters.push({
      key: 'weekly',
      label: summary.isGemini
        ? t('sessions.usage.weeklyGemini', 'Weekly Gemini')
        : t('sessions.usage.weeklyLimit', 'Weekly limit'),
      window: summary.weekly,
    });
  }
  if (meters.length === 0) {
    for (let index = 0; index < summary.windows.length; index += 1) {
      const window = summary.windows[index]!;
      const durationLabel = formatRateLimitWindowDurationLabel(window.windowDurationSeconds, t);
      meters.push({
        key: `window-${window.windowDurationSeconds ?? 'unknown'}-${index}`,
        label: formatAgentRateLimitWindowLabel(window, durationLabel, t),
        window,
      });
    }
  }

  const planLabel = summary.planName || (summary.isGemini ? 'Gemini' : null);
  const showFooter = Boolean(machineName || machineResources);

  return (
    <div {...stylex.props(styles.card, bare && styles.cardBare, xstyle)} data-testid="agent-quota-hover-card">
      <div {...stylex.props(styles.cardHead)}>
        <span {...stylex.props(styles.cardTitle)}>{agentName}</span>
        {planLabel ? <span {...stylex.props(styles.cardPlan)}>{planLabel}</span> : null}
      </div>

      {meters.map(({ key, label, window }) => {
        const roundedRemaining = Math.round(window.remainingPercent);
        return (
          <div key={key} {...stylex.props(styles.meter)}>
            <div {...stylex.props(styles.meterRow)}>
              <span {...stylex.props(styles.meterKey)}>{label}</span>
              <span
                {...stylex.props(
                  styles.meterVal,
                  window.tone === 'warning' && styles.toneWarning,
                  window.tone === 'critical' && styles.toneCritical
                )}
              >
                {t('sessions.usage.remainingPercent', '{{percent}}% left', {
                  percent: roundedRemaining,
                })}
              </span>
            </div>
            <div {...stylex.props(styles.track)}>
              <div
                {...stylex.props(
                  styles.fill,
                  window.tone === 'warning' && styles.fillWarning,
                  window.tone === 'critical' && styles.fillCritical,
                  styles.fillWidth(`${roundedRemaining}%`)
                )}
              />
            </div>
            {window.resetsAtEpochSeconds ? (
              <div {...stylex.props(styles.reset)}>
                {t('machines.rateLimits.resetsAt', 'Resets {{time}}', {
                  time: formatResetCountdown(window.resetsAtEpochSeconds, language),
                })}
              </div>
            ) : null}
          </div>
        );
      })}

      {showFooter ? (
        <div {...stylex.props(styles.cardFoot)}>
          <span {...stylex.props(styles.cardFootMachine)}>{machineName ?? ''}</span>
          {machineResources ? (
            <span {...stylex.props(styles.cardFootMetrics)}>
              {formatCompactCpuRamText(machineResources)}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function formatUsageSummaryLine(
  summary: AgentQuotaSummary | null,
  t: ReturnType<typeof useTranslation>['t']
): string | null {
  if (!summary) return null;
  const parts: string[] = [];
  if (summary.fiveHour) {
    parts.push(
      t('slashHub.usage.fiveHourShort', '5-hour {{percent}}%', {
        percent: Math.round(summary.fiveHour.remainingPercent),
      })
    );
  }
  if (summary.weekly) {
    parts.push(
      t('slashHub.usage.weeklyShort', 'Weekly {{percent}}% left', {
        percent: Math.round(summary.weekly.remainingPercent),
      })
    );
  }
  if (parts.length === 0 && summary.windows[0]) {
    const first = summary.windows[0];
    const duration =
      first.windowDurationSeconds === FIVE_HOUR_WINDOW_SECONDS
        ? t('sessions.usage.fiveHourShort', '5h')
        : first.windowDurationSeconds === SEVEN_DAY_WINDOW_SECONDS
          ? t('sessions.usage.weekly', 'Weekly')
          : formatRateLimitWindowDurationLabel(first.windowDurationSeconds, t);
    parts.push(
      `${duration} ${t('sessions.usage.remainingPercent', '{{percent}}% left', {
        percent: Math.round(first.remainingPercent),
      })}`
    );
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}
