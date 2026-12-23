---
name: genui
description: Author `genui` fenced blocks — visual explainers (KPIs, comparison bars, Gantt timelines, evolution/decision flows, spatial wireframes, custom SVG) and stateful interactive tools inside chat answers — plus inline `<Badge>`, `<Icon>`, `<Progress>`, `<Mock>`, and `<svg>` tags directly in ordinary Markdown prose and table cells. Read a reference file only for the component families you use.
---

# GenUI Surface Authoring

## 1. Pragmatics & Genre Selection

Default to ordinary Markdown for plain narrative prose. Reach for GenUI whenever a visual structure, metric hierarchy, timeline, comparison, schematic, or live parameter explorer communicates faster than paragraphs:

| Communicative intent | Form | Rationale |
|---|---|---|
| Plain narrative, simple lists, dense tabular records | **Markdown prose or table** | Lowest scan cost; never wrap plain narrative prose in a `<Card>` |
| Status, progress bar, mini wireframe, or mini SVG inside a sentence or **Markdown table cell** | **Inline `<Badge>` / `<Icon>` / `<Progress>` / `<Mock>` / `<svg>`** | Static literal props directly in Markdown (no fence required) |
| Headline KPIs, pass ratios, quota/coverage summary | **`<Grid>` + `<Stat>`** in ```` ```genui ```` | High-signal bento cards with tabular figures and optional progress bars |
| Relative scores, capability gaps, paired comparisons | **`<BarChart>`** in ```` ```genui ```` | Zero-coordinate single or grouped horizontal bars with legend |
| Schedules, parallel workstreams, critical path & milestones | **`<Timeline>`** in ```` ```genui ```` | Aligned column grid, range bars, and dashed milestone markers |
| Linear propagation chains, architecture evolution, 1–2 level decision trees | **`<Flow>`** (`Flow:Node`, `Flow:Arrow`, `Flow:Split`) in ```` ```genui ```` | Semantic surfaces, inline lists, and flush orthogonal branch splits |
| Complex directed graphs, cycles, sequence diagrams, state machines | ```` ```mermaid ```` | Automatic graph routing when edges cross or span many hops |
| Spatial containment, UI wireframes, layered module boundaries (*what lives inside what*) | **`<Mock>`** in ```` ```genui ```` | Flex layout computes aligned greyscale schematics without manual coordinates |
| Custom geometry, plots, miniature schematic concept rows | **`<svg>`** (optionally inside `<Row wrap={false}>` with `<Code>`) in ```` ```genui ```` | Confined vector primitives with explicit coordinates |
| Multi-variable calculator / trade-off explorer, tabbed views, or prompt dispatcher | **`{@state}` + controls / `<Tabs>`** in ```` ```genui ```` | Reader manipulation computes live derived numbers or dispatches `lody.sendPrompt(...)` |

**Interactive restraint**: Emit stateful controls only when changing parameters produces live derived insight (capacity/cost/latency explorers) or configures an actionable `lody.sendPrompt(...)` turn. Never invent decorative toy counters when prose or a static visual explains the concept directly.

## 2. Copy-Ready Visual Patterns

These zero-coordinate primitives need no `{@state}` and adapt automatically to light and dark themes.

### KPI Bento (`Grid` + `Stat`)

```genui
<Grid cols={2} gap={12}>
  <Stat label="E2E Journeys" value="20 / 20" tone="success" caption="Passing in PR report" />
  <Stat label="Domain Coverage" value="8 / 8" caption="Defined areas" />
  <Stat span={2} label="Release Gate Coverage" value="1 / 20" progress={1} max={20} progressTone="warning" caption="Only ACP gate runs automatically." />
</Grid>
```

### Paired Comparison Bars (`BarChart`)

```genui
<BarChart
  title="Runtime Capability vs. Exposure"
  subtitle="Qualitative assessment"
  series={[{ label: 'Runtime', tone: 'slate' }, { label: 'Product UI', tone: 'teal' }]}
  items={[
    { label: 'Session execution', values: [100, 90] },
    { label: 'Multi-agent collab', values: [90, 60] },
    { label: 'Extension hooks', values: [90, 40] },
  ]}
/>
```

### Gantt / Critical Path (`Timeline`)

```genui
<Timeline
  title="Release Critical Path"
  columns={['12/1', '12/2', '12/3', '12/4', '12/5']}
  rows={[
    { label: 'Track A', subtitle: 'Runtime', start: '12/1', end: '12/3', tone: 'slate' },
    { label: 'Integration', subtitle: 'Cross-repo', start: '12/2', end: '12/4', tone: 'teal' },
  ]}
  milestones={[{ at: '12/5', label: 'GA', tone: 'teal' }]}
  caption="Tracks merge incrementally ahead of GA."
/>
```

### Structured Flow & Orthogonal Decision Tree (`Flow`)

Use `<Flow>` with default spacing for linear error chains and evolution cards (`Flow:Node` + `Flow:Arrow` + `Flow:Split`), or `gap={0}` + `width="auto"` + `variant="line"` + `from={colIndex}` for flush orthogonal decision trees:

```genui
<Flow gap={0}>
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

### Inline Visuals in Ordinary Markdown & Table Cells (No Fence)

Static `<Badge>`, `<Icon>`, `<Progress>`, `<Mock>` (with `Mock:*` children), and `<svg>` (with whitelisted SVG children) work directly inside ordinary Markdown sentences and GFM table cells — literal props only (strings, numbers, booleans; no `{expr}`, state, or events):

```markdown
| Mode | Preview | Coverage | Status |
|---|---|---|---|
| Split pane | <Mock w={96} h={36}><Mock:Row><Mock:Cell w={26} tone="band" /><Mock:Box tone="soft" label="Main" /></Mock:Row></Mock> | <Progress value={90} tone="success" /> | <Badge tone="success">ready</Badge> |
| Append | <svg viewBox="0 0 64 32" width="64" height="32"><rect x="10" y="4" width="44" height="24" rx="4" fill="currentColor" fill-opacity="0.08" stroke="currentColor" stroke-opacity="0.35" /><rect x="16" y="18" width="28" height="4" rx="2" fill="#2a9d8f" /></svg> | <Progress value={45} tone="warning" /> | <Icon name="triangle-alert" color="warning" /> |
```

Keep each inline `<Mock>` or `<svg>` inside a Markdown table cell on a single line with explicit `w`/`h` (or `width`/`height`) so it sizes cleanly inside the cell.

## 3. Grammar, State & Interactive Surfaces

A ```` ```genui ```` surface has two parts: optional top-level `{@state}` declarations followed by a standard React-style JSX view.

- **State bindings**: `{@state const [x, setX] = useState(init)}` appears at the top of the fence before markup, never inside tags or callbacks. Initializers run once per surface slot in top-to-bottom order; `setX(next)` and `setX((prev) => next)` re-evaluate the view.
- **Standard JSX expressions**: `{expr}` holes follow React JSX rules — inline spaces around `{expr}` are preserved (`<Text>Budget: {ms} ms</Text>`), booleans/`null`/`undefined` render nothing (`{warn && <Badge tone="warning">High</Badge>}`), and ternaries or `list.map((item) => <Badge key={item}>{item}</Badge>)` compose elements directly.
- **Confined JavaScript**: `{expr}` evaluates pure expressions (`Math`, `JSON`, `Number`, `String`, `Boolean`, `Array`, `Object`, array methods, arrow callbacks, state setters, `lody.*`). Ambient globals (`window`, `fetch`, `document`), `import`, and `async` do not exist.
- **The catalog is the whole vocabulary**: only the tags listed in §5 render. Raw HTML (`<div>`, `<span>`, `<strong>`) and invented names render as inline `<Tag>` placeholders. Props outside a tag's catalog entry are ignored, and callback props use exact names (`onClick` on `Button`, `onChange` on `Slider`, `onValueChange` on `Input` / `Select` / `Tabs`, `onCheckedChange` on `Checkbox` / `Switch`).
- **Bounded surfaces**: every committed state write re-evaluates every expression in the surface, so keep interactive tools compact.

Every tag belongs to one of **four lexical namespaces**:

1. **UI, Layout & Feedback (`PascalCase`)**: `Card`, `Grid`, `Box`, `Row`, `Column`, `Divider`, `Spacer`, `Text`, `Code`, `Heading`, `Badge`, `Progress`, `Alert`, `Tabs`, `Tabs:Panel`, `Icon`, `Button`, `Input`, `Checkbox`, `Switch`, `Select`, `Slider`.
2. **Explanatory Visuals (`PascalCase` + `Flow:*`)**: `Stat`, `BarChart`, `Timeline`, `Flow`, `Flow:Node`, `Flow:Arrow`, `Flow:Split`.
3. **Spatial Wireframe DSL (`Mock` + `Mock:*`)**: `Mock`, `Mock:Col`, `Mock:Row`, `Mock:Box`, `Mock:Cell`, `Mock:Lines`.
4. **Confined Vector Primitives (lowercase SVG + `svg:text`)**: `svg`, `g`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `path`, plus `svg:text` and `svg:tspan` (never `<Text>` inside `<svg>`).

Compact stateful surface with live derived readout and `lody.sendPrompt`:

```genui
{@state const [shards, setShards] = useState(4)}
{@state const [replicas, setReplicas] = useState(true)}
<Card title="Cluster Sizing Estimator">
  <Column gap={8}>
    <Row>
      <Text muted>Shards</Text>
      <Slider value={shards} min={1} max={12} onChange={(n) => setShards(n)} />
      <Badge tone={shards * (replicas ? 2 : 1) > 12 ? 'warning' : 'success'}>
        {shards * (replicas ? 2 : 1)} nodes
      </Badge>
    </Row>
    <Row gap={10}>
      <Switch checked={replicas} onCheckedChange={(v) => setReplicas(v)} />
      <Text muted>HA replica · {shards * (replicas ? 2 : 1) * 80} GB NVMe</Text>
      <Spacer />
      <Button
        variant="primary"
        size="small"
        onClick={() => lody.sendPrompt(`Generate Terraform for ${shards} shards (HA=${replicas})`)}
      >
        Draft Terraform
      </Button>
    </Row>
  </Column>
</Card>
```

## 4. Spatial Schematics & Wireframes (`Mock`)

`Mock` compiles nested declarative containers into a crisp greyscale SVG schematic:

- **Auto-sized canvas by default**: omit `w` and `h` on standalone architecture diagrams (`480` wide, intrinsic height). Pass explicit `w` and `h` (e.g. `<Mock w={120} h={44}>`) when framing a viewport or embedding inside a table cell.
- **Splitting space**: omit `w`/`h`/`flex` for equal split, use `flex={2}` for ratios, and reserve `w={px}` / `h={px}` for fixed chrome strips.
- **5-step greyscale tones**: `deep` (`.50` focal bar) · `mid` (`.30` peer modules) · `band` (`.16` shared layer/sidebar) · `soft` (`.09` secondary panel) · `faint` (`.05` + dashed external boundary).

```genui
<Mock>
  <Mock:Row>
    <Mock:Box tone="mid" label="Desktop App" sub="Electron shell" />
    <Mock:Box tone="mid" label="CLI & MCP" sub="Local daemon" />
    <Mock:Box tone="mid" label="Mobile" sub="iOS & Android" />
  </Mock:Row>
  <Mock:Box tone="band" label="Platform Contracts & Shared UI Catalog" />
  <Mock:Row>
    <Mock:Box flex={2} tone="soft" label="Local Engine" sub="SQLite WAL + Loro CRDT" hint="Offline-capable" />
    <Mock:Box flex={1} tone="faint" label="Cloud Relay" sub="Optional E2EE sync" hint="Zero-knowledge" />
  </Mock:Row>
</Mock>
```

## 5. Catalog Index & References

The catalog is the whole vocabulary: any tag missing from this index does not exist. Pick the family by intent, then read only the reference you need for its full prop contract.

**Layout, surfaces & typography** — cards, grids, semantic boxes, flex rows/columns, prose, notices, tabs

| Tag | Use when | Key props |
|---|---|---|
| `Card` | Grouping a coherent tool, visual, or structured summary; never wrap plain prose | `title`, `subtitle`, `caption`, `padding`, `span` |
| `Grid` | Multi-column equal-height bento cards or parallel panels | `cols` (`1`–`6`), `gap`, `align` |
| `Box` | Nestable semantic surface, banner, or callout block inside a card | `variant` (`subtle`/`outlined`/`tinted`), `tone`, `padding`, `align`, `flex`, `span` |
| `Row` / `Column` | Horizontal / vertical flex layout | `gap`, `align`, `justify`, `wrap` (on `Row`), `flex`, `span` |
| `Divider` / `Spacer` | Separating stacked sections / pushing siblings to opposite edges | `size` (on `Spacer`) |
| `Text` / `Heading` | Body copy / section title (`h1`–`h6`, prefer `4` in cards) | `muted`, `size`, `weight`, `tone`, `align`, `tabular` / `level`, `align` |
| `Code` | Inline monospace identifier pill inside a `genui` surface | — |
| `Badge` | Semantic status pill; also inline in Markdown prose & table cells | `tone`: `neutral` \| `success` \| `warning` \| `danger` \| `running` |
| `Progress` | Completion or quota progress bar; also inline in Markdown table cells | `value`, `max`, `label`, `showValue`, `tone` |
| `Alert` | Tinted status notice with semantic mark | `tone`, `title` |
| `Tabs` | Segmented tab strip switching parallel panels | `defaultValue`, `value`, `onValueChange(v)`, `size`, `stretch`; children `Tabs:Panel` (`value`, `label`) |
| `Icon` | Lucide glyph (14px default); also inline in Markdown prose & table cells | `name` (kebab-case), `size`, `color` |

**Explanatory visuals** — zero-coordinate metrics, comparisons, timelines, and structured flows

| Tag | Use when | Key props |
|---|---|---|
| `Stat` | KPI / ratio card with large tabular figure and optional progress bar | `label`, `value`, `tone`, `caption`, `progress`, `max`, `progressTone`, `span` |
| `BarChart` | Single or paired horizontal comparison bars with legend | `title`, `subtitle`, `caption`, `series`, `items`, `max`, `showValues`, `unit` |
| `Timeline` | Gantt / critical-path schedule with date columns and milestones | `title`, `subtitle`, `caption`, `columns`, `rows`, `milestones` |
| `Flow` | Linear chains, evolution cards, and flush orthogonal decision trees | `title`, `subtitle`, `caption`, `gap`; children `Flow:Node`, `Flow:Arrow`, `Flow:Split` |

**Controls** — stateful inputs bound to `{@state}` through exact callback props

| Tag | Use when | Key props |
|---|---|---|
| `Button` | Reset, apply, or trigger a `lody.*` host action (`sendPrompt`, `fillPrompt`, `copy`, `openFile`, `openSession`, `openToday`, `downloadText`, `toast`) | `onClick`, `variant`, `size`, `disabled` |
| `Input` | Single-line text entry or filter | `value`, `onValueChange(v)`, `placeholder`, `disabled` |
| `Checkbox` / `Switch` | Confirmation or multi-item toggle / instant mode switch | `checked`, `onCheckedChange(v)`, `disabled` |
| `Select` | One choice from a short list | `items`, `value`, `onValueChange(v)`, `placeholder`, `disabled` |
| `Slider` | Numeric parameter with live readout | `value`, `min`, `max`, `step`, `onChange(n)`, `disabled` |

**Spatial & vector** — wireframes and custom geometry (fenced or inline in Markdown tables)

| Tag | Use when | Key props |
|---|---|---|
| `Mock` | Wireframes and layered architecture; also inline in Markdown table cells | `w`, `h`, `pad`, `gap`; children `Mock:Col`, `Mock:Row`, `Mock:Box`, `Mock:Cell`, `Mock:Lines` |
| `svg` | Charts, gauges, miniature illustrations; also inline in Markdown table cells | `viewBox`, `width`, `height`; children `g`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `path`, `svg:text`, `svg:tspan` |

Read on demand for the component families in use:

- [visuals](references/visuals.md) — `Stat`, `BarChart`, `Timeline`, `Flow` (`Flow:Node`, `Flow:Arrow`, `Flow:Split`), illustrated concept lists, inline table visuals.
- [layout-text](references/layout-text.md) — `Card`, `Grid`, `Box`, `Row`, `Column`, `Divider`, `Spacer`, `Text`, `Code`, `Heading`, `Badge`, `Progress`, `Alert`, `Tabs`, `Icon`.
- [controls](references/controls.md) — `Button`, `Input`, `Checkbox`, `Switch`, `Select`, `Slider`.
- [svg](references/svg.md) — `mermaid` vs `Mock` vs `svg`, proportional measurement, greyscale hierarchy, worked schematics.
- [expressions](references/expressions.md) — JSX expressions, conditionals, list mapping, state persistence, `lody.*` capabilities.

## 6. Before You Emit

Nothing validates the fence before it renders. Compiler and render diagnostics — unknown tags, malformed markup or state, evaluation errors — are reported back to you as a host-generated note appended to the execution prompt of your next turn (only after a settled fence from the rendering client, never while streaming). Failures without diagnostics (invented props, mismatched callback names, `<Text>` inside `<svg>`) do not trigger that loop, so check:

- **Catalog tags only**: every tag is in §5.
- **Exact prop & callback names**: `onClick` (`Button`), `onChange` (`Slider`), `onValueChange` (`Input`/`Select`/`Tabs`), `onCheckedChange` (`Checkbox`/`Switch`).
- **Inline Markdown tags**: only `Badge`, `Icon`, `Progress`, `Mock` (`Mock:*`), and `svg` (SVG whitelist) with literal props only; keep table-cell `<Mock>` / `<svg>` single-line with explicit dimensions.
- **Vector text**: inside `<svg>`, always use `<svg:text>` / `<svg:tspan>`.
- **Well-formed markup**: close every tag, match every namespaced tag, and keep `{@state}` declarations at the top of fenced blocks only.
