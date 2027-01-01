---
name: genui
description: Render interactive `@lody/ui` controls, charts, schedules, carousels, images, grounded citations, workspace object chips, wireframes, and confined SVG directly inside Lody chat bubbles via `genui` fences, literal-prop inline Markdown tags, or `genui-html` canvases when visualization or interaction materially improves an in-chat answer (edit workspace files for requested project UI changes).
---

# GenUI Runtime & Catalog Contract

```` ```genui ```` fences and literal-prop inline `<Badge>`, `<Icon>`, `<Progress>`, `<Kbd>`, `<Avatar>`, `<Citation>`, `<FileRef>`, `<SessionRef>`, `<TodayRef>`, `<Mock>` (`Mock:*`), and `<svg>` tags render directly inside Lody chat bubbles as native `@lody/ui` surfaces.

## 1. Use & Integrity

- **Marginal value & deliverable boundary**: Use GenUI when visualization or interaction materially improves in-chat understanding, comparison, or inspection, or when explicitly requested; prefer plain Markdown otherwise. Edit workspace files for requested project UI changes. External IM channels do not render `genui` or `genui-html` fences.
- **Local composition & complementary prose**: Keep the answer's natural structure and embed UI locally where helpful rather than wrapping the whole answer in an outer `Card` panel by default. Let UI carry the information it displays; use surrounding prose for complementary reasoning, trade-offs, or conclusions without repeating displayed values or explaining how to operate controls.
- **Interactive causality**: Bind every interactive control and its dependent output to shared state, or invoke the advertised `lody.*` action from a user event. Never emit decorative no-op controls. Name `useState` variables semantically (`budget`, not `v1`) because host follow-up notes report user-adjusted values under those names.
- **Referential & media integrity**: Keep each entity's label, attributes, `Image`, and actions (`SourceCard`, `Citation`, `FileRef`, `SessionRef`, `TodayRef`, `Link`, `lody.*`) aligned to the same grounded target. Never invent image URLs, external links, file paths, or session/Today IDs; omit unavailable entity images or use `<svg>` / `<Mock>` for illustrative schematics.
- **Operational honesty & host feedback**: Distinguish bubble-local `useState` state, unsubmitted drafts (e.g. `ScheduleGrid` `status: "proposed"`), and confirmed external mutations. Local controls never persist workspace or external changes; never claim an external mutation succeeded before an authorized operation confirms it. Treat host-reported dirty state as current user input and render diagnostics as feedback for correction.

## 2. Syntax & Mechanical Boundaries

```genui
const [count, setCount] = useState(1)
<Row gap={8} align="center">
  <NumberField label="Count" value={count} min={1} max={10} onChange={setCount} />
  <Badge tone="neutral">{count}x</Badge>
</Row>
```

- **Top-level JavaScript above one root JSX element**: Write `const [x, setX] = useState(init)`, derived `const` bindings, pure `function` helpers, local JSX components (`function Tile({ item }) { return <Box ... /> }` invoked as `<Tile item={x} />`), and `useInterval(cb, running ? 500 : null)` directly above the root JSX element. Do not write `import`, `export`, or an outer component wrapper function.
- **Catalog-only tags & SVG presentation contract**: Only tags in the Catalog Index exist; native HTML tags (`<div>`, `<span>`, `<table>`, `<img>`) are invalid and render as diagnostic placeholders. Relative layout primitives (`Grid`, `Carousel`, `Row`, `Column`, `Box`) and coordinate `<svg>` compose freely together. Inside `<svg>`, text elements use `<svg:text>` and `<svg:tspan>` (`<Text>` is the HTML paragraph primitive), and shapes take SVG presentation attributes (`fill`, `fill-opacity`, `stroke`, `stroke-width`, `stroke-opacity`, `stroke-dasharray`, `rx`, `opacity`, `font-size`, `font-weight`, `text-anchor`) — `style` and `className` are stripped.
- **Inline Markdown tags (no fence)**: Static `<Badge>`, `<Icon>`, `<Progress>`, `<Kbd>`, `<Avatar>`, `<Citation>`, `<FileRef>`, `<SessionRef>`, `<TodayRef>`, `<Mock>` (`Mock:*`), and `<svg>` render inline inside ordinary Markdown prose and single-line GFM table cells when given literal props only (strings, numbers, booleans — no `{expr}` state bindings or event handlers), e.g. `<FileRef path="src/app.ts" line={42} />`, `<Citation index={1} href="https://rfc-editor.org/rfc/rfc9110" label="RFC 9110" />`, `<Kbd keys="⌘+K" />`, or `<Badge tone="success">ok</Badge>`.
- **Uniform controlled inputs**: Every input control takes `value` (or `checked` on `Checkbox`/`Switch`), `onChange` (receives the next value directly, not a DOM event), and `options` (`string[]` or `Array<{ value, label, disabled? }>`). `Checkbox` and `Switch` take children or `label`; `Slider`, `NumberField`, `Input` (with `onSubmit` on Enter), `Textarea`, `Select`, and `RadioGroup` accept `label`.
- **Composable layout, surface tokens & pointer coordinates**: `Box`, `Row`, `Column`, and `Card` accept sizing (`width`, `height`, `minWidth`, `maxWidth`, `minHeight`, `maxHeight`, `gap`, `padding`, `paddingX`, `paddingY`, `flex`, `shrink`, `span`), surface tokens (`background`: `'subtle'` | `'sunken'` | `'surface'` | `'accent'` | `'accent-solid'` | `'success'` | `'success-solid'` | `'warning'` | `'warning-solid'` | `'danger'` | `'danger-solid'` | `'transparent'` or `#hex`/`rgb()`/`hsl()`/`oklch()`; `radius`: `'none'` | `'sm'` | `'md'` | `'lg'` | `'xl'` | `'2xl'` | `'full'` or px; `border`: `true`/`'subtle'` | `'strong'` | `'dashed'` | `'accent'` | `'success'` | `'warning'` | `'danger'` or color; `opacity`: `0`–`1`), `clip`, `scroll` (`true` | `'x'` | `'y'`), `position` (`'relative'` | `'absolute'`), `top`/`right`/`bottom`/`left`/`inset`, `transform`, `transformOrigin`, `transition` (`true` | `'fast'` | `'normal'` | `'slow'` | ms), and `onClick`/`onMouseEnter`/`onMouseLeave`. `<svg>` and SVG shapes accept `onClick`/`onMouseEnter`/`onMouseLeave`/`transition` plus `onPointerDown`/`onPointerMove`/`onPointerUp` receiving `{ x, y, pressed }` projected into `viewBox` coordinates.

## 3. Interpreter, Local State & Host Bridge

- **Confined synchronous JS subset**: Evaluated under a `20,000`-step budget and `64`-frame call-depth cap. Inline whitespace around `{expr}` is preserved; booleans/`null`/`undefined` render nothing; ternaries, `&&`, and `.map(...)` compose elements directly. Safe globals & constructors: `Math`, `JSON`, `Number`, `String`, `Boolean`, `Array` (`Array.from`, `.map`/`.filter`/`.find`/`.reduce`/`.sort`), `Object`, `Date`, `RegExp`, `Map`, `Set`, `Intl` (`NumberFormat`, `DateTimeFormat`, `RelativeTimeFormat`), `URLSearchParams`, `encodeURIComponent`, `decodeURIComponent`. No `window`, `document`, `fetch`, `Promise`, `async`/`await`, `import`, or `eval`.
- **Bubble-local memory state & next-turn host notes**: `useState` holds in-memory UI state scoped to that rendered surface — user interaction does not mutate workspace files, Today notes, schedules, or external systems. When a user adjusts controls and sends a follow-up turn, the host appends modified (`dirty`) state slots (keyed by your `useState` variable names) to that turn's execution prompt; settled fences with compile or eval errors also append a host render-feedback note on the next turn.
- **Host actions (`lody.*`, user-triggered event handlers only; disallowed during render and inside `useInterval`)**: `lody.sendPrompt(text)`, `lody.fillPrompt(text)`, `lody.copy(text)`, `lody.openFile(path, { line, endLine })`, `lody.openSession(target)`, `lody.openToday(target?)`, `lody.openConnectorSetup({ pluginId, mode?, connectionId?, botId? })`, `lody.downloadText(filename, content)`, `lody.toast(message, tone?)`.

## 4. Catalog Index

Only tags in this index exist (raw HTML like `<div>` or `<span>` renders as a placeholder).

**Layout, media, references & disclosure**

| Tag | Purpose | Key props |
|---|---|---|
| `Card` | Framed surface container | `title`, `subtitle`, `caption`, `onClick`, layout/surface props |
| `Grid` | Responsive equal-width grid (collapses on narrow panes) | `cols` (`1`–`6`), `gap`, `align` |
| `Carousel` | Horizontal scroll-snap track with prev/next chevron controls | `itemWidth` (px or CSS length, default `240`), `gap`, `title`, `subtitle`, `span` |
| `Box` | Composable layout/surface primitive (bars, tiles, grey/accent blocks, overlays, scroll boxes) | `variant` (`subtle`/`outlined`/`tinted`/`plain`), `tone`, `direction`, `width`, `height`, `maxHeight`, `gap`, `padding`, `background`, `radius`, `border`, `clip`, `scroll`, `position`, `top`/`left`/`right`/`bottom`, `opacity`, `transform`, `transformOrigin`, `transition`, `onClick`, `onMouseEnter`, `flex`, `span` |
| `Row` / `Column` | Horizontal / vertical flex layout (also interactive & sizable) | `gap`, `align`, `justify`, `wrap` (`Row`), `width`, `height`, `padding`, `background`, `radius`, `border`, `clip`, `scroll`, `transform`, `transition`, `onClick`, `flex`, `span` |
| `Divider` / `Spacer` | Hairline separator / flex-grow push | `size` (`Spacer`) |
| `Image` | Safe image card with aspect-ratio framing, zoom lightbox, or custom `onClick` | `src` (`https://`, `/session-images/...`, or base64 raster `data:image/*`), `alt`, `caption`, `aspectRatio` (`"16/9"` or number), `fit` (`cover`/`contain`), `width`, `height`, `maxHeight`, `radius`, `border`, `onClick`, `span` |
| `FileRef` / `SessionRef` / `TodayRef` | Inline clickable Lody workspace chips for files, sessions, and Today notes (also inline in Markdown) | `path`, `line`, `endLine`, `label` / `id` (or `target`), `label` / `date` (`YYYY-MM-DD`), `focus` (`day` or tree ID), `target`, `label` |
| `Citation` / `SourceCard` | Grounded inline citation pill (`Citation` also inline in Markdown) / domain-verified external source & entity card | `href`, `index`, `label`, `title` / `title`, `href`, `source`, `snippet`, `image`, `index`, `meta`, `badge`, `tone`, `onClick`, `span` |
| `Avatar` / `AvatarGroup` | Entity, member, or bot avatar with initials fallback (`Avatar` also inline in Markdown) / overlapping stack with `+N` overflow | `name`, `src`, `fallback`, `size` (`mini`/`small`/`medium`/`large`/`xlarge`), `shape` (`circle`/`tile`) / `items`, `max`, `size`, `shape` |
| `Kbd` | Hardware keycap or multi-key chord (also inline in Markdown) | `keys` (`string[]` or `"⌘+K"`), `size` (`small`/`medium`) |
| `Tooltip` / `Popover` | Hover/focus hint chip / click-opened floating detail panel | `content`, `side`, `align` / `label`, `trigger`, `title`, `description`, `variant`, `size`, `side`, `align`, `width`, `maxWidth` |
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
| `DateRangePicker` | Controlled calendar date/range picker with presets (popover or inline) | `start`, `end`, `onChange` (`{ start, end, days }`), `min`, `max`, `label`, `placeholder`, `presets`, `defaultMonth`, `inline`, `disabled`, `span` |

**Charts, explanatory visuals & vector schematics**

| Tag | Purpose | Key props |
|---|---|---|
| `Chart` | Responsive interactive bar, line, or donut pie chart | `type` (`bar`/`line`/`pie`), `data`, `xKey`, `series`, `title`, `subtitle`, `caption`, `height`, `showDots`, `valuePrefix`, `valueSuffix`, `selectedIndex`, `onSelect`, `span` |
| `Stat` | KPI / ratio card with optional progress meter | `label`, `value`, `tone`, `caption`, `progress`, `max`, `progressTone`, `span` |
| `BarChart` | Horizontal single or paired comparison bars | `title`, `subtitle`, `caption`, `series`, `items`, `max`, `showValues`, `unit` |
| `Timeline` | Gantt / critical-path schedule with milestones | `title`, `subtitle`, `caption`, `columns`, `rows`, `milestones` |
| `ScheduleGrid` | Day/week time-axis schedule distinguishing `confirmed` vs `proposed` events with overlap conflict detection | `days`, `events`, `timeZone`, `startHour`, `endHour`, `hourHeight`, `now`, `detectConflicts`, `selectedId`, `onSelect`, `title`, `subtitle`, `caption`, `span` |
| `Flow` + `Flow:Node` / `Flow:Arrow` / `Flow:Split` | Linear chains, evolution cards, orthogonal decision trees | `title`, `subtitle`, `caption`, `gap`; node `title`/`subtitle`/`items`/`variant`/`tone`/`width`; split `labels`/`from` |
| `Mock` + `Mock:Col` / `Mock:Row` / `Mock:Box` / `Mock:Cell` / `Mock:Lines` | Auto-laid-out greyscale wireframes & layer diagrams (also inline) | `w`, `h`, `pad`, `gap`; box `label`/`sub`/`hint`/`tone`/`flex` |
| `svg` + `defs`/`linearGradient`/`radialGradient`/`stop`/`clipPath`/`marker`/`g`/`rect`/`circle`/`ellipse`/`line`/`polyline`/`polygon`/`path`/`svg:text`/`svg:tspan` | Confined interactive vector geometry (shapes accept `onClick`/`onMouseEnter`/`transition`; `<svg>` and shapes accept `onPointerDown`/`onPointerMove`/`onPointerUp` in `viewBox` `{ x, y, pressed }` coords; local `url(#id)` refs allowed; presentation attributes only, no `style`/`className`; use `svg:text`, not `Text`) | `viewBox`, `width`, `height`, `fill`, `fill-opacity`, `stroke`, `stroke-width`, `stroke-opacity`, `stroke-dasharray`, `rx`, `font-size`, `font-weight`, `text-anchor`, pointer/click events, `transition` |

## 5. Inline HTML Escape Hatch (`genui-html`)

```` ```genui-html ```` mounts a self-contained HTML document for imperative browser APIs outside declarative JSX (`<canvas>`, WebGL / 3D, Web Audio, or 60fps simulations); ordinary ```` ```html ```` remains a syntax-highlighted code block.

- **Zero-network sandbox**: Runs inside an opaque-origin `credentialless` iframe with `connect-src 'none'` and no external `<script src>` or CDN fetches. Keep HTML, CSS, and JS inline in one document; optional `<title>...</title>` sets the frame header.
- **Shared host design tokens**: Lody injects live `--lody-*` CSS variables (`--lody-bg`, `--lody-surface`, `--lody-surface-secondary`, `--lody-text`, `--lody-text-muted`, `--lody-border`, `--lody-accent`, `--lody-on-accent`, `--lody-success`, `--lody-warning`, `--lody-danger`, `--lody-radius`, `--lody-font-sans`, `--lody-font-mono`) plus `color-scheme` and syncs light/dark theme changes without reloading the iframe.
- **Sizing & narrow bridge**: The host sizes frame height from content via `ResizeObserver` (`120`–`720` px); `100vh` and `innerHeight` resolve to a fixed `280` px rather than the frame height. Inside user-triggered click handlers, `window.lody.copy(text)`, `window.lody.sendPrompt(text)`, `window.lody.fillPrompt(text)`, and `window.lody.toast(msg, tone?)` are available.

## 6. Detailed References (Read Only If Needed)

- [controls](references/controls.md) — prop & callback signatures for `SegmentedControl`, `Slider`, `NumberField`, `RadioGroup`, `Select`, `Input`, `Textarea`, `DateRangePicker`, `Checkbox`, `Switch`, `Button`.
- [visuals](references/visuals.md) — `Chart`, `Stat`, `BarChart`, `Timeline`, `ScheduleGrid`, `Flow`, inline table visuals.
- [layout-text](references/layout-text.md) — `Card`, `Grid`, `Carousel`, `Box`, `Row`, `Column`, `Image`, `FileRef`/`SessionRef`/`TodayRef`, `Citation`/`SourceCard`, `Avatar`/`AvatarGroup`, `Kbd`, `Tooltip`/`Popover`, `Table`, `Accordion`, `Tabs`, `Alert`, `Progress`, `Badge`, `Icon`, typography.
- [expressions](references/expressions.md) — top-level JS state & derived bindings, confined JS subset, next-turn dirty state, `lody.*` capabilities.
- [svg](references/svg.md) — `Mock` greyscale proportions and confined `svg` vector primitives.
