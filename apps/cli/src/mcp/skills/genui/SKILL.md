---
name: genui
description: Author `genui` fenced blocks — interactive tools (derived calculations, sliders, segmented controls, filters, tables, bar/line/pie charts, host actions) and visual explainers (KPIs, timelines, flows, wireframes, custom SVG) inside chat answers — plus inline `<Badge>`, `<Icon>`, `<Progress>`, `<Mock>`, and `<svg>` tags in ordinary Markdown.
---

# GenUI Surface Authoring

Emit ```` ```genui ```` fences whenever live parameter exploration, interactive filtering, charts, KPIs, timelines, flows, or schematics communicate faster than prose. Keep ordinary narrative explanations and static tables in plain Markdown.

## 1. End-to-End Exemplars

### Interactive Workbench (Standard JS + Controls + `Chart` + `Table` + `lody.*`)

```genui
const PLANS = [
  { value: 'starter', label: 'Starter', price: 24 },
  { value: 'pro', label: 'Pro', price: 68 },
  { value: 'scale', label: 'Scale', price: 180 },
]
const [plan, setPlan] = useState('pro')
const [seats, setSeats] = useState(8)
const [annual, setAnnual] = useState(true)
const active = PLANS.find((p) => p.value === plan) ?? PLANS[0]
const months = annual ? 10 : 12
const annualTotal = active.price * months * seats
const comparison = PLANS.map((p) => ({ name: p.label, cost: p.price * months * seats }))

<Card
  title="Team Capacity & Cost Estimator"
  subtitle="Adjust tier, seats, and billing cycle — charts and totals update locally."
>
  <Column gap={12}>
    <Row justify="between" align="center">
      <SegmentedControl value={plan} onChange={setPlan} options={PLANS} />
      <Badge tone={annual ? 'success' : 'neutral'}>{annual ? '2 months free' : 'Monthly'}</Badge>
    </Row>
    <Slider label="Seats" value={seats} min={1} max={50} onChange={setSeats} />
    <Switch checked={annual} onChange={setAnnual}>Annual billing</Switch>
    <Grid cols={2} gap={12}>
      <Stat label="Annual Total" value={`$${annualTotal.toLocaleString()}`} tone="accent" />
      <Stat label="Per Seat / mo" value={`$${Math.round(annualTotal / 12 / seats)}`} caption={`${seats} seats · ${active.label}`} />
    </Grid>
    <Chart
      type="bar"
      xKey="name"
      series={[{ dataKey: 'cost', label: 'Annual Cost', valuePrefix: '$' }]}
      data={comparison}
    />
    <Table compact>
      <Table:Row header>
        <Table:Cell>Tier</Table:Cell>
        <Table:Cell align="end">Unit / mo</Table:Cell>
        <Table:Cell align="end">Annual ({seats} seats)</Table:Cell>
      </Table:Row>
      {PLANS.map((p) => (
        <Table:Row key={p.value} selected={p.value === plan} onClick={() => setPlan(p.value)}>
          <Table:Cell><Text weight="medium">{p.label}</Text></Table:Cell>
          <Table:Cell align="end"><Text tabular>${p.price}</Text></Table:Cell>
          <Table:Cell align="end"><Text tabular>${(p.price * months * seats).toLocaleString()}</Text></Table:Cell>
        </Table:Row>
      ))}
    </Table>
    <Row justify="end" gap={8}>
      <Button variant="ghost" size="small" onClick={() => { setPlan('pro'); setSeats(8); setAnnual(true); }}>
        Reset
      </Button>
      <Button
        variant="primary"
        size="small"
        onClick={() => lody.sendPrompt(`Prepare a ${active.label} plan rollout for ${seats} seats (annual=${annual}, total=$${annualTotal}).`)}
      >
        Draft Proposal
      </Button>
    </Row>
  </Column>
</Card>
```

### Engineering Visuals (`Grid` + `Stat` + `Flow` + Inline Markdown Tags)

```genui
<Column gap={12}>
  <Grid cols={2} gap={12}>
    <Stat label="E2E Journeys" value="20 / 20" tone="success" caption="Passing in PR report" />
    <Stat label="Release Gate" value="1 / 20" progress={1} max={20} progressTone="warning" caption="ACP gate automated" />
  </Grid>
  <Flow title="Failure Containment" gap={0}>
    <Flow:Node width="auto" variant="subtle" title="Internal Failure" />
    <Flow:Arrow variant="line" />
    <Flow:Node width="auto" variant="outlined" title="Affects execution correctness?" />
    <Flow:Split labels={['No', 'Yes']}>
      <Flow:Node variant="tinted" tone="success" title="Warning / Feedback" subtitle="Continue current run" />
      <Flow:Node variant="tinted" tone="warning" title="Scoped Failure" subtitle="Stop minimal blast radius" />
    </Flow:Split>
  </Flow>
</Column>
```

Static `<Badge>`, `<Icon>`, `<Progress>`, `<Mock>` (`Mock:*`), and `<svg>` also work inline in ordinary Markdown prose and table cells (literal props only, single line per cell):

```markdown
| Mode | Preview | Coverage | Status |
|---|---|---|---|
| Split pane | <Mock w={96} h={36}><Mock:Row><Mock:Cell w={26} tone="band" /><Mock:Box tone="soft" label="Main" /></Mock:Row></Mock> | <Progress value={90} tone="success" /> | <Badge tone="success">ready</Badge> |
```

## 2. Surface Contract

- **Standard JavaScript above JSX**:
  - `const [x, setX] = useState(init)` — host-owned interactive state. Use meaningful names (`budget`, `plan`, `query`): user-modified state slots are automatically forwarded to your next turn so follow-up questions reflect the reader's choices.
  - `const name = expr` or `function fn(a) { ... }` — static tables, derived calculations, pure formatters, and **local reusable components** (`function PlanTile({ plan }) { return <Box ... /> }` invoked as `<PlanTile plan={p} />`).
  - `useInterval(() => { ... }, running ? 500 : null)` — host-managed timer for play/pause simulations, steppers, and countdowns (pauses automatically when delay is `null`/`false`/`0`, cleared on unmount; cannot invoke `lody.*`).
- **Composable low-level layout, motion & interactivity**: `Box`, `Row`, `Column`, and `Card` accept full layout, surface, motion, and interaction props (`width`, `height`, `minWidth`, `maxWidth`, `maxHeight`, `gap`, `padding`, `paddingX`, `paddingY`, `background`, `radius`, `border`, `opacity`, `clip`, `scroll`, `position`, `top`/`right`/`bottom`/`left`/`inset`, `transform`, `transformOrigin`, `transition`, `selected`, `onClick`, `onMouseEnter`, `onMouseLeave`). `Badge` and SVG shapes accept `onClick`/`onMouseEnter`/`onMouseLeave`/`transition`; `<svg>` and SVG shapes also accept `onPointerDown`/`onPointerMove`/`onPointerUp` receiving `viewBox` `{ x, y, pressed }` coordinates for continuous dragging.
- **Uniform control API**: Every input control takes `value` (or `checked` on `Checkbox`/`Switch`), `onChange`, and `options` (`string[]` or `[{ value, label }]`). `Checkbox` and `Switch` take children or `label`; `Slider`, `NumberField`, `Input` (with `onSubmit` on Enter), `Textarea`, `Select`, and `RadioGroup` accept `label`.
- **Confined JS builtins**: Inline whitespace around `{expr}` is preserved; booleans/`null`/`undefined` render nothing; ternaries, `&&`, and `.map(...)` compose elements directly. Safe globals & constructors: `Math`, `JSON`, `Number`, `String`, `Boolean`, `Array` (`Array.from`, `.map`/`.filter`/`.find`/`.reduce`/`.sort`), `Object`, `Date`, `RegExp`, `Map`, `Set`, `Intl` (`NumberFormat`, `DateTimeFormat`, `RelativeTimeFormat`), `URLSearchParams`, `encodeURIComponent`, `decodeURIComponent`. No `window`, `document`, `fetch`, `import`, or `async`.
- **Host actions (`lody.*`, event handlers only)**: `lody.sendPrompt(text)`, `lody.fillPrompt(text)`, `lody.copy(text)`, `lody.openFile(path, { line, endLine })`, `lody.openSession(target)`, `lody.openToday(target?)`, `lody.openConnectorSetup({ pluginId, mode?, connectionId?, botId? })`, `lody.downloadText(filename, content)`, `lody.toast(message, tone?)`.
- **Genre & restraint**: Use plain Markdown for narrative prose and static tables, ```` ```mermaid ```` for complex directed/cyclic/sequence graphs, and stateful controls only when changing parameters computes live derived insight or configures a real follow-up action.

## 3. Catalog Index

Only tags in this index exist (raw HTML like `<div>` or `<span>` renders as a placeholder).

**Layout, surfaces & disclosure**

| Tag | Purpose | Key props |
|---|---|---|
| `Card` | Framed tool or visual container (never wrap plain prose) | `title`, `subtitle`, `caption`, `selected`, `onClick`, layout/surface props |
| `Grid` | Responsive equal-width grid (collapses on narrow panes) | `cols` (`1`–`6`), `gap`, `align` |
| `Box` | Composable layout/surface primitive (custom bars, tiles, heatmaps, overlays, scroll boxes) | `variant` (`subtle`/`outlined`/`tinted`/`plain`), `tone`, `direction`, `width`, `height`, `maxHeight`, `gap`, `padding`, `background`, `radius`, `border`, `clip`, `scroll`, `position`, `top`/`left`/`right`/`bottom`, `opacity`, `transform`, `transformOrigin`, `transition`, `selected`, `onClick`, `onMouseEnter`, `flex`, `span` |
| `Row` / `Column` | Horizontal / vertical flex layout (also interactive & sizable) | `gap`, `align`, `justify`, `wrap` (`Row`), `width`, `height`, `padding`, `background`, `radius`, `border`, `clip`, `scroll`, `transform`, `transition`, `onClick`, `flex`, `span` |
| `Divider` / `Spacer` | Hairline separator / flex-grow push | `size` (`Spacer`) |
| `Text` / `Span` / `Heading` / `Code` / `Link` | Body copy (`inline` for mixed runs) / inline styled run / `h1`–`6` / inline code / safe external link | `inline`, `muted`, `size`, `weight`, `tone`, `align`, `tabular`, `italic`, `underline`, `strikethrough` / `level`, `align` / `href` |
| `List` + `List:Item` | Native bulleted, numbered, or unstyled list | `marker` (`bullet`/`number`/`none`), `gap`, `span` |
| `CodeBlock` / `Diff` | Copyable code block / inline word or line diff viewer | `code`, `language`, `title` / `before`, `after`, `title`, `mode` (`inline`/`lines`), `mono` |
| `Badge` / `Icon` / `Progress` | Status pill (`onClick` optional) / Lucide glyph / meter (also inline in Markdown) | `tone`, `onClick` / `name`, `size`, `color` / `value`, `max`, `label`, `showValue`, `tone` |
| `Alert` | Tinted semantic notice | `tone`, `title` |
| `Tabs` + `Tabs:Panel` | Segmented tab strip with panels | `defaultValue`, `value`, `onChange`, `size`, `stretch` / `value`, `label` |
| `Accordion` + `Accordion:Item` | Collapsible detail sections | `defaultValue`, `value`, `onChange`, `multiple` / `value`, `title`, `disabled` |
| `Table` + `Table:Row` + `Table:Cell` | Interactive or structured data table | `caption`, `compact`, `span` / `header`, `selected`, `onClick` / `align`, `width`, `header` |

**Controls** (all controlled via `value`/`checked` + `onChange`)

| Tag | Purpose | Key props |
|---|---|---|
| `Button` | Action or `lody.*` trigger | `onClick`, `variant` (`primary`/`secondary`/`ghost`/`destructive`/`link`), `size`, `block`, `disabled` |
| `SegmentedControl` | Compact single-choice pill/button bar | `options`, `value`, `onChange`, `size`, `block`, `disabled` |
| `Slider` | Numeric range with tabular readout | `value`, `onChange`, `min`, `max`, `step`, `label`, `unit`, `valuePrefix`, `showValue`, `disabled` |
| `NumberField` | Numeric stepper input (`−` / value / `+`) | `value`, `onChange`, `min`, `max`, `step`, `label`, `size`, `disabled` |
| `Select` | Dropdown single choice | `options`, `value`, `onChange`, `label`, `placeholder`, `disabled` |
| `RadioGroup` + `Radio` | Vertical or horizontal radio choices | `options`, `value`, `onChange`, `direction` (`col`/`row`), `label`, `disabled` / `value`, `label` |
| `Checkbox` / `Switch` | Boolean check / instant toggle (children or `label` clickable) | `checked`, `onChange`, `label`, `disabled` |
| `Input` / `Textarea` | Single-line (`text`/`number`/`search`, Enter `onSubmit`) / multi-line text | `value`, `onChange`, `onSubmit` (`Input`), `label`, `type` (`Input`), `rows` (`Textarea`), `placeholder`, `disabled` |

**Charts, explanatory visuals & vector schematics**

| Tag | Purpose | Key props |
|---|---|---|
| `Chart` | Responsive interactive bar, line, or donut pie chart | `type` (`bar`/`line`/`pie`), `data`, `xKey`, `series`, `title`, `subtitle`, `caption`, `height`, `showDots`, `valuePrefix`, `valueSuffix`, `selectedIndex`, `onSelect`, `span` |
| `Stat` | KPI / ratio card with optional progress meter | `label`, `value`, `tone`, `caption`, `progress`, `max`, `progressTone`, `span` |
| `BarChart` | Horizontal single or paired comparison bars | `title`, `subtitle`, `caption`, `series`, `items`, `max`, `showValues`, `unit` |
| `Timeline` | Gantt / critical-path schedule with milestones | `title`, `subtitle`, `caption`, `columns`, `rows`, `milestones` |
| `Flow` + `Flow:Node` / `Flow:Arrow` / `Flow:Split` | Linear chains, evolution cards, orthogonal decision trees | `title`, `subtitle`, `caption`, `gap`; node `title`/`subtitle`/`items`/`variant`/`tone`/`width`; split `labels`/`from` |
| `Mock` + `Mock:Col` / `Mock:Row` / `Mock:Box` / `Mock:Cell` / `Mock:Lines` | Auto-laid-out greyscale wireframes & layer diagrams (also inline) | `w`, `h`, `pad`, `gap`; box `label`/`sub`/`hint`/`tone`/`flex` |
| `svg` + `defs`/`linearGradient`/`radialGradient`/`stop`/`clipPath`/`marker`/`g`/`rect`/`circle`/`ellipse`/`line`/`polyline`/`polygon`/`path`/`svg:text`/`svg:tspan` | Confined interactive vector geometry (shapes accept `onClick`/`onMouseEnter`/`transition`; `<svg>` and shapes accept `onPointerDown`/`onPointerMove`/`onPointerUp` in `viewBox` `{ x, y, pressed }` coords; local `url(#id)` refs allowed; use `svg:text`, not `Text`) | `viewBox`, `width`, `height`, geometry, paint, gradients, markers, pointer/click events, `transition` |

## 4. Inline HTML Escape Hatch (`genui-html`)

Use ```` ```genui ```` by default — it streams progressively, renders native `@lody/ui` controls, and costs far fewer tokens. Emit a self-contained ```` ```genui-html ```` block **only** when the answer genuinely needs browser APIs outside declarative JSX: `<canvas>` pixel rendering, WebGL / 3D scenes, Web Audio synthesizers, or 60fps physics / particle simulations.

- **Zero-network sandbox**: Runs inside an opaque-origin `credentialless` iframe with `connect-src 'none'` and no external `<script src>` / CDN fetches. Keep HTML, CSS, and JS inline in a single self-contained document. Add a concise `<title>...</title>` for the frame header.
- **Shared host design tokens**: Lody injects live `--lody-*` CSS variables (`--lody-bg`, `--lody-surface`, `--lody-surface-secondary`, `--lody-text`, `--lody-text-muted`, `--lody-border`, `--lody-accent`, `--lody-on-accent`, `--lody-success`, `--lody-warning`, `--lody-danger`, `--lody-radius`, `--lody-font-sans`, `--lody-font-mono`) plus `color-scheme` and syncs light/dark theme changes live without reloading the canvas. Style against these variables on a transparent body so the widget blends naturally into the conversation.
- **Sizing & narrow bridge**: The host auto-sizes the frame height via `ResizeObserver` (`120`–`720` px); `100vh` and `innerHeight` are a fixed `280` px, not the frame height. Inside user-triggered click handlers, `window.lody.copy(text)`, `window.lody.sendPrompt(text)`, `window.lody.fillPrompt(text)`, and `window.lody.toast(msg, tone?)` are available. Never wrap ordinary HTML code examples in `genui-html`; use plain ```` ```html ```` for code snippets.

## 5. Detailed References (Read Only If Needed)

- [controls](references/controls.md) — worked patterns for `SegmentedControl`, `Slider`, `RadioGroup`, `Select`, `Input`, `Textarea`, `Checkbox`, `Switch`, `Button`.
- [visuals](references/visuals.md) — `Chart`, `Stat`, `BarChart`, `Timeline`, `Flow`, illustrated concept lists, inline table visuals.
- [layout-text](references/layout-text.md) — `Card`, `Grid`, `Box`, `Row`, `Column`, `Table`, `Accordion`, `Tabs`, `Alert`, `Progress`, `Badge`, `Icon`, typography.
- [expressions](references/expressions.md) — top-level JS state & derived bindings, confined JS subset, next-turn dirty state, `lody.*` capabilities.
- [svg](references/svg.md) — `Mock` greyscale proportions and confined `svg` vector primitives.
