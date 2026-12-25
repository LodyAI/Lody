import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { colors } from '@lody/ui/tokens/colors.stylex';
import type { AnnualReviewDayCell } from '@/lib/annual-review';

const HEAT_OPACITIES: readonly number[] = [0, 0.24, 0.48, 0.74, 1];

export const HEATMAP_LEGEND_LEVELS = [0, 1, 2, 3, 4] as const;

export function getHeatCellFill(
  intensity: 0 | 1 | 2 | 3 | 4,
  accentColor?: string
): {
  readonly fill: string;
  readonly opacity: number;
} {
  if (intensity === 0) {
    return { fill: colors.wellBackground, opacity: 1 };
  }
  return {
    fill: accentColor ?? colors.accent,
    opacity: HEAT_OPACITIES[intensity] ?? 1,
  };
}

export const ContributionHeatmap = memo(function ContributionHeatmap({
  days,
  totalWeeks,
  peakDate,
  locale,
  cellSize = 11,
  cellGap = 3,
  showMonthLabels = true,
  accentColor,
  interactive = true,
  selectedDate = null,
  onSelectDay,
  onHoverDay,
}: {
  readonly days: readonly AnnualReviewDayCell[];
  readonly totalWeeks: number;
  readonly peakDate?: string | null;
  readonly locale: string;
  readonly cellSize?: number;
  readonly cellGap?: number;
  readonly showMonthLabels?: boolean;
  readonly accentColor?: string;
  readonly interactive?: boolean;
  readonly selectedDate?: string | null;
  readonly onSelectDay?: (day: AnnualReviewDayCell | null) => void;
  readonly onHoverDay?: (day: AnnualReviewDayCell | null) => void;
}) {
  const { t } = useTranslation();
  const step = cellSize + cellGap;
  const weeks = Math.max(1, totalWeeks);
  const width = weeks * step - cellGap;
  const topPad = showMonthLabels ? 18 : 2;
  const height = topPad + 7 * step - cellGap;

  const monthMarkers = useMemo(() => {
    if (!showMonthLabels) return [];
    const seen = new Map<number, number>();
    for (const day of days) {
      if (!seen.has(day.month)) {
        seen.set(day.month, day.weekIndex);
      }
    }
    const formatter = new Intl.DateTimeFormat(locale, { month: 'short' });
    return Array.from(seen.entries()).map(([month, weekIndex]) => ({
      month,
      x: weekIndex * step,
      label: formatter.format(new Date(2026, month, 1)),
    }));
  }, [days, locale, showMonthLabels, step]);

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width="100%"
      style={{ display: 'block', height: 'auto' }}
      role="img"
      aria-label={t('annualReview.report.heatmapAria', 'Daily activity heatmap across the year')}
      onMouseLeave={interactive && onHoverDay ? () => onHoverDay(null) : undefined}
    >
      {monthMarkers.map((marker) => (
        <text
          key={marker.month}
          x={marker.x}
          y={11}
          fontFamily="var(--font-mono)"
          fontSize="10"
          fill={colors.tertiaryLabel}
        >
          {marker.label}
        </text>
      ))}
      {days.map((day) => {
        const x = day.weekIndex * step;
        const y = topPad + day.dayOfWeek * step;
        const { fill, opacity } = getHeatCellFill(day.intensity, accentColor);
        const isPeak = Boolean(peakDate && day.date === peakDate && showMonthLabels);
        const isSelected = Boolean(selectedDate && day.date === selectedDate);
        const stroke = isSelected || isPeak ? colors.label : 'none';
        const strokeWidth = isSelected ? 1.75 : isPeak ? 1.4 : 0;

        return (
          <rect
            key={day.date}
            x={x}
            y={y}
            width={cellSize}
            height={cellSize}
            rx={2.5}
            fill={fill}
            fillOpacity={opacity}
            stroke={stroke}
            strokeWidth={strokeWidth}
            style={interactive ? { cursor: 'pointer' } : undefined}
            tabIndex={interactive && day.sessions > 0 ? 0 : undefined}
            aria-label={
              interactive ? `${day.date}: ${day.sessions} sessions, ${day.lines} lines` : undefined
            }
            onMouseEnter={interactive && onHoverDay ? () => onHoverDay(day) : undefined}
            onFocus={interactive && onHoverDay ? () => onHoverDay(day) : undefined}
            onBlur={interactive && onHoverDay ? () => onHoverDay(null) : undefined}
            onClick={
              interactive && onSelectDay
                ? () => onSelectDay(selectedDate === day.date ? null : day)
                : undefined
            }
            onKeyDown={
              interactive && onSelectDay
                ? (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onSelectDay(selectedDate === day.date ? null : day);
                    }
                  }
                : undefined
            }
          />
        );
      })}
    </svg>
  );
});

export const HourlyRhythmChart = memo(function HourlyRhythmChart({
  hourly,
  peakHour,
  peakLabel,
}: {
  readonly hourly: readonly number[];
  readonly peakHour: number;
  readonly peakLabel: string;
}) {
  const { t } = useTranslation();
  const width = 420;
  const height = 148;
  const padBottom = 22;
  const padTop = 22;
  const plotHeight = height - padBottom - padTop;

  const { linePath, areaPath, peakPoint } = useMemo(() => {
    const safeHours = Array.from({ length: 24 }, (_, idx) => Math.max(0, hourly[idx] ?? 0));
    const maxVal = Math.max(1, ...safeHours);
    const pts = safeHours.map((val, idx) => {
      const x = (idx / 23) * width;
      const y = padTop + plotHeight - (val / maxVal) * plotHeight;
      return [x, y] as const;
    });
    const line = pts
      .map(
        (point, index) => `${index === 0 ? 'M' : 'L'}${point[0].toFixed(1)},${point[1].toFixed(1)}`
      )
      .join(' ');
    const area = `${line} L${width},${padTop + plotHeight} L0,${padTop + plotHeight} Z`;
    const clampedPeak = ((Math.round(peakHour) % 24) + 24) % 24;
    return {
      linePath: line,
      areaPath: area,
      peakPoint: pts[clampedPeak] ?? pts[0]!,
    };
  }, [hourly, peakHour, plotHeight]);

  const ticks = [0, 6, 12, 18, 23] as const;
  const peakOnRight = peakPoint[0] > width * 0.6;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width="100%"
      style={{ display: 'block', height: 'auto' }}
      role="img"
      aria-label={t('annualReview.report.hourlyAria', 'Activity distribution across 24 hours')}
    >
      <line
        x1={0}
        y1={padTop + plotHeight}
        x2={width}
        y2={padTop + plotHeight}
        stroke={colors.separator}
        strokeWidth={1}
      />
      <line
        x1={peakPoint[0]}
        y1={peakPoint[1]}
        x2={peakPoint[0]}
        y2={padTop + plotHeight}
        stroke={colors.accent}
        strokeWidth={1}
        strokeDasharray="2 3"
      />
      <path d={areaPath} fill={colors.accent} fillOpacity={0.12} />
      <path
        d={linePath}
        fill="none"
        stroke={colors.accent}
        strokeWidth={2}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <circle
        cx={peakPoint[0]}
        cy={peakPoint[1]}
        r={4}
        fill={colors.elevatedBackground}
        stroke={colors.accent}
        strokeWidth={2}
      />
      <text
        x={peakOnRight ? peakPoint[0] - 8 : peakPoint[0] + 8}
        y={Math.max(12, peakPoint[1] - 8)}
        textAnchor={peakOnRight ? 'end' : 'start'}
        fontFamily="var(--font-mono)"
        fontSize="10"
        fontWeight="500"
        fill={colors.label}
      >
        {peakLabel}
      </text>
      {ticks.map((hour) => {
        const x = (hour / 23) * width;
        const anchor = hour === 0 ? 'start' : hour === 23 ? 'end' : 'middle';
        return (
          <text
            key={hour}
            x={x}
            y={height - 4}
            textAnchor={anchor}
            fontFamily="var(--font-mono)"
            fontSize="10"
            fill={colors.tertiaryLabel}
          >
            {`${String(hour).padStart(2, '0')}:00`}
          </text>
        );
      })}
    </svg>
  );
});
