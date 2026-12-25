import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { colors } from '@lody/ui/tokens/colors.stylex';
import type { AnnualReviewDayCell } from '@/lib/annual-review';

const HEAT_OPACITIES: readonly number[] = [0, 0.24, 0.48, 0.74, 1];
const WEEKDAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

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

export const RadialRhythmDial = memo(function RadialRhythmDial({
  hourly,
  peakHour,
  peakCaption,
}: {
  readonly hourly: readonly number[];
  readonly peakHour: number;
  readonly peakCaption: string;
}) {
  const { t } = useTranslation();
  const size = 264;
  const cx = size / 2;
  const cy = size / 2;
  const innerR = 54;
  const maxBar = 46;
  const labelR = innerR + maxBar + 16;

  // Map 24h so 12:00 (noon) is at top (-90 deg), 18:00 at right (0 deg),
  // 00:00 (midnight) at bottom (90 deg), 06:00 at left (180 deg).
  const hourAngleRad = (hour: number) => ((hour - 18) / 24) * Math.PI * 2;

  const { rays, clampedPeak } = useMemo(() => {
    const safeHours = Array.from({ length: 24 }, (_, idx) => Math.max(0, hourly[idx] ?? 0));
    const maxVal = Math.max(1, ...safeHours);
    const peak = ((Math.round(peakHour) % 24) + 24) % 24;

    const computed = safeHours.map((val, hour) => {
      const ratio = val / maxVal;
      const len = Math.max(5, ratio * maxBar);
      const rad = hourAngleRad(hour);
      const x1 = cx + Math.cos(rad) * (innerR + 4);
      const y1 = cy + Math.sin(rad) * (innerR + 4);
      const x2 = cx + Math.cos(rad) * (innerR + 4 + len);
      const y2 = cy + Math.sin(rad) * (innerR + 4 + len);
      const isNight = hour < 6 || hour >= 18;
      return {
        hour,
        x1,
        y1,
        x2,
        y2,
        ratio,
        isNight,
        isPeak: hour === peak,
      };
    });

    return { rays: computed, clampedPeak: peak };
  }, [cx, cy, hourly, innerR, maxBar, peakHour]);

  const cardinals = [
    { hour: 12, label: '12:00', dy: 3 },
    { hour: 18, label: '18:00', dy: 3 },
    { hour: 0, label: '00:00', dy: 4 },
    { hour: 6, label: '06:00', dy: 3 },
  ] as const;

  const halfCircleTop = `M ${cx - innerR} ${cy} A ${innerR} ${innerR} 0 0 1 ${cx + innerR} ${cy}`;
  const halfCircleBottom = `M ${cx + innerR} ${cy} A ${innerR} ${innerR} 0 0 1 ${cx - innerR} ${cy}`;

  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      width="100%"
      style={{ display: 'block', maxWidth: '256px', height: 'auto', margin: '0 auto' }}
      role="img"
      aria-label={t('annualReview.report.hourlyAria', 'Activity distribution across 24 hours')}
    >
      {/* Subtle outer reference ring */}
      <circle
        cx={cx}
        cy={cy}
        r={innerR + maxBar + 4}
        fill="none"
        stroke={colors.separator}
        strokeWidth={1}
        strokeDasharray="2 4"
      />
      <circle
        cx={cx}
        cy={cy}
        r={innerR + maxBar * 0.52 + 4}
        fill="none"
        stroke={colors.separator}
        strokeWidth={0.75}
        opacity={0.6}
      />

      {/* Daylight (upper) vs Night (lower) inner bezel arcs */}
      <path
        d={halfCircleTop}
        fill="none"
        stroke="hsl(36 65% 58%)"
        strokeOpacity={0.35}
        strokeWidth={2}
      />
      <path
        d={halfCircleBottom}
        fill="none"
        stroke="hsl(220 55% 56%)"
        strokeOpacity={0.35}
        strokeWidth={2}
      />

      {/* Horizon ticks at 06:00 and 18:00 */}
      <line
        x1={cx - innerR - 2}
        y1={cy}
        x2={cx - innerR + 5}
        y2={cy}
        stroke={colors.tertiaryLabel}
        strokeWidth={1}
      />
      <line
        x1={cx + innerR - 5}
        y1={cy}
        x2={cx + innerR + 2}
        y2={cy}
        stroke={colors.tertiaryLabel}
        strokeWidth={1}
      />

      {/* 24 hourly sculpted radial rays */}
      {rays.map((ray) => {
        const strokeColor = ray.isPeak
          ? colors.label
          : ray.isNight
            ? 'hsl(220 52% 56%)'
            : 'hsl(32 62% 54%)';
        const opacity = ray.isPeak ? 1 : 0.22 + ray.ratio * 0.62;
        return (
          <line
            key={ray.hour}
            x1={ray.x1.toFixed(1)}
            y1={ray.y1.toFixed(1)}
            x2={ray.x2.toFixed(1)}
            y2={ray.y2.toFixed(1)}
            stroke={strokeColor}
            strokeOpacity={opacity}
            strokeWidth={ray.isPeak ? 5.5 : 4.2}
            strokeLinecap="round"
          />
        );
      })}

      {/* Inner calm dial core */}
      <circle cx={cx} cy={cy} r={innerR - 4} fill={colors.elevatedBackground} />
      <text
        x={cx}
        y={cy - 2}
        textAnchor="middle"
        fontFamily="var(--font-sans)"
        fontSize="22"
        fontWeight="600"
        letterSpacing="-0.03em"
        fill={colors.label}
      >
        {`${String(clampedPeak).padStart(2, '0')}:00`}
      </text>
      <text
        x={cx}
        y={cy + 15}
        textAnchor="middle"
        fontFamily="var(--font-sans)"
        fontSize="10.5"
        fontWeight="500"
        fill={colors.secondaryLabel}
      >
        {peakCaption}
      </text>

      {/* Cardinal time markers */}
      {cardinals.map((c) => {
        const rad = hourAngleRad(c.hour);
        const x = cx + Math.cos(rad) * labelR;
        const y = cy + Math.sin(rad) * labelR + c.dy;
        return (
          <text
            key={c.hour}
            x={x.toFixed(1)}
            y={y.toFixed(1)}
            textAnchor="middle"
            fontFamily="var(--font-mono)"
            fontSize="9.5"
            fill={colors.tertiaryLabel}
          >
            {c.label}
          </text>
        );
      })}
    </svg>
  );
});

export const WeekdayRhythmBars = memo(function WeekdayRhythmBars({
  weekday,
}: {
  readonly weekday: readonly number[];
}) {
  const { t } = useTranslation();
  const width = 320;
  const height = 56;
  const padTop = 4;
  const padBottom = 16;
  const plotH = height - padTop - padBottom;

  const { bars, maxIdx } = useMemo(() => {
    const values = Array.from({ length: 7 }, (_, i) => Math.max(0, weekday[i] ?? 0));
    const maxVal = Math.max(1, ...values);
    let best = 0;
    for (let i = 1; i < values.length; i += 1) {
      if (values[i]! > values[best]!) best = i;
    }
    const colW = width / 7;
    const barW = 22;
    return {
      maxIdx: best,
      bars: values.map((val, idx) => {
        const bh = Math.max(4, (val / maxVal) * plotH);
        return {
          idx,
          label: WEEKDAY_SHORT[idx]!,
          x: idx * colW + (colW - barW) / 2,
          y: padTop + plotH - bh,
          w: barW,
          h: bh,
          cx: idx * colW + colW / 2,
        };
      }),
    };
  }, [plotH, weekday]);

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width="100%"
      style={{ display: 'block', height: 'auto' }}
      role="img"
      aria-label={t('annualReview.report.weekdayAria', 'Activity across days of the week')}
    >
      {bars.map((bar) => {
        const isPeak = bar.idx === maxIdx;
        return (
          <g key={bar.label}>
            <rect
              x={bar.x}
              y={bar.y}
              width={bar.w}
              height={bar.h}
              rx={4}
              fill={isPeak ? colors.label : colors.gray4}
              fillOpacity={isPeak ? 0.85 : 0.9}
            />
            <text
              x={bar.cx}
              y={height - 2}
              textAnchor="middle"
              fontFamily="var(--font-sans)"
              fontSize="10"
              fontWeight={isPeak ? '600' : '400'}
              fill={isPeak ? colors.label : colors.tertiaryLabel}
            >
              {bar.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
});
