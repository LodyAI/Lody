# Layout and Typography Components

All UI and typography tags use `PascalCase` and map to `@lody/ui` design-token primitives. Raw HTML elements (`<div>`, `<span>`, `<strong>`, `<em>`, `<br>`) are not part of the catalog.

## `Card`

Bounded surface container grouping a coherent interactive tool or structured status summary. Do not wrap ordinary narrative prose in a `<Card>`.

```genui
<Card>
  <Column gap={6}>
    <Heading level={4}>Migration Summary</Heading>
    <Text muted>3 tables backfilled · 0 lock timeouts</Text>
  </Column>
</Card>
```

## `Row` & `Column`

Flexbox layout containers:

- `Row` aligns items horizontally (`align-items: center`, `flex-wrap: wrap`).
- `Column` stacks children vertically.
- Both accept `gap` as a number in pixels (defaults to `8px` theme token scale).

```genui
<Card>
  <Row gap={10}>
    <Icon name="database" color="accent" />
    <Text>Primary replica</Text>
    <Spacer />
    <Badge tone="success">healthy</Badge>
  </Row>
</Card>
```

## `Divider` & `Spacer`

- `<Divider />` renders a horizontal hairline separator between vertical sections inside a `Column` or `Card`.
- `<Spacer />` expands (`flex: 1`) along a `Row` or `Column` to push trailing controls or badges to the far edge; optional `size` sets a minimum pixel span.

```genui
<Card>
  <Column gap={8}>
    <Row>
      <Text muted>Build</Text>
      <Spacer />
      <Badge tone="success">passing</Badge>
    </Row>
    <Divider />
    <Row>
      <Text muted>Deploy</Text>
      <Spacer />
      <Badge tone="running">rolling out</Badge>
    </Row>
  </Column>
</Card>
```

## `Text` & `Heading`

- `<Text>` renders body copy (`white-space: pre-wrap`). Props: `muted` (boolean secondary label ink), `size` (optional pixel font size). Standard JSX inline whitespace is preserved around `{expr}` interpolations, and multiline lines collapse cleanly with single spaces.
- `<Heading>` renders a section title (`level={1}` through `level={6}`, default `3`). Prefer `level={4}` inside compact cards.

```genui
{@state const [zones, setZones] = useState(3)}
<Column gap={4}>
  <Heading level={4}>Edge Gateway</Heading>
  <Text>Sustained rate: {zones * 480} req/s across {zones} zones</Text>
  <Slider value={zones} min={1} max={6} onChange={(n) => setZones(n)} />
  <Text muted>99th percentile latency remains below 18 ms.</Text>
</Column>
```

## `Badge`

Semantic status pill marking genuine state (one badge per distinct status, never decorative emphasis).

- `tone`: `'neutral'` (default) | `'success'` | `'warning'` | `'danger'` | `'running'`.
- Also permitted inline in ordinary Markdown prose and table cells with literal attributes (`<Badge tone="success">passing</Badge>`).

```genui
{@state const [live, setLive] = useState(true)}
<Row gap={8}>
  <Switch checked={live} onCheckedChange={(v) => setLive(v)} />
  <Badge tone={live ? 'running' : 'neutral'}>{live ? 'Streaming' : 'Paused'}</Badge>
</Row>
```

## `Icon`

Renders a Lucide vector icon by kebab-case `name` (`circle-check`, `circle-x`, `triangle-alert`, `info`, `terminal`, `git-branch`, …).

- `size`: pixel dimension (default `14`).
- `color`: `'danger'` | `'success'` | `'warning'` | `'accent'` (defaults to secondary label ink).
- Unknown icon names render nothing cleanly. Also permitted inline in ordinary Markdown with literal attributes (`<Icon name="circle-check" color="success" />`).

```genui
<Row gap={8}>
  <Icon name="triangle-alert" color="warning" size={16} />
  <Text>2 replicas lag behind the primary</Text>
  <Spacer />
  <Badge tone="warning">degraded</Badge>
</Row>
```
