import * as stylex from '@stylexjs/stylex';
import { formatDistance } from 'date-fns';
import { useTranslation } from 'react-i18next';
import { getServerNow, type LodyMachinePresenceResources } from '@lody/shared';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { summarizeMachineResources } from '@/components/shared/machine-resource-summary';
import { getDateFnsLocale } from '@/lib/date-fns-locale';
import {
  buildAgentQuotaDisplayWindows,
  type AgentQuotaSummary,
  type QuotaTone,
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
    fontSize: text.footnoteSize,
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
    fontSize: text.subheadlineSize,
    lineHeight: '20px',
    fontWeight: 560,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  cardPlan: {
    fontSize: text.captionSize,
    lineHeight: '20px',
    color: colors.secondaryLabel,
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
    fontSize: text.footnoteSize,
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
    backgroundColor: colors.secondaryLabel,
  },
  fillWarning: {
    backgroundColor: colors.warning,
  },
  fillCritical: {
    backgroundColor: colors.destructive,
  },
  fillWidth: (width: string) => ({ width }),
  reset: {
    fontSize: text.captionSize,
    lineHeight: '15px',
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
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
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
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
  usedPercent,
  tone = 'normal',
  highlighted = false,
  ringSize = 14,
  xstyle,
}: {
  usedPercent: number;
  tone?: QuotaTone;
  highlighted?: boolean;
  ringSize?: number;
  xstyle?: stylex.StyleXStyles;
}) {
  const rounded = Math.round(Math.max(0, Math.min(100, usedPercent)));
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
      <QuotaRing percent={usedPercent} tone={tone} size={ringSize} />
    </span>
  );
}

export function formatCompactCpuRamText(resources: LodyMachinePresenceResources): string {
  const { cpuPct, memPct } = summarizeMachineResources(resources);
  return `CPU ${cpuPct}% · RAM ${memPct}%`;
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

  const meters = buildAgentQuotaDisplayWindows(summary, t);

  const planLabel = summary.planName || (summary.isGemini ? 'Gemini' : null);
  const showFooter = Boolean(machineName || machineResources);

  return (
    <div
      {...stylex.props(styles.card, bare && styles.cardBare, xstyle)}
      data-testid="agent-quota-hover-card"
    >
      <div {...stylex.props(styles.cardHead)}>
        <span {...stylex.props(styles.cardTitle)}>{agentName}</span>
        {planLabel ? <span {...stylex.props(styles.cardPlan)}>{planLabel}</span> : null}
      </div>

      {meters.map(({ key, label, window }) => {
        const roundedUsed = Math.round(window.usedPercent);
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
                {t('sessions.usage.usedPercent', '{{percent}}% used', {
                  percent: roundedUsed,
                })}
              </span>
            </div>
            <div {...stylex.props(styles.track)}>
              <div
                {...stylex.props(
                  styles.fill,
                  window.tone === 'warning' && styles.fillWarning,
                  window.tone === 'critical' && styles.fillCritical,
                  styles.fillWidth(`${roundedUsed}%`)
                )}
              />
            </div>
            {window.resetsAtEpochSeconds ? (
              <div {...stylex.props(styles.reset)}>
                {t('machines.rateLimits.resetsAt', 'Resets {{time}}', {
                  time: formatQuotaResetRelativeTime(window.resetsAtEpochSeconds, language),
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
