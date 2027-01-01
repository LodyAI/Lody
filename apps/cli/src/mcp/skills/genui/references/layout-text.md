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

## Grounded Citations & External Entity Cards (`Citation`, `SourceCard`)

`Citation` works inside ```` ```genui ```` fences and as a literal-prop inline tag in ordinary Markdown prose and GFM table cells. `SourceCard` automatically derives the leading domain label from `href` so displayed hostnames cannot spoof another origin, and validates `image` under the same `Image` safety and readonly-share boundaries:

```ts
interface CitationProps {
  href?: string; // explicit https:// or http:// URL (degrades to inert <span> when omitted/invalid)
  index?: number | string; // e.g. 1, 'A'
  label?: string; // defaults to clean hostname of href; overridden by plain-text children
  title?: string; // optional full source title shown in hover/focus tooltip
  children?: string;
}

interface SourceCardProps {
  title: string;
  href?: string; // explicit https:// or http:// URL; renders native <a target="_blank"> unless onClick is set
  source?: string; // publisher/repository qualifier (appended after parsed hostname when href is set)
  snippet?: string; // alias: description (2-line clamped excerpt)
  image?: string; // safe image URL or base64 data:image/* thumbnail
  index?: number | string; // citation number badge matching <Citation index={...} />
  meta?: string; // alias: publishedAt (e.g. '2026-11', '$249 · In stock')
  badge?: string;
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  onClick?: () => void;
  span?: number;
}
```

## Avatars, Keycaps & Floating Disclosures (`Avatar`, `AvatarGroup`, `Kbd`, `Tooltip`, `Popover`)

`Avatar` and `Kbd` also work as literal-prop inline tags in ordinary Markdown prose and GFM table cells.

```ts
type AvatarSize = 'mini' | 'small' | 'medium' | 'large' | 'xlarge';

interface AvatarProps {
  name?: string; // derives 1–2 grapheme initials when fallback is omitted
  src?: string; // safe image URL; omitted automatically in readonly shares to show initials
  fallback?: string; // explicit 1–3 char override
  alt?: string;
  size?: AvatarSize; // default 'small'
  shape?: 'circle' | 'tile'; // default 'circle' ('tile' for repos/workspaces/products)
}

interface AvatarGroupProps {
  items?: Array<string | { id?: string; name?: string; src?: string; fallback?: string; shape?: 'circle' | 'tile' }>;
  max?: number; // default 5; renders '+N' overflow counter for remaining items
  size?: AvatarSize; // default 'small'
  shape?: 'circle' | 'tile';
  children?: ReactNode; // <Avatar> elements when items is omitted
}

interface KbdProps {
  keys?: string[] | string; // e.g. ['⌘', 'Shift', 'P'] or '⌘+K'
  size?: 'small' | 'medium'; // default 'small'
  children?: string; // e.g. <Kbd>Esc</Kbd> or <Kbd>⌘+K</Kbd>
}

interface TooltipProps {
  content: ReactNode; // string or catalog JSX shown on hover/focus
  side?: 'top' | 'bottom' | 'left' | 'right'; // default 'top'
  align?: 'start' | 'center' | 'end'; // default 'center'
  children: ReactNode; // trigger text or catalog element
}

interface PopoverProps {
  label?: string; // default @lody/ui Button trigger label when trigger is omitted
  trigger?: ReactNode; // optional custom catalog JSX trigger element
  title?: string;
  description?: string;
  variant?: 'secondary' | 'ghost' | 'primary' | 'destructive' | 'link'; // default 'secondary'
  size?: 'mini' | 'small' | 'medium' | 'large'; // default 'small'
  side?: 'top' | 'bottom' | 'left' | 'right'; // default 'bottom'
  align?: 'start' | 'center' | 'end'; // default 'start'
  width?: SafeLength;
  maxWidth?: SafeLength; // default 340
  children: ReactNode; // floating panel body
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
