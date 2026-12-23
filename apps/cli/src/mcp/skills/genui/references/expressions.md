# Expressions, State, and Host Capabilities

## 1. Syntactic Positions

JavaScript expressions appear in four positions inside a ```` ```genui ```` surface:

- **Top-level state directives**: `{@state const [x, setX] = useState(init)}` — declared at the top of the fence before markup. Both `[name, setName]` bindings are required; static read-only arrays or constants belong directly in markup expressions rather than `useState`.
- **Child expression holes**: `{expr}` inside element children — evaluates to text, numbers, booleans/`null`/`undefined` (rendered as empty), JSX elements/fragments, or arrays of elements.
- **Attribute values**: `prop={expr}`, string literals `prop="text"`, bare booleans `disabled` (`true`), and object spreads `{...obj}`.
- **Event callbacks**: `onClick={() => setX(next)}` or block arrows `onChange={(n) => { const clamped = Math.max(0, n); setX(clamped); }}`.

## 2. Standard React JSX Composition

GenUI follows standard React/Babel JSX whitespace and composition rules:

- **Inline whitespace preservation**: Spaces on the same line around `{expr}` are preserved naturally (`<Text>Queued: {count} jobs</Text>` renders `"Queued: 3 jobs"`), while newline indentation between sibling tags collapses cleanly.
- **Conditional rendering**: `false`, `true`, `null`, and `undefined` render nothing in child holes, so `{hasWarning && <Badge tone="warning">Degraded</Badge>}` and `{ready ? <Badge tone="success">Live</Badge> : <Badge>Idle</Badge>}` work identically to React.
- **List mapping & lexical closures**: `Array.prototype.map` and `filter` can return JSX elements (`key` props are honoured for reconciliation without leaking to DOM), and event callbacks inside `.map(...)` capture each iteration's lexical bindings:

```genui
{@state const [onlyFailed, setOnlyFailed] = useState(false)}
<Card>
  <Column gap={8}>
    <Row>
      <Heading level={4}>Check Triage</Heading>
      <Spacer />
      <Switch checked={onlyFailed} onCheckedChange={(v) => setOnlyFailed(v)} />
      <Text muted>Issues only</Text>
    </Row>
    {[
      { id: 'typecheck', label: 'Typecheck', status: 'success' },
      { id: 'unit', label: 'Vitest Suite', status: 'danger' },
      { id: 'lint', label: 'Oxlint', status: 'warning' },
    ]
      .filter((c) => !onlyFailed || c.status !== 'success')
      .map((c) => (
        <Row key={c.id}>
          <Badge tone={c.status}>{c.status}</Badge>
          <Text>{c.label}</Text>
          <Spacer />
          {c.status !== 'success' && (
            <Button
              size="mini"
              onClick={() => lody.sendPrompt(`Investigate failing ${c.label} check`)}
            >
              Investigate
            </Button>
          )}
        </Row>
      ))}
  </Column>
</Card>
```

## 3. Confined JavaScript Subset

Evaluation runs synchronously in a zero-ambient sandbox under a per-expression step budget (`20,000` steps, shared with the callbacks that expression returns) and call-depth cap (`64` frames):

- **Supported expressions**: primitives, arrays, object literals (with computed keys and `{...spread}`), template literals, arithmetic/comparison/logical/bitwise operators, optional chaining (`?.`), nullish coalescing (`??`), ternaries, arrow/function expressions, destructuring parameters, and array callback methods (`map`, `filter`, `forEach`, `find`, `findIndex`, `findLast`, `findLastIndex`, `every`, `some`, `flatMap`, `sort`, `reduce`, `reduceRight`).
- **Statements in blocks**: `const`/`let`, local assignments (`=`, `+=`, `??=`, `++`), `if`/`else`, `for`, `for..of`, `while`, `break`, `continue`, and `return` are valid inside arrow block bodies `{ ... }` (never directly inside `{expr}` JSX holes).
- **Safe ambient globals**: `Math`, `JSON`, `Number`, `String`, `Boolean`, `Array`, `Object` (`keys`, `values`, `entries`, `assign`, `fromEntries`, `is`), `isNaN`, `isFinite`, `parseFloat`, `parseInt`, `undefined`, `NaN`, `Infinity`.
- **Denied surface**: `window`, `document`, `globalThis`, `fetch`, `setTimeout`, `Promise`, `async`/`await`, generators, `import`, `eval`, `Function`, and prototype chain keys (`__proto__`, `prototype`, `constructor`).

## 4. State Lifecycle & Persistence

- **Host-owned across remounts**: State is keyed by the message fence's `surfaceId`. Scrolling a virtualized conversation row offscreen and back preserves all user adjustments.
- **Initializers run once**: `useState(init)` seeds the slot only on initial creation. Keep derived quantities inline in the view (`{price * seats}`) rather than storing redundant derived state.
- **Functional updates**: `setCount((prev) => prev + 1)` reads the latest committed slot value even across batched clicks.

## 5. Host Capabilities (`lody.*`)

Capabilities are injected under `lody` from a fixed release manifest. Every member is fire-and-forget (synchronous, no returned Promise) and may only be invoked inside a user-triggered event callback (calling `lody.*` passively during render produces an `eval` diagnostic):

- `lody.sendPrompt(text: string)` — Submits `text` as a user turn on the current conversation through the standard composer dispatch path (queuing safely if the assistant is currently busy).
- `lody.fillPrompt(text: string)` — Writes `text` into the conversation composer and focuses it without auto-sending, so the reader can review or edit before submitting.
- `lody.copy(text: string)` — Copies `text` to the clipboard and shows a confirmation toast.
- `lody.openFile(path: string, options?: { line?: number; endLine?: number })` — Opens a workspace file path (relative or absolute, with optional line range) in Lody's file preview panel. Non-file URI schemes are ignored.
- `lody.openSession(target: string)` — Navigates to another conversation by bare session ID or `lody://session/...` link.
- `lody.openToday(target?: string | { date?: string; focus?: string; userId?: string })` — Opens Today: omit `target` for today's page, pass a `lody://today/...` link, a `YYYY-MM-DD` date string, a focus ID, or `{ date, focus, userId }`.
- `lody.downloadText(filename: string, content: string)` — Triggers a local plain-text file download (`.txt`, `.json`, `.csv`, `.md`, `.yaml`) with a sanitized basename and a 5 MiB content limit.
- `lody.toast(message: string, tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'error')` — Shows a lightweight host toast notification (clipped at 240 characters).

## 6. Degradation & Diagnostics

- **Streaming safety**: While a ```` ```genui ```` fence is still streaming, elements mount progressively as their tags and `{expr}` braces close; incomplete trailing tokens remain withheld in `pending` rather than flashing raw markup.
- **Graceful fallback**: A committed fence whose root view fails to parse degrades cleanly to its fenced code block in chat. Unknown component tags render an inline `<TagName>` placeholder and record a `catalog` diagnostic without breaking sibling elements.
