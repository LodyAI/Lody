# Expressions, State, and Host Capabilities

## 1. Top-Level JavaScript & Syntactic Positions

Write standard JavaScript declarations at the top of a ```` ```genui ```` block above JSX markup:

- **Interactive state**: `const [x, setX] = useState(init)` — host-owned state slots. Initializers run once per surface slot; `setX(next)` and `setX((prev) => next)` trigger re-evaluation.
- **Derived bindings, data tables, helper functions & local components**: `const name = expr` or `function MyTile({ item }) { return <Box>...</Box> }` — evaluated per render in declaration order. Any function returning JSX can be invoked as `<MyTile item={x} />`.
- **Host-managed timer**: `useInterval(() => { ... }, running ? 500 : null)` — safe periodic tick (`50`–`60000` ms) for play/pause demonstrations, rhythm steppers, or countdowns; pauses when delay is `null`/`false`/`0`, clears automatically on unmount, and cannot call `lody.*`.
- **Child expression holes & attributes**: `{expr}` in children renders text, numbers, JSX elements/fragments, or mapped arrays; `false`, `true`, `null`, and `undefined` render nothing. Attributes accept literals, `{expr}`, bare booleans, and `{...spread}`.
- **Event callbacks**: arrow functions `onClick={() => setX(next)}` or block arrows `onChange={(v) => { const next = Math.max(0, v); setX(next); }}`.

```genui
const CHECKS = [
  { id: 'typecheck', label: 'Typecheck', status: 'success', ms: 1240 },
  { id: 'unit', label: 'Vitest Suite', status: 'danger', ms: 4820 },
  { id: 'lint', label: 'Oxlint', status: 'warning', ms: 610 },
]
const [onlyFailed, setOnlyFailed] = useState(false)
const [query, setQuery] = useState('')
const visible = CHECKS.filter((c) => (!onlyFailed || c.status !== 'success') && c.label.toLowerCase().includes(query.toLowerCase()))

<Card title="Check Triage">
  <Column gap={8}>
    <Row gap={10} align="center" justify="between">
      <Input type="search" value={query} placeholder="Filter checks…" onChange={setQuery} />
      <Switch checked={onlyFailed} onChange={setOnlyFailed}>Issues only</Switch>
    </Row>
    <Table compact>
      <Table:Row header>
        <Table:Cell>Check</Table:Cell>
        <Table:Cell>Status</Table:Cell>
        <Table:Cell align="end">Duration</Table:Cell>
        <Table:Cell align="end">Action</Table:Cell>
      </Table:Row>
      {visible.map((c) => (
        <Table:Row key={c.id}>
          <Table:Cell><Text weight="medium">{c.label}</Text></Table:Cell>
          <Table:Cell><Badge tone={c.status}>{c.status}</Badge></Table:Cell>
          <Table:Cell align="end"><Text tabular>{c.ms} ms</Text></Table:Cell>
          <Table:Cell align="end">
            {c.status !== 'success' && (
              <Button size="mini" onClick={() => lody.sendPrompt(`Investigate failing ${c.label} check`)}>
                Investigate
              </Button>
            )}
          </Table:Cell>
        </Table:Row>
      ))}
    </Table>
  </Column>
</Card>
```

## 2. Confined JavaScript Subset

Evaluation runs synchronously in a zero-ambient interpreter under a per-expression step budget (`20,000` steps) and call-depth cap (`64` frames):

- **Supported**: primitives, arrays, objects (computed keys & `{...spread}`), template literals, arithmetic/comparison/logical/bitwise operators, optional chaining (`?.`), nullish coalescing (`??`), ternaries, arrow/function expressions, destructuring, `Array.from`, and array callback methods (`map`, `filter`, `forEach`, `find`, `findIndex`, `findLast`, `findLastIndex`, `every`, `some`, `flatMap`, `sort`, `reduce`, `reduceRight`).
- **Statements inside blocks**: `const`/`let`, local assignments, `function`, `if`/`else`, `for`, `for..of`, `while`, `break`, `continue`, `return`.
- **Safe globals & constructors**: `Math`, `JSON`, `Number`, `String`, `Boolean`, `Array`, `Object` (`keys`, `values`, `entries`, `assign`, `fromEntries`, `is`), `Date`, `RegExp` (max 512-char pattern), `Map`, `Set`, `Intl` (`NumberFormat`, `DateTimeFormat`, `RelativeTimeFormat`, `Collator`), `URLSearchParams`, `encodeURIComponent`, `decodeURIComponent`, `isNaN`, `isFinite`, `parseFloat`, `parseInt`, `undefined`, `NaN`, `Infinity`. `new` is permitted only on those safe built-in constructors.
- **Denied**: `window`, `document`, `globalThis`, `fetch`, `Promise`, `async`/`await`, `import`, `eval`, `Function`, and prototype keys (`__proto__`, `prototype`, `constructor`).

## 3. State Lifecycle & Next-Turn Continuity

- **Host-owned across remounts**: State is keyed by `surfaceId`, so scrolling a virtualized conversation keeps user adjustments.
- **Dirty state reported to your next turn**: When the reader interacts with controls (dragging a slider, switching tabs, toggling options) and then sends a follow-up message in chat, the host automatically appends the user-modified state slots as a compact note on that turn. Name state variables descriptively (`budget`, `region`, `selectedEvent`) so those values remain self-explanatory.
- **Error isolation**: A throwing derived `const` binding or expression hole records an `eval` diagnostic and evaluates to `undefined` without crashing sibling elements.

## 4. Host Capabilities (`lody.*`)

All `lody.*` members are synchronous, fire-and-forget, and gated to user-triggered event handlers (calling them during render records an `eval` diagnostic):

- `lody.sendPrompt(text: string)` — Submits `text` as a user turn on the current conversation.
- `lody.fillPrompt(text: string)` — Writes `text` into the composer without auto-sending.
- `lody.copy(text: string)` — Copies `text` to the clipboard with a confirmation toast.
- `lody.openFile(path: string, options?: { line?: number; endLine?: number })` — Opens a workspace file path in Lody's file preview panel.
- `lody.openSession(target: string)` — Navigates to another conversation by session ID or `lody://session/...` link.
- `lody.openToday(target?: string | { date?: string; focus?: string; userId?: string })` — Opens a Today note page.
- `lody.downloadText(filename: string, content: string)` — Downloads plain text (`.txt`, `.json`, `.csv`, `.md`, `.yaml`, up to 5 MiB).
- `lody.toast(message: string, tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'error')` — Shows a host toast (clipped at 240 chars).
