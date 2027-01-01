# Explanatory Visuals & Data Charts Reference

```ts
type SeriesTone = 'teal' | 'slate' | 'accent' | 'success' | 'warning' | 'danger' | 'neutral';
```

## `Chart`

Responsive bar, line, or donut pie chart with automatic axis ticks, legend, hover tooltip, and click selection.

```ts
interface ChartSeries {
  dataKey: string;
  label?: string;
  tone?: Exclude<SeriesTone, 'neutral'>;
  type?: 'bar' | 'line'; // mixed bar/line override when Chart type !== 'pie'
  valuePrefix?: string;
  valueSuffix?: string;
}

interface ChartProps {
  type?: 'bar' | 'line' | 'pie'; // default 'bar'
  data: Array<Record<string, unknown>>;
  xKey?: string; // auto-detects 'name' or 'label' when omitted
  series: Array<string | ChartSeries>;
  title?: string;
  subtitle?: string;
  caption?: string;
  height?: number; // default 220
  showDots?: boolean; // default true when <= 40 points
  valuePrefix?: string;
  valueSuffix?: string;
  selectedIndex?: number;
  onSelect?: (row: Record<string, unknown>, index: number) => void;
  span?: number; // column span inside <Grid>
}
```

## `Stat`

```ts
interface StatProps {
  label: string;
  value: string | number;
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  caption?: string;
  progress?: number; // clamped 0..max
  max?: number; // default 100
  progressTone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  span?: number;
}
```

## `BarChart`

Horizontal single-series or multi-series comparison bars.

```ts
interface BarChartSeries {
  key?: string;
  label: string;
  tone?: SeriesTone;
}

interface BarChartItem {
  label: string;
  subtitle?: string;
  value?: number; // single-series shorthand
  values?: number[] | Record<string, number>; // positional or keyed by BarChartSeries.key
  tone?: SeriesTone;
}

interface BarChartProps {
  series?: Array<string | BarChartSeries>;
  items: BarChartItem[];
  max?: number; // auto-computed from max value when omitted
  unit?: string;
  showValues?: boolean; // default true
  title?: string;
  subtitle?: string;
  caption?: string;
}
```

## `Timeline`

```ts
interface TimelineRow {
  label: string;
  subtitle?: string;
  start: string | number; // matching label in columns[] or 0-based numeric index (fractional allowed)
  end: string | number;
  tone?: SeriesTone;
  badge?: string;
}

interface TimelineMilestone {
  at: string | number; // column label or 0-based index
  label?: string;
  tone?: SeriesTone;
}

interface TimelineProps {
  columns: string[];
  rows: TimelineRow[];
  milestones?: TimelineMilestone[];
  title?: string;
  subtitle?: string;
  caption?: string;
}
```

## `Flow`, `Flow:Node`, `Flow:Arrow`, `Flow:Split`

Vertical step chains and orthogonal 1–2 level branches (use ```` ```mermaid ```` for arbitrary graphs with cycles or cross-edges).

```ts
interface FlowProps {
  title?: string;
  subtitle?: string;
  caption?: string;
  gap?: number; // pass 0 for flush orthogonal Flow:Split connectors
}

interface FlowNodeProps {
  title?: string;
  subtitle?: string;
  note?: string;
  items?: string[];
  variant?: 'outlined' | 'subtle' | 'tinted' | 'plain'; // default 'outlined'
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  align?: 'start' | 'center';
  width?: 'full' | 'auto';
}

interface FlowArrowProps {
  label?: string;
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  variant?: 'arrow' | 'line';
}

interface FlowSplitProps {
  labels?: string[]; // branch edge labels matching child order
  cols?: number; // defaults to child count
  gap?: number;
  connector?: boolean; // default true
  from?: number | 'left' | 'right'; // parent branch index when chaining consecutive splits
}
```

Nesting structure:
```jsx
<Flow gap={0}>
  <Flow:Node width="auto" title="A" />
  <Flow:Arrow variant="line" />
  <Flow:Split labels={['No', 'Yes']}>
    <Flow:Node title="B" />
    <Flow:Node title="C" />
  </Flow:Split>
</Flow>
```

## Literal-Prop Inline Tags in Markdown

`<Badge>`, `<Icon>`, `<Progress>`, `<FileRef>`, `<SessionRef>`, `<TodayRef>`, `<Mock>` (`Mock:*`), and `<svg>` may appear directly in ordinary Markdown prose or single-line GFM table cells when every attribute is a static literal (string, number, boolean — no `{expr}` bindings or event callbacks).
