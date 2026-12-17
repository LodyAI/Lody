---
name: genui
description: Author `genui` fenced blocks — declarative, stateful UI and spatial schematics inside chat answers — or inline `<Badge>` and `<Icon>` tags in ordinary Markdown. Use when a reply genuinely benefits from parameter calculators, actionable prompt dispatchers (`lody.sendPrompt`), inline status chips, or spatial wireframes and layered architecture schematics (`Mock`). Read a reference file only for the component families you use.
---

# GenUI Surface Authoring

## 1. Pragmatics & Genre Selection

Default to ordinary Markdown. Choose a visual or interactive form by communicative intent:

| Communicative intent | Form | Rationale |
|---|---|---|
| Static facts, comparisons, structured records | **Markdown prose or table** | Lowest scan cost; never wrap plain prose in a `<Card>` |
| Status inside a sentence or table cell | **Inline `<Badge>` / `<Icon>`** | Leaf tags in ordinary Markdown (no fence, literal props only) |
| Spatial containment, UI wireframes, layered module boundaries (*what lives inside what*) | **`<Mock>`** in ```` ```genui ```` | Flex layout computes aligned greyscale schematics without manual coordinates |
| Directed topology, data/control flow, call sequences, state machines (*arrows & edges are the message*) | ```` ```mermaid ```` | Automatic graph routing; never force `Mock` or hand-drawn `svg` when edges carry the meaning |
| Custom geometry, plots, vector annotations neither `mermaid` nor `Mock` expresses | **`<svg>`** in ```` ```genui ```` | Confined vector primitives with explicit coordinates |
| Multi-variable calculator / trade-off explorer, or configurable prompt dispatcher | **`{@state}` + `<Card>`** in ```` ```genui ```` | Reader manipulation computes live derived numbers or dispatches a chosen follow-up turn |

**Interactive restraint**: Emit stateful controls only when changing parameters produces live derived insight (capacity/cost/latency explorers) or configures an actionable `lody.sendPrompt(...)` turn. Never invent decorative toy counters (such as a dummy "Reserve ticket" button or an increment button meant to illustrate idempotency) when two sentences of prose explain the concept directly.

## 2. Grammar & Lexical System

A ```` ```genui ```` surface has two parts: top-level `{@state}` declarations followed by a standard React-style JSX view.

- **State bindings**: `{@state const [x, setX] = useState(init)}` appears at the top of the fence before markup, never inside tags or callbacks. Initializers run once per surface slot; `setX(next)` and `setX((prev) => next)` re-evaluate the view.
- **Standard JSX expressions**: `{expr}` holes follow React JSX rules — inline spaces around `{expr}` are preserved (`<Text>Budget: {ms} ms</Text>`), booleans/`null`/`undefined` render nothing (`{warn && <Badge tone="warning">High</Badge>}`), and ternaries or `list.map((item) => <Badge key={item}>{item}</Badge>)` compose elements directly.
- **Confined JavaScript**: `{expr}` evaluates pure expressions (`Math`, `JSON`, `Number`, `String`, `Boolean`, `Array`, `Object`, array methods, arrow callbacks, state setters, `lody.*`). Ambient globals (`window`, `fetch`, `document`), `import`, and `async` do not exist.
- **The catalog is the whole vocabulary**: only the tags listed in §5 render. Raw HTML (`<div>`, `<span>`, `<strong>`) and invented names are not in the catalog, and an unknown tag renders as an inline `<Tag>` placeholder instead of raising a visible error — a typo degrades the surface quietly. Props outside a tag's catalog entry are ignored (SVG attributes outside the reference whitelist are dropped), and callback props have exact names — `onClick` on `Button`, `onChange` on `Slider`, `onValueChange` on `Input` / `Select`, `onCheckedChange` on `Checkbox` / `Switch` — so a mismatched name leaves the control inert.
- **Ordered declarations**: state initializers evaluate top to bottom, so a state may read only names declared above it; a duplicate name is rejected. A state that no markup or callback reads only adds re-render cost.
- **Bounded surfaces**: every committed state write re-evaluates every expression in the surface (there is no dependency tracking), so keep one surface to the handful of controls its decision actually needs and keep mapped lists short. Split an oversized configurator into prose plus a smaller surface rather than shipping a wall of controls.
- **Failures are quiet**: an unparseable view (unclosed tag, stray `{`) degrades the whole fence back to its raw code block, an expression naming an unknown variable renders nothing where its value belonged, and malformed state declarations drop the state. None of these surface a repair message, so the rules above are the only guard.

Every tag belongs to one of **three lexical namespaces**:

1. **UI & Layout Components (`PascalCase`)**: `Card`, `Row`, `Column`, `Divider`, `Spacer`, `Text`, `Heading`, `Badge`, `Icon`, `Button`, `Input`, `Checkbox`, `Switch`, `Select`, `Slider`. Raw HTML tags (`<div>`, `<span>`, `<strong>`, `<em>`) are outside the catalog.
2. **Spatial Wireframe DSL (`Mock` + `Mock:*`)**: `Mock`, `Mock:Col`, `Mock:Row`, `Mock:Box`, `Mock:Cell`, `Mock:Lines`.
3. **Confined Vector Primitives (lowercase SVG + `svg:text`)**: `svg`, `g`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `path`, plus namespaced `svg:text` and `svg:tspan` (distinct from prose `<Text>`: `<Text>` inside `<svg>` renders an HTML paragraph and draws nothing).

Smallest working surface — state on top, one derived readout, one bound control:

```genui
{@state const [seats, setSeats] = useState(3)}
<Card>
  <Row>
    <Text>{seats} seats · ${seats * 24}/month</Text>
    <Slider value={seats} min={1} max={10} onChange={(n) => setSeats(n)} />
  </Row>
</Card>
```

A full configurable surface composes the same pieces:

```genui
{@state const [shards, setShards] = useState(4)}
{@state const [replicas, setReplicas] = useState(true)}
{@state const [tier, setTier] = useState('nvme')}
<Card>
  <Column gap={10}>
    <Row>
      <Heading level={4}>Cluster Sizing Estimator</Heading>
      <Spacer />
      <Badge tone={shards * (replicas ? 2 : 1) > 12 ? 'warning' : 'success'}>
        {shards * (replicas ? 2 : 1)} nodes
      </Badge>
    </Row>
    <Row>
      <Text muted>Shards</Text>
      <Slider value={shards} min={1} max={12} onChange={(n) => setShards(n)} />
    </Row>
    <Row gap={12}>
      <Select
        items={[{ value: 'nvme', label: 'NVMe (80 GB/node)' }, { value: 'ssd', label: 'Standard SSD (40 GB/node)' }]}
        value={tier}
        onValueChange={(v) => v && setTier(v)}
      />
      <Switch checked={replicas} onCheckedChange={(v) => setReplicas(v)} />
      <Text muted>HA replica</Text>
    </Row>
    <Row>
      <Text>
        Provisioned throughput: {shards * (tier === 'nvme' ? 12500 : 5000)} ops/s · Storage: {shards * (replicas ? 2 : 1) * (tier === 'nvme' ? 80 : 40)} GB
      </Text>
      <Spacer />
      <Button
        variant="primary"
        size="small"
        onClick={() => lody.sendPrompt(`Generate Terraform for ${shards} ${tier} shards (HA=${replicas})`)}
      >
        Draft Terraform
      </Button>
    </Row>
  </Column>
</Card>
```

## 3. Spatial Schematics & Greyscale Hierarchy (`Mock`)

`Mock` compiles nested declarative containers into a crisp greyscale SVG schematic:

- **Auto-sized canvas by default**: Omit `w` and `h` on `<Mock>` for architecture and layout diagrams — the renderer defaults to a readable `480`-wide canvas, stacks multiple direct children vertically, and computes intrinsic height so 1–3 line `Mock:Box` labels (`label`, `sub`, `hint`) never drop or clip. Pass explicit `w` and `h` (e.g. `<Mock w={320} h={200}>`) only when framing a specific viewport aspect ratio.
- **Splitting space (`flex` vs fixed chrome strips)**: Siblings inside `<Mock:Row>` or `<Mock:Col>` share space equally (`flex={1}`) by default; use `flex={2}`, `flex={3}` for proportional ratios (`1 : 2`). Reserve `w={px}` (in `Mock:Row`) or `h={px}` (in `Mock:Col`) exclusively to pin a fixed chrome strip (such as an `h={20}` title bar or `w={84}` sidebar) next to flexible content.
- **5-Step Greyscale Value Hierarchy (`tone`)**:
  - `deep` (`.50`) — focal bar or primary chrome anchor
  - `mid` (`.30`) — primary peer modules and top-level roles
  - `band` (`.16`) — spanning structural layer, sidebar, or shared bus
  - `soft` (`.09`) — secondary panel or grouped local subsystem
  - `faint` (`.05` + dashed stroke) — substrate, optional isolation, or external boundary

```genui
<Mock>
  <Mock:Row>
    <Mock:Box tone="mid" label="Desktop App" sub="Electron shell" />
    <Mock:Box tone="mid" label="CLI & MCP" sub="Local daemon" />
    <Mock:Box tone="mid" label="Mobile" sub="iOS & Android" />
  </Mock:Row>
  <Mock:Box tone="band" label="Platform Contracts & Shared UI Catalog" />
  <Mock:Row>
    <Mock:Box flex={2} tone="soft" label="Local Engine" sub="SQLite WAL + Loro CRDT" hint="Offline-capable state" />
    <Mock:Box flex={1} tone="faint" label="Cloud Relay" sub="Optional E2EE sync" hint="Zero-knowledge ciphertexts" />
  </Mock:Row>
</Mock>
```

## 4. Inline Tags in Prose (No Fence)

Presentational leaf tags `<Badge>` and `<Icon>` render inline inside ordinary Markdown paragraphs and table cells with literal props only (no `{expr}`, state, or nested markup):

```markdown
Build passed <Icon name="circle-check" color="success" /> · Deploy <Badge tone="running">rolling out</Badge>
```

## 5. Catalog Index & References

The catalog is the whole vocabulary: any tag missing from this index does not exist. Pick the family by intent, then read only the reference you need for its full prop contract.

**Layout & typography** — panel chrome, flex rows/columns, prose, status chips

| Tag | Use when | Key props |
|---|---|---|
| `Card` | Grouping a coherent control tool or status summary; never wrap prose | — |
| `Row` / `Column` | Horizontal (wrapping, centered) / vertical flex layout | `gap` |
| `Divider` / `Spacer` | Separating stacked sections / pushing siblings to opposite edges | `size` (on `Spacer`) |
| `Text` / `Heading` | Body copy / section title (`h1`–`h6`, prefer `4` in cards) | `muted`, `size` / `level` |
| `Badge` | Semantic status pill, one per distinct status | `tone`: `neutral` \| `success` \| `warning` \| `danger` \| `running` |
| `Icon` | Lucide glyph (14px default); inline in prose with literal props | `name` (kebab-case), `size`, `color` |

**Controls** — stateful inputs bound to `{@state}` through exact callback props

| Tag | Use when | Key props |
|---|---|---|
| `Button` | Reset, apply, or dispatch a `lody.sendPrompt` turn | `onClick`, `variant`, `size`, `disabled` |
| `Input` | Single-line text entry or filter | `value`, `onValueChange(v)`, `placeholder`, `disabled` |
| `Checkbox` / `Switch` | Confirmation or multi-item toggle / instant mode switch | `checked`, `onCheckedChange(v)`, `disabled` |
| `Select` | One choice from a short list | `items`, `value`, `onValueChange(v)`, `placeholder`, `disabled` |
| `Slider` | Numeric parameter with live readout | `value`, `min`, `max`, `step`, `onChange(n)`, `disabled` |

**Spatial & vector** — wireframes and custom geometry

| Tag | Use when | Key props |
|---|---|---|
| `Mock` | Wireframes and layered architecture; declare the hierarchy, layout computes coordinates | `w`, `h`, `pad`, `gap`; children `Mock:Col`, `Mock:Row`, `Mock:Box`, `Mock:Cell`, `Mock:Lines` |
| `svg` | Charts, gauges, plots; explicit coordinates | `viewBox`; children `g`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `path`, `svg:text`, `svg:tspan` |

Read on demand for the component families in use:

- [expressions](references/expressions.md) — JSX expressions, conditionals, list mapping, state persistence, `lody.*` capabilities.
- [layout-text](references/layout-text.md) — `Card`, `Row`, `Column`, `Divider`, `Spacer`, `Text`, `Heading`, `Badge`, `Icon`.
- [controls](references/controls.md) — `Button`, `Input`, `Checkbox`, `Switch`, `Select`, `Slider`.
- [svg](references/svg.md) — `mermaid` vs `Mock` vs `svg`, proportional measurement, greyscale hierarchy, worked schematics.

## 6. Before You Emit

Nothing validates the fence before it renders. Compiler and render diagnostics — unknown tags, malformed markup or state, evaluation errors — are reported back to you as a host-generated note appended to the execution prompt of your next turn. The loop is post-hoc and best-effort: it fires only after the fence settles (never while streaming), only from the client that rendered it, once per distinct failure per session, and only if a later turn is sent from that client; its note carries a bounded source excerpt and diagnostics and leaves the reader's authored message untouched. It also never fires for failures that produce no diagnostic — invented props, wrong callback names, `<Text>` inside `<svg>` — so re-read the block against these failure modes before committing it:

- **Catalog tags only**: every tag is in §5. Raw HTML (`<div>`, `<span>`, `<strong>`) and invented tags render as an inline `<Tag>` placeholder instead of failing loudly.
- **Exact prop names**: a prop outside its tag's catalog entry is ignored silently, leaving controls inert and dropping SVG attributes outside the whitelist.
- **Exact callback names**: `onClick` on `Button`, `onChange` on `Slider`, `onValueChange` on `Input` / `Select`, `onCheckedChange` on `Checkbox` / `Switch`.
- **State shape and order**: each `{@state}` is `const [x, setX] = useState(init)` above the markup, never inside tags or callbacks. Initializers evaluate top to bottom and may read only names declared above them (a later name fails and drops that state), duplicate names are rejected, and an unused state only adds re-render cost.
- **Vector text**: inside `<svg>`, labels are `<svg:text>` / `<svg:tspan>`; `<Text>` is the HTML paragraph and draws nothing on a vector canvas.
- **Confined JavaScript**: no `import`, `async` / `await`, `window`, `document`, `fetch`, `setTimeout`, or `Promise` — only the safe globals in [expressions](references/expressions.md) plus `lody.*`, with statements allowed only inside arrow block bodies.
- **Well-formed markup**: close every tag, match each `Mock:`/`svg:` namespaced tag, and brace every `{expr}`. An unclosed tag or stray `{` fails parsing and the whole fence falls back to its raw code block.
