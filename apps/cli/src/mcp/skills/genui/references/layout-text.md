# Layout, Media, Object Chips, Tables & Disclosure Reference

Raw HTML tags (`<div>`, `<span>`, `<table>`, `<img>`) are not registered in the catalog.

## Shared Container Layout & Surface Props

Accepted by `Box`, `Row`, `Column`, and `Card`:

```ts
type SafeLength = number | `${number}${'px' | '%' | 'em' | 'rem' | 'ch' | 'vh' | 'vw'}` | 'auto' | 'fit-content' | 'min-content' | 'max-content';
type SurfaceBackground =
  | 'subtle' | 'surface-secondary'
  | 'sunken' | 'surface-tertiary'
  | 'surface' | 'elevated'
  | 'accent' | 'accent-solid'
  | 'success' | 'success-solid'
  | 'warning' | 'warning-solid'
  | 'danger' | 'danger-solid'
  | 'transparent'
  | string; // safe #hex, rgb(), rgba(), hsl(), hsla(), oklch(), oklab(), currentColor
type SurfaceRadius = 'none' | 'sm' | 'md' | 'lg' | 'xl' | '2xl' | 'full' | number;
type SurfaceBorder = boolean | 'subtle' | 'strong' | 'dashed' | 'accent' | 'success' | 'warning' | 'danger' | string;

interface ContainerStyleProps {
  width?: SafeLength;
  height?: SafeLength;
  minWidth?: SafeLength;
  maxWidth?: SafeLength;
  minHeight?: SafeLength;
  maxHeight?: SafeLength;
  gap?: number;
  padding?: number;
  paddingX?: number;
  paddingY?: number;
  align?: 'start' | 'center' | 'end' | 'stretch' | 'baseline';
  justify?: 'start' | 'center' | 'end' | 'between';
  flex?: number | string | boolean;
  shrink?: number;
  span?: number; // column span inside <Grid>
  background?: SurfaceBackground; // alias: bg
  radius?: SurfaceRadius;
  border?: SurfaceBorder;
  opacity?: number; // 0..1
  clip?: boolean; // overflow: hidden
  scroll?: boolean | 'x' | 'y';
  position?: 'relative' | 'absolute';
  top?: SafeLength;
  right?: SafeLength;
  bottom?: SafeLength;
  left?: SafeLength;
  inset?: SafeLength;
  zIndex?: number; // clamped 0..20
  transform?: string; // allowlisted translate/scale/rotate/skew functions only
  transformOrigin?: string; // e.g. 'center', 'top left', '50% 50%'
  transition?: boolean | 'fast' | 'normal' | 'slow' | 'none' | number; // ms clamped 50..1500
  cursor?: 'pointer' | 'default';
  onClick?: () => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}
```

## Layout Containers

- **`Card`**: `ContainerStyleProps & { title?: string; subtitle?: string; caption?: string }`
- **`Grid`**: `{ cols?: number /* 1..6, default 2; collapses <= 420px */; gap?: number; align?: ContainerStyleProps['align'] }`
- **`Carousel`**: `{ itemWidth?: number | SafeLength /* clamped 80..640px, default 240; maxWidth 88% */; gap?: number /* 0..48, default 12 */; title?: string; subtitle?: string; span?: number }` — each direct or mapped child renders as one horizontal `scroll-snap` slide with prev/next chevron buttons.
- **`Box`**: `ContainerStyleProps & { variant?: 'subtle' | 'outlined' | 'tinted' | 'plain'; tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'; direction?: 'column' | 'row'; wrap?: boolean }`
- **`Row`**: `ContainerStyleProps & { wrap?: boolean /* default true */ }`
- **`Column`**: `ContainerStyleProps`
- **`Divider`**: `{}`
- **`Spacer`**: `{ size?: number }`

## `Image` & Workspace Object Chips (`FileRef`, `SessionRef`, `TodayRef`)

```ts
interface ImageProps {
  src: string; // https://, loopback http://localhost, /session-images/..., /api/..., or base64 data:image/(png|jpeg|gif|webp|avif)
  alt?: string;
  caption?: string;
  aspectRatio?: number | `${number}/${number}` | `${number}:${number}`; // clamped 0.2..5
  fit?: 'cover' | 'contain'; // defaults to 'cover' when aspectRatio/height is set, else 'contain'
  width?: SafeLength;
  height?: SafeLength;
  maxHeight?: SafeLength; // default '32rem' when unconstrained
  radius?: SurfaceRadius; // default 'md'
  border?: SurfaceBorder;
  onClick?: () => void; // custom click action; when omitted, clicking opens Lody's zoomable lightbox
  span?: number;
}
```

`FileRef`, `SessionRef`, and `TodayRef` work inside ```` ```genui ```` fences and as literal-prop inline tags in ordinary Markdown prose and GFM table cells (degrading to inert `<span>` in readonly share views or when targets fail validation):

```ts
interface FileRefProps {
  path: string; // workspace-relative or absolute file path (no non-file URI schemes)
  line?: number; // 1-based start line
  endLine?: number; // 1-based end line
  label?: string; // overridden by plain-text children
  children?: string;
}

interface SessionRefProps {
  id?: string; // alias: target | sessionId (bare session ID or lody://session/... URI)
  target?: string;
  label?: string;
  children?: string;
}

interface TodayRefProps {
  date?: string; // YYYY-MM-DD
  focus?: string; // 'day' or '<counter>@<peer>'
  target?: string; // lody://today/... URI, YYYY-MM-DD, or focus token
  label?: string;
  children?: string;
}
```

## Compound Data & Disclosure Components

### `Table`, `Table:Row`, `Table:Cell`
```jsx
<Table compact caption="Optional footnote" span={2}>
  <Table:Row header>
    <Table:Cell>Name</Table:Cell>
    <Table:Cell align="end" width={96}>Value</Table:Cell>
  </Table:Row>
  <Table:Row selected={isSelected} onClick={() => selectRow()}>
    <Table:Cell>Row A</Table:Cell>
    <Table:Cell align="end">42</Table:Cell>
  </Table:Row>
</Table>
```

### `Tabs` & `Tabs:Panel`
`Tabs` props: `{ value?: string; defaultValue?: string; onChange?: (value: string) => void; size?: 'small' | 'medium' | 'large'; stretch?: boolean }`.
```jsx
<Tabs defaultValue="a">
  <Tabs:Panel value="a" label="Tab A">...</Tabs:Panel>
  <Tabs:Panel value="b" label="Tab B">...</Tabs:Panel>
</Tabs>
```

### `Accordion` & `Accordion:Item`
`Accordion` props: `{ value?: string | string[]; defaultValue?: string | string[]; onChange?: (next: string | string[]) => void; multiple?: boolean }`.
```jsx
<Accordion defaultValue="s1">
  <Accordion:Item value="s1" title="Section 1" disabled={false}>...</Accordion:Item>
</Accordion>
```

## Content, Feedback & Typography

- **`Text`**: `{ inline?: boolean; muted?: boolean; size?: 'xs' | 'sm' | 'small' | 'md' | 'medium' | 'lg' | 'large' | 'xl' | number; weight?: 'normal' | 'medium' | 'semibold' | 'bold' | number; tone?: 'muted' | 'accent' | 'success' | 'warning' | 'danger'; align?: 'start' | 'center' | 'end'; tabular?: boolean; italic?: boolean; underline?: boolean; strikethrough?: boolean }`
- **`Span`**: inline run accepting the same styling props as `Text` (except `inline` and `align`).
- **`Heading`**: `{ level?: 1 | 2 | 3 | 4 | 5 | 6 /* default 3 */; align?: 'start' | 'center' | 'end' }`
- **`List`** & **`List:Item`**: `List` takes `{ marker?: 'bullet' | 'number' | 'none'; gap?: number; span?: number }`; children are `<List:Item>...</List:Item>`.
- **`Code`**: `{ children?: ReactNode }` — inline monospace span.
- **`CodeBlock`**: `{ code?: string; language?: string; title?: string; children?: string }`
- **`Diff`**: `{ before: string; after: string; title?: string; mode?: 'inline' | 'lines'; mono?: boolean }`
- **`Link`**: `{ href: string /* https:, http:, or mailto: only */; children?: ReactNode }`
- **`Badge`**: `{ tone?: 'neutral' | 'success' | 'warning' | 'danger' | 'running'; onClick?: () => void; children?: ReactNode }` (also inline in Markdown with literal props)
- **`Icon`**: `{ name: string /* kebab-case Lucide icon name */; size?: number /* default 14 */; color?: 'accent' | 'success' | 'warning' | 'danger' }` (also inline in Markdown)
- **`Progress`**: `{ value?: number | null; max?: number /* default 100 */; label?: string; showValue?: boolean; tone?: 'running' | 'neutral' | 'success' | 'warning' | 'danger' }` (also inline in Markdown)
- **`Alert`**: `{ tone?: 'neutral' | 'success' | 'warning' | 'danger'; title?: string; children?: ReactNode }`
