/**
 * Zero-coordinate explanatory visual primitives for GenUI:
 * `Stat`, `BarChart`, `Timeline`, and the `Flow` family (`Flow`, `Flow:Node`,
 * `Flow:Arrow`, `Flow:Split`).
 *
 * Models declare data and structure; these renderers compute layout, alignment,
 * and theme-aware tones from @lody/ui design tokens.
 */
import * as stylex from '@stylexjs/stylex';
import { Card, Progress } from '@lody/ui';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Fragment, isValidElement, type ReactNode } from 'react';
import type { GenuiProps } from './genui-catalog';

const DARK_SCOPE =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown, fallback = 0): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const bool = (v: unknown, fallback = false): boolean => (typeof v === 'boolean' ? v : fallback);

export type VisualTone = 'neutral' | 'success' | 'warning' | 'danger' | 'accent';
export type SeriesTone = VisualTone | 'slate' | 'teal';

const DEFAULT_SERIES_TONES: readonly SeriesTone[] = [
  'slate',
  'teal',
  'accent',
  'warning',
  'danger',
];

function normalizeVisualTone(v: unknown, fallback: VisualTone = 'neutral'): VisualTone {
  switch (v) {
    case 'neutral':
    case 'success':
    case 'warning':
    case 'danger':
    case 'accent':
      return v;
    case 'destructive':
      return 'danger';
    case 'running':
      return 'accent';
    default:
      return fallback;
  }
}

function normalizeSeriesTone(v: unknown, fallback: SeriesTone = 'slate'): SeriesTone {
  if (v === 'slate' || v === 'teal') return v;
  return normalizeVisualTone(v, fallback === 'slate' || fallback === 'teal' ? 'neutral' : fallback);
}

/** Flatten React children and Fragment wrappers so `<Flow:Split>` counts real branches. */
function flattenChildren(input: ReactNode): ReactNode[] {
  const out: ReactNode[] = [];
  const visit = (node: ReactNode) => {
    if (node === null || node === undefined || typeof node === 'boolean') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (isValidElement<{ children?: ReactNode }>(node) && node.type === Fragment) {
      visit(node.props.children);
      return;
    }
    out.push(node);
  };
  visit(input);
  return out;
}

const styles = stylex.create({
  /* Shared typography & surfaces */
  headerBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
  },
  title: {
    margin: 0,
    color: colors.label,
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    fontWeight: 600,
    letterSpacing: text.controlTracking,
    textWrap: 'balance',
  },
  subtitle: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 400,
    textWrap: 'pretty',
  },
  caption: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    textWrap: 'pretty',
  },

  /* Tone text colors */
  inkNeutral: { color: colors.label },
  inkSuccess: { color: colors.success },
  inkWarning: { color: colors.warning },
  inkDanger: { color: colors.destructive },
  inkAccent: { color: colors.accent },

  /* Series fill colors (bars, dots, timeline ranges) */
  fillNeutral: { backgroundColor: colors.secondaryLabel },
  fillSlate: {
    backgroundColor: { default: 'hsl(215 16% 52%)', [DARK_SCOPE]: 'hsl(215 20% 62%)' },
  },
  fillTeal: {
    backgroundColor: { default: 'hsl(171 58% 39%)', [DARK_SCOPE]: 'hsl(171 56% 50%)' },
  },
  fillSuccess: { backgroundColor: colors.success },
  fillWarning: { backgroundColor: colors.warning },
  fillDanger: { backgroundColor: colors.destructive },
  fillAccent: { backgroundColor: colors.accent },

  /* Series text / border accents for timeline milestones */
  seriesInkNeutral: { color: colors.secondaryLabel },
  seriesInkSlate: {
    color: { default: 'hsl(215 16% 46%)', [DARK_SCOPE]: 'hsl(215 20% 68%)' },
  },
  seriesInkTeal: {
    color: { default: 'hsl(171 58% 36%)', [DARK_SCOPE]: 'hsl(171 56% 54%)' },
  },
  seriesInkSuccess: { color: colors.success },
  seriesInkWarning: { color: colors.warning },
  seriesInkDanger: { color: colors.destructive },
  seriesInkAccent: { color: colors.accent },

  /* Stat / KPI card */
  statCard: {
    height: '100%',
    justifyContent: 'space-between',
    gap: space[2],
  },
  statLabel: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
  },
  statValue: {
    margin: 0,
    color: colors.label,
    fontSize: 'calc(var(--ui-font-size, 14px) * 26 / 14)',
    lineHeight: 1.15,
    fontWeight: 700,
    letterSpacing: '-0.025em',
    fontVariantNumeric: 'tabular-nums',
  },

  /* BarChart */
  barChartBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  legend: {
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[3],
  },
  legendItem: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  legendDot: {
    width: '8px',
    height: '8px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    flexShrink: 0,
  },
  barItems: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  barItem: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    minWidth: 0,
  },
  barItemHead: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  barItemLabel: {
    margin: 0,
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 500,
  },
  barItemValue: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    flexShrink: 0,
  },
  barTrackGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: '5px',
  },
  barTrackRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
  },
  barTrack: {
    position: 'relative',
    flex: 1,
    height: '7px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.wellBackground,
    overflow: 'hidden',
  },
  barFill: {
    position: 'absolute',
    insetBlockStart: 0,
    insetBlockEnd: 0,
    insetInlineStart: 0,
    borderRadius: radius.full,
    cornerShape: corner.round,
    minWidth: '4px',
  },

  /* Timeline / Gantt */
  timelineWrap: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    overflowX: 'auto',
  },
  timelineChartStack: {
    display: 'flex',
    flexDirection: 'column',
  },
  timelineGrid: {
    display: 'grid',
    gridTemplateColumns: 'minmax(112px, 168px) minmax(240px, 1fr)',
    columnGap: space[3],
    alignItems: 'center',
  },
  timelineAxisRow: {
    display: 'grid',
    alignItems: 'center',
    paddingBottom: space[1],
  },
  timelineTick: {
    textAlign: 'center',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  timelineBody: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
  },
  timelineGridOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    pointerEvents: 'none',
  },
  timelineGridLine: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: '1px',
    backgroundColor: colors.separator,
    transform: 'translateX(-0.5px)',
  },
  timelineRow: {
    display: 'grid',
    gridTemplateColumns: 'minmax(112px, 168px) minmax(240px, 1fr)',
    columnGap: space[3],
    alignItems: 'center',
    minHeight: '42px',
    paddingBlock: '4px',
  },
  timelineLabelCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: '1px',
    minWidth: 0,
  },
  timelineRowLabel: {
    margin: 0,
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  timelineRowSub: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  timelineTrackCell: {
    position: 'relative',
    height: '26px',
    width: '100%',
  },
  timelineBar: {
    position: 'absolute',
    top: '2px',
    bottom: '2px',
    borderRadius: radius.mini,
    cornerShape: corner.shape,
    display: 'flex',
    alignItems: 'center',
    paddingInline: space[1.5],
    overflow: 'hidden',
  },
  timelineBarBadge: {
    color: colors.onAccent,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 600,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  timelineMilestoneLine: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 0,
    borderInlineStartWidth: '2px',
    borderInlineStartStyle: 'dashed',
    borderInlineStartColor: 'currentColor',
    transform: 'translateX(-1px)',
  },
  timelineMilestoneFooter: {
    display: 'grid',
    gridTemplateColumns: 'minmax(112px, 168px) minmax(240px, 1fr)',
    columnGap: space[3],
  },
  timelineMilestoneTrack: {
    position: 'relative',
    height: '32px',
  },
  timelineMilestoneMarker: {
    position: 'absolute',
    top: 0,
    transform: 'translateX(-50%)',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: '4px',
  },
  timelineMilestoneStub: {
    width: 0,
    height: '8px',
    borderInlineStartWidth: '2px',
    borderInlineStartStyle: 'dashed',
    borderInlineStartColor: 'currentColor',
  },
  timelineDiamond: {
    width: '10px',
    height: '10px',
    transform: 'rotate(45deg)',
    borderRadius: '1.5px',
    backgroundColor: 'currentColor',
    marginTop: '-2px',
  },
  timelineMilestoneLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    whiteSpace: 'nowrap',
  },

  /* Flow family */
  flowRoot: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  flowBody: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
  },
  flowNode: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    paddingInline: space[4],
    paddingBlock: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    minWidth: 0,
  },
  flowNodeCenter: {
    alignItems: 'center',
    textAlign: 'center',
  },
  flowNodeStart: {
    alignItems: 'stretch',
    textAlign: 'start',
  },
  flowNodeAuto: {
    alignSelf: 'center',
    minWidth: '200px',
    maxWidth: '100%',
    paddingInline: space[6],
  },
  flowNodePlain: {
    paddingBlock: space[1.5],
    backgroundColor: 'transparent',
  },
  flowNodeSubtle: {
    backgroundColor: `color-mix(in oklab, ${colors.label} 4.5%, transparent)`,
  },
  flowNodeOutlined: {
    backgroundColor: colors.elevatedBackground,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
  },
  flowNodeOutlinedSuccess: {
    borderColor: `color-mix(in oklab, ${colors.success} 55%, transparent)`,
  },
  flowNodeOutlinedWarning: {
    borderColor: `color-mix(in oklab, ${colors.warning} 55%, transparent)`,
  },
  flowNodeOutlinedDanger: {
    borderColor: `color-mix(in oklab, ${colors.destructive} 62%, transparent)`,
  },
  flowNodeOutlinedAccent: {
    borderColor: `color-mix(in oklab, ${colors.accent} 55%, transparent)`,
  },
  flowNodeTintedNeutral: {
    backgroundColor: `color-mix(in oklab, ${colors.label} 5%, transparent)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
  },
  flowNodeTintedSuccess: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.success} 9%)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.success} 45%, transparent)`,
  },
  flowNodeTintedWarning: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.warning} 10%)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.warning} 48%, transparent)`,
  },
  flowNodeTintedDanger: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.destructive} 8%)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.destructive} 48%, transparent)`,
  },
  flowNodeTintedAccent: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.accent} 9%)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.accent} 45%, transparent)`,
  },
  flowNodeTitle: {
    margin: 0,
    color: colors.label,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    textWrap: 'balance',
  },
  flowNodeSub: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    textWrap: 'pretty',
  },
  flowNodeNote: {
    margin: 0,
    color: colors.tertiaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    textWrap: 'pretty',
  },
  flowNodeItems: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    marginTop: space[1.5],
    paddingTop: space[2],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    width: '100%',
  },
  flowNodeItem: {
    margin: 0,
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },

  /* Flow:Arrow */
  flowArrow: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '2px',
    paddingBlock: '2px',
    color: colors.secondaryLabel,
  },
  flowLineStem: {
    width: '1.5px',
    height: '18px',
    backgroundColor: colors.gray3,
  },
  flowArrowLabel: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    textAlign: 'center',
  },

  /* Flow:Split */
  flowSplitWrap: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    width: '100%',
  },
  flowSplitStemRow: {
    display: 'grid',
    width: '100%',
  },
  flowSplitStemCell: {
    display: 'flex',
    justifyContent: 'center',
  },
  flowSplitStem: {
    alignSelf: 'center',
    width: '1.5px',
    height: '16px',
    backgroundColor: colors.gray3,
  },
  flowSplitConnectorRow: {
    display: 'grid',
    width: '100%',
    columnGap: '12px',
  },
  flowSplitBranchCell: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    minHeight: '18px',
  },
  flowSplitArmLeft: {
    position: 'absolute',
    top: 0,
    left: '-6px',
    width: 'calc(50% + 6px)',
    height: '1.5px',
    backgroundColor: colors.gray3,
  },
  flowSplitArmRight: {
    position: 'absolute',
    top: 0,
    left: '50%',
    width: 'calc(50% + 6px)',
    height: '1.5px',
    backgroundColor: colors.gray3,
  },
  flowSplitDrop: {
    width: '1.5px',
    flex: 1,
    minHeight: '18px',
    backgroundColor: colors.gray3,
  },
  flowSplitBranchLabel: {
    position: 'absolute',
    top: '2px',
    left: 'calc(50% + 8px)',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    fontWeight: 500,
    whiteSpace: 'nowrap',
  },
  flowSplitGrid: {
    display: 'grid',
    gap: '12px',
    alignItems: 'stretch',
    width: '100%',
  },
});

const INK_TONE = {
  neutral: styles.inkNeutral,
  success: styles.inkSuccess,
  warning: styles.inkWarning,
  danger: styles.inkDanger,
  accent: styles.inkAccent,
} as const;

const FILL_TONE = {
  neutral: styles.fillNeutral,
  slate: styles.fillSlate,
  teal: styles.fillTeal,
  success: styles.fillSuccess,
  warning: styles.fillWarning,
  danger: styles.fillDanger,
  accent: styles.fillAccent,
} as const;

const SERIES_INK_TONE = {
  neutral: styles.seriesInkNeutral,
  slate: styles.seriesInkSlate,
  teal: styles.seriesInkTeal,
  success: styles.seriesInkSuccess,
  warning: styles.seriesInkWarning,
  danger: styles.seriesInkDanger,
  accent: styles.seriesInkAccent,
} as const;

const OUTLINED_TONE = {
  neutral: undefined,
  success: styles.flowNodeOutlinedSuccess,
  warning: styles.flowNodeOutlinedWarning,
  danger: styles.flowNodeOutlinedDanger,
  accent: styles.flowNodeOutlinedAccent,
} as const;

const TINTED_TONE = {
  neutral: styles.flowNodeTintedNeutral,
  success: styles.flowNodeTintedSuccess,
  warning: styles.flowNodeTintedWarning,
  danger: styles.flowNodeTintedDanger,
  accent: styles.flowNodeTintedAccent,
} as const;

/* -------------------------------------------------------------------------- */
/* Stat                                                                       */
/* -------------------------------------------------------------------------- */

export function GenuiStat({
  label,
  value,
  tone,
  caption,
  progress,
  max,
  progressTone,
  span,
}: GenuiProps) {
  const resolvedTone = normalizeVisualTone(tone, 'neutral');
  const resolvedProgressTone =
    progressTone !== undefined
      ? (str(progressTone, 'running') as 'running' | 'neutral' | 'success' | 'warning' | 'danger')
      : resolvedTone === 'accent'
        ? 'running'
        : resolvedTone === 'neutral'
          ? 'running'
          : resolvedTone;
  const hasProgress = typeof progress === 'number' && Number.isFinite(progress);
  const maxVal = Math.max(1, num(max, 100));
  const spanCount = typeof span === 'number' && span > 1 ? Math.round(span) : undefined;
  const displayValue = typeof value === 'string' || typeof value === 'number' ? String(value) : '';

  return (
    <Card.Root
      xstyle={styles.statCard}
      style={spanCount ? { gridColumn: `span ${spanCount}` } : undefined}
    >
      {str(label) ? <p {...stylex.props(styles.statLabel)}>{str(label)}</p> : null}
      {displayValue !== '' ? (
        <p {...stylex.props(styles.statValue, INK_TONE[resolvedTone])}>{displayValue}</p>
      ) : null}
      {hasProgress ? (
        <Progress
          value={Math.max(0, Math.min(maxVal, progress))}
          max={maxVal}
          tone={resolvedProgressTone}
        />
      ) : null}
      {str(caption) ? <p {...stylex.props(styles.caption)}>{str(caption)}</p> : null}
    </Card.Root>
  );
}

/* -------------------------------------------------------------------------- */
/* BarChart                                                                   */
/* -------------------------------------------------------------------------- */

interface NormalizedSeries {
  key?: string;
  label: string;
  tone: SeriesTone;
}

interface NormalizedBarItem {
  label: string;
  subtitle?: string;
  values: { value: number; tone: SeriesTone }[];
}

export function GenuiBarChart({
  title,
  subtitle,
  caption,
  series,
  items,
  max,
  showValues,
  unit,
}: GenuiProps) {
  const normalizedSeries: NormalizedSeries[] = Array.isArray(series)
    ? series
        .map((entry, idx): NormalizedSeries | undefined => {
          if (typeof entry === 'string') {
            return {
              label: entry,
              tone: DEFAULT_SERIES_TONES[idx % DEFAULT_SERIES_TONES.length],
            };
          }
          if (typeof entry === 'object' && entry !== null) {
            const obj = entry as Record<string, unknown>;
            const label = str(obj.label, str(obj.key));
            if (!label) return undefined;
            return {
              key: str(obj.key) || undefined,
              label,
              tone: normalizeSeriesTone(
                obj.tone,
                DEFAULT_SERIES_TONES[idx % DEFAULT_SERIES_TONES.length]
              ),
            };
          }
          return undefined;
        })
        .filter((s): s is NormalizedSeries => Boolean(s))
    : [];

  const normalizedItems: NormalizedBarItem[] = Array.isArray(items)
    ? items
        .map((entry): NormalizedBarItem | undefined => {
          if (typeof entry !== 'object' || entry === null) return undefined;
          const obj = entry as Record<string, unknown>;
          const label = str(obj.label);
          if (!label) return undefined;
          const sub = str(obj.subtitle) || undefined;
          const values: { value: number; tone: SeriesTone }[] = [];

          if (Array.isArray(obj.values)) {
            obj.values.forEach((raw, idx) => {
              const v = num(raw, 0);
              const tone =
                normalizedSeries[idx]?.tone ??
                DEFAULT_SERIES_TONES[idx % DEFAULT_SERIES_TONES.length];
              values.push({ value: Math.max(0, v), tone });
            });
          } else if (typeof obj.values === 'object' && obj.values !== null) {
            const map = obj.values as Record<string, unknown>;
            if (normalizedSeries.length > 0) {
              normalizedSeries.forEach((s, idx) => {
                const raw = s.key !== undefined ? map[s.key] : map[s.label];
                values.push({
                  value: Math.max(0, num(raw, 0)),
                  tone: s.tone ?? DEFAULT_SERIES_TONES[idx % DEFAULT_SERIES_TONES.length],
                });
              });
            } else {
              Object.values(map).forEach((raw, idx) => {
                values.push({
                  value: Math.max(0, num(raw, 0)),
                  tone: DEFAULT_SERIES_TONES[idx % DEFAULT_SERIES_TONES.length],
                });
              });
            }
          } else if (typeof obj.value === 'number' && Number.isFinite(obj.value)) {
            values.push({
              value: Math.max(0, obj.value),
              tone: normalizeSeriesTone(obj.tone, normalizedSeries[0]?.tone ?? 'slate'),
            });
          }

          return { label, subtitle: sub, values };
        })
        .filter((item): item is NormalizedBarItem => Boolean(item))
    : [];

  const observedMax = normalizedItems.reduce(
    (acc, item) => Math.max(acc, ...item.values.map((v) => v.value)),
    0
  );
  const explicitMax = typeof max === 'number' && max > 0 ? max : 100;
  const scaleMax = Math.max(explicitMax, observedMax, 1);
  const unitText = str(unit);
  const displayValues = bool(showValues, unitText.length > 0);

  return (
    <Card.Root>
      <div {...stylex.props(styles.barChartBody)}>
        {str(title) || str(subtitle) ? (
          <div {...stylex.props(styles.headerBlock)}>
            {str(title) ? <h4 {...stylex.props(styles.title)}>{str(title)}</h4> : null}
            {str(subtitle) ? <p {...stylex.props(styles.subtitle)}>{str(subtitle)}</p> : null}
          </div>
        ) : null}

        {normalizedSeries.length > 0 ? (
          <div {...stylex.props(styles.legend)}>
            {normalizedSeries.map((s, idx) => (
              <span key={`${s.label}-${idx}`} {...stylex.props(styles.legendItem)}>
                <span {...stylex.props(styles.legendDot, FILL_TONE[s.tone])} aria-hidden />
                {s.label}
              </span>
            ))}
          </div>
        ) : null}

        <div {...stylex.props(styles.barItems)}>
          {normalizedItems.map((item, idx) => (
            <div key={`${item.label}-${idx}`} {...stylex.props(styles.barItem)}>
              <div {...stylex.props(styles.barItemHead)}>
                <p {...stylex.props(styles.barItemLabel)}>{item.label}</p>
                {displayValues && item.values.length === 1 ? (
                  <p {...stylex.props(styles.barItemValue)}>
                    {item.values[0].value}
                    {unitText}
                  </p>
                ) : item.subtitle ? (
                  <p {...stylex.props(styles.barItemValue)}>{item.subtitle}</p>
                ) : null}
              </div>
              <div {...stylex.props(styles.barTrackGroup)}>
                {item.values.map((bar, barIdx) => {
                  const pct = Math.max(0, Math.min(100, (bar.value / scaleMax) * 100));
                  return (
                    <div key={barIdx} {...stylex.props(styles.barTrackRow)}>
                      <div {...stylex.props(styles.barTrack)}>
                        <div
                          {...stylex.props(styles.barFill, FILL_TONE[bar.tone])}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      {displayValues && item.values.length > 1 ? (
                        <span {...stylex.props(styles.barItemValue)}>
                          {bar.value}
                          {unitText}
                        </span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        {str(caption) ? <p {...stylex.props(styles.caption)}>{str(caption)}</p> : null}
      </div>
    </Card.Root>
  );
}

/* -------------------------------------------------------------------------- */
/* Timeline / Gantt                                                           */
/* -------------------------------------------------------------------------- */

function resolveAxisIndex(raw: unknown, columns: string[]): number {
  const maxIndex = Math.max(0, columns.length - 1);
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.min(maxIndex, raw));
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const exact = columns.indexOf(trimmed);
    if (exact !== -1) return exact;
    const lower = trimmed.toLowerCase();
    const ci = columns.findIndex((c) => c.trim().toLowerCase() === lower);
    if (ci !== -1) return ci;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.min(maxIndex, parsed));
    }
  }
  return 0;
}

function tickPercent(index: number, count: number): number {
  if (count <= 1) return 50;
  return ((index + 0.5) / count) * 100;
}

interface NormalizedTimelineRow {
  label: string;
  subtitle?: string;
  start: number;
  end: number;
  tone: SeriesTone;
  badge?: string;
}

interface NormalizedMilestone {
  at: number;
  label?: string;
  tone: SeriesTone;
}

export function GenuiTimeline({ title, subtitle, caption, columns, rows, milestones }: GenuiProps) {
  const cols: string[] = Array.isArray(columns)
    ? columns.map((c) => String(c ?? '')).filter((c) => c.length > 0)
    : [];
  const colCount = Math.max(1, cols.length);

  const normalizedRows: NormalizedTimelineRow[] = Array.isArray(rows)
    ? rows
        .map((entry): NormalizedTimelineRow | undefined => {
          if (typeof entry !== 'object' || entry === null) return undefined;
          const obj = entry as Record<string, unknown>;
          const label = str(obj.label);
          if (!label) return undefined;
          const start = resolveAxisIndex(obj.start, cols);
          const end = resolveAxisIndex(obj.end, cols);
          return {
            label,
            subtitle: str(obj.subtitle) || undefined,
            start: Math.min(start, end),
            end: Math.max(start, end),
            tone: normalizeSeriesTone(obj.tone, 'slate'),
            badge: str(obj.badge) || undefined,
          };
        })
        .filter((r): r is NormalizedTimelineRow => Boolean(r))
    : [];

  const normalizedMilestones: NormalizedMilestone[] = Array.isArray(milestones)
    ? milestones
        .map((entry): NormalizedMilestone | undefined => {
          if (typeof entry !== 'object' || entry === null) return undefined;
          const obj = entry as Record<string, unknown>;
          return {
            at: resolveAxisIndex(obj.at, cols),
            label: str(obj.label) || undefined,
            tone: normalizeSeriesTone(obj.tone, 'teal'),
          };
        })
        .filter((m): m is NormalizedMilestone => Boolean(m))
    : [];

  const minBarWidthPct = Math.max(4, Math.min(18, 45 / colCount));

  return (
    <Card.Root>
      <div {...stylex.props(styles.timelineWrap)}>
        {str(title) || str(subtitle) ? (
          <div {...stylex.props(styles.headerBlock)}>
            {str(title) ? <h4 {...stylex.props(styles.title)}>{str(title)}</h4> : null}
            {str(subtitle) ? <p {...stylex.props(styles.subtitle)}>{str(subtitle)}</p> : null}
          </div>
        ) : null}

        {cols.length > 0 ? (
          <div {...stylex.props(styles.timelineGrid)}>
            <div />
            <div
              {...stylex.props(styles.timelineAxisRow)}
              style={{ gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` }}
            >
              {cols.map((col, idx) => (
                <span key={`${col}-${idx}`} {...stylex.props(styles.timelineTick)}>
                  {col}
                </span>
              ))}
            </div>
          </div>
        ) : null}

        <div {...stylex.props(styles.timelineChartStack)}>
          <div {...stylex.props(styles.timelineBody)}>
            {/* Full-height gridlines & milestone lines aligned to the track column */}
            <div {...stylex.props(styles.timelineGrid, styles.timelineGridOverlay)} aria-hidden>
              <div />
              <div style={{ position: 'relative', height: '100%' }}>
                {cols.map((_, idx) => (
                  <span
                    key={idx}
                    {...stylex.props(styles.timelineGridLine)}
                    style={{ left: `${tickPercent(idx, colCount)}%` }}
                  />
                ))}
                {normalizedMilestones.map((m, idx) => (
                  <span
                    key={`ms-${idx}`}
                    {...stylex.props(styles.timelineMilestoneLine, SERIES_INK_TONE[m.tone])}
                    style={{ left: `${tickPercent(m.at, colCount)}%` }}
                  />
                ))}
              </div>
            </div>

            {normalizedRows.map((row, idx) => {
              const left = tickPercent(row.start, colCount);
              const right = tickPercent(row.end, colCount);
              const width = Math.max(minBarWidthPct, right - left);
              const clampedWidth = Math.min(width, Math.max(0, 100 - left));
              return (
                <div key={`${row.label}-${idx}`} {...stylex.props(styles.timelineRow)}>
                  <div {...stylex.props(styles.timelineLabelCol)}>
                    <p {...stylex.props(styles.timelineRowLabel)}>{row.label}</p>
                    {row.subtitle ? (
                      <p {...stylex.props(styles.timelineRowSub)}>{row.subtitle}</p>
                    ) : null}
                  </div>
                  <div {...stylex.props(styles.timelineTrackCell)}>
                    <div
                      {...stylex.props(styles.timelineBar, FILL_TONE[row.tone])}
                      style={{ left: `${left}%`, width: `${clampedWidth}%` }}
                    >
                      {row.badge ? (
                        <span {...stylex.props(styles.timelineBarBadge)}>{row.badge}</span>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {normalizedMilestones.length > 0 ? (
            <div {...stylex.props(styles.timelineMilestoneFooter)}>
              <div />
              <div {...stylex.props(styles.timelineMilestoneTrack)}>
                {normalizedMilestones.map((m, idx) => (
                  <div
                    key={`ms-foot-${idx}`}
                    {...stylex.props(styles.timelineMilestoneMarker, SERIES_INK_TONE[m.tone])}
                    style={{ left: `${tickPercent(m.at, colCount)}%` }}
                  >
                    <span {...stylex.props(styles.timelineMilestoneStub)} aria-hidden />
                    <span {...stylex.props(styles.timelineDiamond)} aria-hidden />
                    {m.label ? (
                      <span {...stylex.props(styles.timelineMilestoneLabel)}>{m.label}</span>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        {str(caption) ? <p {...stylex.props(styles.caption)}>{str(caption)}</p> : null}
      </div>
    </Card.Root>
  );
}

/* -------------------------------------------------------------------------- */
/* Flow family (`Flow`, `Flow:Node`, `Flow:Arrow`, `Flow:Split`)              */
/* -------------------------------------------------------------------------- */

export function GenuiFlow({ title, subtitle, caption, gap, children }: GenuiProps) {
  return (
    <Card.Root>
      <div {...stylex.props(styles.flowRoot)}>
        {str(title) || str(subtitle) ? (
          <div {...stylex.props(styles.headerBlock)}>
            {str(title) ? <h4 {...stylex.props(styles.title)}>{str(title)}</h4> : null}
            {str(subtitle) ? <p {...stylex.props(styles.subtitle)}>{str(subtitle)}</p> : null}
          </div>
        ) : null}
        <div {...stylex.props(styles.flowBody)} style={{ gap: typeof gap === 'number' ? gap : 8 }}>
          {children}
        </div>
        {str(caption) ? <p {...stylex.props(styles.caption)}>{str(caption)}</p> : null}
      </div>
    </Card.Root>
  );
}

export function GenuiFlowNode({
  title,
  subtitle,
  note,
  items,
  variant,
  tone,
  align,
  width,
  children,
}: GenuiProps) {
  const itemList = Array.isArray(items)
    ? items.map((i) => String(i ?? '')).filter((i) => i.length > 0)
    : [];
  const resolvedVariant =
    variant === 'plain' || variant === 'subtle' || variant === 'outlined' || variant === 'tinted'
      ? variant
      : itemList.length > 0
        ? 'outlined'
        : 'subtle';
  const resolvedTone = normalizeVisualTone(tone, 'neutral');
  const resolvedAlign =
    align === 'start' || align === 'center' ? align : itemList.length > 0 ? 'start' : 'center';

  const variantStyle =
    resolvedVariant === 'plain'
      ? styles.flowNodePlain
      : resolvedVariant === 'subtle'
        ? styles.flowNodeSubtle
        : resolvedVariant === 'outlined'
          ? [styles.flowNodeOutlined, OUTLINED_TONE[resolvedTone]]
          : TINTED_TONE[resolvedTone];

  const titleToneStyle =
    resolvedTone !== 'neutral' && (resolvedVariant === 'outlined' || resolvedVariant === 'plain')
      ? INK_TONE[resolvedTone]
      : undefined;

  return (
    <div
      {...stylex.props(
        styles.flowNode,
        resolvedAlign === 'start' ? styles.flowNodeStart : styles.flowNodeCenter,
        width === 'auto' && styles.flowNodeAuto,
        variantStyle
      )}
    >
      {str(title) ? (
        <p {...stylex.props(styles.flowNodeTitle, titleToneStyle)}>{str(title)}</p>
      ) : null}
      {str(subtitle) ? <p {...stylex.props(styles.flowNodeSub)}>{str(subtitle)}</p> : null}
      {str(note) ? <p {...stylex.props(styles.flowNodeNote)}>{str(note)}</p> : null}
      {itemList.length > 0 ? (
        <div {...stylex.props(styles.flowNodeItems)}>
          {itemList.map((item, idx) => (
            <p key={idx} {...stylex.props(styles.flowNodeItem)}>
              {item}
            </p>
          ))}
        </div>
      ) : null}
      {children}
    </div>
  );
}

export function GenuiFlowArrow({ label, tone, variant }: GenuiProps) {
  const resolvedTone = normalizeVisualTone(tone, 'neutral');
  const arrowToneStyle = resolvedTone === 'neutral' ? undefined : INK_TONE[resolvedTone];
  const isLine = variant === 'line';
  return (
    <div
      {...stylex.props(styles.flowArrow, arrowToneStyle)}
      style={isLine ? { paddingBlock: 0 } : undefined}
    >
      {isLine ? (
        <span {...stylex.props(styles.flowLineStem)} aria-hidden />
      ) : (
        <svg
          width="14"
          height="16"
          viewBox="0 0 14 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <line x1="7" y1="2" x2="7" y2="13" />
          <polyline points="3.5,9.5 7,13 10.5,9.5" />
        </svg>
      )}
      {str(label) ? <p {...stylex.props(styles.flowArrowLabel)}>{str(label)}</p> : null}
    </div>
  );
}

export function GenuiFlowSplit({ cols, labels, connector, from, gap, children }: GenuiProps) {
  const branches = flattenChildren(children);
  const branchCount = Math.max(
    1,
    Math.min(4, typeof cols === 'number' && cols >= 1 ? Math.round(cols) : branches.length || 2)
  );
  const labelList = Array.isArray(labels) ? labels.map((l) => str(l)) : [];
  const sourceIndex =
    typeof from === 'number' && Number.isFinite(from)
      ? Math.max(0, Math.min(branchCount - 1, Math.round(from)))
      : from === 'start' || from === 'left'
        ? 0
        : from === 'end' || from === 'right'
          ? branchCount - 1
          : undefined;
  const showConnector =
    (bool(connector) || sourceIndex !== undefined || labelList.some((l) => l.length > 0)) &&
    branchCount >= 2;
  const gridGap = typeof gap === 'number' ? gap : 12;

  return (
    <div {...stylex.props(styles.flowSplitWrap)}>
      {showConnector ? (
        <>
          {sourceIndex !== undefined ? (
            <div
              {...stylex.props(styles.flowSplitStemRow)}
              style={{
                gridTemplateColumns: `repeat(${branchCount}, minmax(0, 1fr))`,
                columnGap: gridGap,
              }}
              aria-hidden
            >
              {Array.from({ length: branchCount }).map((_, idx) => (
                <div key={idx} {...stylex.props(styles.flowSplitStemCell)}>
                  {idx === sourceIndex ? <span {...stylex.props(styles.flowSplitStem)} /> : null}
                </div>
              ))}
            </div>
          ) : (
            <div {...stylex.props(styles.flowSplitStem)} aria-hidden />
          )}
          <div
            {...stylex.props(styles.flowSplitConnectorRow)}
            style={{
              gridTemplateColumns: `repeat(${branchCount}, minmax(0, 1fr))`,
              columnGap: gridGap,
            }}
          >
            {Array.from({ length: branchCount }).map((_, idx) => (
              <div key={idx} {...stylex.props(styles.flowSplitBranchCell)}>
                {idx > 0 ? (
                  <span
                    {...stylex.props(styles.flowSplitArmLeft)}
                    style={{ left: -gridGap / 2, width: `calc(50% + ${gridGap / 2}px)` }}
                    aria-hidden
                  />
                ) : null}
                {idx < branchCount - 1 ? (
                  <span
                    {...stylex.props(styles.flowSplitArmRight)}
                    style={{ width: `calc(50% + ${gridGap / 2}px)` }}
                    aria-hidden
                  />
                ) : null}
                <span {...stylex.props(styles.flowSplitDrop)} aria-hidden />
                {labelList[idx] ? (
                  <span {...stylex.props(styles.flowSplitBranchLabel)}>{labelList[idx]}</span>
                ) : null}
              </div>
            ))}
          </div>
        </>
      ) : null}
      <div
        {...stylex.props(styles.flowSplitGrid)}
        style={{
          gridTemplateColumns: `repeat(${branchCount}, minmax(0, 1fr))`,
          gap: gridGap,
        }}
      >
        {children}
      </div>
    </div>
  );
}
