import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';

import { useCodexResetForecast } from '@/hooks/use-codex-reset-forecast';
import { formatCodexResetCompactSummary } from '@/lib/codex-reset-forecast';

const styles = stylex.create({
  /** Joins `Popover.Content`'s `gap: space[2]` with a hairline rule matching `styles.wallet`. */
  usage: {
    paddingTop: space[2],
    boxShadow: `inset 0 1px 0 ${colors.separator}`,
  },
  usageButton: {
    boxSizing: 'border-box',
    display: 'block',
    width: `calc(100% + ${space[2]})`,
    marginBlock: 0,
    marginInline: `calc(-1 * ${space[1]})`,
    paddingInline: space[1],
    paddingBlock: space[1],
    borderWidth: 0,
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 6%)`,
    },
    boxShadow: { default: 'none', ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}` },
    outlineStyle: 'none',
    color: colors.label,
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  usageLine: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[3],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
  },
  usageLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 500,
    color: colors.label,
  },
  usageChance: {
    flexShrink: 0,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  usageExpiry: {
    display: 'block',
    marginTop: '2px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
});

export type CodexResetForecastUsageRowProps = {
  enabled: boolean;
  onOpen: () => void;
};

/**
 * Usage-popover row rendered inside `Popover.Content` (mounted only while the popover is open,
 * so mounting it is the exact user-initiated reveal moment that triggers revalidation). Renders
 * nothing unless an active forecast watch or scheduled reset is in force.
 *
 * Deliberately does NOT own the dialog: opening a modal dialog dismisses the popover and unmounts
 * its content, so callers host `CodexResetForecastDialogHost` as a sibling outside the popover.
 */
export function CodexResetForecastUsageRow({ enabled, onOpen }: CodexResetForecastUsageRowProps) {
  const { t, i18n } = useTranslation();
  const forecast = useCodexResetForecast(enabled);
  const summary = enabled
    ? formatCodexResetCompactSummary(
        forecast.view,
        forecast.nowMs,
        t,
        i18n.resolvedLanguage ?? i18n.language
      )
    : null;

  if (!summary) return null;

  return (
    <div {...stylex.props(styles.usage)}>
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={onOpen}
        {...stylex.props(styles.usageButton)}
      >
        <span {...stylex.props(styles.usageLine)}>
          <span {...stylex.props(styles.usageLabel)}>
            {summary.kind === 'scheduled'
              ? t('codexReset.scheduled', 'Reset scheduled')
              : t('codexReset.entry', 'Reset forecast')}
          </span>
          {summary.chancePercent === null ? null : (
            <span {...stylex.props(styles.usageChance)}>
              {t('codexReset.rowChance', '{{percent}}% chance', {
                percent: summary.chancePercent,
              })}
            </span>
          )}
        </span>
        <span {...stylex.props(styles.usageExpiry)}>{summary.when}</span>
      </button>
    </div>
  );
}
