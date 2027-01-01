---
name: genui
description: Render interactive `@lody/ui` controls, charts, schedules, carousels, images, grounded citations, workspace object chips, wireframes, and confined SVG directly inside Lody chat bubbles via `genui` fences, literal-prop inline Markdown tags, or `genui-html` canvases when visualization or interaction materially improves an in-chat answer (edit workspace files for requested project UI changes).
---

# GenUI Runtime, Data Grounding & Catalog Contract

```` ```genui ```` fences and literal-prop inline `<Badge>`, `<Icon>`, `<Progress>`, `<Kbd>`, `<Avatar>`, `<Citation>`, `<FileRef>`, `<SessionRef>`, `<TodayRef>`, `<Mock>` (`Mock:*`), and `<svg>` tags render directly inside Lody chat bubbles as native `@lody/ui` surfaces.

## 1. Expression & Operational Integrity

- **Marginal value & deliverable boundary**: Use GenUI when visualization or interaction materially improves in-chat understanding, comparison, or inspection, or when explicitly requested; prefer plain Markdown otherwise. Edit workspace files for requested project UI changes. External IM channels do not render `genui` or `genui-html` fences.
- **Local composition & complementary prose**: Keep the answer's natural structure and embed UI locally where helpful rather than wrapping the whole answer in an outer `Card` panel by default. Let UI carry the information it displays; use surrounding prose for complementary reasoning, trade-offs, or conclusions without repeating displayed values or explaining how to operate controls.
- **Interactive causality**: Bind every interactive control and its dependent output to shared state, or invoke the advertised `lody.*` action from a user event. Never emit decorative no-op controls. Name `useState` variables semantically (`budget`, not `v1`) because host follow-up notes report user-adjusted values under those names.
- **Operational honesty & host feedback**: Distinguish bubble-local `useState` state, unsubmitted drafts (e.g. `ScheduleGrid` `status: "proposed"`), and confirmed external mutations. Local controls never persist workspace or external changes; never claim an external mutation succeeded before an authorized operation confirms it. Treat host-reported dirty state as current user input and render diagnostics as feedback for correction.

## 2. Data Grounding, Missing Data & Media Provenance

- **Retrieved observations vs model estimates**: Populate entity attributes, file paths, session/Today IDs, external URLs, prices, and metrics from actual observations in context (workspace reads, command output, MCP tool replies, search results). When displaying model-derived estimates or projections, expose the underlying assumptions or formula explicitly.
- **Missing data is not negative evidence**: Render unavailable or unverified fields as `"—"` or an explicit unverified notice. Never fabricate plausible numbers to fill empty table cells or chart series, and never present missing evidence as a drawback of an option.
- **Single-record entity alignment**: Bind an entity's title, attributes, media, citation, and action (`SourceCard`, `Citation`, `FileRef`, `SessionRef`, `TodayRef`, `Link`, `lody.*`) from the same retrieved record so displayed content and click target never diverge:

```genui
const doc = { title: 'RFC 9110: HTTP Semantics', url: 'https://www.rfc-editor.org/rfc/rfc9110', meta: 'STD 97' }
<SourceCard index={1} title={doc.title} href={doc.url} meta={doc.meta} />
```
- **Verified entity media vs illustrative graphics**: Pass `src` or `image` to `<Image>`, `<Avatar>`, or `<SourceCard>` only when a verified URL, `/session-images/...` attachment, or base64 raster `data:image/*` was observed in context. Never guess external image URLs from memory; omit unavailable entity photos or draw explanatory schematics with `<svg>` / `<Mock>`.

## 3. Domain Quality Floors

- **Option, product, or architecture comparison**: Compare candidates across consistent, decision-relevant dimensions; separate missing measurements (`"—"`) from negative findings; make weights or thresholds adjustable when user preferences can flip the conclusion; keep each entity's identity, media, citation, and action aligned.
- **Schedules, itineraries & time planning**: State `timeZone`, chronological sequence, and transfer/buffer feasibility; distinguish `confirmed` arrangements from `proposed` drafts; expose overlapping time conflicts (`ScheduleGrid` packs concurrent lanes and flags non-`free` overlaps automatically when `detectConflicts !== false`).
- **Quantitative, financial & performance modeling**: State units on inputs and outputs, keep assumptions visible (inline or via `Popover` / `Tooltip`), and bind sensitive variables to controls (`Slider`, `NumberField`, `SegmentedControl`) so thresholds and non-linear trade-offs are directly observable.
- **Workspace code, sessions & Today tasks**: Anchor every referenced workspace file/line, session, and Today item to real observed targets via `<FileRef>`, `<SessionRef>`, and `<TodayRef>` (inline in Markdown or inside `genui`); never imply a bubble-local `Checkbox` or `Switch` mutated workspace files, Today notes, or schedules.

## 4. Syntax, Interpreter & Host Bridge

```genui
const [workers, setWorkers] = useState(4)
const rps = workers * 120
<Row gap={10} align="center">
  <NumberField label="Workers" value={workers} min={1} max={16} onChange={setWorkers} />
  <Badge tone="running">{rps} req/s</Badge>
</Row>
```

- **Top-level JS above one root JSX element**: Write `const [x, setX] = useState(init)`, derived `const` bindings, pure `function` helpers, local JSX components (`function Tile({ item }) { return <Box>{item}</Box> }`, recursion cap `16`), and `useInterval(cb, running ? 500 : null)` (`50`–`60000` ms; no `lody.*` inside intervals) directly above one root JSX element. No `import`, `export`, outer component wrapper, or native HTML tags (`<div>`, `<span>`, `<table>`, `<img>`). Props accept literals, `{expr}`, `{...spread}`, and catalog JSX elements (`trigger={<Badge>Info</Badge>}`).
- **Inline Markdown tags (no fence)**: Static `<Badge>`, `<Icon>`, `<Progress>`, `<Kbd>`, `<Avatar>`, `<Citation>`, `<FileRef>`, `<SessionRef>`, `<TodayRef>`, `<Mock>` (`Mock:*`), and `<svg>` render inline inside ordinary Markdown prose and single-line GFM table cells when given literal props only (strings, numbers, booleans — no `{expr}` state bindings or event callbacks).
- **Confined synchronous JS (`20,000` steps, `64` frames)**: Supports `const`/`let`, loops, destructuring, `?.`/`??`, `Array.from`, array/Map/Set methods, `Math`, `JSON`, `Number`, `String`, `Boolean`, `Object`, `Date`, `RegExp`, `Map`, `Set`, `Intl`, `URLSearchParams`, `encodeURIComponent`, `decodeURIComponent`. No `window`, `document`, `fetch`, `Promise`, `async`/`await`, or `eval`.
- **Host bridge (`lody.*`, user-triggered event callbacks only; throws during render)**: `lody.sendPrompt(text)`, `lody.fillPrompt(text)`, `lody.copy(text)`, `lody.openFile(path, { line?, endLine? })`, `lody.openSession(target)`, `lody.openToday(target?)`, `lody.openConnectorSetup({ pluginId, mode?, connectionId?, botId? })`, `lody.downloadText(filename, content)`, `lody.toast(message, tone?)`.

## 5. Catalog Index

Only tags in this index exist. `Box`, `Row`, `Column`, and `Card` share container layout/surface props: `width`, `height`, `minWidth`, `maxWidth`, `minHeight`, `maxHeight`, `gap`, `padding`, `paddingX`, `paddingY`, `align` (`start`/`center`/`end`/`stretch`/`baseline`, cross-axis only), `justify` (`start`/`center`/`end`/`between`), `flex`, `shrink`, `span` (grid column span), `background` (`subtle`/`sunken`/`surface`/`accent`/`accent-solid`/`success`/`success-solid`/`warning`/`warning-solid`/`danger`/`danger-solid`/`transparent` or `#hex`/`rgb()`/`hsl()`/`oklch()`), `radius` (`none`/`sm`/`md`/`lg`/`xl`/`2xl`/`full` or px), `border` (`true`/`subtle`/`strong`/`dashed`/`accent`/`success`/`warning`/`danger` or color), `opacity` (`0`–`1`), `clip`, `scroll` (`true`/`x`/`y`), `position` (`relative`/`absolute`), `top`/`right`/`bottom`/`left`/`inset`, `transform`, `transformOrigin`, `transition` (`true`/`fast`/`normal`/`slow` or ms), and `onClick`/`onMouseEnter`/`onMouseLeave`.

**Layout, media, grounded references & disclosure**

| Tag | Purpose | Exact prop & child contract |
|---|---|---|
| `Card` | Framed surface container | `title?`, `subtitle?`, `caption?`, plus shared container layout/surface props |
| `Grid` | Responsive equal-width grid (`<= 420px` collapses to 1 col) | `cols?: 1..6` (default `2`), `gap?: number`, `align?`; children take `span?: number` |
| `Carousel` | Horizontal scroll-snap track with prev/next buttons | `itemWidth?: number \| css-length` (`80..640`, default `240`), `gap?: number` (default `12`), `title?`, `subtitle?`, `span?`; each direct/mapped child is one slide |
| `Box` | Composable surface/layout block | `variant?: 'subtle' \| 'outlined' \| 'tinted' \| 'plain'`, `tone?: 'neutral' \| 'accent' \| 'success' \| 'warning' \| 'danger'`, `direction?: 'column' \| 'row'`, `wrap?: boolean`, plus container props |
| `Row` / `Column` | Horizontal / vertical flex container | `wrap?: boolean` (`Row` default `true`), plus shared container layout/surface props |
| `Divider` / `Spacer` | Hairline separator / flex-grow spacer | `Divider`: no props; `Spacer`: `size?: number` |
| `Image` | Safe image with lightbox zoom (or custom `onClick`) | `src: string` (`https://`, `/session-images/...`, or base64 `data:image/*`), `alt?`, `caption?`, `aspectRatio?` (`"16/9"` or `0.2..5`), `fit?: 'cover' \| 'contain'`, `width?`, `height?`, `maxHeight?`, `radius?`, `border?`, `onClick?`, `span?` |
| `FileRef` / `SessionRef` / `TodayRef` | Clickable Lody workspace chips (also inline in Markdown) | `FileRef`: `path: string`, `line?: number`, `endLine?: number`, `label?` (or text children); `SessionRef`: `id: string` (alias `target`), `label?`; `TodayRef`: `date?: 'YYYY-MM-DD'`, `focus?: 'day' \| string`, `target?`, `label?` |
| `Citation` / `SourceCard` | Grounded inline source pill (`Citation` also inline) / anti-spoofing source & entity card | `Citation`: `href?: 'https://...'`, `index?: number \| string`, `label?` (defaults to parsed hostname), `title?` (tooltip); `SourceCard`: `title: string`, `href?: 'https://...'` (leading domain auto-derived from `href`), `source?`, `snippet?`, `image?`, `index?`, `meta?`, `badge?`, `tone?`, `onClick?`, `span?` |
| `Avatar` / `AvatarGroup` | Entity/member avatar (`Avatar` also inline) / overlapping stack | `Avatar`: `name?: string` (auto-derives initials), `src?`, `fallback?`, `size?: 'mini' \| 'small' \| 'medium' \| 'large' \| 'xlarge'`, `shape?: 'circle' \| 'tile'`; `AvatarGroup`: `items?: Array<string \| { name?, src?, fallback?, shape? }>` (or `Avatar` children), `max?: number` (default `5`, renders `+N`), `size?`, `shape?` |
| `Kbd` | Hardware keycap or multi-key chord (also inline) | `keys?: string[] \| string` (e.g. `['⌘', 'K']` or `"⌘+Shift+P"`), `size?: 'small' \| 'medium'`, or plain-text children |
| `Tooltip` / `Popover` | Hover/focus chip / click-opened floating panel | `Tooltip`: `content: node \| string`, `side?: 'top' \| 'bottom' \| 'left' \| 'right'`, `align?: 'start' \| 'center' \| 'end'`, wraps trigger child; `Popover`: `label?: string` (button trigger) or `trigger?: node`, `title?`, `description?`, `variant?`, `size?`, `side?`, `align?`, `width?`, `maxWidth?` (default `340`), children = panel body |
| `Text` / `Span` / `Heading` / `Code` / `Link` | Copy / inline run / `h1`–`h6` / monospace span / external link | `Text`: `inline?`, `muted?`, `size?: 'xs' \| 'sm' \| 'md' \| 'lg' \| 'xl' \| number`, `weight?: 'normal' \| 'medium' \| 'semibold' \| 'bold' \| number`, `tone?: 'muted' \| 'accent' \| 'success' \| 'warning' \| 'danger'`, `align?: 'start' \| 'center' \| 'end'`, `tabular?`, `italic?`, `underline?`, `strikethrough?`; `Span`: same minus `inline`/`align`; `Heading`: `level?: 1..6`, `align?`; `Code`: children; `Link`: `href: 'https://...' \| 'mailto:...'` |
| `List` + `List:Item` | Native list | `List`: `marker?: 'bullet' \| 'number' \| 'none'`, `gap?: number`, `span?`; children must be `List:Item` |
| `CodeBlock` / `Diff` | Copyable code block / word or line diff | `CodeBlock`: `code?: string` (or text children), `language?`, `title?`; `Diff`: `before: string`, `after: string`, `title?`, `mode?: 'inline' \| 'lines'`, `mono?: boolean` |
| `Badge` / `Icon` / `Progress` | Status pill / kebab-case icon / meter (all also inline) | `Badge`: `tone?: 'neutral' \| 'success' \| 'warning' \| 'danger' \| 'running'`, `onClick?`; `Icon`: `name: string` (kebab-case), `size?: number`, `color?: 'accent' \| 'success' \| 'warning' \| 'danger'`; `Progress`: `value?: number \| null`, `max?: number` (`100`), `label?`, `showValue?`, `tone?` |
| `Alert` | Semantic callout banner | `tone?: 'neutral' \| 'success' \| 'warning' \| 'danger'`, `title?: string`, children = message |
| `Tabs` + `Tabs:Panel` | Segmented tabs | `Tabs`: `defaultValue?: string`, `value?: string`, `onChange?: (val: string) => void`, `size?: 'small' \| 'medium' \| 'large'`, `stretch?: boolean`; direct children: `Tabs:Panel` with `value: string`, `label: string` |
| `Accordion` + `Accordion:Item` | Collapsible sections | `Accordion`: `defaultValue?: string \| string[]`, `value?`, `onChange?: (val: string \| string[]) => void`, `multiple?: boolean`; direct children: `Accordion:Item` with `value: string`, `title: string`, `disabled?: boolean` |
| `Table` + `Table:Row` + `Table:Cell` | Structured or selectable data table | `Table`: `caption?`, `compact?: boolean`, `span?`; children: `Table:Row` (`header?: boolean`, `selected?: boolean`, `onClick?: () => void`) containing `Table:Cell` (`align?: 'start' \| 'center' \| 'end'`, `width?: number \| string`, `header?: boolean`) |

**Controls** (`onChange` always receives the next value directly, never a DOM event; `options` accepts `Array<string | number | { value: string | number, label?: string, disabled?: boolean }>`)

| Tag | Purpose | Exact prop & callback contract |
|---|---|---|
| `Button` | Action or `lody.*` trigger | `onClick?: () => void`, `variant?: 'secondary' \| 'primary' \| 'ghost' \| 'destructive' \| 'link'`, `size?: 'mini' \| 'small' \| 'medium' \| 'large'`, `block?: boolean`, `disabled?: boolean` |
| `SegmentedControl` | Compact single-choice pill bar | `options` (required, non-empty), `value?: string \| number`, `onChange?: (val: string \| number) => void`, `size?: 'mini' \| 'small' \| 'medium' \| 'large'`, `block?: boolean`, `disabled?: boolean` |
| `Slider` | Numeric range with tabular readout | `value?: number`, `onChange?: (val: number) => void`, `min?: number` (`0`), `max?: number` (`100`), `step?: number` (`1`), `label?`, `unit?`, `valuePrefix?`, `showValue?: boolean` (`true`), `disabled?: boolean` |
| `NumberField` | Numeric stepper (`−` / value / `+`) | `value?: number \| null`, `onChange?: (val: number) => void`, `min?: number`, `max?: number`, `step?: number` (`1`), `label?`, `size?: 'small' \| 'medium' \| 'large'`, `disabled?: boolean` |
| `Select` | Dropdown single choice | `options`, `value?: string \| number \| null`, `onChange?: (val: string \| number \| null) => void`, `label?`, `placeholder?`, `disabled?: boolean` |
| `RadioGroup` + `Radio` | Vertical or horizontal radio choices | `RadioGroup`: `options?` (or `Radio` children with `value`, `label?`, `disabled?`), `value?: string \| number`, `onChange?: (val: string \| number) => void`, `direction?: 'col' \| 'row'`, `label?`, `disabled?: boolean` |
| `Checkbox` / `Switch` | Boolean check / toggle | `checked?: boolean`, `onChange?: (checked: boolean) => void`, `label?: string` (or clickable children), `disabled?: boolean` |
| `Input` / `Textarea` | Single-line / multi-line text input | `Input`: `value?: string \| number`, `onChange?: (val: string \| number) => void`, `onSubmit?: (val: string \| number) => void` (on Enter key), `type?: 'text' \| 'number' \| 'search' \| 'email' \| 'date' \| 'time'`, `label?`, `placeholder?`, `disabled?`; `Textarea`: `value?: string`, `onChange?: (val: string) => void`, `rows?: 2..12` (`3`), `label?`, `placeholder?`, `disabled?` |
| `DateRangePicker` | UTC calendar date/range selector | `start?: 'YYYY-MM-DD'` (alias `value`), `end?: 'YYYY-MM-DD'`, `onChange?: (r: { start: string, end: string, days: number }) => void`, `min?`, `max?`, `label?`, `placeholder?`, `presets?: Array<{ label: string, start: string, end: string }>`, `defaultMonth?: 'YYYY-MM'`, `inline?: boolean`, `disabled?`, `span?` |

**Charts, schedules, flows, wireframes & vector geometry** (check §6 micro-contracts below; read [visuals.md](references/visuals.md) or [svg.md](references/svg.md) for extended options — never guess nested schemas)

| Tag | Purpose | Schema summary & reference |
|---|---|---|
| `Chart` | Interactive bar, line, or donut pie chart | `type?: 'bar' \| 'line' \| 'pie'`, `data: Array<Record<string, unknown>>`, `xKey?: string`, `series: Array<string \| { dataKey: string, label?: string, tone?, type?: 'bar' \| 'line' }>`, `title?`, `subtitle?`, `caption?`, `height?`, `valuePrefix?`, `valueSuffix?`, `selectedIndex?`, `onSelect?: (row, idx) => void`, `span?` (§6.1, [visuals.md](references/visuals.md)) |
| `Stat` | KPI / ratio card with optional meter | `label: string`, `value: string \| number`, `tone?: 'neutral' \| 'accent' \| 'success' \| 'warning' \| 'danger'`, `caption?`, `progress?: number`, `max?: number` (`100`), `progressTone?`, `span?` |
| `BarChart` | Horizontal single or multi-series comparison bars | `items: Array<{ label: string, subtitle?: string, value?: number, values?: number[] \| Record<string, number>, tone? }>`, `series?: Array<string \| { key?: string, label: string, tone? }>`, `max?`, `unit?`, `showValues?`, `title?`, `subtitle?`, `caption?` (§6.1, [visuals.md](references/visuals.md)) |
| `Timeline` | Gantt / phase schedule across named columns | `columns: string[]`, `rows: Array<{ label: string, subtitle?: string, start: string \| number, end: string \| number, tone?, badge? }>`, `milestones?: Array<{ at: string \| number, label?: string, tone? }>`, `title?`, `subtitle?`, `caption?` ([visuals.md](references/visuals.md)) |
| `ScheduleGrid` | Day/week hour-axis calendar with `confirmed` vs `proposed` & overlap conflict detection | `days?: Array<string \| { key?: string, label: string, sublabel?: string, date?: 'YYYY-MM-DD', today?: boolean }>`, `events: Array<{ id?: string, day?: string \| number, date?: string, title: string, start?: 'HH:MM' \| number, end?: 'HH:MM' \| number, allDay?: boolean, status?: 'confirmed' \| 'proposed' \| 'conflict' \| 'blocked' \| 'free', location?: string, meta?: string, tone? }>`, `timeZone?`, `startHour?`, `endHour?`, `now?`, `detectConflicts?: boolean` (`true`), `selectedId?`, `onSelect?: (ev) => void`, `title?`, `subtitle?`, `caption?`, `span?` (§6.2, [visuals.md](references/visuals.md)) |
| `Flow` + `Flow:Node` / `Flow:Arrow` / `Flow:Split` | Vertical chains & 1–2 level orthogonal decision trees | `Flow` (`gap?`, `title?`, `subtitle?`, `caption?`); `Flow:Node` (`title?`, `subtitle?`, `note?`, `items?: string[]`, `variant?`, `tone?`, `width?: 'full' \| 'auto'`); `Flow:Arrow` (`label?`, `variant?: 'arrow' \| 'line'`, `tone?`); `Flow:Split` (`labels?: string[]`, `from?`) (§6.3, [visuals.md](references/visuals.md)) |
| `Mock` + `Mock:Col` / `Mock:Row` / `Mock:Box` / `Mock:Cell` / `Mock:Lines` | Auto-laid-out greyscale wireframes (also inline) | `Mock` (`w?`, `h?`, `pad?`, `gap?`); `Mock:Row`/`Mock:Col` (`w?`, `h?`, `flex?`, `gap?`, `pad?`); `Mock:Box` (`label?`, `sub?`, `hint?`, `tone?: 'deep' \| 'mid' \| 'band' \| 'soft' \| 'faint'`, `w?`, `h?`, `flex?`); `Mock:Cell` (`label?`, `tone?`, `w?`, `h?`, `flex?`); `Mock:Lines` (`count?`, `size?`, `lastShort?`) ([svg.md](references/svg.md)) |
| `svg` + `defs`/`linearGradient`/`radialGradient`/`stop`/`clipPath`/`marker`/`g`/`rect`/`circle`/`ellipse`/`line`/`polyline`/`polygon`/`path`/`svg:text`/`svg:tspan` | Confined interactive vector geometry (also inline when static) | `viewBox`, `width`, `height`, presentation attributes only (`fill`, `fill-opacity`, `stroke`, `stroke-width`, `stroke-opacity`, `stroke-dasharray`, `rx`, `opacity`, `font-size`, `font-weight`, `text-anchor`, local `url(#id)` — `style`/`className` stripped; text must use `svg:text`), `onClick`, `onMouseEnter`, `transition`, and `viewBox`-projected `{ x, y, pressed }` `onPointerDown`/`onPointerMove`/`onPointerUp` (§6.4, [svg.md](references/svg.md)) |

## 6. Key Data & Nesting Micro-Contracts

1. **`Chart` (`data` + `series` by `dataKey`) vs `BarChart` (`items` with `value` / `values`)**:

```genui
<Grid cols={2} gap={10}>
  <Chart type="line" xKey="t" data={[{ t: '10:00', p95: 42 }, { t: '10:05', p95: 31 }]} series={[{ dataKey: 'p95', label: 'P95 (ms)', tone: 'teal' }]} height={150} />
  <BarChart unit="ms" series={['Before', 'After']} items={[{ label: 'Cold', values: [180, 95] }, { label: 'Warm', values: [42, 31] }]} />
</Grid>
```

2. **`ScheduleGrid` (`confirmed` vs `proposed` draft + automatic overlap conflict)**:

```genui
<ScheduleGrid
  timeZone="UTC+9"
  days={[{ key: 'd1', label: 'Tue', sublabel: 'Jan 5' }]}
  events={[
    { id: 'a', day: 'd1', title: 'Flight Arrival', start: '09:30', end: '11:30', status: 'confirmed' },
    { id: 'b', day: 'd1', title: 'Hotel Check-in', start: '11:00', end: '12:00', status: 'proposed' }
  ]}
/>
```

3. **Compound `Tabs` & JSX-prop `Popover` / `Tooltip`**:

```genui
<Tabs defaultValue="summary">
  <Tabs:Panel value="summary" label="Summary">
    <Row gap={8} align="center">
      <Tooltip content="95th percentile over 5m"><Badge tone="neutral">P95: 31 ms</Badge></Tooltip>
      <Popover trigger={<Badge tone="running">Assumptions</Badge>} title="Sampling">
        <Text size="sm">Excludes warmup; press <Kbd keys="⌘+K" /> to filter.</Text>
      </Popover>
    </Row>
  </Tabs:Panel>
</Tabs>
```

4. **Orthogonal `Flow:Split` (`gap={0}`) & confined `<svg>` (`svg:text`, presentation attributes)**:

```genui
<Row gap={12} align="center">
  <Flow gap={0}>
    <Flow:Node width="auto" title="Check cache" />
    <Flow:Arrow variant="line" />
    <Flow:Split labels={['Hit', 'Miss']}>
      <Flow:Node title="Return local" tone="success" />
      <Flow:Node title="Fetch origin" tone="warning" />
    </Flow:Split>
  </Flow>
  <svg viewBox="0 0 120 44" width="120" height="44" role="img" aria-label="Aspect box">
    <rect x="4" y="4" width="112" height="36" rx="6" fill="currentColor" fill-opacity="0.08" stroke="currentColor" stroke-opacity="0.35" />
    <svg:text x="60" y="26" text-anchor="middle" font-size="11">16:9 frame</svg:text>
  </svg>
</Row>
```

## 7. Inline HTML Escape Hatch (`genui-html`) & Deep References

```` ```genui-html ```` mounts a zero-network (`connect-src 'none'`, no external `<script src>` / CDNs) sandboxed HTML document only when imperative browser APIs outside JSX (`<canvas>`, WebGL, Web Audio, 60fps simulation) are required; ordinary ```` ```html ```` stays a code block. Host injects live `--lody-*` CSS variables (`--lody-bg`, `--lody-surface`, `--lody-surface-secondary`, `--lody-text`, `--lody-text-muted`, `--lody-border`, `--lody-accent`, `--lody-on-accent`, `--lody-success`, `--lody-warning`, `--lody-danger`, `--lody-radius`, `--lody-font-sans`, `--lody-font-mono`), sizes height via `ResizeObserver` (`120`–`720` px; `100vh`/`innerHeight` resolve to `280` px), and exposes `window.lody.{copy,sendPrompt,fillPrompt,toast}` on user click.

Read a reference below only when you need exhaustive edge-case bounds, full SVG attribute tables, or full TypeScript interfaces beyond §§4–6:
- [layout-text](references/layout-text.md) — full `ContainerStyleProps` bounds, `Image` scheme/readonly rules, `Table`/`Tabs`/`Accordion` edge cases.
- [controls](references/controls.md) — full control prop interfaces, `DateRangePicker` two-click state machine, option normalization.
- [visuals](references/visuals.md) — mixed bar/line `Chart` overrides, `ScheduleGrid` conflict/lane rules, `Timeline` fractional indices, `Flow:Split` chaining.
- [expressions](references/expressions.md) — complete JS interpreter grammar, next-turn dirty-state format, `lody.*` TypeScript signatures.
- [svg](references/svg.md) — `Mock` proportional flex rules, element-by-element SVG attribute whitelist, and `viewBox` pointer drag `{ x, y, pressed }` contract.
