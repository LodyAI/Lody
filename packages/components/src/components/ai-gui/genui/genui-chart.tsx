/**
 * Responsive, zero-coordinate data charts (`bar`, `line`, `pie`) for GenUI.
 * Models pass plain data rows + series descriptors; the host computes nice
 * axis ticks, dark/light-aware tones, legends, tooltips, and responsive SVG
 * geometry via ResizeObserver.
 */
import * as stylex from '@stylexjs/stylex';
import { Card } from '@lody/ui';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import type { GenuiProps } from './genui-catalog';

const DARK_SCOPE =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown, fallback = 0): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;

type ChartKind = 'bar' | 'line' | 'pie';

interface ChartSeriesDef {
  readonly dataKey: string;
  readonly label: string;
  readonly type: 'bar' | 'line';
  readonly color: string;
  readonly valuePrefix: string;
  readonly valueSuffix: string;
}

const TONE_CSS_VAR: Record<string, string> = {
  teal: 'var(--genui-chart-1)',
  slate: 'var(--genui-chart-2)',
  accent: 'var(--genui-chart-3)',
  warning: 'var(--genui-chart-4)',
  danger: 'var(--genui-chart-5)',
  success: 'var(--genui-chart-6)',
  neutral: 'var(--genui-chart-2)',
};

const PALETTE_VARS = [
  'var(--genui-chart-1)',
  'var(--genui-chart-2)',
  'var(--genui-chart-3)',
  'var(--genui-chart-4)',
  'var(--genui-chart-5)',
  'var(--genui-chart-6)',
];

const styles = stylex.create({
  shell: {
    '--genui-chart-1': { default: 'hsl(171 58% 39%)', [DARK_SCOPE]: 'hsl(171 56% 52%)' },
    '--genui-chart-2': { default: 'hsl(215 16% 52%)', [DARK_SCOPE]: 'hsl(215 20% 64%)' },
    '--genui-chart-3': colors.accent,
    '--genui-chart-4': colors.warning,
    '--genui-chart-5': colors.destructive,
    '--genui-chart-6': colors.success,
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    width: '100%',
    minWidth: 0,
  },
  legend: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: `${space[1.5]} ${space[3]}`,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  legendItem: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
  },
  legendDot: {
    width: '8px',
    height: '8px',
    borderRadius: radius.full,
    flexShrink: 0,
  },
  headerRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: space[2],
  },
  hoverReadout: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.footnoteSize,
    color: colors.label,
    fontVariantNumeric: 'tabular-nums',
  },
  hoverMuted: {
    color: colors.secondaryLabel,
  },
  svg: {
    display: 'block',
    width: '100%',
    height: 'auto',
    overflow: 'visible',
  },
  pieWrap: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[4],
  },
  pieLegend: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    flex: '1 1 160px',
    minWidth: 0,
  },
  pieRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
  },
  pieLabel: {
    flex: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  pieVal: {
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
  },
  piePct: {
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
    minWidth: '34px',
    textAlign: 'end',
  },
  empty: {
    paddingBlock: space[4],
    textAlign: 'center',
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
  },
  caption: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
});

export function formatChartNumber(v: number): string {
  if (!Number.isFinite(v)) return '0';
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(1).replace(/\.0$/, '')}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (abs >= 1e4) return `${(v / 1e4).toFixed(1).replace(/\.0$/, '')}k`;
  return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function computeNiceTicks(lo: number, hi: number): number[] {
  const safeLo = Number.isFinite(lo) ? lo : 0;
  let safeHi = Number.isFinite(hi) ? hi : 1;
  if (safeLo === safeHi) safeHi = safeLo + 1;
  const raw = (safeHi - safeLo) / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const start = Math.floor(safeLo / step) * step;
  const ticks: number[] = [];
  for (let t = start; t <= safeHi + step * 1e-9; t += step) {
    ticks.push(Number(t.toFixed(10)));
    if (ticks.length > 10) break;
  }
  if (ticks.length > 0 && ticks[ticks.length - 1] < safeHi) {
    ticks.push(Number((ticks[ticks.length - 1] + step).toFixed(10)));
  }
  return ticks.length ? ticks : [0, 1];
}

function resolveChartKind(raw: unknown): ChartKind {
  if (raw === 'line' || raw === 'pie' || raw === 'bar') return raw;
  return 'bar';
}

function normalizeSpec(props: GenuiProps) {
  const content =
    props.content && typeof props.content === 'object' && !Array.isArray(props.content)
      ? (props.content as Record<string, unknown>)
      : undefined;
  const meta =
    content?.meta && typeof content.meta === 'object'
      ? (content.meta as Record<string, unknown>)
      : undefined;

  const kind = resolveChartKind(
    props.type ?? props.chartType ?? content?.chartType ?? content?.type
  );
  const rawData = props.data ?? content?.data;
  const rows: Record<string, unknown>[] = Array.isArray(rawData)
    ? rawData.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object')
    : [];

  const defaultPrefix = str(props.valuePrefix ?? content?.valuePrefix);
  const defaultSuffix = str(props.valueSuffix ?? props.unit ?? content?.valueSuffix);

  const rawSeries = props.series ?? content?.series;
  const parsedSeries: ChartSeriesDef[] = Array.isArray(rawSeries)
    ? rawSeries
        .map((entry, idx): ChartSeriesDef | null => {
          if (typeof entry === 'string') {
            return {
              dataKey: entry,
              label: entry,
              type: kind === 'line' ? 'line' : 'bar',
              color: PALETTE_VARS[idx % PALETTE_VARS.length],
              valuePrefix: defaultPrefix,
              valueSuffix: defaultSuffix,
            };
          }
          if (!entry || typeof entry !== 'object') return null;
          const obj = entry as Record<string, unknown>;
          const dataKey = str(obj.dataKey ?? obj.key, 'value');
          const tone = str(obj.tone);
          return {
            dataKey,
            label: str(obj.label, dataKey),
            type: obj.type === 'line' || (obj.type !== 'bar' && kind === 'line') ? 'line' : 'bar',
            color: TONE_CSS_VAR[tone] ?? PALETTE_VARS[idx % PALETTE_VARS.length],
            valuePrefix: str(obj.valuePrefix, defaultPrefix),
            valueSuffix: str(obj.valueSuffix, defaultSuffix),
          };
        })
        .filter((s): s is ChartSeriesDef => s !== null)
    : [];

  const series: ChartSeriesDef[] =
    parsedSeries.length > 0
      ? parsedSeries
      : [
          {
            dataKey: str(props.valueKey ?? content?.valueKey, 'value'),
            label: str(props.valueLabel, ''),
            type: kind === 'line' ? 'line' : 'bar',
            color: PALETTE_VARS[0],
            valuePrefix: defaultPrefix,
            valueSuffix: defaultSuffix,
          },
        ];

  const explicitXKey = str(props.xKey ?? props.nameKey ?? content?.xKey ?? content?.nameKey);
  const xKey =
    explicitXKey ||
    (rows[0] && rows[0].label !== undefined
      ? 'label'
      : rows[0] && rows[0].name !== undefined
        ? 'name'
        : (Object.keys(rows[0] ?? {}).find((k) => !series.some((s) => s.dataKey === k)) ?? 'name'));

  const title = str(props.title ?? meta?.title);
  const subtitle = str(props.subtitle ?? meta?.description);
  const caption = str(props.caption ?? meta?.footer);
  const height = Math.max(120, Math.min(480, num(props.height ?? content?.height, 220)));
  const showDots =
    typeof props.showDots === 'boolean'
      ? props.showDots
      : typeof content?.showDots === 'boolean'
        ? content.showDots
        : rows.length <= 40;

  return { kind, rows, series, xKey, title, subtitle, caption, height, showDots };
}

function fmtTooltip(v: number, s: ChartSeriesDef): string {
  return `${s.valuePrefix}${formatChartNumber(v)}${s.valueSuffix}`;
}

function CartesianChart({
  rows,
  series,
  xKey,
  height,
  width,
  showDots,
  title,
  activeIndex,
  onHover,
  onSelect,
}: {
  rows: Record<string, unknown>[];
  series: ChartSeriesDef[];
  xKey: string;
  height: number;
  width: number;
  showDots: boolean;
  title: string;
  activeIndex: number | null;
  onHover: (index: number | null) => void;
  onSelect?: (row: Record<string, unknown>, index: number) => void;
}) {
  const W = Math.max(260, Math.round(width));
  const H = height;
  const pad = { l: 48, r: 14, t: 12, b: 28 };
  const plotW = Math.max(60, W - pad.l - pad.r);
  const plotH = Math.max(40, H - pad.t - pad.b);

  const values = rows
    .flatMap((row) => series.map((s) => Number(row[s.dataKey])))
    .filter((v) => Number.isFinite(v));
  const ticks = computeNiceTicks(Math.min(0, ...values), Math.max(0, ...values, 1));
  const lo = ticks[0];
  const hi = ticks[ticks.length - 1];
  const y = (v: number) => pad.t + plotH - ((v - lo) / (hi - lo || 1)) * plotH;
  const band = plotW / Math.max(1, rows.length);
  const x = (i: number) => pad.l + band * i + band / 2;
  const xStride = Math.max(1, Math.ceil((rows.length * 64) / plotW));

  const barSeries = series.filter((s) => s.type === 'bar');
  const barWidth = Math.max(4, Math.min(36, (band * 0.64) / Math.max(1, barSeries.length)));
  const clickable = Boolean(onSelect);

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={title || 'Chart'}
      {...stylex.props(styles.svg)}
      onMouseLeave={() => onHover(null)}
    >
      {ticks.map((tick) => {
        const yy = Number(y(tick).toFixed(1));
        const isZero = tick === 0;
        return (
          <g key={tick}>
            <line
              x1={pad.l}
              x2={W - pad.r}
              y1={yy}
              y2={yy}
              stroke="currentColor"
              strokeOpacity={isZero ? 0.28 : 0.1}
              strokeDasharray={isZero ? undefined : '2 3'}
            />
            <text
              x={pad.l - 8}
              y={yy}
              textAnchor="end"
              dominantBaseline="middle"
              fontSize="10"
              fill="currentColor"
              fillOpacity="0.6"
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              {formatChartNumber(tick)}
            </text>
          </g>
        );
      })}

      {activeIndex !== null && rows[activeIndex] ? (
        <rect
          x={Number((pad.l + band * activeIndex).toFixed(1))}
          y={pad.t}
          width={Number(band.toFixed(1))}
          height={plotH}
          rx={4}
          fill="currentColor"
          fillOpacity={0.05}
        />
      ) : null}

      {rows.map((row, idx) =>
        idx % xStride === 0 ? (
          <text
            key={idx}
            x={Number(x(idx).toFixed(1))}
            y={H - 8}
            textAnchor="middle"
            fontSize="10"
            fill="currentColor"
            fillOpacity={activeIndex === idx ? 1 : 0.65}
            fontWeight={activeIndex === idx ? 600 : 400}
          >
            {String(row[xKey] ?? '')}
          </text>
        ) : null
      )}

      {series.map((s) => {
        if (s.type === 'line') {
          const pts = rows.map((row, i) => [x(i), y(Number(row[s.dataKey]) || 0)] as const);
          const d = pts
            .map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${px.toFixed(1)} ${py.toFixed(1)}`)
            .join(' ');
          return (
            <g key={s.dataKey}>
              <path
                d={d}
                fill="none"
                stroke={s.color}
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              {showDots
                ? rows.map((row, i) => {
                    const val = Number(row[s.dataKey]) || 0;
                    return (
                      <circle
                        key={i}
                        cx={Number(pts[i][0].toFixed(1))}
                        cy={Number(pts[i][1].toFixed(1))}
                        r={activeIndex === i ? 5 : 3.5}
                        fill={s.color}
                        style={clickable ? { cursor: 'pointer' } : undefined}
                        onMouseEnter={() => onHover(i)}
                        onClick={onSelect ? () => onSelect(row, i) : undefined}
                      >
                        <title>{`${String(row[xKey] ?? '')} · ${s.label}: ${fmtTooltip(val, s)}`}</title>
                      </circle>
                    );
                  })
                : null}
            </g>
          );
        }

        const bi = barSeries.indexOf(s);
        return (
          <g key={s.dataKey}>
            {rows.map((row, i) => {
              const val = Number(row[s.dataKey]) || 0;
              const bx = x(i) - (barWidth * barSeries.length) / 2 + bi * barWidth + 1;
              const top = y(Math.max(val, 0));
              const barH = Math.max(1.5, y(Math.min(val, 0)) - top);
              return (
                <rect
                  key={i}
                  x={Number(bx.toFixed(1))}
                  y={Number(top.toFixed(1))}
                  width={Math.max(2, Number((barWidth - 2).toFixed(1)))}
                  height={Number(barH.toFixed(1))}
                  rx={3}
                  fill={s.color}
                  fillOpacity={activeIndex === null || activeIndex === i ? 1 : 0.65}
                  style={clickable ? { cursor: 'pointer' } : undefined}
                  onMouseEnter={() => onHover(i)}
                  onClick={onSelect ? () => onSelect(row, i) : undefined}
                >
                  <title>{`${String(row[xKey] ?? '')} · ${s.label}: ${fmtTooltip(val, s)}`}</title>
                </rect>
              );
            })}
          </g>
        );
      })}
    </svg>
  );
}

function PieChart({
  rows,
  series,
  xKey,
  title,
  activeIndex,
  onHover,
  onSelect,
}: {
  rows: Record<string, unknown>[];
  series: ChartSeriesDef[];
  xKey: string;
  title: string;
  activeIndex: number | null;
  onHover: (index: number | null) => void;
  onSelect?: (row: Record<string, unknown>, index: number) => void;
}) {
  const s = series[0];
  const items = rows.map((row, idx) => ({
    row,
    label: String(row[xKey] ?? `Item ${idx + 1}`),
    value: Math.max(0, Number(row[s.dataKey]) || 0),
    color: PALETTE_VARS[idx % PALETTE_VARS.length],
  }));
  const total = items.reduce((acc, item) => acc + item.value, 0) || 1;
  const R = 68;
  const r0 = 42;
  let angle = -Math.PI / 2;

  const slices = items.map((item, idx) => {
    const sweep = (item.value / total) * Math.PI * 2;
    const a0 = angle;
    const a1 = angle + Math.max(sweep - 0.015, 0.001);
    angle += sweep;
    const pt = (rad: number, a: number) =>
      `${(80 + rad * Math.cos(a)).toFixed(2)} ${(80 + rad * Math.sin(a)).toFixed(2)}`;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const d =
      sweep >= Math.PI * 2 - 1e-5
        ? `M${pt(R, 0)}A${R} ${R} 0 1 1 ${pt(R, Math.PI)}A${R} ${R} 0 1 1 ${pt(R, 0)}M${pt(r0, 0)}A${r0} ${r0} 0 1 0 ${pt(r0, Math.PI)}A${r0} ${r0} 0 1 0 ${pt(r0, 0)}Z`
        : `M${pt(R, a0)}A${R} ${R} 0 ${large} 1 ${pt(R, a1)}L${pt(r0, a1)}A${r0} ${r0} 0 ${large} 0 ${pt(r0, a0)}Z`;
    return { ...item, idx, d, pct: Math.round((item.value / total) * 100) };
  });

  return (
    <div {...stylex.props(styles.pieWrap)} onMouseLeave={() => onHover(null)}>
      <svg viewBox="0 0 160 160" width={156} height={156} role="img" aria-label={title || 'Chart'}>
        {slices.map((slice) => (
          <path
            key={slice.idx}
            d={slice.d}
            fill={slice.color}
            fillRule="evenodd"
            fillOpacity={activeIndex === null || activeIndex === slice.idx ? 1 : 0.55}
            style={onSelect ? { cursor: 'pointer' } : undefined}
            onMouseEnter={() => onHover(slice.idx)}
            onClick={onSelect ? () => onSelect(slice.row, slice.idx) : undefined}
          >
            <title>{`${slice.label}: ${fmtTooltip(slice.value, s)} (${slice.pct}%)`}</title>
          </path>
        ))}
      </svg>
      <div {...stylex.props(styles.pieLegend)}>
        {slices.map((slice) => (
          <div
            key={slice.idx}
            {...stylex.props(styles.pieRow)}
            style={onSelect ? { cursor: 'pointer' } : undefined}
            onMouseEnter={() => onHover(slice.idx)}
            onClick={onSelect ? () => onSelect(slice.row, slice.idx) : undefined}
          >
            <span {...stylex.props(styles.legendDot)} style={{ backgroundColor: slice.color }} />
            <span {...stylex.props(styles.pieLabel)}>{slice.label}</span>
            <span {...stylex.props(styles.pieVal)}>{fmtTooltip(slice.value, s)}</span>
            <span {...stylex.props(styles.piePct)}>{slice.pct}%</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function GenuiChart(props: GenuiProps) {
  const uid = useId();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(520);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const spec = normalizeSpec(props);
  const onSelect =
    typeof props.onSelect === 'function'
      ? (props.onSelect as (row: Record<string, unknown>, index: number) => void)
      : typeof props.onPointClick === 'function'
        ? (props.onPointClick as (row: Record<string, unknown>, index: number) => void)
        : undefined;
  const activeIndex =
    typeof props.selectedIndex === 'number' && Number.isFinite(props.selectedIndex)
      ? Math.round(props.selectedIndex)
      : hoveredIndex;
  const activeRow =
    activeIndex !== null && activeIndex >= 0 && activeIndex < spec.rows.length
      ? spec.rows[activeIndex]
      : null;

  useEffect(() => {
    const el = hostRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const next = Math.round(el.clientWidth);
      if (next >= 220) setWidth((prev) => (Math.abs(prev - next) > 4 ? next : prev));
    };
    measure();
    const observer = new ResizeObserver(() => measure());
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const showLegend =
    spec.kind !== 'pie' && (spec.series.length > 1 || Boolean(spec.series[0]?.label));

  const content = (
    <div ref={hostRef} {...stylex.props(styles.shell)} data-genui-chart={spec.kind} id={uid}>
      {showLegend || (activeRow && spec.kind !== 'pie') ? (
        <div {...stylex.props(styles.headerRow)}>
          {showLegend ? (
            <div {...stylex.props(styles.legend)}>
              {spec.series.map((s) => (
                <span key={s.dataKey} {...stylex.props(styles.legendItem)}>
                  <span {...stylex.props(styles.legendDot)} style={{ backgroundColor: s.color }} />
                  <span>{s.label}</span>
                </span>
              ))}
            </div>
          ) : (
            <span />
          )}
          {activeRow && spec.kind !== 'pie' ? (
            <div {...stylex.props(styles.hoverReadout)}>
              <span {...stylex.props(styles.hoverMuted)}>{String(activeRow[spec.xKey] ?? '')}</span>
              {spec.series.map((s) => (
                <span key={s.dataKey}>
                  {s.label ? `${s.label}: ` : ''}
                  {fmtTooltip(Number(activeRow[s.dataKey]) || 0, s)}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {spec.rows.length === 0 ? (
        <div {...stylex.props(styles.empty)}>No data</div>
      ) : spec.kind === 'pie' ? (
        <PieChart
          rows={spec.rows}
          series={spec.series}
          xKey={spec.xKey}
          title={spec.title}
          activeIndex={activeIndex}
          onHover={setHoveredIndex}
          onSelect={onSelect}
        />
      ) : (
        <CartesianChart
          rows={spec.rows}
          series={spec.series}
          xKey={spec.xKey}
          height={spec.height}
          width={width}
          showDots={spec.showDots}
          title={spec.title}
          activeIndex={activeIndex}
          onHover={setHoveredIndex}
          onSelect={onSelect}
        />
      )}
    </div>
  );

  const span =
    typeof props.span === 'number' && Number.isFinite(props.span) && props.span > 1
      ? `span ${Math.round(props.span)}`
      : undefined;
  const wrapCard = Boolean(spec.title || spec.subtitle || spec.caption);
  if (!wrapCard) {
    return span ? <div style={{ gridColumn: span }}>{content}</div> : content;
  }

  const cardStyle: CSSProperties | undefined = span ? { gridColumn: span } : undefined;
  return (
    <Card.Root style={cardStyle}>
      {spec.title || spec.subtitle ? (
        <Card.Header>
          {spec.title ? <Card.Title as="h4">{spec.title}</Card.Title> : null}
          {spec.subtitle ? <Card.Description>{spec.subtitle}</Card.Description> : null}
        </Card.Header>
      ) : null}
      {content}
      {spec.caption ? <p {...stylex.props(styles.caption)}>{spec.caption}</p> : null}
    </Card.Root>
  );
}
