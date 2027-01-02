# src/ui/mention

Shared mention primitive used by composer autocomplete surfaces.

The input is one Lexical contenteditable that edits and paints text, caret,
selection, IME preedit and chips; it replaced a textarea under a painted mirror
([decision](../../../../../.agents/notes/implemented/architecture/2026-11-10-composer-lexical-editor.md)).
Bounded `@lexical/history` is the single undo/redo owner: all programmatic edits
(mentions, chip deletion, hydration) run as typed `ComposerTransaction`s in
`composer-document.ts`, while only external resets clear history and immediately
re-anchor `history.current`. Node `meta` holds only immutable pure JS payloads.
Code outside reads and writes text and caret only through `composer-input.ts`.

## Invariants

- Hidden quote prefixes count toward source offsets. Paragraph boundaries and
  line breaks each represent one newline.

- `onMentionAdd` rejects disabled registered items before any text/range mutation;
  filtering them from keyboard navigation alone is insufficient.
- Row clicks restore focus and the saved selection before starting preparation:
  WebKit can expose a zero caret during focus and cancel an in-flight request.
  Preparation keeps loading/error rows visible until commit or dismissal.

- Inserted text comes from the item, not from the trigger. `MentionItem`'s
  `insertText` (commit) and `navigateText` (drill-down) replace the whole span
  from the trigger character to the caret, so each carries its own leading
  marker; without them the primitive falls back to `${trigger}${label}`.
- An item with `navigateText` is a navigation step: selecting it rewrites the
  trigger span, keeps the menu open, and records neither a mention range nor a
  selected value. `onMentionAdd(..., { commit: true })` overrides that and
  commits through `insertText`. Directory drill-down is one caller of this
  contract, not a primitive special case — the primitive must not infer
  navigation from a trailing `/`.
- Navigation items may use `onMentionNavigate` to synchronously start work for
  their destination. It fires for mouse and keyboard navigation, but never for
  a forced commit of the same item.
- Backspace pops a bare `<namespace>:` prefix (`isMentionNavigationPrefix`)
  while walking paths character-by-character. Unmodified ArrowLeft pops that
  prefix, recorded drill-down steps, or caller-resolved steps; unmodified
  ArrowRight descends or confirms at token end. Tab descends or commits;
  Shift+Tab closes so composer mode-cycle is not stolen.
- A committed mention is one inline decorator node, so a caret cannot rest
  inside it; a requested offset inside snaps to the nearer edge. Non-collapsed
  selections stay native so copy and whole-region edits can span mentions; only a
  collapsed caret decides triggers. The `{text, mentions}` boundary
  (`composer-document.ts`) is the only place offsets are computed. With a chip
  resolver, disable spellcheck. Text uses system selection colours; chips suppress
  native highlighting and paint one selected surface. Render icons and labels in
  normal layout without invisible character boxes. Keep an empty editable TextNode
  before mentions without preceding text. Never add placeholder characters or
  disable native selection. The owner hears
  IME text only once committed; no owner write is applied mid-composition.
- The pop-back itself is `context.onNavigateBack()`, owned by the root next to
  `onMentionAdd`: it has to interleave the controlled value commit with caret
  restoration, so a menu's own Back affordance calls it rather than restaging the
  transaction. Callers decide only _when_ it applies.
- `mention-trigger.ts` is the single owner of the `<namespace>:` grammar
  (`parseMentionNamespaceSearch`). The menu resolves its level from the same
  parse Backspace pops from, so the two cannot disagree about what is a
  namespace.
- The menu is not the only way a range is born. `onMentionInsert` writes one
  from outside the input (a drop, a toolbar action) and takes focus; it needs no
  trigger span and no registered item. Both routes go through the single pure
  `applyMentionSplice` in `mention-input-core.ts` — they used to be separate
  copies of that arithmetic — and it in turn moves existing ranges through
  `applyTextEditToMentions`, the same rule a typed edit uses, so there is ONE
  definition of what an edit does to a range. A caller passing `separate` gets
  its whitespace resolved against the INPUT's value
  (`resolveMentionInsertPrefix`), not the caller's copy of it, which can trail
  by a keystroke. Stays product-neutral: text, payload, and kind are all
  arguments. Pass an array to insert multiple mentions in one transaction; each
  index and separator is resolved against the preceding result, then text, ranges,
  selected values, and caret are committed together.
- `MentionKind` stays product-neutral: `pasted_text` is the only member the
  primitive branches on, and every other kind is an opaque tag the menu chooses.
  Adding a mention category must not edit this package.
- `MentionItem` registers its stable ref object, never a `{ current: node }`
  snapshot. The collection keys its map by that object and sorts by document
  position through `.current`, so a snapshot taken before the node mounts leaves
  a null-node entry behind — the sort collapses around it and highlight movement
  matches the wrong row.
- `onMentionsChange`/`onValueChange` updaters see the last value WRITTEN, not
  the last value rendered (`useFlushConsistentState` in `mention-root.tsx`).
  `useControllableState` resolves an updater against the controlled prop, and
  that prop only moves on the owner's next render — so two updates in one commit
  each saw the pre-flush value and the last one replaced the others. Every
  hydrator runs its effect in the same flush, so a draft carrying two kinds of
  mention came back from a remount holding only whichever hydrator rendered
  last. Do not "simplify" this back to a plain functional `setState`.
- The primitive does not filter. Menus rank and slice their own candidates, so
  `useFilterStore` runs with `manualFiltering`; letting the built-in scorer also
  match the search term against each item's `value` hides rows whose payload
  happens not to contain it, and a hidden row renders null, which strips its node
  from the collection and breaks arrow-key movement across groups.
- Desktop `MentionContent` follows the caret through DOM ranges on the editor,
  snapped to its line grid under scroll, transforms and zoom; its
  `contextElement` is the editor. Caret measurement inserts no DOM.
  Bottom menus flip; explicit top menus stay above while a row fits and
  scroll within that room. Both obey the virtual boundary and `--mention-input-width`.
- `positionAnchor="composer"` anchors to the input's nearest `[data-mention-frame]`
  (else its wrapper), left-aligned and no wider. It picks its side once per open
  — above unless there is no room — and never flips: a level change resizes it
  in place, and its height is capped to that side's room. An explicit `side`
  pins the side instead of the room pick.
- Menu callers should include `var(--mention-input-width)` in desktop `max-w`
  classes; viewport-only caps let wide menus escape the composer.
- Mobile `MentionMobilePanel` bypasses floating-ui and desktop positioning.
  It docks above `[data-mention-frame]` (else the input) and caps to visible
  room without covering the frame or top inset.
  The docked strip is the only scroller: menus pass `docked` and drop their own.
- Full-height composers use `mobilePanelPlacement="bottom"` (dock above footer).
- Desktop content, the mobile strip and rows share `mention-surface.ts`: the
  `@lody/ui` popup surface restated in semantic tokens (no border, no Tailwind).
  StyleX cannot read `data-highlighted`, so `ui/mention.tsx` derives the row
  highlight from `highlightedItem.value`; row values must stay unique per menu.
  Rows, group headings and status messages keep `flexShrink: 0` so wrapped text
  determines their height; the capped list scrolls instead of letting one block
  paint over its neighbour.
  Desktop motion runs on an inner surface via Motion.

## Files

File ownership: [README.md](README.md).
