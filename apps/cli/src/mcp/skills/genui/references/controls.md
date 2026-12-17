# Interactive Controls

Every control wraps an accessible `@lody/ui` primitive and binds to `{@state}` slots through typed callback props.

## `Button`

Action trigger for state resets, mode switches, or dispatching a configured follow-up prompt via `lody.sendPrompt(...)`.

- `variant`: `'secondary'` (default) | `'primary'` | `'ghost'` | `'destructive'` | `'link'`
- `size`: `'medium'` (default) | `'mini'` | `'small'` | `'large'`
- `disabled`: boolean
- `onClick`: `() => void`

```genui
{@state const [sent, setSent] = useState(false)}
<Row gap={8}>
  <Button
    variant="primary"
    size="small"
    disabled={sent}
    onClick={() => {
      setSent(true);
      lody.sendPrompt('Run the database migration dry-run');
    }}
  >
    {sent ? 'Queued' : 'Run Dry-Run'}
  </Button>
</Row>
```

## `Input`

Single-line controlled text field.

- `value`: string
- `onValueChange`: `(next: string) => void`
- `placeholder`: string
- `disabled`: boolean

```genui
{@state const [query, setQuery] = useState('')}
<Column gap={6}>
  <Input value={query} placeholder="Filter routes (e.g. /api/v1)…" onValueChange={(v) => setQuery(v)} />
  {query !== '' && <Text muted>Matching prefix: {query}</Text>}
</Column>
```

## `Checkbox` & `Switch`

Controlled boolean toggles sharing the same prop contract:

- `checked`: boolean
- `onCheckedChange`: `(checked: boolean) => void`
- `disabled`: boolean

Use `<Switch>` for instant mode/feature toggles and `<Checkbox>` for multi-item selection or confirmation checklists.

```genui
{@state const [strict, setStrict] = useState(true)}
<Row gap={8}>
  <Switch checked={strict} onCheckedChange={(v) => setStrict(v)} />
  <Text>Enforce strict schema check</Text>
</Row>
```

```genui
{@state const [confirmed, setConfirmed] = useState(false)}
<Column gap={8}>
  <Row gap={8}>
    <Checkbox checked={confirmed} onCheckedChange={(v) => setConfirmed(v)} />
    <Text>I verified the backup snapshot before migrating.</Text>
  </Row>
  <Button
    variant="primary"
    size="small"
    disabled={!confirmed}
    onClick={() => lody.sendPrompt('Apply the database migration')}
  >
    Apply Migration
  </Button>
</Column>
```

## `Select`

Single-choice dropdown menu.

- `items`: `Array<string | { value: string; label: string }>`
- `value`: string
- `onValueChange`: `(next: string | null) => void`
- `placeholder`: string
- `disabled`: boolean

```genui
{@state const [region, setRegion] = useState('iad')}
<Row gap={8}>
  <Text muted>Primary region</Text>
  <Select
    items={[
      { value: 'iad', label: 'US East (iad)' },
      { value: 'fra', label: 'EU Central (fra)' },
      { value: 'nrt', label: 'Asia Pacific (nrt)' },
    ]}
    value={region}
    placeholder="Choose region"
    onValueChange={(v) => v && setRegion(v)}
  />
</Row>
```

## `Slider`

Numeric range input with an automatic tabular-numeral readout at its trailing edge.

- `value`: number
- `min`: number (default `0`)
- `max`: number (default `100`)
- `step`: number (default `1`)
- `disabled`: boolean
- `onChange`: `(next: number) => void`

```genui
{@state const [concurrency, setConcurrency] = useState(8)}
<Row gap={8}>
  <Text muted>Workers</Text>
  <Slider value={concurrency} min={1} max={32} step={1} onChange={(n) => setConcurrency(n)} />
</Row>
```

## Worked Exemplar: Rollout Dispatcher Card

Combine parameter controls with live derived risk indicators and a single primary `lody.sendPrompt` action:

```genui
{@state const [canaryPct, setCanaryPct] = useState(10)}
{@state const [env, setEnv] = useState('staging')}
{@state const [autoRollback, setAutoRollback] = useState(true)}
<Card>
  <Column gap={10}>
    <Row>
      <Heading level={4}>Canary Rollout Plan</Heading>
      <Spacer />
      <Badge tone={env === 'prod' && canaryPct > 25 ? 'warning' : 'neutral'}>
        {env} · {canaryPct}%
      </Badge>
    </Row>
    <Row gap={12}>
      <Select
        items={[
          { value: 'staging', label: 'Staging' },
          { value: 'prod', label: 'Production' },
        ]}
        value={env}
        onValueChange={(v) => v && setEnv(v)}
      />
      <Checkbox checked={autoRollback} onCheckedChange={(v) => setAutoRollback(v)} />
      <Text muted>Auto-rollback on 5xx spike</Text>
    </Row>
    <Row>
      <Text muted>Traffic share</Text>
      <Slider value={canaryPct} min={5} max={100} step={5} onChange={(n) => setCanaryPct(n)} />
    </Row>
    <Divider />
    <Row>
      <Text muted>
        Estimated blast radius: ~{Math.round((env === 'prod' ? 24000 : 600) * (canaryPct / 100))} active sessions
      </Text>
      <Spacer />
      <Button
        variant="primary"
        size="small"
        onClick={() =>
          lody.sendPrompt(
            `Prepare ${env} rollout at ${canaryPct}% traffic (autoRollback=${autoRollback})`
          )
        }
      >
        Generate Rollout Steps
      </Button>
    </Row>
  </Column>
</Card>
```
