# Generative UI

Status: draft
Translation: current

[中文](generative-ui.zh.md)

Agents answer with declarative, stateful UI embedded in Markdown, beyond what
`html render` offers: the components are Lody's own, the state belongs to the
host, and the model never ships executable web code.

## Scenario

An assistant turn wants to show a slider that filters a list, a toggle that
changes a recommendation, or a button that copies a result. Writing raw HTML
into the answer is the escape hatch: it can do anything, including things the
host never agreed to, and it renders web chrome inside a native conversation.
The generative path instead lets the model emit a restricted component tree
with host-owned interaction state, rendered by `@lody/ui` primitives under the
theme already in place.

## Responsibilities

- **Surface source**: a fenced ```` ```genui ```` block inside assistant
  Markdown. The block contains optional standard JavaScript declarations at the
  top (`const [x, setX] = useState(init)`, derived `const`, pure `function`,
  plus legacy `{@state ...}` compatibility) followed by JSX-subset markup. A
  committed fence mounts as a live surface; a fence still streaming mounts
  through the tolerant partial compile: elements appear as their open tags
  close, children stream into open elements, and the truncated tail waits
  offscreen — only closed constructs ever land.
- **Inline tags**: presentational catalog tags (`GENUI_INLINE_TAGS`: leaf tags
  `Icon`, `Badge`, `Progress`, `Kbd`, `Avatar`, `Citation`, `FileRef`,
  `SessionRef`, and `TodayRef`, plus
  static visual subtrees `Mock` / `Mock:*` and `svg` / SVG primitives) may also
  appear directly in ordinary Markdown — inside a sentence or a GFM table cell —
  with literal props (strings, numbers, booleans) and static children only; runtime
  expressions, events, state, or non-allowlist tags leave the markup untouched. A remark
  pass (`remarkGenuiInline`) rewrites qualifying nodes to the same
  `GENUI_CATALOG` renderers, and a tag or container commits only when its
  closing tag arrives, so half-streamed markup never mounts.
- **`@lody/genui` (packages/genui)**: the framework-free runtime — directive
  splitting, acorn/acorn-jsx parsing into a `UiNode` tree, a confined
  interpreter for `{expr}` holes and callbacks, and `SurfaceState`, the
  versioned host-owned state store. No React, no DOM. `compileSurfacePartial`
  is the streaming counterpart: committed directives and nodes compile as
  usual while the truncated tail returns as `pending` with no diagnostics.
- **The React adapter** (`components/ai-gui/genui/`): `GenuiSurface` compiles
  the source, holds per-surface state across remounts, re-evaluates
  expressions on each committed state write, and maps tags through
  `GENUI_CATALOG` to @lody/ui components. Only committed nodes reach the DOM:
  the uncommitted streaming tail is withheld, not shown as raw markup.
- **The catalog**: the complete list of tags the model may use (plus local
  function components defined in the same surface). Unknown tags render as
  diagnostics, not DOM. Layout, surface, media, reference, feedback, data,
  content, disclosure, and control tags wrap `@lody/ui` primitives (`Card`,
  responsive `Grid`, horizontal scroll-snap `Carousel`, composable
  `Box`/`Row`/`Column` with full safe sizing, surface, radius, border, clipping,
  scrolling, positioning, allowlisted `transform`/`transition`, and
  `onClick`/`onMouseEnter` props, controlled `Image` with safe-scheme/share-readonly
  enforcement and zoomable lightbox or custom `onClick`, workspace reference
  chips `FileRef`/`SessionRef`/`TodayRef`, grounded external citation & entity
  primitives `Citation`/`SourceCard` with anti-spoofing host derivation,
  `Avatar`/`AvatarGroup`, `Kbd`, floating `Tooltip`/`Popover`, `Text` (with `inline`) / `Span`, `List` /
  `List:Item`, `Code`, `CodeBlock`, `Diff`, `Link`, `Progress`, `Alert`, `Tabs`,
  `Accordion`, `Table`, `SegmentedControl`, `RadioGroup`/`Radio`, `Select`,
  `Slider`, `NumberField`, `Input` (with Enter `onSubmit`), `Textarea`,
  `DateRangePicker`, `Checkbox`, `Switch`, `Button`), sharing a uniform
  controlled contract (`value`/`checked`, `onChange`, `options`, with legacy
  `onValueChange`/`onCheckedChange`/`items` accepted for historical messages).
  Zero-coordinate explanatory visuals (`Chart` for interactive `bar`/`line`/`pie`
  with hover readout and `onSelect`, `Stat`, `BarChart`, `Timeline`, day/week
  time-axis `ScheduleGrid` with confirmed-vs-proposed distinction and overlap
  conflict detection, and `Flow`
  / `Flow:Node` / `Flow:Arrow` / `Flow:Split`) let the model declare metrics,
  data series, comparisons, schedules, and structured flows while the host
  computes alignment, axis ticks, and theme-aware tones. An SVG family (`svg`,
  `defs`/`linearGradient`/`radialGradient`/`stop`/`clipPath`/`marker`, basic
  shapes, `svg:text`) admits a fixed attribute whitelist — geometry, paint,
  strictly local `url(#id)` refs, shape-level `onClick`/`onMouseEnter`/`transition`,
  and `viewBox`-projected `{ x, y, pressed }` pointer drag callbacks
  (`onPointerDown`/`onPointerMove`/`onPointerUp`);
  external resource references, scripts, and embedded HTML have no path to the
  DOM. Above it, `Mock` renders a greyscale svg wireframe from a nested
  `Mock:Col`/`Mock:Row`/`Mock:Cell`/`Mock:Box` layout — the model describes the
  structure and the renderer computes every coordinate.
- **Inline HTML escape hatch (`genui-html`)**: when a response genuinely needs
  imperative browser APIs beyond declarative JSX (`<canvas>`, WebGL, Web Audio,
  60fps physics), the model may emit a self-contained ```` ```genui-html ````
  fenced block (plain ```` ```html ```` fences stay syntax-highlighted code).
  `GenuiHtmlSurface` waits for the fence to close, strips author CSP/base/refresh
  meta tags, prepends Lody's zero-network `STATIC_HTML_PREVIEW_CONTENT_SECURITY_POLICY`,
  injects live `--lody-*` theme variables with live light/dark `postMessage` sync,
  and mounts an opaque-origin `credentialless` `sandbox="allow-scripts"` iframe
  automatically on Chromium/Electron (degrading to click-to-run on WebKit and
  code fallback on unsupported engines). Active iframes are bounded by an LRU
  registry (default cap `3`), and the `postMessage` bridge (`resize`, plus
  user-activated, rate-limited `window.lody.{copy,sendPrompt,fillPrompt,toast}`)
  requires exact `event.source` and per-instance random `nonce` verification.
- **Catalog delivery**: the model learns the DSL through progressive
  disclosure — complete core prop/callback signatures, data-grounding and
  domain quality-floor contracts, and runnable single-invariant micro-witnesses
  live in the entry guide, while exhaustive edge-case bounds, SVG attribute
  tables, and full TypeScript interfaces live in per-family reference documents
  the model reads on demand. The skill and references live in
  `apps/cli/src/mcp/skills/genui/` and reach agents through the Lody MCP
  server's skills extension (`skill://genui/SKILL.md`), advertised in MCP server
  instructions and a single first-turn ACP resource pointer
  ([discovery and exemplar-free contract](../.agents/notes/implemented/feature/2027-01-01-genui-first-turn-discovery.md)). Delivery is static, not runtime-negotiated: the
  catalog ships inside Lody's own prompt/skill documents, so the DSL the
  model sees is versioned with the release that renders it — no per-request
  injection, no prompt-cache breakage, no version skew between what the
  model may emit and what the host accepts.

## Wire format

```genui
const [value, setValue] = useState(65)
const [enabled, setEnabled] = useState(true)
const status = enabled ? `${value}%` : 'Paused'

<Card>
  <Heading level={4}>Progress · {status}</Heading>
  <Slider label="Target" value={value} min={0} max={100} unit="%" disabled={!enabled} onChange={setValue} />
  <Checkbox checked={enabled} onChange={setEnabled}>Enabled</Checkbox>
  <Button onClick={() => setValue(65)}>Reset</Button>
</Card>
```

- Top-level declarations above JSX use standard JavaScript:
  `const [name, setName] = useState(init)` declares host-owned state (legacy
  `{@state const [name, setName] = useState(init)}` remains accepted for
  existing transcripts), `const name = expr` and `function fn(...) { ... }`
  declare derived values, static tables, pure helpers, and local reusable
  components (`<MyTile />`) evaluated per render in declaration order with
  per-binding error isolation, and `useInterval(cb, delayMs)` registers a
  host-managed periodic timer (50–60,000 ms, paused when `null`/`false`/`0`,
  cleaned up on unmount, never permitted to invoke `lody.*`). Controlled pairs
  (`value={x}` / `checked={x}` paired with `onChange={setX}`) without an
  explicit `useState` declaration are auto-seeded safely at compile time.
- Expressions are confined JavaScript: literals, arithmetic, ternaries,
  template strings, arrow functions, member/call on reachable values, `Array.from`,
  the common array/Map/Set callback methods, and allowlisted pure built-in
  constructors (`Date`, `RegExp`, `Map`, `Set`, `Intl`, `URLSearchParams`).
  There are no ambient globals, no `import`, no async, no `eval`, and
  `__proto__`/`prototype`/`constructor` access is refused. Evaluation runs under
  a step and call-depth budget.
- Event props are ordinary expressions evaluating to functions; host
  capabilities arrive under the `lody` namespace, the only bridge out of the
  surface, and are gated to execute only inside user-triggered event callbacks
  (passive render-time calls fail with an `eval` diagnostic). The capability set
  is static — documented in the skill and bound by the same Lody release, never
  negotiated per surface or per request — and currently ships `sendPrompt`,
  `fillPrompt`, `copy`, `openFile`, `openSession`, `openToday`,
  `openConnectorSetup`, `downloadText`, and `toast`. A call to an absent member
  produces a diagnostic like any other catalog violation.

## Guarantees

- State slots are addressed by `surfaceId` — scoped by session, message/block
  (or renderer instance), and the fence's document offset — so a re-rendered or
  revised surface keeps committed user input without colliding across messages
  or sessions; a re-declared slot keeps its value (initializers run once). The
  in-memory store pins mounted surfaces and LRU-evicts unmounted ones past a
  bounded cap.
- Any failure — unparseable markup, bad directive, evaluation error, unknown
  tag — degrades, never a thrown render or a partial DOM. A surface that
  cannot mount at all falls back to its own fenced code block: parse
  diagnostics are model-facing (the error feedback loop below), never
  reader-facing.
- The catalog is the contract: nothing outside it can reach the DOM, the
  network, or host APIs.
- **Render diagnostics feedback**: a settled surface that produced diagnostics
  reports them to the host, which queues a bounded, deduplicated note (per
  surface, fence body and diagnostics signature) and appends it to the
  execution prompt of the next user turn from that client. The authored
  message stays unchanged, streaming fences report nothing, and the note
  never covers failures that raise no diagnostic.
- **Interactive state continuity**: when the reader interacts with controls on
  a settled surface, only the modified (`dirty`) state slots are tracked per
  session and appended once per distinct change to the next user turn's
  execution prompt (bounded by surface, key, value, and total character caps).
  Untouched defaults are never reported, unchanged snapshots are not repeated
  on later turns, and authored input blocks stay unchanged.

## Unresolved questions

- Persisting surface state into the session document (Loro) so state
  survives restart, vs. session-scoped memory only.
- Whether revision patching (the agent updating an already-mounted surface
  rather than appending) is needed — prefix streaming mounts new nodes, but
  there is no protocol for editing a committed tree.

## Evidence

- Runtime: `packages/genui/src/` (`directives.ts`, `jsx.ts`, `jsx-partial.ts`,
  `evaluate.ts`, `state.ts`, `surface.ts`); tests in
  `packages/genui/test/genui.test.ts`.
- React adapter: `packages/components/src/components/ai-gui/genui/` (`genui-surface.tsx`,
  `genui-surface-scope-context.ts`, `genui-capabilities.ts`, `genui-catalog.tsx`,
  `genui-visuals.tsx`, `genui-chart.tsx`, `genui-content.tsx`).
- Diagnostics & state feedback: `packages/components/src/components/ai-gui/genui/genui-diagnostics.ts`,
  `genui-state-feedback.ts`, and the `GenuiDiagnosticsContext` / `GenuiStateContext`
  wiring in `session-chat-interface.tsx`; tests in
  `packages/components/tests/genui-diagnostics.test.tsx`.
- Inline dispatch: `remark-genui-inline.ts` + the `genui-inline` entry in
  `markdown-renderer.tsx` `createMarkdownComponents`; tests in
  `remark-genui-inline.test.ts`.
- Fence dispatch: `markdown-renderer.tsx` `MarkdownPre` (`genui` language).
- Authoring contract: `apps/cli/src/mcp/skills/genui/` (index + per-family
  references, served as the `genui` skill over Lody MCP).
