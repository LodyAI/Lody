/**
 * The GenUI component catalog: every tag an agent may emit maps to a host
 * renderer built from @lody/ui primitives and design tokens. Anything not
 * registered here does not exist for the model — the catalog is the contract.
 */
import * as stylex from '@stylexjs/stylex';
import {
  Accordion,
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Input,
  NumberField,
  Progress,
  Radio,
  RadioGroup,
  Select,
  Separator,
  Slider,
  Switch,
  Tabs,
  Textarea,
  Toggle,
  ToggleGroup,
} from '@lody/ui';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { icons } from 'lucide-react';
import {
  createElement,
  Fragment,
  isValidElement,
  useId,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SVGProps,
} from 'react';
import { GenuiChart } from './genui-chart';
import {
  GenuiCarousel,
  GenuiCodeBlock,
  GenuiDiff,
  GenuiFileRef,
  GenuiImage,
  GenuiLink,
  GenuiSessionRef,
  GenuiTodayRef,
} from './genui-content';
import {
  GenuiAvatar,
  GenuiAvatarGroup,
  GenuiCitation,
  GenuiKbd,
  GenuiPopover,
  GenuiSourceCard,
  GenuiTooltip,
} from './genui-entities';
import { GenuiDateRangePicker, GenuiScheduleGrid } from './genui-schedule';
import {
  GenuiBarChart,
  GenuiFlow,
  GenuiFlowArrow,
  GenuiFlowNode,
  GenuiFlowSplit,
  GenuiStat,
  GenuiTimeline,
} from './genui-visuals';

export type GenuiProps = Record<string, unknown> & { children?: ReactNode };
export type GenuiRenderer = (props: GenuiProps) => ReactNode;

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const HEADING_TAGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const;
const num = (v: unknown, fallback = 0): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;
const bool = (v: unknown, fallback = false): boolean => (typeof v === 'boolean' ? v : fallback);
const fn =
  (v: unknown) =>
  (...args: unknown[]) =>
    typeof v === 'function' ? (v as (...a: unknown[]) => unknown)(...args) : undefined;
const changeHandler = (primary: unknown, legacy?: unknown) =>
  fn(typeof primary === 'function' ? primary : legacy);

interface NormalizedOption {
  readonly value: string;
  readonly rawValue: string | number;
  readonly label: string;
  readonly disabled: boolean;
}

function normalizeOptions(raw: unknown): NormalizedOption[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedOption[] = [];
  for (const item of raw) {
    if (typeof item === 'string' || typeof item === 'number') {
      const s = String(item);
      out.push({ value: s, rawValue: item, label: s, disabled: false });
      continue;
    }
    if (typeof item === 'object' && item !== null) {
      const obj = item as { value?: unknown; label?: unknown; disabled?: unknown };
      const rawVal =
        typeof obj.value === 'number' || typeof obj.value === 'string'
          ? obj.value
          : typeof obj.label === 'string' || typeof obj.label === 'number'
            ? obj.label
            : '';
      const s = String(rawVal);
      const label =
        typeof obj.label === 'string' || typeof obj.label === 'number' ? String(obj.label) : s;
      out.push({ value: s, rawValue: rawVal, label, disabled: Boolean(obj.disabled) });
    }
  }
  return out;
}

const styles = stylex.create({
  column: { display: 'flex', flexDirection: 'column', gap: space[2], minWidth: 0 },
  row: {
    display: 'flex',
    flexDirection: 'row',
    gap: space[2],
    alignItems: 'center',
    flexWrap: 'wrap',
    minWidth: 0,
  },
  gridHost: {
    containerType: 'inline-size',
    containerName: 'genui-grid',
    width: '100%',
    minWidth: 0,
  },
  grid: {
    display: 'grid',
    gap: space[3],
    alignItems: 'stretch',
    width: '100%',
    gridTemplateColumns: {
      default: 'repeat(var(--genui-grid-cols, 2), minmax(0, 1fr))',
      '@container genui-grid (max-width: 420px)': 'minmax(0, 1fr)',
    },
  },
  gridSpan: {
    gridColumn: {
      default: 'span var(--genui-span, 1)',
      '@container genui-grid (max-width: 420px)': 'span 1',
    },
  },
  box: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    minWidth: 0,
  },
  interactiveSurface: {
    cursor: 'pointer',
    transitionProperty: 'background-color, border-color, box-shadow, opacity',
    transitionDuration: '120ms',
  },
  badgeButton: {
    display: 'inline-flex',
    padding: 0,
    margin: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    cursor: 'pointer',
  },
  boxSubtle: {
    backgroundColor: `color-mix(in oklab, ${colors.label} 4%, transparent)`,
  },
  boxOutlined: {
    backgroundColor: colors.elevatedBackground,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
  },
  boxOutlinedSuccess: {
    borderColor: `color-mix(in oklab, ${colors.success} 55%, transparent)`,
  },
  boxOutlinedWarning: {
    borderColor: `color-mix(in oklab, ${colors.warning} 55%, transparent)`,
  },
  boxOutlinedDanger: {
    borderColor: `color-mix(in oklab, ${colors.destructive} 60%, transparent)`,
  },
  boxOutlinedAccent: {
    borderColor: `color-mix(in oklab, ${colors.accent} 55%, transparent)`,
  },
  boxTintedNeutral: {
    backgroundColor: `color-mix(in oklab, ${colors.label} 5%, transparent)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
  },
  boxTintedSuccess: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.success} 9%)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.success} 45%, transparent)`,
  },
  boxTintedWarning: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.warning} 10%)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.warning} 48%, transparent)`,
  },
  boxTintedDanger: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.destructive} 8%)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.destructive} 48%, transparent)`,
  },
  boxTintedAccent: {
    backgroundColor: `color-mix(in oklab, ${colors.elevatedBackground}, ${colors.accent} 9%)`,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, ${colors.accent} 45%, transparent)`,
  },
  cardCaption: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  text: {
    color: colors.label,
    margin: 0,
    whiteSpace: 'pre-wrap',
    lineHeight: text.bodyLeading,
    textWrap: 'pretty',
  },
  span: { whiteSpace: 'pre-wrap' },
  textMuted: { color: colors.secondaryLabel },
  textSuccess: { color: colors.success },
  textWarning: { color: colors.warning },
  textDanger: { color: colors.destructive },
  textAccent: { color: colors.accent },
  textTabular: { fontVariantNumeric: 'tabular-nums' },
  textItalic: { fontStyle: 'italic' },
  textUnderline: { textDecorationLine: 'underline' },
  textStrike: { textDecorationLine: 'line-through' },
  list: {
    margin: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    color: colors.label,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
  },
  listBullet: { listStyleType: 'disc', paddingInlineStart: '20px' },
  listNumber: { listStyleType: 'decimal', paddingInlineStart: '20px' },
  listNone: { listStyleType: 'none', paddingInlineStart: 0 },
  listItem: { minWidth: 0 },
  code: {
    borderRadius: radius.mini,
    backgroundColor: `color-mix(in oklab, ${colors.label} 6%, transparent)`,
    paddingInline: '5px',
    paddingBlock: '1px',
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: '0.86em',
    lineHeight: text.subheadlineLeading,
    color: colors.label,
  },
  iconDanger: { color: colors.destructive },
  iconSuccess: { color: colors.success },
  iconWarning: { color: colors.warning },
  iconAccent: { color: colors.accent },
  heading: {
    color: colors.label,
    margin: 0,
    fontWeight: 600,
    textWrap: 'balance',
  },
  headingH1: {
    fontSize: text.titleSize,
    lineHeight: text.titleLeading,
    letterSpacing: '-0.025em',
  },
  headingH2: {
    fontSize: text.headlineSize,
    lineHeight: text.headlineLeading,
    letterSpacing: '-0.02em',
  },
  headingH3: {
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    letterSpacing: '-0.01em',
  },
  headingH4: {
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
  },
  badgeRow: { display: 'inline-flex', alignItems: 'center' },
  field: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    minWidth: 0,
    width: '100%',
  },
  fieldLabel: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.secondaryLabel,
  },
  checkLabel: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    cursor: 'pointer',
    userSelect: 'none',
    color: colors.label,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
  },
  checkLabelDisabled: {
    cursor: 'default',
    opacity: 0.6,
  },
  sliderStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    width: '100%',
    minWidth: 0,
  },
  sliderHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  sliderRow: { display: 'flex', alignItems: 'center', gap: space[3], flex: 1, minWidth: 0 },
  sliderControl: { flex: 1, minWidth: '80px' },
  rangeValue: {
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    flexShrink: 0,
  },
  segmentedBlock: {
    width: '100%',
  },
  segmentedItemBlock: {
    flex: 1,
    justifyContent: 'center',
  },
  radioRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: space[3],
  },
  radioOption: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    cursor: 'pointer',
    color: colors.label,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    minWidth: 0,
  },
  radioBody: {
    flex: 1,
    minWidth: 0,
  },
  tableWrap: {
    width: '100%',
    overflowX: 'auto',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
  },
  table: {
    width: '100%',
    borderCollapse: 'collapse',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.label,
  },
  tableHeadCell: {
    textAlign: 'start',
    fontSize: text.footnoteSize,
    fontWeight: 600,
    color: colors.secondaryLabel,
    paddingBlock: space[2],
    paddingInline: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    backgroundColor: `color-mix(in oklab, ${colors.label} 3%, transparent)`,
    whiteSpace: 'nowrap',
  },
  tableCell: {
    paddingBlock: space[2],
    paddingInline: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
    verticalAlign: 'middle',
  },
  tableCellCompact: {
    paddingBlock: space[1.5],
    paddingInline: space[2],
  },
  tableRowClickable: {
    cursor: 'pointer',
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, ${colors.label} 4%, transparent)`,
    },
  },
  tableRowSelected: {
    backgroundColor: `color-mix(in oklab, ${colors.accent} 10%, transparent)`,
  },
  tableCaption: {
    margin: 0,
    paddingBlock: space[1.5],
    paddingInline: space[3],
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  icon: {
    display: 'inline-flex',
    color: colors.secondaryLabel,
    flexShrink: 0,
    verticalAlign: '-0.125em',
  },
  svg: { display: 'block', maxWidth: '100%', height: 'auto' },
  svgFixed: { flexShrink: 0 },
  svgInteractive: { touchAction: 'none', userSelect: 'none' },
  progress: { minWidth: '80px', width: '100%' },
});

type IconName = keyof typeof icons;
const pascal = (name: string) =>
  name
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

// lucide-react 1.x dropped deprecated aliases like `x-circle` (now `circle-x`);
// models still write the old kebab names, so retry with rotated segments.
export function resolveIcon(name: string) {
  const direct = icons[pascal(name) as IconName];
  if (direct) return direct;
  const parts = name.split('-');
  if (parts.length < 2) return undefined;
  const candidates = [
    [...parts.slice(1), parts[0]],
    [parts[parts.length - 1], ...parts.slice(0, -1)],
  ];
  for (const candidate of candidates) {
    const icon = icons[pascal(candidate.join('-')) as IconName];
    if (icon) return icon;
  }
  return undefined;
}

/* `Mock`: nested JSX layout → this flex pass computes coordinates → greyscale svg. */
const G = '#64748b';
const FILL: Record<string, { fill: string; op: number; dash?: boolean; stroke?: string }> = {
  deep: { fill: G, op: 0.5 },
  mid: { fill: G, op: 0.3 },
  band: { fill: G, op: 0.16 },
  soft: { fill: G, op: 0.09 },
  faint: { fill: G, op: 0.05, dash: true, stroke: G },
};

type MockDir = 'col' | 'row' | 'cell' | 'box' | 'lines';
const mockTag = (dir: MockDir) => {
  const c = (props: GenuiProps) => createElement(`m:${dir}` as 'div', props);
  (c as { genuiMock?: MockDir }).genuiMock = dir;
  return c;
};

function GenuiMock({ children, w, h, pad, gap, 'aria-label': ariaLabel }: GenuiProps) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const P = num(pad, 4);
  const autoH = typeof h !== 'number';
  type Node = { dir: MockDir; props: Record<string, unknown>; kids: Node[] };
  const collect = (input: unknown): Node[] => {
    if (!input || typeof input !== 'object') return [];
    if (Array.isArray(input)) return input.flatMap(collect);
    const e = input as { type?: unknown; props?: Record<string, unknown> };
    if (e.type === Fragment) return collect(e.props?.children);
    const t = e.type;
    const dir =
      typeof t === 'function'
        ? (t as { genuiMock?: MockDir }).genuiMock
        : t === 'm:col'
          ? 'col'
          : t === 'm:row'
            ? 'row'
            : t === 'm:cell'
              ? 'cell'
              : t === 'm:box'
                ? 'box'
                : t === 'm:lines'
                  ? 'lines'
                  : undefined;
    if (!dir) return [];
    return [{ dir, props: e.props ?? {}, kids: collect(e.props?.children) }];
  };
  const rawRoots = collect(children);
  const roots: Node[] =
    rawRoots.length > 1
      ? [{ dir: 'col', props: { pad: 0, gap: num(gap, 2) }, kids: rawRoots }]
      : rawRoots;

  const measureHeight = (node: Node): number => {
    const p = node.props;
    const explicit = num(p.h, 0);
    if (explicit > 0) return explicit;
    if (node.dir === 'box') return str(p.hint) ? 62 : str(p.sub) ? 46 : 30;
    if (node.dir === 'cell') return 28;
    if (node.dir === 'lines') {
      const lp = num(p.pad, 6);
      const bar = num(p.size, 7);
      const count = Math.max(1, num(p.count, 3));
      return lp * 2 + count * bar + Math.max(0, count - 1) * 6;
    }
    const inset = num(p.pad, 1);
    if (node.dir === 'row') {
      return inset * 2 + Math.max(28, ...node.kids.map(measureHeight));
    }
    if (node.kids.length === 0) return 28;
    const cg = num(p.gap, 1);
    const hasExplicitFlex = node.kids.some(
      (k) => num(k.props.h, 0) <= 0 && typeof k.props.flex === 'number'
    );
    let content = 0;
    if (hasExplicitFlex) {
      let fixedSum = 0;
      let flexTotal = 0;
      let unit = 0;
      for (const k of node.kids) {
        const fh = num(k.props.h, 0);
        if (fh > 0) {
          fixedSum += fh;
        } else {
          const f = Math.max(0, num(k.props.flex, 1));
          flexTotal += f;
          if (f > 0) unit = Math.max(unit, measureHeight(k) / f);
        }
      }
      content = fixedSum + unit * flexTotal;
    } else {
      content = node.kids.reduce((s, k) => s + measureHeight(k), 0);
    }
    return inset * 2 + content + cg * (node.kids.length - 1);
  };

  const W = typeof w === 'number' ? w : 480;
  const H = !autoH ? h : roots.length > 0 ? Math.ceil(P * 2 + measureHeight(roots[0])) : 132;

  const q = (n: number) => Math.round(n * 2) / 2;
  const rects: { x: number; y: number; w: number; h: number; tone: string; rx: number }[] = [];
  const texts: { x: number; y: number; s: number; w: number; t: string; clip: number }[] = [];

  const layout = (node: Node, x: number, y: number, w: number, h: number): void => {
    const p = node.props;
    const gap = num(p.gap, 1);
    const inset = num(p.pad, 1);
    const kids = node.kids;
    if (node.dir === 'col' || node.dir === 'row') {
      if (kids.length === 0) return;
      const main = node.dir === 'col' ? 'h' : 'w';
      const ix = x + inset,
        iy = y + inset,
        iw = Math.max(0, w - inset * 2),
        ih = Math.max(0, h - inset * 2);
      const inner = node.dir === 'col' ? ih : iw;
      const avail = Math.max(0, inner - gap * Math.max(0, kids.length - 1));
      const total = kids.reduce((s, k) => s + Math.max(0, num(k.props[main], 0)), 0);
      const useIntrinsicWeights =
        autoH &&
        node.dir === 'col' &&
        !kids.some((k) => num(k.props.h, 0) <= 0 && typeof k.props.flex === 'number');
      const weightOf = (k: Node) =>
        num(k.props[main], 0) > 0
          ? 0
          : useIntrinsicWeights
            ? measureHeight(k)
            : Math.max(0, num(k.props.flex, 1));
      const flexSum = kids.reduce((s, k) => s + weightOf(k), 0);
      const normalizeFixed = (kids.length > 1 && flexSum === 0 && total > 0) || total > avail;
      const free = Math.max(0, avail - total);
      let cur = node.dir === 'col' ? iy : ix;
      for (const k of kids) {
        const fixed = Math.max(0, num(k.props[main], 0));
        const share = normalizeFixed
          ? total > 0
            ? avail * (fixed / total)
            : 0
          : fixed > 0
            ? fixed
            : free * (weightOf(k) / Math.max(1, flexSum));
        if (node.dir === 'col') {
          layout(k, ix, cur, iw, share);
          cur += share + gap;
        } else {
          layout(k, cur, iy, share, ih);
          cur += share + gap;
        }
      }
      return;
    }
    if (node.dir === 'lines') {
      const count = Math.max(1, num(p.count, Math.floor((h + 6) / 16)));
      const lp = num(p.pad, 6);
      const bar = num(p.size, 7);
      const gap = count > 1 ? Math.min(10, (h - lp * 2 - bar) / (count - 1) - bar) : 0;
      let ly = y + lp;
      for (let i = 0; i < count; i++) {
        const bw = i === count - 1 && p.lastShort !== false ? w * 0.62 : w;
        rects.push({
          x: q(x + lp),
          y: q(ly),
          w: q(Math.max(8, w - lp * 2) * (bw === w ? 1 : 0.62)),
          h: bar,
          tone: 'soft',
          rx: Math.min(3, bar / 2),
        });
        ly += bar + gap;
      }
      return;
    }
    rects.push({
      x: q(x),
      y: q(y),
      w: q(w),
      h: q(h),
      tone: str(p.tone, 'mid'),
      rx: Math.min(4, w / 2, h / 2),
    });
    const cellLabel = node.dir === 'cell' ? str(p.label) : '';
    if (node.dir === 'cell' && cellLabel) {
      const fs = h >= 26 ? 10 : 8;
      texts.push({
        x: x + w / 2,
        y: y + h / 2 + fs * 0.35,
        s: fs,
        w: 500,
        t: cellLabel,
        clip: rects.length - 1,
      });
    }
    if (node.dir === 'box') {
      const clip = rects.length - 1;
      const cx = x + w / 2;
      const cy = y + h / 2;
      const label = str(p.label),
        sub = str(p.sub),
        hint = str(p.hint);
      // Keep a line only when it still fits: a 12/9/8px slot needs ~1.7·s of box.
      const room = Math.max(0, h - 6);
      const fs = room >= 30 ? 12 : room >= 18 ? 10 : 8;
      const want = [
        label && { t: label, s: fs, b: 600, need: fs * 1.7 },
        sub && { t: sub, s: 9, need: 15 },
        hint && { t: hint, s: 8, need: 13 },
      ].filter(Boolean) as { t: string; s: number; b?: number; need: number }[];
      let used = 0;
      const lines = want.filter((l) => {
        used += l.need;
        return used <= room;
      });
      const slots = lines.map((l) => l.s * 1.4);
      const blockH = slots.reduce((a, b) => a + b, 0);
      let ty = cy - blockH / 2;
      lines.forEach((l, i) => {
        texts.push({
          x: cx,
          y: Math.round((ty + slots[i] / 2 + l.s * 0.35) * 10) / 10,
          s: l.s,
          w: l.b ?? 400,
          t: l.t,
          clip,
        });
        ty += slots[i];
      });
    }
  };
  for (const r of roots) layout(r, P, P, W - P * 2, H - P * 2);

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      width={typeof w === 'number' ? W : '100%'}
      fill="currentColor"
      fontFamily="-apple-system, system-ui, sans-serif"
      {...stylex.props(styles.svg, typeof w === 'number' && styles.svgFixed)}
      role="img"
      aria-label={str(ariaLabel, 'wireframe')}
    >
      <rect
        x={P}
        y={P}
        width={W - P * 2}
        height={H - P * 2}
        rx={5}
        stroke={G}
        strokeOpacity={0.5}
        fill="none"
      />
      <defs>
        {rects.map((r, i) => (
          <clipPath key={i} id={`${uid}c${i}`}>
            <rect x={r.x} y={r.y} width={Math.max(0, r.w)} height={Math.max(0, r.h)} rx={r.rx} />
          </clipPath>
        ))}
      </defs>
      {rects.map((r, i) => {
        const t = FILL[r.tone] ?? FILL.mid;
        return (
          <rect
            key={i}
            x={r.x}
            y={r.y}
            width={Math.max(0, r.w)}
            height={Math.max(0, r.h)}
            rx={r.rx}
            fill={t.fill}
            fillOpacity={t.op}
            stroke={t.stroke}
            strokeDasharray={t.dash ? '4 3' : undefined}
          />
        );
      })}
      {texts.map((t, i) => (
        <text
          key={i}
          x={t.x}
          y={t.y}
          textAnchor="middle"
          fontSize={t.s}
          fontWeight={t.w}
          fill="currentColor"
          clipPath={`url(#${uid}c${t.clip})`}
        >
          {t.t}
        </text>
      ))}
    </svg>
  );
}

function FieldWrap({ label, children }: { label: string; children: ReactNode }) {
  if (!label) return <>{children}</>;
  return (
    <div {...stylex.props(styles.field)}>
      <span {...stylex.props(styles.fieldLabel)}>{label}</span>
      {children}
    </div>
  );
}

function GenuiNumberField({
  value,
  onChange,
  onValueChange,
  min,
  max,
  step,
  label,
  size,
  disabled,
}: GenuiProps) {
  const labelText = str(label);
  const handler = changeHandler(onChange, onValueChange);
  const currentValue =
    typeof value === 'number' && Number.isFinite(value) ? value : value === null ? null : undefined;
  const minVal = typeof min === 'number' && Number.isFinite(min) ? min : undefined;
  const maxVal = typeof max === 'number' && Number.isFinite(max) ? max : undefined;
  const stepVal = typeof step === 'number' && Number.isFinite(step) && step > 0 ? step : 1;
  const resolvedSize =
    size === 'small' || size === 'medium' || size === 'large' ? size : ('small' as const);

  return (
    <FieldWrap label={labelText}>
      <NumberField.Root
        value={currentValue}
        min={minVal}
        max={maxVal}
        step={stepVal}
        disabled={bool(disabled)}
        onValueChange={(next: number | null) => {
          if (next !== null) handler(next);
        }}
      >
        <NumberField.Group size={resolvedSize}>
          <NumberField.Input aria-label={labelText || 'Number'} />
          <NumberField.Decrement aria-label={labelText ? `Decrease ${labelText}` : 'Decrease'} />
          <NumberField.Increment aria-label={labelText ? `Increase ${labelText}` : 'Increase'} />
        </NumberField.Group>
      </NumberField.Root>
    </FieldWrap>
  );
}

function GenuiSlider({
  value,
  onChange,
  onValueChange,
  min,
  max,
  step,
  label,
  unit,
  valuePrefix,
  valueSuffix,
  showValue,
  disabled,
}: GenuiProps) {
  const minVal = num(min, 0);
  const maxVal = num(max, 100);
  const stepVal = num(step, 1);
  const current = num(value, minVal);
  const labelText = str(label);
  const prefix = str(valuePrefix);
  const suffix = str(valueSuffix ?? unit);
  const displayValue = showValue !== false;
  const formatted = `${prefix}${current}${suffix}`;
  const handler = changeHandler(onChange, onValueChange);

  const sliderEl = (
    <div {...stylex.props(styles.sliderControl)}>
      <Slider
        value={current}
        min={minVal}
        max={maxVal}
        step={stepVal}
        disabled={bool(disabled)}
        aria-label={labelText || 'Slider'}
        getValueText={(v) => `${prefix}${v}${suffix}`}
        onValueChange={(next: number) => handler(next)}
      />
    </div>
  );

  if (labelText) {
    return (
      <div {...stylex.props(styles.sliderStack)}>
        <div {...stylex.props(styles.sliderHead)}>
          <span {...stylex.props(styles.fieldLabel)}>{labelText}</span>
          {displayValue ? <span {...stylex.props(styles.rangeValue)}>{formatted}</span> : null}
        </div>
        {sliderEl}
      </div>
    );
  }

  return (
    <span {...stylex.props(styles.sliderRow)}>
      {sliderEl}
      {displayValue ? <span {...stylex.props(styles.rangeValue)}>{formatted}</span> : null}
    </span>
  );
}

function GenuiSelect({
  options: rawOptions,
  items,
  value,
  onChange,
  onValueChange,
  label,
  placeholder,
  disabled,
}: GenuiProps) {
  const options = normalizeOptions(rawOptions ?? items);
  const handler = changeHandler(onChange, onValueChange);
  const selectedStr = value === undefined || value === null ? '' : String(value);
  const labelText = str(label);
  return (
    <FieldWrap label={labelText}>
      <Select.Root
        items={options.map((o) => ({ value: o.value, label: o.label }))}
        value={selectedStr}
        onValueChange={(v: string | null) => {
          if (v === null) {
            handler(null);
            return;
          }
          const found = options.find((o) => o.value === v);
          handler(found ? found.rawValue : v);
        }}
        disabled={bool(disabled)}
      >
        <Select.Trigger size="small" aria-label={str(placeholder, labelText || 'select')}>
          <Select.Value placeholder={str(placeholder)} />
        </Select.Trigger>
        <Select.Content>
          {options.map((option) => (
            <Select.Item key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </Select.Item>
          ))}
        </Select.Content>
      </Select.Root>
    </FieldWrap>
  );
}

function GenuiSegmentedControl({
  options: rawOptions,
  items,
  value,
  onChange,
  onValueChange,
  size,
  block,
  disabled,
}: GenuiProps) {
  const options = normalizeOptions(rawOptions ?? items);
  if (options.length === 0) return null;
  const handler = changeHandler(onChange, onValueChange);
  const selectedStr = value === undefined || value === null ? '' : String(value);
  const resolvedSize =
    size === 'mini' || size === 'small' || size === 'medium' || size === 'large'
      ? size
      : ('small' as const);
  const isBlock = bool(block);
  const groupSx = stylex.props(isBlock && styles.segmentedBlock);
  const itemSx = stylex.props(isBlock && styles.segmentedItemBlock);
  return (
    <ToggleGroup
      multiple={false}
      size={resolvedSize}
      disabled={bool(disabled)}
      value={selectedStr ? [selectedStr] : []}
      className={groupSx.className}
      onValueChange={(next: string[]) => {
        const picked = next[0];
        if (picked === undefined) return;
        const found = options.find((o) => o.value === picked);
        handler(found ? found.rawValue : picked);
      }}
    >
      {options.map((option) => (
        <Toggle
          key={option.value}
          value={option.value}
          disabled={option.disabled}
          className={itemSx.className}
        >
          {option.label}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

function GenuiRadioGroup({
  options: rawOptions,
  items,
  value,
  onChange,
  onValueChange,
  direction,
  label,
  disabled,
  children,
}: GenuiProps) {
  const options = normalizeOptions(rawOptions ?? items);
  const handler = changeHandler(onChange, onValueChange);
  const isRow = direction === 'row';
  const rowSx = stylex.props(isRow && styles.radioRow);
  const currentStr = value === undefined || value === null ? undefined : String(value);
  return (
    <FieldWrap label={str(label)}>
      <RadioGroup
        value={currentStr}
        disabled={bool(disabled)}
        className={rowSx.className}
        onValueChange={(next: unknown) => {
          const nextStr = String(next ?? '');
          const found = options.find((o) => o.value === nextStr);
          handler(found ? found.rawValue : next);
        }}
      >
        {options.map((option) => (
          <label
            key={option.value}
            {...stylex.props(
              styles.radioOption,
              (bool(disabled) || option.disabled) && styles.checkLabelDisabled
            )}
          >
            <Radio value={option.value} disabled={option.disabled} />
            <span {...stylex.props(styles.radioBody)}>{option.label}</span>
          </label>
        ))}
        {children}
      </RadioGroup>
    </FieldWrap>
  );
}

function GenuiRadio({ value, label, disabled, children }: GenuiProps) {
  const valStr = value === undefined || value === null ? '' : String(value);
  const isDisabled = bool(disabled);
  return (
    <label {...stylex.props(styles.radioOption, isDisabled && styles.checkLabelDisabled)}>
      <Radio value={valStr} disabled={isDisabled} />
      <span {...stylex.props(styles.radioBody)}>{children ?? str(label, valStr)}</span>
    </label>
  );
}

const tableRowTag = (props: GenuiProps) => createElement('genui:tr' as 'div', props);
(tableRowTag as { genuiTableRow?: boolean }).genuiTableRow = true;

const tableCellTag = (props: GenuiProps) => createElement('genui:td' as 'div', props);
(tableCellTag as { genuiTableCell?: boolean }).genuiTableCell = true;

interface TableCellDef {
  align?: CSSProperties['textAlign'];
  width?: string | number;
  header: boolean;
  children?: ReactNode;
}

interface TableRowDef {
  header: boolean;
  selected: boolean;
  onClick?: () => void;
  cells: TableCellDef[];
}

function collectTableCells(input: unknown): TableCellDef[] {
  if (!input || typeof input !== 'object') return [];
  if (Array.isArray(input)) return input.flatMap(collectTableCells);
  if (!isValidElement<Record<string, unknown>>(input)) return [];
  if (input.type === Fragment) return collectTableCells(input.props?.children);
  const isCell =
    (typeof input.type === 'function' &&
      Boolean((input.type as { genuiTableCell?: boolean }).genuiTableCell)) ||
    input.type === 'genui:td';
  if (!isCell) return [];
  const rawAlign = input.props.align;
  const align: CSSProperties['textAlign'] =
    rawAlign === 'end' || rawAlign === 'right'
      ? 'end'
      : rawAlign === 'center'
        ? 'center'
        : rawAlign === 'start' || rawAlign === 'left'
          ? 'start'
          : undefined;
  const rawWidth = input.props.width;
  const width = typeof rawWidth === 'number' || typeof rawWidth === 'string' ? rawWidth : undefined;
  return [
    {
      align,
      width,
      header: bool(input.props.header),
      children: input.props.children as ReactNode,
    },
  ];
}

function collectTableRows(input: unknown): TableRowDef[] {
  if (!input || typeof input !== 'object') return [];
  if (Array.isArray(input)) return input.flatMap(collectTableRows);
  if (!isValidElement<Record<string, unknown>>(input)) return [];
  if (input.type === Fragment) return collectTableRows(input.props?.children);
  const isRow =
    (typeof input.type === 'function' &&
      Boolean((input.type as { genuiTableRow?: boolean }).genuiTableRow)) ||
    input.type === 'genui:tr';
  if (!isRow) return [];
  const onClick =
    typeof input.props.onClick === 'function' ? (input.props.onClick as () => void) : undefined;
  return [
    {
      header: bool(input.props.header),
      selected: bool(input.props.selected),
      onClick,
      cells: collectTableCells(input.props.children),
    },
  ];
}

function GenuiTable({ caption, compact, span, children }: GenuiProps) {
  const rows = collectTableRows(children);
  const headerRows = rows.filter((r) => r.header);
  const bodyRows = rows.filter((r) => !r.header);
  const isCompact = bool(compact);
  const captionText = str(caption);
  const spanStyle = gridSpanInlineStyle(span);

  const renderRow = (row: TableRowDef, idx: number, inHead: boolean) => {
    const interactive = !inHead && Boolean(row.onClick);
    return (
      <tr
        key={idx}
        {...stylex.props(
          interactive && styles.tableRowClickable,
          row.selected && styles.tableRowSelected
        )}
        tabIndex={interactive ? 0 : undefined}
        onClick={interactive ? () => row.onClick?.() : undefined}
        onKeyDown={
          interactive
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  row.onClick?.();
                }
              }
            : undefined
        }
      >
        {row.cells.map((cell, ci) => {
          const Tag = inHead || cell.header ? 'th' : 'td';
          return (
            <Tag
              key={ci}
              {...stylex.props(
                inHead || cell.header ? styles.tableHeadCell : styles.tableCell,
                isCompact && styles.tableCellCompact
              )}
              style={{
                textAlign: cell.align,
                width: cell.width,
              }}
            >
              {cell.children}
            </Tag>
          );
        })}
      </tr>
    );
  };

  return (
    <div {...stylex.props(styles.tableWrap, spanStyle && styles.gridSpan)} style={spanStyle}>
      <table {...stylex.props(styles.table)}>
        {headerRows.length > 0 ? (
          <thead>{headerRows.map((r, i) => renderRow(r, i, true))}</thead>
        ) : null}
        <tbody>{bodyRows.map((r, i) => renderRow(r, i, false))}</tbody>
      </table>
      {captionText ? <p {...stylex.props(styles.tableCaption)}>{captionText}</p> : null}
    </div>
  );
}

const accordionItemTag = (props: GenuiProps) => createElement('genui:acc' as 'div', props);
(accordionItemTag as { genuiAccordionItem?: boolean }).genuiAccordionItem = true;

interface AccordionItemDef {
  value: string;
  title: string;
  disabled: boolean;
  children?: ReactNode;
}

function collectAccordionItems(input: unknown): AccordionItemDef[] {
  if (!input || typeof input !== 'object') return [];
  if (Array.isArray(input)) return input.flatMap(collectAccordionItems);
  if (!isValidElement<Record<string, unknown>>(input)) return [];
  if (input.type === Fragment) return collectAccordionItems(input.props?.children);
  const isItem =
    (typeof input.type === 'function' &&
      Boolean((input.type as { genuiAccordionItem?: boolean }).genuiAccordionItem)) ||
    input.type === 'genui:acc';
  if (!isItem) return [];
  const rawTitle = str(input.props.title ?? input.props.label);
  const rawValue = str(input.props.value, rawTitle);
  if (!rawValue && !rawTitle) return [];
  return [
    {
      value: rawValue || rawTitle,
      title: rawTitle || rawValue,
      disabled: bool(input.props.disabled),
      children: input.props.children as ReactNode,
    },
  ];
}

function toStringArray(v: unknown): string[] | undefined {
  if (Array.isArray(v)) return v.map((item) => String(item));
  if (typeof v === 'string' && v.length > 0) return [v];
  return undefined;
}

function GenuiAccordion({
  value,
  defaultValue,
  onChange,
  onValueChange,
  multiple,
  children,
}: GenuiProps) {
  const items = collectAccordionItems(children);
  if (items.length === 0) return null;
  const handler = changeHandler(onChange, onValueChange);
  const controlled = value !== undefined;
  const controlledVal = toStringArray(value);
  const defaultVal = toStringArray(defaultValue);
  const isMultiple = bool(multiple);
  return (
    <Accordion.Root
      multiple={isMultiple}
      value={controlled ? (controlledVal ?? []) : undefined}
      defaultValue={controlled ? undefined : defaultVal}
      onValueChange={(next: unknown[]) => {
        const list = next.map((x) => String(x));
        handler(isMultiple ? list : (list[0] ?? ''));
      }}
    >
      {items.map((item) => (
        <Accordion.Item key={item.value} value={item.value} disabled={item.disabled}>
          <Accordion.Trigger>{item.title}</Accordion.Trigger>
          <Accordion.Panel>{item.children}</Accordion.Panel>
        </Accordion.Item>
      ))}
    </Accordion.Root>
  );
}

/**
 * The SVG family: a fixed geometric/paint element set behind an attribute
 * whitelist. External URLs (`href`, `url(https:...)`), `style`, embedded HTML
 * (`foreignObject`), and scripts have no path to the DOM. Local `#id` fragment
 * references (`url(#grad1)`) are allowed for gradients, clipPaths, and markers,
 * and interactive shapes accept `onClick`/`onMouseEnter`/`onMouseLeave`.
 */
const SAFE_SVG_ID = /^[A-Za-z_][\w-]{0,63}$/;
const SAFE_SVG_URL_REF = /^url\(#[A-Za-z_][\w-]{0,63}\)$/;

const SVG_PAINT: ReadonlySet<string> = new Set([
  'color',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'opacity',
  'transform',
  'vector-effect',
  'clip-path',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
  'pointer-events',
]);
const SVG_ROOT: ReadonlySet<string> = new Set([
  ...SVG_PAINT,
  'viewBox',
  'view-box',
  'preserveAspectRatio',
  'preserve-aspect-ratio',
  'width',
  'height',
  'role',
  'aria-label',
  'aria-hidden',
]);
const SVG_TEXT: ReadonlySet<string> = new Set([
  ...SVG_PAINT,
  'x',
  'y',
  'dx',
  'dy',
  'rotate',
  'text-anchor',
  'dominant-baseline',
  'font-size',
  'font-weight',
  'font-style',
  'font-family',
  'letter-spacing',
]);

/** `aria-*` keeps kebab case; other attributes camelize for React. */
const camelAttr = (name: string) =>
  name.startsWith('aria-') ? name : name.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());

function isSafeSvgPaintValue(name: string, value: unknown): boolean {
  if (typeof value !== 'string') return true;
  if (name === 'id') return SAFE_SVG_ID.test(value);
  if (value.includes('url(') || value.includes('URL(')) {
    return SAFE_SVG_URL_REF.test(value.trim());
  }
  return true;
}

interface SvgPointerPoint {
  readonly x: number;
  readonly y: number;
  readonly pressed: boolean;
}

const roundCoord = (n: number): number => Math.round(n * 100) / 100;

function extractSvgPointerPoint(
  e: ReactPointerEvent<SVGElement>,
  pressed: boolean
): SvgPointerPoint | null {
  const el = e.currentTarget;
  const svg =
    el.tagName.toLowerCase() === 'svg'
      ? (el as SVGSVGElement)
      : (el.ownerSVGElement ?? (el.closest('svg') as SVGSVGElement | null));
  if (!svg) return null;

  if (typeof svg.createSVGPoint === 'function' && typeof svg.getScreenCTM === 'function') {
    const ctm = svg.getScreenCTM();
    if (ctm && typeof ctm.inverse === 'function') {
      try {
        const pt = svg.createSVGPoint();
        pt.x = e.clientX;
        pt.y = e.clientY;
        const mapped = pt.matrixTransform(ctm.inverse());
        if (Number.isFinite(mapped.x) && Number.isFinite(mapped.y)) {
          return { x: roundCoord(mapped.x), y: roundCoord(mapped.y), pressed };
        }
      } catch {
        // Fall through to bounding-box viewBox projection.
      }
    }
  }

  const rect = svg.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return null;
  const vbParts = svg
    .getAttribute('viewBox')
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  let minX = 0;
  let minY = 0;
  let vbW = rect.width;
  let vbH = rect.height;
  if (
    vbParts &&
    vbParts.length === 4 &&
    vbParts.every(Number.isFinite) &&
    vbParts[2] > 0 &&
    vbParts[3] > 0
  ) {
    [minX, minY, vbW, vbH] = vbParts;
  }
  const par = svg.getAttribute('preserveAspectRatio')?.trim();
  if (par === 'none') {
    return {
      x: roundCoord(minX + ((e.clientX - rect.left) / rect.width) * vbW),
      y: roundCoord(minY + ((e.clientY - rect.top) / rect.height) * vbH),
      pressed,
    };
  }
  const scale = Math.min(rect.width / vbW, rect.height / vbH);
  const offsetX = (rect.width - vbW * scale) / 2;
  const offsetY = (rect.height - vbH * scale) / 2;
  return {
    x: roundCoord(minX + (e.clientX - rect.left - offsetX) / scale),
    y: roundCoord(minY + (e.clientY - rect.top - offsetY) / scale),
    pressed,
  };
}

function pickSvgProps(
  props: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  interactive = false,
  pointerInteractive = false
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  let hasPointer = false;
  for (const [name, value] of Object.entries(props)) {
    if (
      interactive &&
      (name === 'onClick' || name === 'onMouseEnter' || name === 'onMouseLeave') &&
      typeof value === 'function'
    ) {
      picked[name] = () => (value as () => unknown)();
      continue;
    }
    if (pointerInteractive && typeof value === 'function') {
      if (name === 'onPointerDown') {
        hasPointer = true;
        picked.onPointerDown = (e: ReactPointerEvent<SVGElement>) => {
          try {
            e.currentTarget.setPointerCapture?.(e.pointerId);
          } catch {
            // Synthetic events may not carry a capturable pointerId.
          }
          const pt = extractSvgPointerPoint(e, true);
          if (pt) (value as (p: SvgPointerPoint) => unknown)(pt);
        };
        continue;
      }
      if (name === 'onPointerMove') {
        hasPointer = true;
        picked.onPointerMove = (e: ReactPointerEvent<SVGElement>) => {
          const pt = extractSvgPointerPoint(e, (e.buttons & 1) !== 0);
          if (pt) (value as (p: SvgPointerPoint) => unknown)(pt);
        };
        continue;
      }
      if (name === 'onPointerUp') {
        hasPointer = true;
        const handleUp = (e: ReactPointerEvent<SVGElement>) => {
          try {
            if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
              e.currentTarget.releasePointerCapture?.(e.pointerId);
            }
          } catch {
            // Synthetic events may not hold capture.
          }
          const pt = extractSvgPointerPoint(e, false);
          if (pt) (value as (p: SvgPointerPoint) => unknown)(pt);
        };
        picked.onPointerUp = handleUp;
        picked.onPointerCancel = handleUp;
        continue;
      }
    }
    if (!allowed.has(name)) continue;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean')
      continue;
    if (!isSafeSvgPaintValue(name, value)) continue;
    picked[camelAttr(name)] = value;
  }
  if (interactive) {
    const transitionStyle = resolveTransition(props.transition, SVG_TRANSITION_PROPS);
    const origin = safeTransformOrigin(props.transformOrigin);
    if (transitionStyle || origin) {
      picked.style = {
        ...transitionStyle,
        ...(origin ? { transformOrigin: origin } : {}),
      } satisfies CSSProperties;
    }
  }
  if ((interactive && picked.onClick) || hasPointer) {
    if (picked.cursor === undefined) picked.cursor = 'pointer';
  }
  return picked;
}

type SvgTag =
  | 'svg'
  | 'defs'
  | 'linearGradient'
  | 'radialGradient'
  | 'stop'
  | 'clipPath'
  | 'marker'
  | 'g'
  | 'rect'
  | 'circle'
  | 'ellipse'
  | 'line'
  | 'polyline'
  | 'polygon'
  | 'path'
  | 'text'
  | 'tspan';

function svgElement(tag: SvgTag, allowed: ReadonlySet<string>, interactive = false): GenuiRenderer {
  return ({ children, ...rest }) =>
    createElement(
      tag as 'svg',
      pickSvgProps(rest, allowed, interactive, interactive) as SVGProps<SVGSVGElement>,
      children
    );
}

const svgDefs = new Set<string>([]);
const svgLinearGradient = new Set([
  'id',
  'x1',
  'y1',
  'x2',
  'y2',
  'gradientUnits',
  'gradientTransform',
  'spreadMethod',
]);
const svgRadialGradient = new Set([
  'id',
  'cx',
  'cy',
  'r',
  'fx',
  'fy',
  'gradientUnits',
  'gradientTransform',
  'spreadMethod',
]);
const svgStop = new Set(['offset', 'stop-color', 'stop-opacity']);
const svgClipPath = new Set(['id', 'clipPathUnits']);
const svgMarker = new Set([
  'id',
  'viewBox',
  'refX',
  'refY',
  'markerWidth',
  'markerHeight',
  'orient',
  'markerUnits',
]);
const svgRect = new Set([...SVG_PAINT, 'x', 'y', 'width', 'height', 'rx', 'ry']);
const svgCircle = new Set([...SVG_PAINT, 'cx', 'cy', 'r']);
const svgEllipse = new Set([...SVG_PAINT, 'cx', 'cy', 'rx', 'ry']);
const svgLine = new Set([...SVG_PAINT, 'x1', 'y1', 'x2', 'y2']);
const svgPoints = new Set([...SVG_PAINT, 'points']);
const svgPath = new Set([...SVG_PAINT, 'd']);

const SAFE_LENGTH =
  /^(?:auto|fit-content|min-content|max-content|0|-?\d+(?:\.\d+)?(?:px|%|em|rem|ch|vh|vw))$/;
const SAFE_COLOR =
  /^(?:#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|(?:rgb|rgba|hsl|hsla|oklch|oklab)\([\d.,%\s/+-]+\)|transparent|currentColor)$/;
const SAFE_TRANSFORM_FN =
  /(?:translate[XY]?|scale[XY]?|rotate|skew[XY]?)\(\s*-?\d+(?:\.\d+)?(?:px|%|em|rem|deg|rad|turn)?(?:(?:\s*,\s*|\s+)-?\d+(?:\.\d+)?(?:px|%|em|rem|deg|rad|turn)?)?\s*\)/g;
const SAFE_ORIGIN_TOKEN = /^(?:center|top|bottom|left|right|0|-?\d+(?:\.\d+)?(?:px|%))$/;
const HTML_TRANSITION_PROPS =
  'transform, opacity, width, height, background-color, border-color, color, left, top, right, bottom';
const SVG_TRANSITION_PROPS =
  'transform, opacity, fill, fill-opacity, stroke, stroke-opacity, stroke-dashoffset, stroke-width, cx, cy, r, x, y, width, height';

function safeTransform(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 240) return undefined;
  const remainder = trimmed.replace(SAFE_TRANSFORM_FN, '');
  return /^\s*$/.test(remainder) && remainder !== trimmed ? trimmed : undefined;
}

function safeTransformOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = value.trim().split(/\s+/);
  if (parts.length < 1 || parts.length > 2) return undefined;
  return parts.every((p) => SAFE_ORIGIN_TOKEN.test(p)) ? parts.join(' ') : undefined;
}

function resolveTransition(value: unknown, propertyList: string): CSSProperties | undefined {
  if (value === undefined) return undefined;
  if (value === false || value === 'none') return { transition: 'none' };
  let durationMs: number | undefined;
  if (value === true || value === 'normal') durationMs = 200;
  else if (value === 'fast') durationMs = 120;
  else if (value === 'slow') durationMs = 360;
  else if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    durationMs = Math.max(50, Math.min(1500, Math.round(value)));
  }
  if (durationMs === undefined) return undefined;
  return {
    transitionProperty: propertyList,
    transitionDuration: `${durationMs}ms`,
    transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
  };
}

function safeLength(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && SAFE_LENGTH.test(value.trim())) return value.trim();
  return undefined;
}

function resolveBackground(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  switch (trimmed) {
    case 'surface':
    case 'elevated':
      return colors.elevatedBackground;
    case 'surface-secondary':
    case 'subtle':
      return `color-mix(in oklab, ${colors.label} 4%, transparent)`;
    case 'surface-tertiary':
    case 'sunken':
      return `color-mix(in oklab, ${colors.label} 8%, transparent)`;
    case 'accent':
      return `color-mix(in oklab, ${colors.accent} 14%, transparent)`;
    case 'accent-solid':
      return colors.accent;
    case 'success':
      return `color-mix(in oklab, ${colors.success} 14%, transparent)`;
    case 'success-solid':
      return colors.success;
    case 'warning':
      return `color-mix(in oklab, ${colors.warning} 16%, transparent)`;
    case 'warning-solid':
      return colors.warning;
    case 'danger':
      return `color-mix(in oklab, ${colors.destructive} 14%, transparent)`;
    case 'danger-solid':
      return colors.destructive;
    case 'transparent':
      return 'transparent';
    default:
      return SAFE_COLOR.test(trimmed) ? trimmed : undefined;
  }
}

function resolveRadius(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  switch (value) {
    case 'none':
      return 0;
    case 'sm':
      return radius.small;
    case 'md':
      return radius.medium;
    case 'lg':
      return radius.large;
    case 'xl':
      return '16px';
    case '2xl':
      return '20px';
    case 'full':
      return radius.full;
    default:
      return undefined;
  }
}

function resolveBorder(value: unknown): string | undefined {
  if (value === true || value === 'subtle') return `1px solid ${colors.separator}`;
  if (value === 'strong') return `1px solid color-mix(in oklab, ${colors.label} 24%, transparent)`;
  if (value === 'dashed') return `1px dashed ${colors.separator}`;
  if (value === 'accent') return `1px solid color-mix(in oklab, ${colors.accent} 55%, transparent)`;
  if (value === 'success')
    return `1px solid color-mix(in oklab, ${colors.success} 55%, transparent)`;
  if (value === 'warning')
    return `1px solid color-mix(in oklab, ${colors.warning} 55%, transparent)`;
  if (value === 'danger')
    return `1px solid color-mix(in oklab, ${colors.destructive} 60%, transparent)`;
  if (typeof value === 'string' && SAFE_COLOR.test(value.trim())) {
    return `1px solid ${value.trim()}`;
  }
  return undefined;
}

function containerInlineStyle(props: GenuiProps): CSSProperties {
  const style: CSSProperties = {
    ...gridSpanInlineStyle(props.span),
    width: safeLength(props.width),
    height: safeLength(props.height),
    minWidth: safeLength(props.minWidth),
    maxWidth: safeLength(props.maxWidth),
    minHeight: safeLength(props.minHeight),
    maxHeight: safeLength(props.maxHeight),
    gap: typeof props.gap === 'number' && Number.isFinite(props.gap) ? props.gap : undefined,
    padding:
      typeof props.padding === 'number' && Number.isFinite(props.padding)
        ? props.padding
        : undefined,
    paddingInline:
      typeof props.paddingX === 'number' && Number.isFinite(props.paddingX)
        ? props.paddingX
        : undefined,
    paddingBlock:
      typeof props.paddingY === 'number' && Number.isFinite(props.paddingY)
        ? props.paddingY
        : undefined,
    alignItems: flexAlign(props.align),
    justifyContent: flexJustify(props.justify),
    textAlign: textAlignValue(props.align),
    flex:
      typeof props.flex === 'number' || typeof props.flex === 'string'
        ? props.flex
        : props.flex === true
          ? 1
          : undefined,
    flexShrink:
      typeof props.shrink === 'number' && Number.isFinite(props.shrink) ? props.shrink : undefined,
    backgroundColor: resolveBackground(props.background ?? props.bg),
    borderRadius: resolveRadius(props.radius),
    border: resolveBorder(props.border),
    opacity:
      typeof props.opacity === 'number' && Number.isFinite(props.opacity)
        ? Math.max(0, Math.min(1, props.opacity))
        : undefined,
    position:
      props.position === 'relative' || props.position === 'absolute' ? props.position : undefined,
    top: safeLength(props.top),
    right: safeLength(props.right),
    bottom: safeLength(props.bottom),
    left: safeLength(props.left),
    inset: safeLength(props.inset),
    zIndex:
      typeof props.zIndex === 'number' && Number.isFinite(props.zIndex)
        ? Math.max(0, Math.min(20, Math.round(props.zIndex)))
        : undefined,
    transform: safeTransform(props.transform),
    transformOrigin: safeTransformOrigin(props.transformOrigin),
    ...resolveTransition(props.transition, HTML_TRANSITION_PROPS),
  };
  if (bool(props.clip)) {
    style.overflow = 'hidden';
  } else if (props.scroll === true) {
    style.overflow = 'auto';
  } else if (props.scroll === 'x') {
    style.overflowX = 'auto';
  } else if (props.scroll === 'y') {
    style.overflowY = 'auto';
  }
  if (props.cursor === 'pointer' || props.cursor === 'default') {
    style.cursor = props.cursor;
  }
  return style;
}

function interactiveDivProps(props: GenuiProps) {
  const onClick = typeof props.onClick === 'function' ? (props.onClick as () => void) : undefined;
  const onMouseEnter =
    typeof props.onMouseEnter === 'function' ? (props.onMouseEnter as () => void) : undefined;
  const onMouseLeave =
    typeof props.onMouseLeave === 'function' ? (props.onMouseLeave as () => void) : undefined;
  return {
    interactive: Boolean(onClick),
    handlers: {
      ...(onClick
        ? {
            role: 'button' as const,
            tabIndex: 0,
            onClick: () => onClick(),
            onKeyDown: (e: KeyboardEvent) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onClick();
              }
            },
          }
        : {}),
      ...(onMouseEnter ? { onMouseEnter: () => onMouseEnter() } : {}),
      ...(onMouseLeave ? { onMouseLeave: () => onMouseLeave() } : {}),
    },
  };
}

function flexAlign(value: unknown): CSSProperties['alignItems'] {
  switch (value) {
    case 'start':
      return 'flex-start';
    case 'end':
      return 'flex-end';
    case 'center':
    case 'stretch':
    case 'baseline':
      return value;
    default:
      return undefined;
  }
}

function flexJustify(value: unknown): CSSProperties['justifyContent'] {
  switch (value) {
    case 'start':
      return 'flex-start';
    case 'end':
      return 'flex-end';
    case 'center':
      return 'center';
    case 'between':
      return 'space-between';
    default:
      return undefined;
  }
}

function textScale(value: unknown): {
  fontSize?: CSSProperties['fontSize'];
  lineHeight?: CSSProperties['lineHeight'];
} {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return { fontSize: value };
  }
  switch (value) {
    case 'xs':
    case 'caption':
      return { fontSize: text.captionSize, lineHeight: text.captionLeading };
    case 'sm':
    case 'small':
    case 'footnote':
      return { fontSize: text.footnoteSize, lineHeight: text.footnoteLeading };
    case 'md':
    case 'medium':
    case 'base':
    case 'body':
      return { fontSize: text.bodySize, lineHeight: text.bodyLeading };
    case 'lg':
    case 'large':
    case 'headline':
      return { fontSize: text.headlineSize, lineHeight: text.headlineLeading };
    case 'xl':
    case 'title':
      return { fontSize: text.titleSize, lineHeight: text.titleLeading };
    default:
      return {};
  }
}

function textWeight(value: unknown): CSSProperties['fontWeight'] {
  switch (value) {
    case 'normal':
      return 400;
    case 'medium':
      return 500;
    case 'semibold':
      return 600;
    case 'bold':
      return 700;
    default:
      return typeof value === 'number' ? value : undefined;
  }
}

function textAlignValue(value: unknown): CSSProperties['textAlign'] {
  return value === 'start' || value === 'center' || value === 'end' ? value : undefined;
}

function gridSpanInlineStyle(span: unknown): CSSProperties | undefined {
  if (typeof span === 'number' && Number.isFinite(span) && span > 1) {
    return { '--genui-span': Math.round(span) } as CSSProperties;
  }
  return undefined;
}

const BOX_OUTLINED_TONE = {
  neutral: undefined,
  success: styles.boxOutlinedSuccess,
  warning: styles.boxOutlinedWarning,
  danger: styles.boxOutlinedDanger,
  accent: styles.boxOutlinedAccent,
} as const;

const BOX_TINTED_TONE = {
  neutral: styles.boxTintedNeutral,
  success: styles.boxTintedSuccess,
  warning: styles.boxTintedWarning,
  danger: styles.boxTintedDanger,
  accent: styles.boxTintedAccent,
} as const;

function GenuiBox(props: GenuiProps) {
  const { variant, tone, direction, span, children } = props;
  const hasCustomSurface =
    variant === 'plain' ||
    props.background !== undefined ||
    props.bg !== undefined ||
    props.border !== undefined;
  const resolvedVariant =
    variant === 'plain'
      ? 'plain'
      : variant === 'outlined' || variant === 'tinted' || variant === 'subtle'
        ? variant
        : hasCustomSurface
          ? 'plain'
          : 'subtle';
  const resolvedTone =
    tone === 'success' || tone === 'warning' || tone === 'danger' || tone === 'accent'
      ? tone
      : tone === 'destructive'
        ? 'danger'
        : tone === 'running'
          ? 'accent'
          : 'neutral';
  const surfaceStyle =
    resolvedVariant === 'plain'
      ? undefined
      : resolvedVariant === 'outlined'
        ? [styles.boxOutlined, BOX_OUTLINED_TONE[resolvedTone]]
        : resolvedVariant === 'tinted'
          ? BOX_TINTED_TONE[resolvedTone]
          : styles.boxSubtle;
  const spanStyle = gridSpanInlineStyle(span);
  const inlineStyle: CSSProperties = {
    ...containerInlineStyle(props),
    flexDirection: direction === 'row' ? 'row' : undefined,
    flexWrap: direction === 'row' && props.wrap !== false ? 'wrap' : undefined,
  };
  const { interactive, handlers } = interactiveDivProps(props);
  return (
    <div
      {...stylex.props(
        styles.box,
        surfaceStyle,
        spanStyle && styles.gridSpan,
        interactive && styles.interactiveSurface
      )}
      style={inlineStyle}
      {...handlers}
    >
      {children}
    </div>
  );
}

const tabsPanelTag = (props: GenuiProps) => createElement('t:panel' as 'div', props);
(tabsPanelTag as { genuiTabsPanel?: boolean }).genuiTabsPanel = true;

interface TabPanelDef {
  value: string;
  label: string;
  children?: ReactNode;
}

function collectTabPanels(input: unknown): TabPanelDef[] {
  if (!input || typeof input !== 'object') return [];
  if (Array.isArray(input)) return input.flatMap(collectTabPanels);
  if (!isValidElement<Record<string, unknown>>(input)) return [];
  if (input.type === Fragment) return collectTabPanels(input.props?.children);
  const isPanel =
    (typeof input.type === 'function' &&
      Boolean((input.type as { genuiTabsPanel?: boolean }).genuiTabsPanel)) ||
    input.type === 't:panel';
  if (!isPanel) return [];
  const rawValue = str(input.props.value);
  const rawLabel = str(input.props.label, rawValue);
  if (!rawValue && !rawLabel) return [];
  return [
    {
      value: rawValue || rawLabel,
      label: rawLabel || rawValue,
      children: input.props.children as ReactNode,
    },
  ];
}

function GenuiTabs({
  value,
  defaultValue,
  onChange,
  onValueChange,
  size,
  stretch,
  children,
}: GenuiProps) {
  const panels = collectTabPanels(children);
  if (panels.length === 0) return null;
  const controlled = typeof value === 'string' && value.length > 0;
  const initial =
    typeof defaultValue === 'string' && defaultValue.length > 0 ? defaultValue : panels[0].value;
  const tabSize =
    size === 'small' || size === 'medium' || size === 'large' ? size : ('small' as const);
  const handler = changeHandler(onChange, onValueChange);
  return (
    <Tabs.Root
      value={controlled ? value : undefined}
      defaultValue={controlled ? undefined : initial}
      onValueChange={(next: string) => handler(next)}
    >
      <Tabs.List size={tabSize} stretch={bool(stretch)}>
        {panels.map((panel) => (
          <Tabs.Tab key={panel.value} value={panel.value}>
            {panel.label}
          </Tabs.Tab>
        ))}
      </Tabs.List>
      {panels.map((panel) => (
        <Tabs.Panel key={panel.value} value={panel.value}>
          {panel.children}
        </Tabs.Panel>
      ))}
    </Tabs.Root>
  );
}

export const GENUI_CATALOG: Record<string, GenuiRenderer> = {
  Card: (props) => {
    const { children, title, subtitle, caption, span } = props;
    const titleText = str(title);
    const subtitleText = str(subtitle);
    const captionText = str(caption);
    const spanStyle = gridSpanInlineStyle(span);
    const layoutStyle = containerInlineStyle(props);
    const hasInline = Object.values(layoutStyle).some((v) => v !== undefined);
    const { interactive, handlers } = interactiveDivProps(props);
    const cardSx = stylex.props(
      spanStyle && styles.gridSpan,
      interactive && styles.interactiveSurface
    );
    return (
      <Card.Root
        className={cardSx.className || undefined}
        style={hasInline ? layoutStyle : undefined}
        {...handlers}
      >
        {titleText || subtitleText ? (
          <Card.Header>
            {titleText ? <Card.Title as="h4">{titleText}</Card.Title> : null}
            {subtitleText ? <Card.Description>{subtitleText}</Card.Description> : null}
          </Card.Header>
        ) : null}
        {children}
        {captionText ? <p {...stylex.props(styles.cardCaption)}>{captionText}</p> : null}
      </Card.Root>
    );
  },
  Grid: ({ children, cols, gap, align }) => {
    const count = Math.max(1, Math.min(6, Math.round(num(cols, 2))));
    return (
      <div {...stylex.props(styles.gridHost)}>
        <div
          {...stylex.props(styles.grid)}
          style={
            {
              '--genui-grid-cols': count,
              gap: typeof gap === 'number' ? gap : undefined,
              alignItems: flexAlign(align),
            } as CSSProperties
          }
        >
          {children}
        </div>
      </div>
    );
  },
  Box: (props) => <GenuiBox {...props} />,
  Row: (props) => {
    const { children, wrap, span } = props;
    const spanStyle = gridSpanInlineStyle(span);
    const { interactive, handlers } = interactiveDivProps(props);
    return (
      <div
        {...stylex.props(
          styles.row,
          spanStyle && styles.gridSpan,
          interactive && styles.interactiveSurface
        )}
        style={{
          ...containerInlineStyle(props),
          flexWrap: wrap === false ? 'nowrap' : undefined,
        }}
        {...handlers}
      >
        {children}
      </div>
    );
  },
  Column: (props) => {
    const { children, span } = props;
    const spanStyle = gridSpanInlineStyle(span);
    const { interactive, handlers } = interactiveDivProps(props);
    return (
      <div
        {...stylex.props(
          styles.column,
          spanStyle && styles.gridSpan,
          interactive && styles.interactiveSurface
        )}
        style={containerInlineStyle(props)}
        {...handlers}
      >
        {children}
      </div>
    );
  },
  Divider: () => <Separator />,
  Spacer: ({ size }) => <span style={{ flex: 1, minWidth: num(size), minHeight: num(size) }} />,
  Text: ({
    children,
    inline,
    muted,
    size,
    weight,
    tone,
    align,
    tabular,
    italic,
    underline,
    strikethrough,
  }) => {
    const toneVal = str(tone);
    const isInline = bool(inline);
    const sx = stylex.props(
      isInline ? styles.span : styles.text,
      (bool(muted) || toneVal === 'muted') && styles.textMuted,
      toneVal === 'success' && styles.textSuccess,
      toneVal === 'warning' && styles.textWarning,
      (toneVal === 'danger' || toneVal === 'destructive') && styles.textDanger,
      (toneVal === 'accent' || toneVal === 'running') && styles.textAccent,
      bool(tabular) && styles.textTabular,
      bool(italic) && styles.textItalic,
      bool(underline) && styles.textUnderline,
      bool(strikethrough) && styles.textStrike
    );
    const scale = textScale(size);
    const inlineStyle: CSSProperties = {
      fontSize: scale.fontSize,
      lineHeight: isInline ? undefined : scale.lineHeight,
      fontWeight: textWeight(weight),
      textAlign: isInline ? undefined : textAlignValue(align),
    };
    return isInline ? (
      <span {...sx} style={inlineStyle}>
        {children}
      </span>
    ) : (
      <p {...sx} style={inlineStyle}>
        {children}
      </p>
    );
  },
  Span: ({ children, muted, size, weight, tone, tabular, italic, underline, strikethrough }) => {
    const toneVal = str(tone);
    const scale = textScale(size);
    return (
      <span
        {...stylex.props(
          styles.span,
          (bool(muted) || toneVal === 'muted') && styles.textMuted,
          toneVal === 'success' && styles.textSuccess,
          toneVal === 'warning' && styles.textWarning,
          (toneVal === 'danger' || toneVal === 'destructive') && styles.textDanger,
          (toneVal === 'accent' || toneVal === 'running') && styles.textAccent,
          bool(tabular) && styles.textTabular,
          bool(italic) && styles.textItalic,
          bool(underline) && styles.textUnderline,
          bool(strikethrough) && styles.textStrike
        )}
        style={{
          fontSize: scale.fontSize,
          fontWeight: textWeight(weight),
        }}
      >
        {children}
      </span>
    );
  },
  List: ({ children, marker, gap, span }) => {
    const kind = marker === 'number' ? 'number' : marker === 'none' ? 'none' : 'bullet';
    const spanStyle = gridSpanInlineStyle(span);
    const sx = stylex.props(
      styles.list,
      kind === 'bullet' && styles.listBullet,
      kind === 'number' && styles.listNumber,
      kind === 'none' && styles.listNone,
      spanStyle && styles.gridSpan
    );
    const inlineStyle: CSSProperties = {
      ...spanStyle,
      gap: typeof gap === 'number' && Number.isFinite(gap) ? gap : undefined,
    };
    return kind === 'number' ? (
      <ol {...sx} style={inlineStyle}>
        {children}
      </ol>
    ) : (
      <ul {...sx} style={inlineStyle}>
        {children}
      </ul>
    );
  },
  'List:Item': ({ children }) => <li {...stylex.props(styles.listItem)}>{children}</li>,
  Code: ({ children }) => <code {...stylex.props(styles.code)}>{children}</code>,
  CodeBlock: (props) => <GenuiCodeBlock {...props} />,
  Diff: (props) => <GenuiDiff {...props} />,
  Link: (props) => <GenuiLink {...props} />,
  Image: (props) => <GenuiImage {...props} />,
  Carousel: (props) => <GenuiCarousel {...props} />,
  FileRef: (props) => <GenuiFileRef {...props} />,
  SessionRef: (props) => <GenuiSessionRef {...props} />,
  TodayRef: (props) => <GenuiTodayRef {...props} />,
  Heading: ({ children, level, align }) => {
    const clamped = Math.min(Math.max(Math.round(num(level, 3)), 1), 6);
    const Tag = HEADING_TAGS[clamped - 1] ?? 'h3';
    const levelStyle =
      clamped === 1
        ? styles.headingH1
        : clamped === 2
          ? styles.headingH2
          : clamped === 3
            ? styles.headingH3
            : styles.headingH4;
    return (
      <Tag
        {...stylex.props(styles.heading, levelStyle)}
        style={{ textAlign: textAlignValue(align) }}
      >
        {children}
      </Tag>
    );
  },
  Badge: ({ children, tone, onClick }) => {
    const badge = (
      <Badge
        tone={str(tone, 'neutral') as 'neutral' | 'success' | 'warning' | 'danger' | 'running'}
      >
        {children}
      </Badge>
    );
    return typeof onClick === 'function' ? (
      <button type="button" {...stylex.props(styles.badgeButton)} onClick={() => fn(onClick)()}>
        {badge}
      </button>
    ) : (
      badge
    );
  },
  Progress: ({ value, max, label, showValue, tone }) => {
    const rawTone = str(tone, 'running');
    const resolvedTone = (
      rawTone === 'neutral' ||
      rawTone === 'success' ||
      rawTone === 'warning' ||
      rawTone === 'danger' ||
      rawTone === 'running'
        ? rawTone
        : rawTone === 'accent'
          ? 'running'
          : 'running'
    ) as 'running' | 'neutral' | 'success' | 'warning' | 'danger';
    const maxVal = Math.max(1, num(max, 100));
    const current =
      value === null || value === undefined ? null : Math.max(0, Math.min(maxVal, num(value, 0)));
    return (
      <Progress
        value={current}
        max={maxVal}
        label={str(label) || undefined}
        showValue={bool(showValue)}
        tone={resolvedTone}
        xstyle={styles.progress}
      />
    );
  },
  Alert: ({ tone, title, children }) => {
    const rawTone = str(tone, 'neutral');
    const resolvedTone = (
      rawTone === 'success' || rawTone === 'warning' || rawTone === 'danger' ? rawTone : 'neutral'
    ) as 'neutral' | 'success' | 'warning' | 'danger';
    const titleText = str(title);
    return (
      <Alert.Root tone={resolvedTone}>
        {titleText ? <Alert.Title>{titleText}</Alert.Title> : null}
        {children ? <Alert.Description>{children}</Alert.Description> : null}
      </Alert.Root>
    );
  },
  Tabs: (props) => <GenuiTabs {...props} />,
  'Tabs:Panel': tabsPanelTag,
  Accordion: (props) => <GenuiAccordion {...props} />,
  'Accordion:Item': accordionItemTag,
  Table: (props) => <GenuiTable {...props} />,
  'Table:Row': tableRowTag,
  'Table:Cell': tableCellTag,
  Stat: (props) => <GenuiStat {...props} />,
  Chart: (props) => <GenuiChart {...props} />,
  BarChart: (props) => <GenuiBarChart {...props} />,
  Timeline: (props) => <GenuiTimeline {...props} />,
  Flow: (props) => <GenuiFlow {...props} />,
  'Flow:Node': (props) => <GenuiFlowNode {...props} />,
  'Flow:Arrow': (props) => <GenuiFlowArrow {...props} />,
  'Flow:Split': (props) => <GenuiFlowSplit {...props} />,
  Icon: ({ name, size, color }) => {
    const Icon = resolveIcon(str(name));
    const px = num(size, 14);
    const tone = str(color);
    return Icon ? (
      <span
        {...stylex.props(
          styles.icon,
          (tone === 'danger' || tone === 'destructive') && styles.iconDanger,
          tone === 'success' && styles.iconSuccess,
          tone === 'warning' && styles.iconWarning,
          (tone === 'accent' || tone === 'running') && styles.iconAccent
        )}
      >
        <Icon size={px} aria-hidden />
      </span>
    ) : null;
  },
  Button: ({ children, onClick, variant, size, block, disabled }) => {
    const rawVariant = str(variant, 'secondary');
    const resolvedVariant = (
      rawVariant === 'outline'
        ? 'secondary'
        : rawVariant === 'primary' ||
            rawVariant === 'secondary' ||
            rawVariant === 'ghost' ||
            rawVariant === 'solid' ||
            rawVariant === 'destructive' ||
            rawVariant === 'link'
          ? rawVariant
          : 'secondary'
    ) as 'primary' | 'secondary' | 'ghost' | 'solid' | 'destructive' | 'link';
    return (
      <Button
        variant={resolvedVariant}
        size={str(size, 'medium') as 'mini' | 'small' | 'medium' | 'large'}
        width={bool(block) ? '100%' : undefined}
        disabled={bool(disabled)}
        onClick={() => fn(onClick)()}
      >
        {children}
      </Button>
    );
  },
  Input: ({ value, onChange, onValueChange, onSubmit, label, type, placeholder, disabled }) => {
    const inputType =
      type === 'number' ||
      type === 'search' ||
      type === 'email' ||
      type === 'date' ||
      type === 'time'
        ? type
        : 'text';
    const handler = changeHandler(onChange, onValueChange);
    return (
      <FieldWrap label={str(label)}>
        <Input
          type={inputType}
          value={value === undefined || value === null ? '' : String(value)}
          placeholder={str(placeholder)}
          disabled={bool(disabled)}
          onValueChange={(v: string) => {
            if (inputType === 'number') {
              if (v === '') {
                handler('');
              } else {
                const parsed = Number(v);
                handler(Number.isFinite(parsed) ? parsed : v);
              }
              return;
            }
            handler(v);
          }}
          onKeyDown={
            typeof onSubmit === 'function'
              ? (e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    const raw = e.currentTarget.value;
                    if (inputType === 'number') {
                      const parsed = Number(raw);
                      fn(onSubmit)(raw === '' ? '' : Number.isFinite(parsed) ? parsed : raw);
                    } else {
                      fn(onSubmit)(raw);
                    }
                  }
                }
              : undefined
          }
        />
      </FieldWrap>
    );
  },
  NumberField: (props) => <GenuiNumberField {...props} />,
  Textarea: ({ value, onChange, onValueChange, label, placeholder, rows, disabled }) => {
    const handler = changeHandler(onChange, onValueChange);
    return (
      <FieldWrap label={str(label)}>
        <Textarea
          value={value === undefined || value === null ? '' : String(value)}
          placeholder={str(placeholder)}
          rows={Math.max(2, Math.min(12, Math.round(num(rows, 3))))}
          disabled={bool(disabled)}
          onChange={(e) => handler(e.target.value)}
        />
      </FieldWrap>
    );
  },
  Checkbox: ({ checked, value, onChange, onCheckedChange, label, children, disabled }) => {
    const isChecked = checked !== undefined ? bool(checked) : bool(value);
    const isDisabled = bool(disabled);
    const handler = changeHandler(onChange, onCheckedChange);
    const control = (
      <Checkbox
        checked={isChecked}
        disabled={isDisabled}
        onCheckedChange={(v: boolean) => handler(v)}
      />
    );
    const labelNode = children ?? (str(label) || null);
    return labelNode ? (
      <label {...stylex.props(styles.checkLabel, isDisabled && styles.checkLabelDisabled)}>
        {control}
        <span>{labelNode}</span>
      </label>
    ) : (
      control
    );
  },
  Switch: ({ checked, value, onChange, onCheckedChange, label, children, disabled }) => {
    const isChecked = checked !== undefined ? bool(checked) : bool(value);
    const isDisabled = bool(disabled);
    const handler = changeHandler(onChange, onCheckedChange);
    const control = (
      <Switch
        checked={isChecked}
        disabled={isDisabled}
        onCheckedChange={(v: boolean) => handler(v)}
      />
    );
    const labelNode = children ?? (str(label) || null);
    return labelNode ? (
      <label {...stylex.props(styles.checkLabel, isDisabled && styles.checkLabelDisabled)}>
        {control}
        <span>{labelNode}</span>
      </label>
    ) : (
      control
    );
  },
  Select: (props) => <GenuiSelect {...props} />,
  SegmentedControl: (props) => <GenuiSegmentedControl {...props} />,
  RadioGroup: (props) => <GenuiRadioGroup {...props} />,
  Radio: (props) => <GenuiRadio {...props} />,
  Slider: (props) => <GenuiSlider {...props} />,
  DateRangePicker: (props) => <GenuiDateRangePicker {...props} />,
  ScheduleGrid: (props) => <GenuiScheduleGrid {...props} />,
  Citation: (props) => <GenuiCitation {...props} />,
  SourceCard: (props) => <GenuiSourceCard {...props} />,
  Kbd: (props) => <GenuiKbd {...props} />,
  Avatar: (props) => <GenuiAvatar {...props} />,
  AvatarGroup: (props) => <GenuiAvatarGroup {...props} />,
  Tooltip: (props) => <GenuiTooltip {...props} />,
  Popover: (props) => <GenuiPopover {...props} />,
  Mock: (props) => <GenuiMock {...props} />,
  'Mock:Col': mockTag('col'),
  'Mock:Row': mockTag('row'),
  'Mock:Cell': mockTag('cell'),
  'Mock:Box': mockTag('box'),
  'Mock:Lines': mockTag('lines'),
  svg: ({ children, ...rest }) => {
    const picked = pickSvgProps(rest, SVG_ROOT, false, true) as SVGProps<SVGSVGElement>;
    const fixedWidth = picked.width !== undefined;
    const hasPointer = Boolean(picked.onPointerDown || picked.onPointerMove || picked.onPointerUp);
    return (
      <svg
        fill="currentColor"
        fontFamily="-apple-system, system-ui, sans-serif"
        {...picked}
        {...stylex.props(
          styles.svg,
          fixedWidth && styles.svgFixed,
          hasPointer && styles.svgInteractive
        )}
      >
        {children}
      </svg>
    );
  },
  defs: svgElement('defs', svgDefs),
  linearGradient: svgElement('linearGradient', svgLinearGradient),
  radialGradient: svgElement('radialGradient', svgRadialGradient),
  stop: svgElement('stop', svgStop),
  clipPath: svgElement('clipPath', svgClipPath),
  marker: svgElement('marker', svgMarker),
  g: svgElement('g', SVG_PAINT, true),
  rect: svgElement('rect', svgRect, true),
  circle: svgElement('circle', svgCircle, true),
  ellipse: svgElement('ellipse', svgEllipse, true),
  line: svgElement('line', svgLine, true),
  polyline: svgElement('polyline', svgPoints, true),
  polygon: svgElement('polygon', svgPoints, true),
  path: svgElement('path', svgPath, true),
  'svg:text': svgElement('text', SVG_TEXT, true),
  'svg:tspan': svgElement('tspan', SVG_TEXT),
};

/**
 * Leaf tags allowed outside a `genui` fence as inline markdown elements
 * (self-closing or wrapping plain text, literal props only).
 */
export const GENUI_INLINE_LEAF_TAGS: ReadonlySet<string> = new Set([
  'Icon',
  'Badge',
  'Progress',
  'FileRef',
  'SessionRef',
  'TodayRef',
  'Citation',
  'Kbd',
  'Avatar',
]);

/**
 * Container visual tags allowed inline in markdown prose and GFM table cells,
 * mapped to the static descendant tags permitted inside each subtree.
 */
export const GENUI_INLINE_CONTAINER_SUBTREES: Readonly<Record<string, ReadonlySet<string>>> = {
  Mock: new Set(['Mock:Col', 'Mock:Row', 'Mock:Box', 'Mock:Cell', 'Mock:Lines']),
  svg: new Set([
    'defs',
    'linearGradient',
    'radialGradient',
    'stop',
    'clipPath',
    'marker',
    'g',
    'rect',
    'circle',
    'ellipse',
    'line',
    'polyline',
    'polygon',
    'path',
    'svg:text',
    'svg:tspan',
  ]),
};

/**
 * Tags allowed outside a `genui` fence as inline markdown elements. They are
 * presentational and take literal props only — no state, no expressions, no events.
 */
export const GENUI_INLINE_TAGS: ReadonlySet<string> = new Set([
  ...GENUI_INLINE_LEAF_TAGS,
  ...Object.keys(GENUI_INLINE_CONTAINER_SUBTREES),
]);
