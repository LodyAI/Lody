# Wireframes (`Mock`) & Confined Vector Graphics (`svg`) Reference

## 1. `Mock` Family — Auto-Laid-Out Greyscale Wireframes

`<Mock>` computes coordinates via a deterministic flex pass and renders a theme-adaptive greyscale `<svg>`.

### Tags & Props

```ts
type MockTone =
  | 'deep'  // 0.50 solid
  | 'mid'   // 0.30 solid (default)
  | 'band'  // 0.16 solid
  | 'soft'  // 0.09 solid
  | 'faint'; // 0.05 fill + dashed stroke

interface MockRootProps {
  w?: number; // default 480
  h?: number; // auto-measured from children when omitted
  pad?: number; // default 4
  gap?: number; // default 2 when multiple root children stack vertically
  'aria-label'?: string;
}

interface MockContainerProps {
  gap?: number; // default 1
  pad?: number; // default 1
  w?: number; // fixed pixel width inside Mock:Row (omit for proportional flex)
  h?: number; // fixed pixel height inside Mock:Col (omit for proportional flex)
  flex?: number; // main-axis ratio weight (default 1 when w/h omitted)
}

interface MockBoxProps {
  label?: string; // primary centered title
  sub?: string;   // secondary line
  hint?: string;  // third caption line
  tone?: MockTone;
  w?: number;
  h?: number;
  flex?: number;
}

interface MockCellProps {
  label?: string; // single centered line
  tone?: MockTone;
  w?: number;
  h?: number;
  flex?: number;
}

interface MockLinesProps {
  count?: number; // placeholder bar count (default 3)
  size?: number;  // bar height px (default 7)
  pad?: number;   // inset px (default 6)
  lastShort?: boolean; // default true (62% width on last bar)
}
```

Nesting structure (`Mock:Row`, `Mock:Col`, `Mock:Box`, `Mock:Cell`, `Mock:Lines`):
```jsx
<Mock>
  <Mock:Row>
    <Mock:Cell w={84} tone="band" label="Rail" />
    <Mock:Box flex={1} tone="soft" label="Main" sub="Detail" />
  </Mock:Row>
</Mock>
```

---

## 2. Confined `svg` Family — Coordinate Vector Geometry

`<svg>` composes standalone or inside `Grid`, `Carousel`, `Row`, `Column`, `Box`, and `Card`. It inherits `fill="currentColor"` and the system UI font stack by default.

### Allowed Tags

- **Root & defs**: `svg`, `defs`, `linearGradient`, `radialGradient`, `stop`, `clipPath`, `marker`
- **Groups & geometry**: `g`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `path`
- **Text (namespaced)**: `svg:text`, `svg:tspan` (unprefixed `<Text>` is the HTML paragraph component; `<image>`, `<foreignObject>`, `<use>`, `<script>`, and `<a>` do not exist)

### Attribute Whitelist

Attributes outside this whitelist — including `style`, `class`, `className`, `href`, and external `url(https://...)` paint references — are silently dropped. Only local `#id` references (`/^url\(#[A-Za-z_][\w-]{0,63}\)$/`) are permitted in `fill`, `stroke`, `clip-path`, and `marker-*`.

- **Shared paint & transform (`SVG_PAINT`)**: `color`, `fill`, `fill-opacity`, `fill-rule`, `stroke`, `stroke-width`, `stroke-opacity`, `stroke-dasharray`, `stroke-dashoffset`, `stroke-linecap`, `stroke-linejoin`, `stroke-miterlimit`, `opacity`, `transform`, `vector-effect`, `clip-path`, `marker-start`, `marker-mid`, `marker-end`, `cursor`, `pointer-events`
- **`svg` root**: `SVG_PAINT` + `viewBox`, `preserveAspectRatio`, `width`, `height`, `role`, `aria-label`, `aria-hidden`
- **Geometry**:
  - `rect`: `SVG_PAINT` + `x`, `y`, `width`, `height`, `rx`, `ry`
  - `circle`: `SVG_PAINT` + `cx`, `cy`, `r`
  - `ellipse`: `SVG_PAINT` + `cx`, `cy`, `rx`, `ry`
  - `line`: `SVG_PAINT` + `x1`, `y1`, `x2`, `y2`
  - `polyline` / `polygon`: `SVG_PAINT` + `points`
  - `path`: `SVG_PAINT` + `d`
- **`svg:text` & `svg:tspan`**: `SVG_PAINT` + `x`, `y`, `dx`, `dy`, `rotate`, `text-anchor`, `dominant-baseline`, `font-size`, `font-weight`, `font-style`, `font-family`, `letter-spacing`
- **Gradients, clip & marker**:
  - `linearGradient`: `id`, `x1`, `y1`, `x2`, `y2`, `gradientUnits`, `gradientTransform`, `spreadMethod`
  - `radialGradient`: `id`, `cx`, `cy`, `r`, `fx`, `fy`, `gradientUnits`, `gradientTransform`, `spreadMethod`
  - `stop`: `offset`, `stop-color`, `stop-opacity`
  - `clipPath`: `id`, `clipPathUnits`
  - `marker`: `id`, `viewBox`, `refX`, `refY`, `markerWidth`, `markerHeight`, `orient`, `markerUnits`

### Events, Transitions & `viewBox` Pointer Coordinates

- **Shape callbacks & motion** (accepted on `g`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `path`, `svg:text`):
  - `onClick?: () => void`, `onMouseEnter?: () => void`, `onMouseLeave?: () => void`
  - `transition?: boolean | 'fast' | 'normal' | 'slow' | 'none' | number`
  - `transformOrigin?: string`
- **Pointer drag callbacks** (accepted on `<svg>` and interactive shapes, with automatic pointer capture):
  ```ts
  interface SvgPointerPoint {
    x: number; // projected into the enclosing <svg> viewBox coordinate space
    y: number;
    pressed: boolean;
  }
  ```
  `onPointerDown?: (pt: SvgPointerPoint) => void`
  `onPointerMove?: (pt: SvgPointerPoint) => void`
  `onPointerUp?: (pt: SvgPointerPoint) => void`

Minimal `viewBox`-projected drag contract:

```genui
const [knobX, setKnobX] = useState(80)
<svg
  viewBox="0 0 200 40"
  height="40"
  onPointerDown={(pt) => setKnobX(Math.max(12, Math.min(188, Math.round(pt.x))))}
  onPointerMove={(pt) => pt.pressed && setKnobX(Math.max(12, Math.min(188, Math.round(pt.x))))}
>
  <line x1="12" y1="20" x2="188" y2="20" stroke="currentColor" stroke-opacity="0.25" stroke-width="2" />
  <circle cx={knobX} cy="20" r="8" fill="currentColor" cursor="pointer" />
</svg>
```
