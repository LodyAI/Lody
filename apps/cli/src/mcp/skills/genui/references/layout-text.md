# Layout, Surfaces, Data Tables & Disclosure

All UI and typography tags use `PascalCase` and map to `@lody/ui` design-token primitives. Raw HTML tags (`<div>`, `<span>`, `<table>`, `<strong>`) are not part of the catalog.

## `Card`, `Grid` & `Box`

- **`Card`**: framed container for a tool, visual, or structured summary (`title`, `subtitle`, `caption`, `padding`, `span`). Never wrap plain narrative prose in a `<Card>`.
- **`Grid`**: responsive equal-width grid (`cols`: `1`–`6` default `2`, `gap` default `12`, `align`). Automatically collapses to a single column on narrow panes (including spanning children).
- **`Box`**: low-level composable layout & surface primitive. Good defaults when bare (`variant="subtle"`, padding `12`, rounded); open full composition when needed:
  - Surface: `variant` (`'subtle'` | `'outlined'` | `'tinted'` | `'plain'`), `tone`, `background` (`'surface'`, `'surface-secondary'`, `'surface-tertiary'`, `'accent'`, `'accent-solid'`, `'success'`, `'success-solid'`, `'warning'`, `'warning-solid'`, `'danger'`, `'danger-solid'`, `'transparent'`, or safe `#hex`/`rgb()`/`hsl()`), `radius` (`'none'` | `'sm'` | `'md'` | `'lg'` | `'xl'` | `'2xl'` | `'full'` | px), `border` (`true` | `'subtle'` | `'strong'` | `'dashed'` | tone), `opacity` (`0`–`1`).
  - Geometry, layout & motion: `direction` (`'column'` | `'row'`), `width`, `height`, `minWidth`, `maxWidth`, `minHeight`, `maxHeight`, `gap`, `padding`, `paddingX`, `paddingY`, `align`, `justify`, `flex`, `shrink`, `span`, `clip` (`overflow: hidden`), `scroll` (`true` | `'x'` | `'y'`), `position` (`'relative'` | `'absolute'`), `top`/`right`/`bottom`/`left`/`inset`, `zIndex`, `transform` (allowlisted `translate`/`scale`/`rotate`/`skew`), `transformOrigin`, `transition` (`true` | `'fast'` | `'normal'` | `'slow'` | ms | `'none'`).
  - Interaction: `selected`, `onClick`, `onMouseEnter`, `onMouseLeave`.
  `Row`, `Column`, and `Card` share the same sizing, surface, clipping, positioning, motion, and interaction props.

```genui
const [picked, setPicked] = useState('beta')
<Column gap={10}>
  <Grid cols={2} gap={12}>
    <Box variant="outlined" selected={picked === 'alpha'} onClick={() => setPicked('alpha')}>
      <Text weight="semibold">Alpha</Text>
      <Text muted>Fast channel, unit checks only</Text>
    </Box>
    <Box variant="outlined" selected={picked === 'beta'} onClick={() => setPicked('beta')}>
      <Text weight="semibold">Beta & Latest</Text>
      <Text muted>Full E2E journey suite required</Text>
    </Box>
  </Grid>
  <Box background="surface-tertiary" height={6} padding={0} radius="full" clip>
    <Box background="accent-solid" width={picked === 'beta' ? '92%' : '35%'} height="100%" padding={0} radius="full" transition />
  </Box>
</Column>
```

## `Row`, `Column`, `Divider` & `Spacer`

- **`Row`**: horizontal flex (`gap`, `align`: `'start' | 'center' | 'end' | 'stretch' | 'baseline'`, `justify`: `'start' | 'center' | 'end' | 'between'`, `wrap` default `true`, `flex`, `span`). Pass `wrap={false}` for fixed-visual + text rows.
- **`Column`**: vertical flex (`gap`, `align`, `justify`, `flex`, `span`).
- **`Divider`**: horizontal hairline separator.
- **`Spacer`**: expands (`flex: 1`, optional `size` minimum px) to push siblings apart.

## `Table`, `Table:Row` & `Table:Cell`

Interactive or structured data table built with `@lody/ui` surface tokens. Rows support `onClick` and `selected` for master-detail inspection.

- **`Table`**: `caption`, `compact` (tighter padding), `span`
- **`Table:Row`**: `header` (places row in `<thead>`), `selected`, `onClick`
- **`Table:Cell`**: `align` (`'start'` | `'center'` | `'end'`), `width` (px number or CSS string), `header`

```genui
const EVENTS = [
  { id: 'EVT-1042', gateway: 'PayCo', status: 'warning', amount: '+120', note: 'Webhook awaiting idempotency confirmation.' },
  { id: 'EVT-1041', gateway: 'App Store', status: 'success', amount: '+3,200', note: 'Subscription renewal posted to ledger.' },
]
const [selectedId, setSelectedId] = useState('EVT-1042')
const current = EVENTS.find((e) => e.id === selectedId) ?? EVENTS[0]

<Column gap={10}>
  <Table compact caption="Click a row to inspect details.">
    <Table:Row header>
      <Table:Cell>Event</Table:Cell>
      <Table:Cell>Gateway</Table:Cell>
      <Table:Cell align="end">Credits</Table:Cell>
    </Table:Row>
    {EVENTS.map((ev) => (
      <Table:Row key={ev.id} selected={ev.id === selectedId} onClick={() => setSelectedId(ev.id)}>
        <Table:Cell><Text weight="medium">{ev.id}</Text></Table:Cell>
        <Table:Cell><Badge tone={ev.status}>{ev.gateway}</Badge></Table:Cell>
        <Table:Cell align="end"><Text tabular>{ev.amount}</Text></Table:Cell>
      </Table:Row>
    ))}
  </Table>
  <Box variant="subtle">
    <Text weight="semibold">{current.id}</Text>
    <Text muted>{current.note}</Text>
  </Box>
</Column>
```

## `Tabs` & `Tabs:Panel`

Segmented tab strip switching parallel panels (uncontrolled via `defaultValue`, or controlled via `value` + `onChange`).

- **`Tabs`**: `defaultValue`, `value`, `onChange(v)`, `size` (`'small'` | `'medium'` | `'large'`), `stretch`
- **`Tabs:Panel`**: `value`, `label`, `children`

```genui
<Card>
  <Tabs defaultValue="alpha">
    <Tabs:Panel value="alpha" label="Alpha">
      <Text muted>Fast channel: unit tests and smoke check only.</Text>
    </Tabs:Panel>
    <Tabs:Panel value="beta" label="Beta">
      <Text muted>Full E2E journey gate before promotion.</Text>
    </Tabs:Panel>
  </Tabs>
</Card>
```

## `Accordion` & `Accordion:Item`

Collapsible disclosure stack wrapping `@lody/ui` `Accordion`.

- **`Accordion`**: `defaultValue` (string or `string[]`), `value`, `onChange`, `multiple` (boolean)
- **`Accordion:Item`**: `value`, `title` (or `label`), `disabled`, `children`

```genui
<Card title="Migration Details">
  <Accordion defaultValue="preflight">
    <Accordion:Item value="preflight" title="1. Preflight snapshot">
      <Text muted>Verifies WAL checkpoint and available disk headroom.</Text>
    </Accordion:Item>
    <Accordion:Item value="backfill" title="2. Online backfill">
      <Text muted>Processes 10,000 rows per batch with zero table locks.</Text>
    </Accordion:Item>
  </Accordion>
</Card>
```

## `CodeBlock`, `Diff`, `Link`, `List` & Typography

- **`CodeBlock`**: framed monospace block with header and copy button (`code`, `language`, `title`).
- **`Diff`**: inline word-level or multi-line diff viewer (`before`, `after`, `title`, `mode`: `'inline'` | `'lines'`, `mono`).
- **`Link`**: safe external link (`href` must use `https:`, `http:`, or `mailto:`).
- **`Text`** & **`Span`**: `Text` renders a paragraph (or inline `<span>` with `inline`); `Span` styles inline runs inside `Text` or `List:Item` without line breaks (`muted`, `size`: `'xs' | 'sm' | 'small' | 'md' | 'medium' | 'lg' | 'large' | 'xl'` or positive px number, `weight`, `tone`, `tabular`, `italic`, `underline`, `strikethrough`; `align` on block `Text`).
- **`List`** & **`List:Item`**: native bulleted (`marker="bullet"`), numbered (`marker="number"`), or unstyled (`marker="none"`) lists with optional `gap` and `span`.
- **`Code`** / **`Heading`** / **`Badge`** (`onClick` optional) / **`Progress`** / **`Alert`** / **`Icon`**.

```genui
<Card title="Key Takeaways">
  <List marker="bullet" gap={6}>
    <List:Item><Text><Span weight="semibold">Latency:</Span> p95 dropped by <Span tone="success" tabular>34%</Span>.</Text></List:Item>
    <List:Item><Text><Span weight="semibold">Cost:</Span> saves <Span tone="accent" tabular>$420 / mo</Span> at current volume.</Text></List:Item>
  </List>
</Card>
```

```genui
const [view, setView] = useState('diff')
const BEFORE = 'The beta opens Tuesday. Get approval from Design before launch. Invite 50 teams.'
const AFTER = 'The beta opens Thursday. Get approval from Design and Support before launch. Invite 50 teams.'

<Card title="Draft Revision">
  <Column gap={10}>
    <SegmentedControl value={view} onChange={setView} options={[{ value: 'diff', label: 'Diff' }, { value: 'before', label: 'Original' }, { value: 'after', label: 'Revised' }]} />
    {view === 'diff' ? <Diff title="Changes" before={BEFORE} after={AFTER} /> : <Box variant="subtle"><Text>{view === 'before' ? BEFORE : AFTER}</Text></Box>}
  </Column>
</Card>
```
