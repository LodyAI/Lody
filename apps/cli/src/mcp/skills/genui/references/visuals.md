# Explanatory Visuals & Data Charts

Zero-coordinate components for metrics, trend/breakdown charts, comparisons, schedules, and structured flows. Declare data and hierarchy; the host computes layout, nice axis ticks, and theme-aware tones.

## `Chart`

Responsive vertical bar, line, or donut pie chart powered by `ResizeObserver` with automatic nice ticks, gridlines, legend, and tooltips.

- `type`: `'bar'` (default) | `'line'` | `'pie'`
- `data`: `Array<Record<string, unknown>>`
- `xKey`: property name for X-axis categories or pie slice labels (auto-detects `'name'` or `'label'` if omitted)
- `series`: `Array<string | { dataKey: string; label?: string; tone?: 'teal' | 'slate' | 'accent' | 'warning' | 'danger' | 'success'; type?: 'bar' | 'line'; valuePrefix?: string; valueSuffix?: string }>`
- `title` / `subtitle` / `caption`: optional card wrapper header and footer (omit when already inside a `<Card>`)
- `height`: pixel height (default `220`)
- `showDots`: boolean (line point markers, default `true` when `<= 40` points)
- `valuePrefix` / `valueSuffix`: default formatting around tooltip numbers
- `span`: column span inside `<Grid>`

```genui
const TREND = [
  { day: 'Mon', revenue: 2400, cost: 880 },
  { day: 'Tue', revenue: 2850, cost: 940 },
  { day: 'Wed', revenue: 2620, cost: 910 },
  { day: 'Thu', revenue: 3180, cost: 1020 },
  { day: 'Fri', revenue: 3420, cost: 1110 },
]

<Grid cols={2} gap={12}>
  <Chart
    type="line"
    title="Revenue vs. Inference Cost"
    xKey="day"
    series={[
      { dataKey: 'revenue', label: 'Revenue', tone: 'teal', valuePrefix: '$' },
      { dataKey: 'cost', label: 'Model Cost', tone: 'slate', valuePrefix: '$' },
    ]}
    data={TREND}
  />
  <Chart
    type="pie"
    title="Traffic by Channel"
    xKey="channel"
    series={[{ dataKey: 'share', valueSuffix: '%' }]}
    data={[
      { channel: 'Web', share: 52 },
      { channel: 'iOS', share: 31 },
      { channel: 'Android', share: 17 },
    ]}
  />
</Grid>
```

## `Stat`

KPI or metric card for headline numbers, ratios, and optional progress meters. Combine multiple `<Stat>` cards inside `<Grid>` for a bento summary.

- `label`: muted top title
- `value`: prominent tabular-numeral figure (string or number)
- `tone`: `'neutral'` (default) | `'success'` | `'warning'` | `'danger'` | `'accent'`
- `caption`: muted bottom footnote
- `progress` / `max` / `progressTone`: optional embedded progress bar
- `span`: column span inside `<Grid>`

```genui
<Grid cols={2} gap={12}>
  <Stat label="E2E Journeys" value="20 / 20" tone="success" caption="Passing in PR report" />
  <Stat label="Domain Coverage" value="8 / 8" caption="Defined architecture areas" />
  <Stat
    span={2}
    label="Release Workflow Executed Journeys"
    value="1 / 20"
    progress={1}
    max={20}
    progressTone="warning"
    caption="Current release gate enforces ACP check only."
  />
</Grid>
```

## `BarChart`

Horizontal single-series or paired comparison bars with dot legend and value readouts (ideal when category labels are long).

- `title` / `subtitle` / `caption`: optional card header and footer note
- `series`: `Array<string | { key?: string; label: string; tone?: 'slate' | 'teal' | 'accent' | 'success' | 'warning' | 'danger' | 'neutral' }>`
- `items`: `Array<{ label: string; subtitle?: string; value?: number; values?: number[] | Record<string, number>; tone?: SeriesTone }>`
- `max` (default `100`), `showValues`, `unit`

```genui
<BarChart
  title="Runtime Capability vs. Product Exposure"
  subtitle="Qualitative assessment from source"
  series={[
    { label: 'Core Runtime', tone: 'slate' },
    { label: 'Product Surface', tone: 'teal' },
  ]}
  items={[
    { label: 'Session & tool execution', values: [100, 90] },
    { label: 'Multi-agent collaboration', values: [90, 60] },
    { label: 'Extension & plugin hooks', values: [90, 40] },
  ]}
/>
```

## `Timeline`

Gantt and critical-path schedule with column gridlines, multi-track ranges, and dashed vertical milestones.

- `title` / `subtitle` / `caption`: optional card header and footer
- `columns`: ordered axis labels (e.g. `['12/1', '12/2', ...]`)
- `rows`: `Array<{ label: string; subtitle?: string; start: string | number; end: string | number; tone?: SeriesTone; badge?: string }>`
- `milestones`: `Array<{ at: string | number; label?: string; tone?: SeriesTone }>`

```genui
<Timeline
  title="GA Critical Path"
  columns={['12/1', '12/2', '12/3', '12/4', '12/5', '12/6']}
  rows={[
    { label: 'Track A', subtitle: 'Runtime packaging', start: '12/1', end: '12/3', tone: 'slate' },
    { label: 'Track B', subtitle: 'Control RPC', start: '12/1', end: '12/4', tone: 'slate' },
    { label: 'Integration', subtitle: 'Cross-repo wiring', start: '12/3', end: '12/5', tone: 'teal' },
  ]}
  milestones={[{ at: '12/6', label: 'GA', tone: 'teal' }]}
/>
```

## `Flow`, `Flow:Node`, `Flow:Arrow`, `Flow:Split`

Structured vertical flows, error propagation chains, evolution cards, and clean 1–2 level decision splits. Use ```` ```mermaid ```` when the graph has cycles, cross-edges, or many hops.

- **`Flow`**: framed root (`title`, `subtitle`, `caption`, `gap` — use `gap={0}` for flush orthogonal decision trees)
- **`Flow:Node`**: `title`, `subtitle`, `note`, `items` (`string[]`), `variant` (`'plain'` | `'subtle'` | `'outlined'` | `'tinted'`), `tone`, `align`, `width` (`'full'` | `'auto'`)
- **`Flow:Arrow`**: `label`, `tone`, `variant` (`'arrow'` | `'line'`)
- **`Flow:Split`**: `cols`, `gap`, `labels`, `connector`, `from` (`0`..`cols-1` / `'left'` / `'right'`)

```genui
<Flow title="Failure Containment" gap={0}>
  <Flow:Node width="auto" variant="subtle" title="Internal Failure" />
  <Flow:Arrow variant="line" />
  <Flow:Node width="auto" variant="outlined" title="Affects core execution correctness?" />
  <Flow:Split labels={['No', 'Yes']}>
    <Flow:Node variant="tinted" tone="success" title="Warning / Feedback" subtitle="Continue current run" />
    <Flow:Node variant="tinted" tone="warning" title="Scoped Failure" subtitle="Stop minimal blast radius" />
  </Flow:Split>
  <Flow:Split from={1}>
    <Flow:Node variant="outlined" title="Run Failed" subtitle="Session stays usable" />
    <Flow:Node variant="tinted" tone="danger" title="Session Blocked" subtitle="Only when unsafe to continue" />
  </Flow:Split>
</Flow>
```

## Inline Visuals Inside Markdown Tables (No Fence)

Embed static `<Mock>`, `<svg>`, `<Progress>`, `<Badge>`, or `<Icon>` directly inside Markdown table cells on a single line with literal props only:

```markdown
| Layout | Schematic | Readiness | Status |
|---|---|---|---|
| Inspector | <Mock w={104} h={38}><Mock:Row><Mock:Cell w={28} tone="band" /><Mock:Box tone="soft" label="Stream" /></Mock:Row></Mock> | <Progress value={90} tone="success" /> | <Badge tone="success">shipped</Badge> |
```
