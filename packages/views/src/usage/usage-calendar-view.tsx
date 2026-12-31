import { useMemo, useState, type ReactNode } from 'react';
import NumberFlow from '@number-flow/react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { formatCompactNumber, formatUsdAmount } from '../lib/format-compact-number';
import { toIntlLocaleOrEn } from '../lib/intl-locale';
import { withClassName } from '../lib/stylex';
import { AnthropicIcon } from '../icons/anthropic-icon';
import { DeepSeekIcon } from '../icons/deepseek-icon';
import { GlmIcon } from '../icons/glm-icon';
import { MinimaxIcon } from '../icons/minimax-icon';
import { OpenAIIcon } from '../icons/openai-icon';
import {
  CELL_GAP_PX,
  HEATMAP_COLUMN_TEMPLATE,
  HEATMAP_MIN_TRACK_WIDTH,
  USAGE_CALENDAR_CELLS,
  USAGE_CALENDAR_COLUMNS,
  USAGE_CALENDAR_ROWS,
} from './usage-calendar-geometry';

export {
  CELL_GAP_PX,
  CELL_MIN_SIZE_PX,
  HEATMAP_COLUMN_TEMPLATE,
  HEATMAP_MIN_TRACK_WIDTH,
  USAGE_CALENDAR_CELLS,
  USAGE_CALENDAR_COLUMNS,
  USAGE_CALENDAR_ROWS,
} from './usage-calendar-geometry';
export {
  createUsageTimelineFormatter,
  formatUsageTimelineBucketInterval,
  formatUsageTimelineBucketLabel,
  formatUsageTimelineWindow,
  groupUsageWeekBuckets,
  usageTimelineHourLabels,
  type UsageTimelineBucketLike,
  type UsageTimelineWindowLike,
} from './usage-timeline-bucket-label';

export type UsageCalendarMetric = 'tokens' | 'cost';

export type UsageModelBreakdownItem = {
  modelId: string;
  label?: string;
  tokens: number;
  costUSD: number;
};

export type UsageCalendarDayItem = {
  date: string;
  tokens: number;
  costUSD: number;
  sessions?: number;
  models?: readonly UsageModelBreakdownItem[];
};

export interface UsageCalendarViewProps {
  days: readonly UsageCalendarDayItem[];
  totalTokens: number;
  totalCostUSD: number;
  activeDaysCount?: number;
  topModels?: readonly UsageModelBreakdownItem[];
  defaultMetric?: UsageCalendarMetric;
  locale?: string;
  renderModelIcon?: (modelId: string) => ReactNode;
  className?: string;
}

const HEAT_FILLS = [
  'color-mix(in oklab, hsl(var(--muted)) 55%, transparent)',
  'color-mix(in oklab, hsl(var(--primary)) 22%, transparent)',
  'color-mix(in oklab, hsl(var(--primary)) 45%, transparent)',
  'color-mix(in oklab, hsl(var(--primary)) 72%, transparent)',
  'hsl(var(--primary))',
] as const;

const styles = stylex.create({
  shell: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    padding: space[4],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    color: colors.label,
  },
  topRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
  },
  kpis: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[4],
  },
  kpi: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
  },
  kpiLabel: {
    fontSize: text.captionSize,
    color: colors.secondaryLabel,
  },
  kpiValue: {
    fontSize: text.titleSize,
    lineHeight: text.titleLeading,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    color: colors.label,
  },
  segmented: {
    display: 'inline-flex',
    alignItems: 'center',
    borderRadius: radius.medium,
    backgroundColor: 'color-mix(in oklab, hsl(var(--muted)) 60%, transparent)',
    padding: '2px',
  },
  segmentItem: {
    borderWidth: 0,
    borderRadius: '5px',
    paddingBlock: '4px',
    paddingInline: '10px',
    fontSize: '12px',
    lineHeight: '1rem',
    fontWeight: 500,
    cursor: 'pointer',
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
  },
  segmentSelected: {
    backgroundColor: colors.background,
    color: colors.label,
    boxShadow:
      '0 0 0 1px color-mix(in oklab, hsl(var(--border)) 70%, transparent), 0 1px 2px 0 rgb(0 0 0 / 0.05)',
  },
  heatmapWrap: {
    overflowX: 'auto',
    paddingBottom: space[1],
  },
  heatmapGrid: {
    display: 'grid',
    gridAutoFlow: 'column',
  },
  cell: {
    aspectRatio: '1 / 1',
    width: '100%',
    borderWidth: 0,
    borderRadius: '2px',
    padding: 0,
    cursor: 'pointer',
    outlineStyle: 'none',
  },
  cellSelected: {
    boxShadow: `0 0 0 1.5px ${colors.label}`,
  },
  footer: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    paddingTop: space[3],
  },
  legend: {
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    fontSize: '11px',
    color: colors.secondaryLabel,
  },
  legendBox: {
    width: '10px',
    height: '10px',
    borderRadius: '2px',
  },
  breakdown: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  breakdownTitle: {
    fontSize: text.captionSize,
    fontWeight: 600,
    color: colors.secondaryLabel,
  },
  modelRows: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
    gap: space[2],
  },
  modelRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    borderRadius: radius.medium,
    backgroundColor: colors.secondaryBackground,
    paddingInline: space[2],
    paddingBlock: space[1.5],
    fontSize: text.footnoteSize,
  },
  modelLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  modelName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 500,
  },
  modelValue: {
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
    flexShrink: 0,
  },
  icon14: { width: '14px', height: '14px', flexShrink: 0 },
});

function DefaultModelIcon({ modelId }: { modelId: string }) {
  const normalized = modelId.toLowerCase();
  const iconProps = stylex.props(styles.icon14);
  if (normalized.includes('claude') || normalized.includes('anthropic')) {
    return <AnthropicIcon {...iconProps} />;
  }
  if (
    normalized.includes('gpt') ||
    normalized.includes('codex') ||
    normalized.includes('o1') ||
    normalized.includes('o3')
  ) {
    return <OpenAIIcon {...iconProps} />;
  }
  if (normalized.includes('deepseek')) return <DeepSeekIcon {...iconProps} />;
  if (normalized.includes('glm')) return <GlmIcon {...iconProps} />;
  if (normalized.includes('minimax')) return <MinimaxIcon {...iconProps} />;
  return null;
}

export function UsageCalendarView({
  days,
  totalTokens,
  totalCostUSD,
  activeDaysCount,
  topModels = [],
  defaultMetric = 'tokens',
  locale,
  renderModelIcon,
  className,
}: UsageCalendarViewProps) {
  const { t, i18n } = useTranslation();
  const [metric, setMetric] = useState<UsageCalendarMetric>(defaultMetric);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const intlLocale = toIntlLocaleOrEn(locale ?? i18n.language);

  const paddedDays = useMemo(() => {
    if (days.length >= USAGE_CALENDAR_CELLS) {
      return days.slice(days.length - USAGE_CALENDAR_CELLS);
    }
    const padCount = USAGE_CALENDAR_CELLS - days.length;
    const filler: UsageCalendarDayItem[] = Array.from({ length: padCount }, (_, idx) => ({
      date: `pad-${idx}`,
      tokens: 0,
      costUSD: 0,
    }));
    return [...filler, ...days];
  }, [days]);

  const maxValue = useMemo(() => {
    let max = 0;
    for (const day of paddedDays) {
      const value = metric === 'cost' ? day.costUSD : day.tokens;
      if (value > max) max = value;
    }
    return max;
  }, [paddedDays, metric]);

  const computedActiveDays =
    activeDaysCount ?? days.filter((day) => day.tokens > 0 || day.costUSD > 0).length;

  const selectedDay =
    selectedIndex !== null &&
    paddedDays[selectedIndex] &&
    !paddedDays[selectedIndex].date.startsWith('pad-')
      ? paddedDays[selectedIndex]
      : null;

  const displayedModels = selectedDay?.models?.length ? selectedDay.models : topModels;

  return (
    <div {...withClassName(stylex.props(styles.shell), className)}>
      <div {...stylex.props(styles.topRow)}>
        <div {...stylex.props(styles.kpis)}>
          <div {...stylex.props(styles.kpi)}>
            <span {...stylex.props(styles.kpiLabel)}>{t('workspace.usage.tokens', 'Tokens')}</span>
            <span {...stylex.props(styles.kpiValue)}>
              <NumberFlow
                value={totalTokens}
                locales={intlLocale}
                format={{ notation: 'compact', maximumFractionDigits: 1 }}
              />
            </span>
          </div>
          <div {...stylex.props(styles.kpi)}>
            <span {...stylex.props(styles.kpiLabel)}>
              {t('workspace.usage.cost', 'Estimated cost')}
            </span>
            <span {...stylex.props(styles.kpiValue)}>
              {formatUsdAmount(totalCostUSD, intlLocale)}
            </span>
          </div>
          <div {...stylex.props(styles.kpi)}>
            <span {...stylex.props(styles.kpiLabel)}>
              {t('workspace.usage.skyline.activeDays', 'Active days')}
            </span>
            <span {...stylex.props(styles.kpiValue)}>{computedActiveDays}</span>
          </div>
        </div>

        <div {...stylex.props(styles.segmented)} role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={metric === 'tokens'}
            onClick={() => setMetric('tokens')}
            {...stylex.props(styles.segmentItem, metric === 'tokens' && styles.segmentSelected)}
          >
            {t('workspace.usage.tokens', 'Tokens')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={metric === 'cost'}
            onClick={() => setMetric('cost')}
            {...stylex.props(styles.segmentItem, metric === 'cost' && styles.segmentSelected)}
          >
            {t('workspace.usage.cost', 'Estimated cost')}
          </button>
        </div>
      </div>

      <div {...stylex.props(styles.heatmapWrap)}>
        <div
          {...stylex.props(styles.heatmapGrid)}
          style={{
            gridTemplateColumns: HEATMAP_COLUMN_TEMPLATE,
            gridTemplateRows: `repeat(${USAGE_CALENDAR_ROWS}, 1fr)`,
            gap: `${CELL_GAP_PX}px`,
            minWidth: `${HEATMAP_MIN_TRACK_WIDTH}px`,
          }}
        >
          {paddedDays.map((day, idx) => {
            const value = metric === 'cost' ? day.costUSD : day.tokens;
            const level =
              value <= 0 || maxValue <= 0
                ? 0
                : Math.min(4, Math.max(1, Math.ceil((value / maxValue) * 4)));
            const isSelected = selectedIndex === idx;
            const isPad = day.date.startsWith('pad-');
            const label = isPad
              ? ''
              : `${day.date}: ${
                  metric === 'cost'
                    ? formatUsdAmount(day.costUSD, intlLocale)
                    : t('workspace.usage.tokensValue', '{{value}} tokens', {
                        value: formatCompactNumber(day.tokens, intlLocale),
                      })
                }`;
            return (
              <button
                key={`${day.date}-${idx}`}
                type="button"
                disabled={isPad}
                title={label || undefined}
                aria-label={label || undefined}
                onClick={() => setSelectedIndex(isSelected ? null : idx)}
                {...stylex.props(styles.cell, isSelected && styles.cellSelected)}
                style={{ backgroundColor: HEAT_FILLS[level] }}
              />
            );
          })}
        </div>
      </div>

      <div {...stylex.props(styles.footer)}>
        <span {...stylex.props(styles.kpiLabel)}>
          {selectedDay
            ? `${selectedDay.date} · ${formatCompactNumber(selectedDay.tokens, intlLocale)} · ${formatUsdAmount(selectedDay.costUSD, intlLocale)}`
            : `${USAGE_CALENDAR_COLUMNS}w`}
        </span>
        <div {...stylex.props(styles.legend)}>
          {HEAT_FILLS.map((fill, i) => (
            <span key={i} {...stylex.props(styles.legendBox)} style={{ backgroundColor: fill }} />
          ))}
        </div>
      </div>

      {displayedModels.length > 0 ? (
        <div {...stylex.props(styles.breakdown)}>
          <div {...stylex.props(styles.breakdownTitle)}>
            {selectedDay ? selectedDay.date : t('workspace.usage.byModel', 'By model')}
          </div>
          <div {...stylex.props(styles.modelRows)}>
            {displayedModels.map((model) => (
              <div key={model.modelId} {...stylex.props(styles.modelRow)}>
                <span {...stylex.props(styles.modelLeft)}>
                  {renderModelIcon ? (
                    renderModelIcon(model.modelId)
                  ) : (
                    <DefaultModelIcon modelId={model.modelId} />
                  )}
                  <span {...stylex.props(styles.modelName)}>{model.label ?? model.modelId}</span>
                </span>
                <span {...stylex.props(styles.modelValue)}>
                  {metric === 'cost'
                    ? formatUsdAmount(model.costUSD, intlLocale)
                    : formatCompactNumber(model.tokens, intlLocale)}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
