# Interactive Controls

Every control wraps an accessible `@lody/ui` primitive and shares one uniform controlled contract: `value` (or `checked` on `Checkbox`/`Switch`), `onChange`, and `options` (`string[]` or `Array<{ value: string | number; label: string; disabled?: boolean }>`).

## `SegmentedControl`

Compact single-choice control for switching modes, tiers, or time windows.

- `options`: `Array<string | number | { value: string | number; label: string; disabled?: boolean }>`
- `value`: string | number
- `onChange`: `(next: string | number) => void`
- `size`: `'mini'` | `'small'` (default) | `'medium'` | `'large'`
- `block`: boolean (stretch across full width)
- `disabled`: boolean

```genui
const [windowDays, setWindowDays] = useState('7d')
<SegmentedControl
  block
  value={windowDays}
  onChange={setWindowDays}
  options={[
    { value: '7d', label: '7 days' },
    { value: '30d', label: '30 days' },
    { value: '90d', label: '90 days' },
  ]}
/>
```

## `Slider`

Accessible `@lody/ui` range slider with tabular-numeral readout. Pass `label` to stack the label and formatted value above the track.

- `value`: number
- `onChange`: `(next: number) => void`
- `min`: number (default `0`), `max`: number (default `100`), `step`: number (default `1`)
- `label`: optional header label
- `unit` / `valueSuffix` / `valuePrefix`: formatting around the readout (e.g. `unit="%"`, `valuePrefix="$"`)
- `showValue`: boolean (default `true`)
- `disabled`: boolean

```genui
const [concurrency, setConcurrency] = useState(8)
<Slider label="Workers" value={concurrency} min={1} max={32} step={1} unit=" workers" onChange={setConcurrency} />
```

## `NumberField`

Numeric stepper input (`value` + `−` / `+` buttons, arrow keys, range clamping) backed by `@lody/ui` `NumberField`. Ideal for discrete quantities like servings, counts, and port numbers.

- `value`: number
- `onChange`: `(next: number) => void`
- `min`, `max`, `step` (default `1`)
- `label`: optional header label
- `size`: `'small'` (default) | `'medium'` | `'large'`
- `disabled`: boolean

```genui
const [bagels, setBagels] = useState(7)
<Card title="Bagel Recipe Scaler">
  <Column gap={8}>
    <NumberField label="Bagels" value={bagels} min={1} max={48} step={1} onChange={setBagels} />
    <Row justify="between"><Text muted>Bread flour</Text><Text tabular weight="medium">{Math.round(bagels * 75)} g</Text></Row>
    <Row justify="between"><Text muted>Water</Text><Text tabular weight="medium">{Math.round(bagels * 45)} g</Text></Row>
    <Row justify="between"><Text muted>Salt</Text><Text tabular weight="medium">{Math.round(bagels * 2)} g</Text></Row>
  </Column>
</Card>
```

## `RadioGroup` & `Radio`

Single-choice radio list supporting both `options` and rich `<Radio>` children.

- `RadioGroup`: `options`, `value`, `onChange`, `direction` (`'col'` default | `'row'`), `label`, `disabled`
- `Radio`: `value`, `label`, `disabled`, `children`

```genui
const [tier, setTier] = useState('balanced')
<RadioGroup label="Model tier" value={tier} onChange={setTier}>
  <Radio value="fast"><Row justify="between"><Text>Fast</Text><Text muted>$0.006 / turn</Text></Row></Radio>
  <Radio value="balanced"><Row justify="between"><Text>Balanced</Text><Text muted>$0.020 / turn</Text></Row></Radio>
  <Radio value="premium"><Row justify="between"><Text>Premium</Text><Text muted>$0.055 / turn</Text></Row></Radio>
</RadioGroup>
```

## `Select`

Dropdown menu for picking one option from a list.

- `options`: `Array<string | number | { value: string | number; label: string; disabled?: boolean }>`
- `value`: string | number
- `onChange`: `(next: string | number | null) => void`
- `label`: optional label above the trigger
- `placeholder`: string
- `disabled`: boolean

```genui
const [region, setRegion] = useState('iad')
<Select
  label="Primary region"
  options={[
    { value: 'iad', label: 'US East (iad)' },
    { value: 'fra', label: 'EU Central (fra)' },
    { value: 'nrt', label: 'Asia Pacific (nrt)' },
  ]}
  value={region}
  placeholder="Choose region"
  onChange={(v) => v && setRegion(v)}
/>
```

## `Checkbox` & `Switch`

Controlled boolean toggles. Pass label text as children or `label` so clicking the label toggles the control.

- `checked`: boolean
- `onChange`: `(checked: boolean) => void`
- `label`: optional string (alternative to children)
- `disabled`: boolean

```genui
const [strict, setStrict] = useState(true)
const [confirmed, setConfirmed] = useState(false)
<Column gap={8}>
  <Switch checked={strict} onChange={setStrict}>Enforce strict schema check</Switch>
  <Checkbox checked={confirmed} onChange={setConfirmed}>I verified the backup snapshot</Checkbox>
</Column>
```

## `Input` & `Textarea`

- `Input`: `value`, `onChange`, `onSubmit` (fires on Enter with the current value), `label`, `type` (`'text'` | `'number'` | `'search'` | `'email'` | `'date'` | `'time'`), `placeholder`, `disabled`. With `type="number"`, `onChange` and `onSubmit` receive a parsed number (or `''` when cleared).
- `Textarea`: `value`, `onChange`, `label`, `placeholder`, `rows` (`2`–`12`, default `3`), `disabled`.

```genui
const [draft, setDraft] = useState('')
const [items, setItems] = useState(['Verify migrations', 'Run smoke test'])
const addItem = (text) => {
  const clean = String(text).trim()
  if (!clean) return
  setItems([...items, clean])
  setDraft('')
}
<Column gap={8}>
  <Input label="Add checklist item" value={draft} placeholder="Press Enter to add…" onChange={setDraft} onSubmit={addItem} />
  <List marker="bullet">
    {items.map((item, i) => <List:Item key={i}>{item}</List:Item>)}
  </List>
</Column>
```

## `Button`

Action trigger for state resets, mode switches, or `lody.*` host capabilities.

- `variant`: `'secondary'` (default) | `'primary'` | `'ghost'` | `'destructive'` | `'link'`
- `size`: `'medium'` (default) | `'mini'` | `'small'` | `'large'`
- `block`: boolean (stretch to full width)
- `disabled`: boolean
- `onClick`: `() => void`

## Worked Exemplar: Rollout Dispatcher Card

```genui
const [canaryPct, setCanaryPct] = useState(10)
const [env, setEnv] = useState('staging')
const [autoRollback, setAutoRollback] = useState(true)
const sessions = Math.round((env === 'prod' ? 24000 : 600) * (canaryPct / 100))
const risky = env === 'prod' && canaryPct > 25

<Card>
  <Column gap={10}>
    <Row justify="between" align="center">
      <Heading level={4}>Canary Rollout Plan</Heading>
      <Badge tone={risky ? 'warning' : 'neutral'}>{env} · {canaryPct}%</Badge>
    </Row>
    <Row gap={12} align="center" justify="between">
      <SegmentedControl
        value={env}
        onChange={setEnv}
        options={[
          { value: 'staging', label: 'Staging' },
          { value: 'prod', label: 'Production' },
        ]}
      />
      <Checkbox checked={autoRollback} onChange={setAutoRollback}>Auto-rollback on 5xx spike</Checkbox>
    </Row>
    <Slider label="Traffic share" value={canaryPct} min={5} max={100} step={5} unit="%" onChange={setCanaryPct} />
    <Divider />
    <Row justify="between" align="center">
      <Text muted>Estimated blast radius: ~{sessions.toLocaleString()} active sessions</Text>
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
