# Explanatory Visual Primitives

Zero-coordinate components for metrics, comparisons, schedules, and structured flows. You declare the data and hierarchy; the host renders aligned layouts using `@lody/ui` tokens across light and dark themes.

## `Stat`

KPI or metric card for headline numbers, ratios, and optional progress meters. Combine multiple `<Stat>` cards inside `<Grid>` for a bento summary.

- `label`: muted top title
- `value`: prominent tabular-numeral figure (string or number)
- `tone`: `'neutral'` (default) | `'success'` | `'warning'` | `'danger'` | `'accent'`
- `caption`: muted bottom footnote
- `progress`: optional numeric progress value rendered as a bar between `value` and `caption`
- `max`: upper bound for `progress` (default `100`)
- `progressTone`: `'running'` | `'neutral'` | `'success'` | `'warning'` | `'danger'` (defaults to `tone`)
- `span`: column span when placed inside `<Grid>`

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

Horizontal single-series or paired comparison bar chart with optional dot legend and value readouts.

- `title` / `subtitle` / `caption`: optional card header and footer note
- `series`: `Array<string | { key?: string; label: string; tone?: 'slate' | 'teal' | 'accent' | 'success' | 'warning' | 'danger' | 'neutral' }>`
- `items`: `Array<{ label: string; subtitle?: string; value?: number; values?: number[] | Record<string, number>; tone?: SeriesTone }>`
- `max`: upper scale bound (default `100`, automatically expands if an item exceeds it)
- `showValues`: boolean — display numeric labels beside bars (defaults to `true` when `unit` is set, `false` otherwise)
- `unit`: optional suffix appended to shown values (e.g. `'%'`, `' ms'`)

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
    { label: 'Model & credential management', values: [90, 70] },
    { label: 'Multi-agent collaboration', values: [90, 60] },
    { label: 'Persistence & recovery', values: [100, 60] },
    { label: 'Extension & plugin hooks', values: [90, 40] },
  ]}
/>
```

## `Timeline`

Gantt and critical-path schedule with column gridlines, multi-track ranges, and dashed vertical milestones.

- `title` / `subtitle` / `caption`: optional card header and footer note
- `columns`: ordered axis tick labels (e.g. `['12/1', '12/2', '12/3', ...]`)
- `rows`: `Array<{ label: string; subtitle?: string; start: string | number; end: string | number; tone?: 'slate' | 'teal' | 'accent' | 'success' | 'warning' | 'danger' | 'neutral'; badge?: string }>` — `start` and `end` accept either a column label string or a 0-based fractional index
- `milestones`: `Array<{ at: string | number; label?: string; tone?: SeriesTone }>` — dashed vertical marker line with diamond indicator

```genui
<Timeline
  title="GA Critical Path"
  columns={['12/1', '12/2', '12/3', '12/4', '12/5', '12/6', '12/7', '12/8']}
  rows={[
    { label: 'Track A', subtitle: 'Runtime packaging', start: '12/1', end: '12/3', tone: 'slate' },
    { label: 'Track B', subtitle: 'Control RPC', start: '12/1', end: '12/4', tone: 'slate' },
    { label: 'Track C', subtitle: 'Sandbox / E2E', start: '12/1', end: '12/6', tone: 'slate' },
    { label: 'Integration', subtitle: 'Cross-repo wiring', start: '12/3', end: '12/6', tone: 'teal' },
    { label: 'Dogfood', subtitle: 'Live validation', start: '12/5', end: 6.7, tone: 'teal' },
  ]}
  milestones={[{ at: '12/8', label: 'GA', tone: 'teal' }]}
  caption="Independent workstreams feed into integration and dogfooding incrementally."
/>
```

## `Flow`, `Flow:Node`, `Flow:Arrow`, `Flow:Split`

Structured vertical flows, error propagation chains, evolution cards, and clean 1–2 level decision splits. Use ```` ```mermaid ```` instead when the graph has cycles, cross-edges, or many hops.

- **`Flow`**: framed root container (`title`, `subtitle`, `caption`, `gap` — use `gap={0}` for flush orthogonal decision trees)
- **`Flow:Node`**: stage block
  - `title` / `subtitle` / `note`: centered or left-aligned heading stack
  - `items`: `string[]` rendered as a hairline-separated vertical list (automatically aligns start and uses `outlined` unless overridden)
  - `variant`: `'plain'` | `'subtle'` (default) | `'outlined'` | `'tinted'`
  - `tone`: `'neutral'` (default) | `'success'` | `'warning'` | `'danger'` | `'accent'`
  - `align`: `'center'` | `'start'`
  - `width`: `'full'` (default) | `'auto'` (centered natural-width node for flowchart heads)
- **`Flow:Arrow`**: centered down connector with optional `label`, `tone`, and `variant` (`'arrow'` default | `'line'` flush vertical stem)
- **`Flow:Split`**: equal-width branch grid (`cols`, `gap`, `labels`, `connector`, `from`) — passing `labels` (e.g. `['No', 'Yes']`), `connector`, or `from` (`0`..`cols-1` / `'left'` / `'right'`) draws orthogonal elbow lines; `from` originates the top stem beneath a specific column in the previous row so a lower full-width split stays aligned with the columns above

### Linear Propagation Chain

```genui
<Flow subtitle="Previous error propagation">
  <Flow:Node variant="subtle" title="State Owner" />
  <Flow:Arrow />
  <Flow:Node variant="subtle" title="Context XML Rendering" />
  <Flow:Arrow />
  <Flow:Node variant="subtle" title="Invalid / Duplicate Entry" />
  <Flow:Arrow tone="danger" />
  <Flow:Node variant="outlined" tone="danger" title="Entire Run Failed" />
</Flow>
```

### Evolution Split with Parallel Lists

```genui
<Flow title="Plugin System Evolution">
  <Flow:Node variant="plain" title="Early Exploration" subtitle="Extensible agent workspace" />
  <Flow:Arrow />
  <Flow:Node
    variant="outlined"
    title="Initial Plugin Platform"
    subtitle="Dynamic code · SDK · Runtime · Distribution · Trust"
  />
  <Flow:Arrow label="Architecture convergence" />
  <Flow:Split>
    <Flow:Node
      title="Internal Extensions"
      items={['Static registration', 'UI extension points', 'Domain RPC', 'Internal decoupling']}
    />
    <Flow:Node
      title="Portable Workflows"
      items={['Roles', 'Prompt shortcuts', 'Schedules', 'Community sharing']}
    />
  </Flow:Split>
  <Flow:Node variant="subtle" subtitle="MCP / ACP continue to own external execution capabilities" />
</Flow>
```

### Decision Tree with Orthogonal Branches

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

## Illustrated Concept Lists (`Row` + `Code` + Miniature `<svg>`)

Pair `<Row wrap={false} gap={16} align="center">` with a fixed-size schematic `<svg width="72" height="52">` and `<Code>` pills inside a `<Card>` to explain discrete modes or concepts side by side:

```genui
<Card>
  <Column gap={12}>
    <Row wrap={false} gap={16} align="center">
      <svg viewBox="0 0 72 48" width="72" height="48" role="img" aria-label="Isolated sessions">
        <rect x="4" y="14" width="18" height="28" rx="3" fill="currentColor" fill-opacity="0.08" stroke="currentColor" stroke-opacity="0.35" />
        <rect x="27" y="14" width="18" height="28" rx="3" fill="currentColor" fill-opacity="0.08" stroke="currentColor" stroke-opacity="0.35" />
        <rect x="50" y="14" width="18" height="28" rx="3" fill="currentColor" fill-opacity="0.08" stroke="currentColor" stroke-opacity="0.35" />
        <line x1="13" y1="4" x2="13" y2="11" stroke="currentColor" stroke-opacity="0.45" />
        <line x1="36" y1="4" x2="36" y2="11" stroke="currentColor" stroke-opacity="0.45" />
        <line x1="59" y1="4" x2="59" y2="11" stroke="currentColor" stroke-opacity="0.45" />
      </svg>
      <Column gap={4} flex={1}>
        <Row><Code>new_session</Code></Row>
        <Text muted>Creates a fresh session on every trigger (default).</Text>
      </Column>
    </Row>
    <Divider />
    <Row wrap={false} gap={16} align="center">
      <svg viewBox="0 0 72 48" width="72" height="48" role="img" aria-label="Dedicated session">
        <rect x="14" y="14" width="44" height="28" rx="4" fill="currentColor" fill-opacity="0.08" stroke="currentColor" stroke-opacity="0.35" />
        <rect x="20" y="21" width="24" height="4" rx="2" fill="currentColor" fill-opacity="0.3" />
        <rect x="20" y="29" width="32" height="4" rx="2" fill="currentColor" fill-opacity="0.2" />
        <line x1="26" y1="4" x2="36" y2="12" stroke="currentColor" stroke-opacity="0.45" />
        <line x1="46" y1="4" x2="36" y2="12" stroke="currentColor" stroke-opacity="0.45" />
      </svg>
      <Column gap={4} flex={1}>
        <Row><Code>own_session</Code></Row>
        <Text muted>Reuses one dedicated session owned by the schedule.</Text>
      </Column>
    </Row>
  </Column>
</Card>
```

## Inline Visuals Inside Markdown Tables (No Fence)

When a standard Markdown comparison table benefits from miniature wireframes, vector diagrams, or progress bars, embed static `<Mock>`, `<svg>`, `<Progress>`, `<Badge>`, or `<Icon>` tags directly inside table cells on a single line with literal props only (strings, numbers, booleans — no `{expr}` or state):

```markdown
| Layout | Schematic | Readiness | Status |
|---|---|---|---|
| Inspector | <Mock w={104} h={38}><Mock:Row><Mock:Cell w={28} tone="band" /><Mock:Box tone="soft" label="Stream" /></Mock:Row></Mock> | <Progress value={90} tone="success" /> | <Badge tone="success">shipped</Badge> |
| Append Turn | <svg viewBox="0 0 64 32" width="64" height="32"><rect x="10" y="4" width="44" height="24" rx="4" fill="currentColor" fill-opacity="0.08" stroke="currentColor" stroke-opacity="0.35" /><rect x="16" y="18" width="28" height="4" rx="2" fill="#2a9d8f" /></svg> | <Progress value={60} tone="running" /> | <Badge tone="running">beta</Badge> |
```
