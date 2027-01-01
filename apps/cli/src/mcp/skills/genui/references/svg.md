# Schematics, Wireframes, and Confined Vector Graphics

Visual figures in chat map to three distinct mediums according to structural intent:

1. **Directed graphs & flows (` ```mermaid `)** — When arrows, call order, state transitions, or dependency edges carry the message, emit a ```` ```mermaid ```` block (`flowchart`, `sequenceDiagram`, `stateDiagram-v2`). Mermaid routes edges automatically; do not reconstruct node-and-arrow graphs with `Mock` or manual `<svg>` coordinates.
2. **Spatial containment & wireframes (`<Mock>`)** — When containment, peer layout, UI regions, or layered architectural boundaries carry the message (*what sits inside or beside what*), emit `<Mock>` inside ```` ```genui ````. You declare the hierarchy; the flex layout pass computes every coordinate.
3. **Custom vector geometry (`<svg>`)** — When a figure requires curves, coordinate plots, gauges, overlapping intervals, or custom geometric marks that neither `mermaid` nor `Mock` expresses, use the confined lowercase `svg` family inside ```` ```genui ```` (standalone or mixed freely inside `Grid`, `Carousel`, `Row`, `Column`, and `Box` cards).

---

## 1. `Mock` — Spatial Measurement, Proportions & Greyscale Hierarchy

### Canvas Sizing: Auto-Sized Schematics vs Framed Viewports

- **Omit `w` and `h` by default** for architecture diagrams, module maps, and multi-row layouts. `<Mock>` defaults to a `480`-unit width (matching chat reading scale 1:1 without magnifying fonts) and computes intrinsic height bottom-up from its children so 1–3 line `Mock:Box` blocks (`label`, `sub`, `hint`) always have room to render every line.
- **Multiple root children** directly inside `<Mock>` stack vertically automatically (`gap` defaults to `2`), so an outer `<Mock:Col>` wrapper is optional.
- **Pass explicit `w` and `h`** (for example `<Mock w={320} h={200}>`) only when framing a fixed window or device viewport aspect ratio.

### Splitting Space: Proportional `flex` vs Fixed Chrome Strips (`w` / `h`)

Inside `<Mock:Row>` and `<Mock:Col>`, siblings partition space along the main axis:

- **Equal split (default)**: Omit `w`, `h`, and `flex` — siblings share available space equally (`flex={1}`).
- **Proportional split**: Set `flex={2}`, `flex={3}`, etc. to express ratios (`1 : 2`, `2 : 1 : 1`).
- **Fixed chrome strip**: Set `h={px}` (inside `Mock:Col`) or `w={px}` (inside `Mock:Row`) **only** to pin a fixed-pixel strip (a `20px` title bar, an `84px` navigation rail) next to flexible content.

```jsx
// ✗ Anti-pattern: writing pixel props w={33} / w={67} when expressing a 1 : 2 ratio
<Mock:Row>
  <Mock:Box w={33} label="Control Plane" />
  <Mock:Box w={67} label="Data Plane" />
</Mock:Row>

// ✓ Canonical: proportional ratios belong in `flex`; `w` is reserved for fixed pixel strips
<Mock:Row>
  <Mock:Box flex={1} label="Control Plane" />
  <Mock:Box flex={2} label="Data Plane" />
</Mock:Row>
```

### Node Vocabulary

| Tag | Role | Key props |
|---|---|---|
| `Mock` | SVG schematic root & outer hairline frame | `w` (default `480`), `h` (auto-computed), `pad` (default `4`), `gap` (default `2`), `aria-label` |
| `Mock:Row` | Horizontal flex split | `gap` (default `1`), `pad` (default `1`), `h`, `flex` |
| `Mock:Col` | Vertical flex split | `gap` (default `1`), `pad` (default `1`), `w`, `flex` |
| `Mock:Box` | Region with centered 1–3 line hierarchy | `label` (semibold title), `sub` (secondary line), `hint` (caption), `tone`, `w`, `h`, `flex` |
| `Mock:Cell` | Compact strip or single-label block | `label` (optional single line), `tone`, `w`, `h`, `flex` |
| `Mock:Lines` | Skeleton text / list placeholder bars | `count` (bars), `size` (bar height, default `7`), `pad` (default `6`), `lastShort` (default `true`) |

### Five-Step Greyscale Value Hierarchy (`tone`)

Assign `tone` semantically to establish visual figure-ground hierarchy without chromatic noise:

| `tone` | Opacity & stroke | Visual & semantic role |
|---|---|---|
| `deep` | `.50` solid | Focal bar, active selection, or top window chrome anchor |
| `mid` | `.30` solid | Primary peer modules and first-class functional components |
| `band` | `.16` solid | Spanning structural layer, shared bus, or navigation sidebar |
| `soft` | `.09` solid | Secondary panel, grouped container, or local storage backing |
| `faint` | `.05` + dashed outline | Substrate, sandboxed/optional boundary, or external system |

### Worked Exemplar A: Window UI Wireframe (Framed Viewport + Fixed Chrome)

Use explicit `w` and `h` to frame the window aspect ratio, fixed `h={20}` for the title strip, fixed `w={88}` for the sidebar with `Mock:Lines`, and flexible `Mock:Box` regions for the main workspace:

```genui
<Mock w={340} h={200} aria-label="Inspector window wireframe">
  <Mock:Cell h={20} tone="deep" label="Session Inspector" />
  <Mock:Row>
    <Mock:Col w={88}>
      <Mock:Cell h={22} tone="band" label="Threads" />
      <Mock:Lines count={5} />
    </Mock:Col>
    <Mock:Col>
      <Mock:Box flex={2} tone="soft" label="Transcript Stream" sub="Virtualized turns" hint="Live tail pinned" />
      <Mock:Cell h={26} tone="band" label="Composer · Cmd+Enter" />
    </Mock:Col>
  </Mock:Row>
</Mock>
```

### Worked Exemplar B: Layered Architecture Schematic (Auto-Sized Canvas)

Omit `w` and `h` so `<Mock>` fits every `label`, `sub`, and `hint` at natural reading scale, using `flex` for column proportions and `tone` for architectural strata:

```genui
<Mock aria-label="Sandbox execution architecture">
  <Mock:Row>
    <Mock:Box tone="mid" label="Markdown Parser" sub="remark + fenced AST" />
    <Mock:Box tone="mid" label="Partial Streamer" sub="Balanced tag commit" />
  </Mock:Row>
  <Mock:Box tone="band" label="GenUI Surface Runtime (@lody/genui)" sub="Confined expression evaluator · Versioned SurfaceState" />
  <Mock:Row>
    <Mock:Box flex={2} tone="soft" label="Catalog Renderers" sub="@lody/ui tokens & primitives" hint="Zero raw HTML escape paths" />
    <Mock:Box flex={1} tone="faint" label="Host Bridge" sub="lody.sendPrompt" hint="Static capability manifest" />
  </Mock:Row>
</Mock>
```

---

## 2. Confined `svg` Family — Custom Vector Geometry

Reach for lowercase `<svg>` when drawing charts, gauges, geometric annotations, or state-driven meters that `<Mock>` cannot express.

### Security & Namespace Contract

- **Allowed elements**: `svg`, `defs`, `linearGradient`, `radialGradient`, `stop`, `clipPath`, `marker`, `g`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `path`, `svg:text`, `svg:tspan`.
- **Namespaced text**: Inside `<svg>`, always write `<svg:text>` and `<svg:tspan>` (unprefixed `<Text>` is the HTML paragraph component).
- **Local refs, transitions & pointer interactivity**: Gradients, clips, and arrow markers use local `id` + `url(#id)` references (`fill`, `stroke`, `clip-path`, `marker-end`); external URLs are dropped. Interactive shapes (`g`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `path`, `svg:text`) accept `onClick`, `onMouseEnter`, `onMouseLeave`, `transition` (`true` | `'fast'` | `'normal'` | `'slow'` | ms), and `transformOrigin`. Both `<svg>` and interactive shapes also accept `onPointerDown`, `onPointerMove`, and `onPointerUp`, which receive `{ x, y, pressed }` already projected into the `<svg>` `viewBox` coordinate space (with pointer capture during drag). Tags like `foreignObject`, `image`, `use`, or `script` and attributes like `style`, `class`, `href` are dropped.

### Visual & Typographic Scale

- `<svg>` automatically inherits `fill="currentColor"` and the system UI font stack, adapting cleanly across light and dark themes.
- Keep `font-size` between `9` and `12` on a `320`–`480` wide `viewBox`; use `font-weight="600"` for primary labels and `400` for annotations.
- Layer surfaces with `fill="currentColor"` and restrained `fill-opacity` steps (`.06`, `.12`, `.24`), reserving at most one semantic accent color for the focal datum.

### Minimal Marks: Bars, Markers, and Rules

Bars and markers need only `rect`, `circle`, and `line` — keep every coordinate on the same `viewBox` grid and paint with `currentColor` opacities:

```genui
<svg viewBox="0 0 240 80" role="img" aria-label="Queue depth">
  <rect x="0" y="20" width="240" height="16" rx="4" fill="currentColor" fill-opacity="0.08" />
  <rect x="0" y="20" width="156" height="16" rx="4" fill="currentColor" fill-opacity="0.28" />
  <line x1="0" y1="48" x2="240" y2="48" stroke="currentColor" stroke-opacity="0.32" stroke-dasharray="3 2" />
  <circle cx="12" cy="60" r="4" fill="currentColor" fill-opacity="0.5" />
  <svg:text x="24" y="64" font-size="10">156 queued · 84 running</svg:text>
</svg>
```

### Curves, Polygons, and Mixed-Weight Labels

`polyline`, `polygon`, `ellipse`, and `path` cover trends and rings; group related marks in `g` so one `transform` moves them together, and nest `svg:tspan` inside `svg:text` for mixed type weights:

```genui
<svg viewBox="0 0 240 80" role="img" aria-label="Request trend">
  <g transform="translate(0 6)">
    <ellipse cx="120" cy="34" rx="108" ry="26" fill="currentColor" fill-opacity="0.06" />
    <polyline points="16,58 64,38 112,46 160,20 224,28" fill="none" stroke="currentColor" stroke-width="2" />
    <polygon points="16,66 36,56 56,64" fill="currentColor" fill-opacity="0.24" />
    <path d="M16 20 Q 120 -8 224 20" fill="none" stroke="currentColor" stroke-opacity="0.4" stroke-dasharray="3 2" />
  </g>
  <svg:text x="12" y="74" font-size="10" font-weight="600">
    p95 <svg:tspan font-weight="400" fill-opacity="0.6">· last 24 h</svg:tspan>
  </svg:text>
</svg>
```

### Worked Exemplar: State-Driven Latency Budget Meter

`<svg>` attributes accept `{expr}` values and `{list.map(...)}` children, allowing controls to drive vector geometry directly:

```genui
const [networkMs, setNetworkMs] = useState(45)
const [computeMs, setComputeMs] = useState(70)
const totalMs = networkMs + computeMs
const netW = Math.min(400, networkMs * 2)
const compW = Math.max(0, Math.min(400 - netW, computeMs * 2))

<Card>
  <Column gap={8}>
    <Row justify="between" align="center">
      <Heading level={4}>Turn Latency Budget (200 ms SLO)</Heading>
      <Badge tone={totalMs > 200 ? 'danger' : 'success'}>{totalMs} ms</Badge>
    </Row>
    <svg viewBox="0 0 400 44" role="img" aria-label="Latency breakdown bar">
      <rect x="0" y="8" width="400" height="18" rx="4" fill="currentColor" fill-opacity="0.08" />
      <rect x="0" y="8" width={netW} height="18" rx="4" fill="currentColor" fill-opacity="0.28" transition="fast" />
      <rect
        x={netW}
        y="8"
        width={compW}
        height="18"
        rx="4"
        fill={totalMs > 200 ? '#dc2626' : 'currentColor'}
        fill-opacity="0.55"
        transition="fast"
      />
      <line x1="400" y1="4" x2="400" y2="30" stroke="currentColor" stroke-opacity="0.4" stroke-dasharray="3 2" />
      <svg:text x="2" y="40" font-size="10">Network: {networkMs} ms</svg:text>
      <svg:text x="140" y="40" font-size="10">Compute: {computeMs} ms</svg:text>
      <svg:text x="396" y="40" font-size="10" text-anchor="end">200 ms SLO</svg:text>
    </svg>
    <Slider label="Network" value={networkMs} min={5} max={150} unit=" ms" onChange={setNetworkMs} />
    <Slider label="Compute" value={computeMs} min={10} max={180} unit=" ms" onChange={setComputeMs} />
  </Column>
</Card>
```

### Worked Exemplar: Continuous Pointer Drag in `viewBox` Coordinates

Attach `onPointerDown`/`onPointerMove`/`onPointerUp` to `<svg>` to build draggable control handles, curves, or scrubbers directly in `viewBox` coordinates:

```genui
const [cx, setCx] = useState(140)
const [cy, setCy] = useState(32)
const [dragging, setDragging] = useState(false)
const updatePoint = (pt) => {
  setCx(Math.max(20, Math.min(260, Math.round(pt.x))))
  setCy(Math.max(12, Math.min(108, Math.round(pt.y))))
}

<Card title="Quadratic Bézier Control Point" subtitle="Drag anywhere on the canvas to bend the curve.">
  <Column gap={8}>
    <svg
      viewBox="0 0 280 120"
      role="img"
      aria-label="Interactive Bezier curve"
      onPointerDown={(pt) => { setDragging(true); updatePoint(pt); }}
      onPointerMove={(pt) => { if (dragging || pt.pressed) updatePoint(pt); }}
      onPointerUp={() => setDragging(false)}
    >
      <rect x="0" y="0" width="280" height="120" rx="8" fill="currentColor" fill-opacity="0.04" />
      <line x1="20" y1="96" x2={cx} y2={cy} stroke="currentColor" stroke-opacity="0.25" stroke-dasharray="3 3" />
      <line x1="260" y1="96" x2={cx} y2={cy} stroke="currentColor" stroke-opacity="0.25" stroke-dasharray="3 3" />
      <path d={`M 20 96 Q ${cx} ${cy} 260 96`} fill="none" stroke="#2563eb" stroke-width="2.5" />
      <circle cx="20" cy="96" r="4" fill="currentColor" fill-opacity="0.5" />
      <circle cx="260" cy="96" r="4" fill="currentColor" fill-opacity="0.5" />
      <circle cx={cx} cy={cy} r="7" fill="#2563eb" />
    </svg>
    <Text muted tabular>Control point: ({cx}, {cy})</Text>
  </Column>
</Card>
```
