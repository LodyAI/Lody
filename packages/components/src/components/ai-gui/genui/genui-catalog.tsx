/**
 * The GenUI component catalog: every tag an agent may emit maps to a host
 * renderer built from @lody/ui primitives and design tokens. Anything not
 * registered here does not exist for the model — the catalog is the contract.
 */
import * as stylex from '@stylexjs/stylex';
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Input,
  Progress,
  Select,
  Separator,
  Switch,
  Tabs,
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
  type ReactNode,
  type SVGProps,
} from 'react';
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
const num = (v: unknown, fallback = 0): number => (typeof v === 'number' ? v : fallback);
const bool = (v: unknown, fallback = false): boolean => (typeof v === 'boolean' ? v : fallback);
const fn =
  (v: unknown) =>
  (...args: unknown[]) =>
    typeof v === 'function' ? (v as (...a: unknown[]) => unknown)(...args) : undefined;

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
  grid: {
    display: 'grid',
    gap: space[3],
    alignItems: 'stretch',
    width: '100%',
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
  text: { color: colors.label, margin: 0, whiteSpace: 'pre-wrap', lineHeight: text.bodyLeading },
  textMuted: { color: colors.secondaryLabel },
  textSuccess: { color: colors.success },
  textWarning: { color: colors.warning },
  textDanger: { color: colors.destructive },
  textAccent: { color: colors.accent },
  textTabular: { fontVariantNumeric: 'tabular-nums' },
  code: {
    display: 'inline-block',
    borderRadius: radius.mini,
    backgroundColor: `color-mix(in oklab, ${colors.label} 6%, transparent)`,
    paddingInline: '5px',
    paddingBlock: '1px',
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: '0.9em',
    lineHeight: text.subheadlineLeading,
    color: colors.label,
  },
  iconDanger: { color: colors.destructive },
  iconSuccess: { color: colors.success },
  iconWarning: { color: colors.warning },
  iconAccent: { color: colors.accent },
  heading: { color: colors.label, margin: 0, fontWeight: 600, lineHeight: text.headlineLeading },
  badgeRow: { display: 'inline-flex', alignItems: 'center' },
  sliderRow: { display: 'flex', alignItems: 'center', gap: space[2], flex: 1 },
  range: { accentColor: colors.accent, flex: 1, margin: 0 },
  rangeValue: { color: colors.secondaryLabel, fontVariantNumeric: 'tabular-nums' },
  icon: {
    display: 'inline-flex',
    color: colors.secondaryLabel,
    flexShrink: 0,
    verticalAlign: '-0.125em',
  },
  svg: { display: 'block', maxWidth: '100%', height: 'auto' },
  svgFixed: { flexShrink: 0 },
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

function GenuiSlider({ value, onChange, min, max, step, disabled }: GenuiProps) {
  return (
    <span {...stylex.props(styles.sliderRow)}>
      <input
        type="range"
        {...stylex.props(styles.range)}
        min={num(min)}
        max={num(max, 100)}
        step={num(step, 1)}
        value={num(value)}
        disabled={bool(disabled)}
        aria-valuetext={str(value)}
        onChange={(e) => fn(onChange)(e.target.valueAsNumber)}
      />
      <span {...stylex.props(styles.rangeValue)}>{String(num(value))}</span>
    </span>
  );
}

function GenuiSelect({ items, value, onValueChange, placeholder, disabled }: GenuiProps) {
  const options = Array.isArray(items)
    ? items.map((item) =>
        typeof item === 'object' && item !== null
          ? {
              value: String((item as { value?: unknown }).value ?? ''),
              label: String(
                (item as { label?: unknown }).label ?? (item as { value?: unknown }).value ?? ''
              ),
            }
          : { value: String(item), label: String(item) }
      )
    : [];
  return (
    <Select.Root
      items={options}
      value={str(value)}
      onValueChange={(v: string | null) => fn(onValueChange)(v)}
      disabled={bool(disabled)}
    >
      <Select.Trigger size="small" aria-label={str(placeholder, 'select')}>
        <Select.Value placeholder={str(placeholder)} />
      </Select.Trigger>
      <Select.Content>
        {options.map((option) => (
          <Select.Item key={option.value} value={option.value}>
            {option.label}
          </Select.Item>
        ))}
      </Select.Content>
    </Select.Root>
  );
}

/**
 * The SVG family: a fixed element set behind a paint/geometry attribute
 * whitelist. An unlisted attribute is dropped, never forwarded — so `href`,
 * `style`, event handlers, embedded HTML (`foreignObject`) and animation
 * elements have no path to the DOM.
 */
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
  'font-size',
  'font-weight',
  'font-style',
  'font-family',
  'letter-spacing',
]);

/** `aria-*` keeps kebab case; other attributes camelize for React. */
const camelAttr = (name: string) =>
  name.startsWith('aria-') ? name : name.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());

function pickSvgProps(
  props: Record<string, unknown>,
  allowed: ReadonlySet<string>
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(props)) {
    if (!allowed.has(name)) continue;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean')
      continue;
    picked[camelAttr(name)] = value;
  }
  return picked;
}

type SvgTag =
  | 'svg'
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

function svgElement(tag: SvgTag, allowed: ReadonlySet<string>): GenuiRenderer {
  return ({ children, ...rest }) =>
    createElement(tag as 'svg', pickSvgProps(rest, allowed) as SVGProps<SVGSVGElement>, children);
}

const svgRect = new Set([...SVG_PAINT, 'x', 'y', 'width', 'height', 'rx', 'ry']);
const svgCircle = new Set([...SVG_PAINT, 'cx', 'cy', 'r']);
const svgEllipse = new Set([...SVG_PAINT, 'cx', 'cy', 'rx', 'ry']);
const svgLine = new Set([...SVG_PAINT, 'x1', 'y1', 'x2', 'y2']);
const svgPoints = new Set([...SVG_PAINT, 'points']);
const svgPath = new Set([...SVG_PAINT, 'd']);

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

function gridSpanStyle(span: unknown): string | undefined {
  return typeof span === 'number' && Number.isFinite(span) && span > 1
    ? `span ${Math.round(span)}`
    : undefined;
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

function GenuiBox({ variant, tone, padding, align, flex, span, children }: GenuiProps) {
  const resolvedVariant =
    variant === 'outlined' || variant === 'tinted' || variant === 'subtle' ? variant : 'subtle';
  const resolvedTone =
    tone === 'success' || tone === 'warning' || tone === 'danger' || tone === 'accent'
      ? tone
      : tone === 'destructive'
        ? 'danger'
        : tone === 'running'
          ? 'accent'
          : 'neutral';
  const surfaceStyle =
    resolvedVariant === 'outlined'
      ? [styles.boxOutlined, BOX_OUTLINED_TONE[resolvedTone]]
      : resolvedVariant === 'tinted'
        ? BOX_TINTED_TONE[resolvedTone]
        : styles.boxSubtle;
  const inlineStyle: CSSProperties = {
    padding: typeof padding === 'number' ? padding : undefined,
    alignItems: flexAlign(align),
    textAlign: textAlignValue(align),
    flex: typeof flex === 'number' ? flex : undefined,
    gridColumn: gridSpanStyle(span),
  };
  return (
    <div {...stylex.props(styles.box, surfaceStyle)} style={inlineStyle}>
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

function GenuiTabs({ value, defaultValue, onValueChange, size, stretch, children }: GenuiProps) {
  const panels = collectTabPanels(children);
  if (panels.length === 0) return null;
  const controlled = typeof value === 'string' && value.length > 0;
  const initial =
    typeof defaultValue === 'string' && defaultValue.length > 0 ? defaultValue : panels[0].value;
  const tabSize =
    size === 'small' || size === 'medium' || size === 'large' ? size : ('small' as const);
  return (
    <Tabs.Root
      value={controlled ? value : undefined}
      defaultValue={controlled ? undefined : initial}
      onValueChange={(next: string) => fn(onValueChange)(next)}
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
  Card: ({ children, title, subtitle, caption, padding, span }) => {
    const titleText = str(title);
    const subtitleText = str(subtitle);
    const captionText = str(caption);
    const cardStyle: CSSProperties | undefined =
      typeof padding === 'number' || gridSpanStyle(span)
        ? {
            padding: typeof padding === 'number' ? padding : undefined,
            gridColumn: gridSpanStyle(span),
          }
        : undefined;
    return (
      <Card.Root style={cardStyle}>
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
      <div
        {...stylex.props(styles.grid)}
        style={{
          gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))`,
          gap: typeof gap === 'number' ? gap : undefined,
          alignItems: flexAlign(align),
        }}
      >
        {children}
      </div>
    );
  },
  Box: (props) => <GenuiBox {...props} />,
  Row: ({ children, gap, align, justify, wrap, flex, span }) => (
    <div
      {...stylex.props(styles.row)}
      style={{
        gap: typeof gap === 'number' ? gap : undefined,
        alignItems: flexAlign(align),
        justifyContent: flexJustify(justify),
        flexWrap: wrap === false ? 'nowrap' : undefined,
        flex: typeof flex === 'number' ? flex : undefined,
        gridColumn: gridSpanStyle(span),
      }}
    >
      {children}
    </div>
  ),
  Column: ({ children, gap, align, justify, flex, span }) => (
    <div
      {...stylex.props(styles.column)}
      style={{
        gap: typeof gap === 'number' ? gap : undefined,
        alignItems: flexAlign(align),
        justifyContent: flexJustify(justify),
        flex: typeof flex === 'number' ? flex : undefined,
        gridColumn: gridSpanStyle(span),
      }}
    >
      {children}
    </div>
  ),
  Divider: () => <Separator />,
  Spacer: ({ size }) => <span style={{ flex: 1, minWidth: num(size), minHeight: num(size) }} />,
  Text: ({ children, muted, size, weight, tone, align, tabular }) => {
    const toneVal = str(tone);
    return (
      <p
        {...stylex.props(
          styles.text,
          (bool(muted) || toneVal === 'muted') && styles.textMuted,
          toneVal === 'success' && styles.textSuccess,
          toneVal === 'warning' && styles.textWarning,
          (toneVal === 'danger' || toneVal === 'destructive') && styles.textDanger,
          (toneVal === 'accent' || toneVal === 'running') && styles.textAccent,
          bool(tabular) && styles.textTabular
        )}
        style={{
          fontSize: size === undefined ? undefined : num(size),
          fontWeight: textWeight(weight),
          textAlign: textAlignValue(align),
        }}
      >
        {children}
      </p>
    );
  },
  Code: ({ children }) => <code {...stylex.props(styles.code)}>{children}</code>,
  Heading: ({ children, level, align }) => {
    const Tag = `h${Math.min(Math.max(num(level, 3), 1), 6)}` as 'h3';
    return (
      <Tag {...stylex.props(styles.heading)} style={{ textAlign: textAlignValue(align) }}>
        {children}
      </Tag>
    );
  },
  Badge: ({ children, tone }) => (
    <Badge tone={str(tone, 'neutral') as 'neutral' | 'success' | 'warning' | 'danger' | 'running'}>
      {children}
    </Badge>
  ),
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
      value === null || value === undefined
        ? null
        : Math.max(0, Math.min(maxVal, num(value, 0)));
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
  Stat: (props) => <GenuiStat {...props} />,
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
  Button: ({ children, onClick, variant, size, disabled }) => (
    <Button
      variant={
        str(variant, 'secondary') as 'primary' | 'secondary' | 'ghost' | 'destructive' | 'link'
      }
      size={str(size, 'medium') as 'mini' | 'small' | 'medium' | 'large'}
      disabled={bool(disabled)}
      onClick={() => fn(onClick)()}
    >
      {children}
    </Button>
  ),
  Input: ({ value, onValueChange, placeholder, disabled }) => (
    <Input
      value={str(value)}
      placeholder={str(placeholder)}
      disabled={bool(disabled)}
      onValueChange={(v: string) => fn(onValueChange)(v)}
    />
  ),
  Checkbox: ({ checked, onCheckedChange, disabled }) => (
    <Checkbox
      checked={bool(checked)}
      disabled={bool(disabled)}
      onCheckedChange={(v: boolean) => fn(onCheckedChange)(v)}
    />
  ),
  Switch: ({ checked, onCheckedChange, disabled }) => (
    <Switch
      checked={bool(checked)}
      disabled={bool(disabled)}
      onCheckedChange={(v: boolean) => fn(onCheckedChange)(v)}
    />
  ),
  Select: (props) => <GenuiSelect {...props} />,
  Slider: (props) => <GenuiSlider {...props} />,
  Mock: (props) => <GenuiMock {...props} />,
  'Mock:Col': mockTag('col'),
  'Mock:Row': mockTag('row'),
  'Mock:Cell': mockTag('cell'),
  'Mock:Box': mockTag('box'),
  'Mock:Lines': mockTag('lines'),
  svg: ({ children, ...rest }) => {
    const picked = pickSvgProps(rest, SVG_ROOT) as SVGProps<SVGSVGElement>;
    const fixedWidth = picked.width !== undefined;
    return (
      <svg
        fill="currentColor"
        fontFamily="-apple-system, system-ui, sans-serif"
        {...picked}
        {...stylex.props(styles.svg, fixedWidth && styles.svgFixed)}
      >
        {children}
      </svg>
    );
  },
  g: svgElement('g', SVG_PAINT),
  rect: svgElement('rect', svgRect),
  circle: svgElement('circle', svgCircle),
  ellipse: svgElement('ellipse', svgEllipse),
  line: svgElement('line', svgLine),
  polyline: svgElement('polyline', svgPoints),
  polygon: svgElement('polygon', svgPoints),
  path: svgElement('path', svgPath),
  'svg:text': svgElement('text', SVG_TEXT),
  'svg:tspan': svgElement('tspan', SVG_TEXT),
};

/**
 * Leaf tags allowed outside a `genui` fence as inline markdown elements
 * (self-closing or wrapping plain text, literal props only).
 */
export const GENUI_INLINE_LEAF_TAGS: ReadonlySet<string> = new Set(['Icon', 'Badge', 'Progress']);

/**
 * Container visual tags allowed inline in markdown prose and GFM table cells,
 * mapped to the static descendant tags permitted inside each subtree.
 */
export const GENUI_INLINE_CONTAINER_SUBTREES: Readonly<Record<string, ReadonlySet<string>>> = {
  Mock: new Set(['Mock:Col', 'Mock:Row', 'Mock:Box', 'Mock:Cell', 'Mock:Lines']),
  svg: new Set([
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
