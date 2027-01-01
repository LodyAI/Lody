# Expressions, State, and Host Capabilities Reference

## 1. Top-Level Program Structure

A ```` ```genui ```` fence consists of optional top-level JavaScript declarations followed by a single root JSX element (no `import`, `export`, or outer component wrapper):

- **State slots**: `const [x, setX] = useState(initialValue)` — host-owned per-surface state. Initializers run once per slot; `setX(next)` and `setX((prev) => next)` trigger synchronous re-evaluation.
- **Derived bindings & helpers**: `const y = expr` and `function helper(a) { ... }` — evaluated per render in declaration order with per-binding error isolation.
- **Local JSX components**: `function Item({ title, children }) { return <Box>{title}{children}</Box> }` — invocable as `<Item title="A">...</Item>` (recursion capped at depth `16`).
- **Periodic timer**: `useInterval(callback, delayMs)` — `delayMs` clamped to `50`–`60000` ms; `null`, `false`, or `<= 0` pauses the timer; cleared automatically on unmount; `lody.*` calls are disallowed inside interval callbacks.
- **JSX expressions**: `{expr}` in children renders strings, numbers, JSX elements, fragments, or arrays; `boolean`, `null`, and `undefined` render nothing. Props accept literals, `{expr}`, bare booleans, and `{...spread}`.

## 2. Confined JavaScript Subset

Synchronous evaluation runs under a `20,000`-step budget and `64`-frame call-depth cap:

- **Expressions**: primitives, arrays, objects (computed keys & `{...spread}`), template literals, arithmetic/comparison/logical/bitwise operators, `?.`, `??`, ternaries, arrow/function expressions, destructuring, `Array.from`, array methods (`map`, `filter`, `forEach`, `find`, `findIndex`, `findLast`, `findLastIndex`, `every`, `some`, `flatMap`, `sort`, `reduce`, `reduceRight`), and `Map`/`Set` iteration.
- **Block statements**: `const`, `let`, local assignment, `function`, `if`/`else`, `for`, `for..of`, `while`, `break`, `continue`, `return`.
- **Allowlisted globals & `new` constructors**: `Math`, `JSON`, `Number`, `String`, `Boolean`, `Array`, `Object` (`keys`, `values`, `entries`, `assign`, `fromEntries`, `is`), `Date`, `RegExp` (pattern `<= 512` chars), `Map`, `Set`, `Intl` (`NumberFormat`, `DateTimeFormat`, `RelativeTimeFormat`, `Collator`), `URLSearchParams`, `encodeURIComponent`, `decodeURIComponent`, `isNaN`, `isFinite`, `parseFloat`, `parseInt`, `undefined`, `NaN`, `Infinity`.
- **Denied**: `window`, `document`, `globalThis`, `fetch`, `Promise`, `async`/`await`, `import`, `eval`, `Function`, and prototype chain keys (`__proto__`, `prototype`, `constructor`).

## 3. Surface State Lifecycle & Next-Turn Feedback

- **Remount retention**: State slots are keyed by `surfaceId` and retained in a bounded LRU store across virtualized scroll remounts; they are not persisted to workspace files or external storage.
- **Next-turn dirty snapshot**: When a user modifies controls on a settled surface and sends a follow-up turn, the host appends only modified (`dirty`) state slots (keyed by the `useState` binding names) to that turn's execution prompt.
- **Diagnostics feedback**: Settled surfaces that emit compile, catalog, or eval diagnostics queue a bounded host note on the next user turn from that client.

## 4. Host Capability Bridge (`lody.*`)

All `lody.*` functions are synchronous, fire-and-forget, and restricted to user-triggered event callbacks (calling any member during render throws an `eval` diagnostic):

```ts
interface LodyHostCapabilities {
  sendPrompt(text: string): void;
  fillPrompt(text: string): void;
  copy(text: string): void;
  openFile(path: string, options?: { line?: number; endLine?: number }): void;
  openSession(target: string): void; // bare sessionId or lody://session/... URI
  openToday(target?: string | { date?: string; focus?: string; userId?: string }): void;
  openConnectorSetup(
    request:
      | string
      | {
          pluginId: string;
          mode?: 'credentials' | 'pairing';
          connectionId?: string;
          botId?: string;
        }
  ): void;
  downloadText(filename: string, content: string): void; // .txt/.json/.csv/.md/.yaml, <= 5 MiB
  toast(
    message: string,
    tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'error'
  ): void;
}
```

Minimal event-only capability vs local state contract (`lody.*` runs inside `onClick`, never during top-level render):

```genui
const [format, setFormat] = useState('json')
const payload = format === 'json' ? '{"ok":true}' : 'ok=true'
<Row gap={8} align="center">
  <SegmentedControl options={['json', 'env']} value={format} onChange={setFormat} />
  <Button size="small" onClick={() => lody.copy(payload)}>Copy {format}</Button>
</Row>
```
