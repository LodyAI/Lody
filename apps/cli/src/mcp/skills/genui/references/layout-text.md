# Layout, Surfaces, and Typography Components

All UI and typography tags use `PascalCase` and map to `@lody/ui` design-token primitives. Raw HTML elements (`<div>`, `<span>`, `<strong>`, `<em>`, `<br>`) are not part of the catalog.

## `Card`

Bounded surface container grouping an interactive tool, structured summary, or illustrated list. Do not wrap ordinary narrative prose in a `<Card>`.

- `title`: optional card heading
- `subtitle`: optional muted description beneath `title`
- `caption`: optional muted footer note
- `padding`: optional pixel padding override
- `span`: column span when placed inside `<Grid>`

```genui
<Card title="Migration Summary" subtitle="3 tables backfilled · 0 lock timeouts" caption="Completed on primary replica.">
  <Progress value={100} tone="success" label="Backfill" showValue />
</Card>
```

## `Grid`

Equal-width CSS grid for side-by-side bento cards, stats, or comparisons (`align-items: stretch` so sibling cards share height).

- `cols`: number of columns (`1`–`6`, default `2`)
- `gap`: gap in pixels (default `12`)
- `align`: `'stretch'` (default) | `'start'` | `'center'` | `'end'`

Child `Card`, `Box`, `Stat`, `Row`, and `Column` elements accept `span={n}` to span multiple columns.

```genui
<Grid cols={2} gap={12}>
  <Box variant="outlined">
    <Text weight="semibold">Alpha</Text>
    <Text muted>Fast channel, unit checks only</Text>
  </Box>
  <Box variant="outlined">
    <Text weight="semibold">Beta & Latest</Text>
    <Text muted>Full E2E journey suite</Text>
  </Box>
</Grid>
```

## `Box`

Lightweight nestable surface container for semantic callout blocks, list cards inside a `<Card>`, or full-width footer strips.

- `variant`: `'subtle'` (default) | `'outlined'` | `'tinted'`
- `tone`: `'neutral'` (default) | `'success'` | `'warning'` | `'danger'` | `'accent'`
- `padding`: pixel padding (default `12`)
- `align`: `'start'` | `'center'` | `'end'`
- `flex`: flex grow factor inside `Row` / `Column`
- `span`: column span inside `Grid`

```genui
<Column gap={8}>
  <Box variant="tinted" tone="warning">
    <Text weight="semibold">Partial Rollout</Text>
    <Text muted>Only 1 of 20 journeys runs automatically on release tags.</Text>
  </Box>
  <Box variant="subtle" align="center">
    <Text muted>External execution continues through MCP / ACP.</Text>
  </Box>
</Column>
```

## `Row` & `Column`

Flexbox layout containers:

- `Row`: horizontal flex (`gap`, `align`: `'start' | 'center' | 'end' | 'stretch' | 'baseline'`, `justify`: `'start' | 'center' | 'end' | 'between'`, `wrap`: boolean default `true`, `flex`, `span`). Pass `wrap={false}` for illustrated side-by-side rows where a fixed-width visual sits beside flexible text.
- `Column`: vertical flex (`gap`, `align`, `justify`, `flex`, `span`).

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

- `<Divider />` renders a horizontal hairline separator between stacked sections inside a `Column` or `Card`.
- `<Spacer />` expands (`flex: 1`) along a `Row` or `Column` to push trailing controls or badges to the far edge; optional `size` sets a minimum pixel span.

## `Text`, `Code` & `Heading`

- `<Text>` renders body copy (`white-space: pre-wrap`). Props:
  - `muted`: boolean secondary ink
  - `size`: optional pixel font size
  - `weight`: `'normal'` | `'medium'` | `'semibold'` | `'bold'`
  - `tone`: `'neutral'` | `'muted'` | `'success'` | `'warning'` | `'danger'` | `'accent'`
  - `align`: `'start'` | `'center'` | `'end'`
  - `tabular`: boolean (`tabular-nums` for aligned numbers)
- `<Code>` renders an inline monospace chip (equivalent to Markdown backticks inside a `genui` surface).
- `<Heading>` renders a section title (`level={1}`–`6`, default `3`; optional `align`). Prefer `level={4}` inside cards.

```genui
<Card>
  <Column gap={6}>
    <Heading level={4}>Schedule Destination</Heading>
    <Row gap={6}>
      <Code>existing_session</Code>
      <Text muted>appends a turn while preserving context.</Text>
    </Row>
  </Column>
</Card>
```

## `Progress`

Accessible `@lody/ui` progress bar for completion ratios, quotas, or live progress.

- `value`: number (`0`..`max`) or `null` for indeterminate
- `max`: upper bound (default `100`)
- `label`: optional text over the track
- `showValue`: boolean — show percentage beside `label`
- `tone`: `'running'` (default) | `'neutral'` | `'success'` | `'warning'` | `'danger'`

```genui
<Card>
  <Column gap={8}>
    <Progress label="Index backfill" value={72} showValue tone="running" />
    <Progress label="Disk quota" value={92} showValue tone="warning" />
  </Column>
</Card>
```

## `Alert`

Tinted `@lody/ui` status notice with a semantic tone mark.

- `tone`: `'neutral'` (default) | `'success'` | `'warning'` | `'danger'`
- `title`: optional bold lead line
- `children`: description text or inline content

```genui
<Alert tone="warning" title="Release gate gap">
  Only the ACP journey is enforced on release tags; run the full suite before GA.
</Alert>
```

## `Tabs` & `Tabs:Panel`

Segmented tab strip switching between parallel panels. Works uncontrolled (`defaultValue`, or defaults to the first panel) or controlled (`value` + `onValueChange`).

- **`Tabs`**: `defaultValue`, `value`, `onValueChange(v)`, `size` (`'small'` | `'medium'` | `'large'`), `stretch` (boolean)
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

## `Badge`

Semantic status pill marking genuine state (one badge per distinct status, never decorative emphasis).

- `tone`: `'neutral'` (default) | `'success'` | `'warning'` | `'danger'` | `'running'`.
- Also permitted inline in ordinary Markdown prose and table cells with literal attributes (`<Badge tone="success">passing</Badge>`).

## `Icon`

Renders a Lucide vector icon by kebab-case `name` (`circle-check`, `circle-x`, `triangle-alert`, `info`, `terminal`, `git-branch`, …).

- `size`: pixel dimension (default `14`).
- `color`: `'danger'` | `'success'` | `'warning'` | `'accent'` (defaults to secondary label ink).
- Unknown icon names render nothing cleanly. Also permitted inline in ordinary Markdown with literal attributes (`<Icon name="circle-check" color="success" />`).
