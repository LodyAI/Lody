# src/ui/mention

The shared mention primitive. Rules: [AGENTS.md](AGENTS.md).

Caret measurement uses the adjacent DOM node when a collapsed range beside an
atomic chip has no box. This keeps composer scrolling and menu anchors at the
visible insertion point, including immediately after a quote.

The document uses inline `MentionDecoratorNode`s for immutable references. Their
canonical text and UTF-16 ranges stay in Lexical; the view renders only an icon
and label, without invisible prefix/suffix characters. Selection uses the same system background and text colours as prose, without
a border, shadow or rounded corners; native text selection paint is suppressed inside it.
Dragging and Shift-click extend the range without opening a preview.

At document start, after a line break, or between mentions, an empty editable
TextNode gives the left edge a real typing target. It contains no character and
adds no width or string offset; its unmergeable flag retains it through Lexical
normalization. A node transform preserves this boundary after edits. Do not set
`user-select: none` on the atomic view: browsers can redirect left-edge typing
to the preceding line or the other side of the reference.

`Chat/MessageQuotes/QuoteSelection` and `SelectedQuote` cover the interaction and
selected appearance; browser tests also cover snapshot copying and replacement.

Chat and edit/resend opt into Markdown quotes. A quoted draft uses a paragraph
per line so the left border follows soft wraps, even beside chips. Lexical
paragraph state stores the source prefix outside the editable text. It counts
toward source offsets and full-line copies. Backspace at the first visible
caret removes the quote and leaves the content. Prose next to a quote carries
the paragraph gap as padding so it counts toward the editor height. Caret geometry uses each
paragraph's own line grid. The editor handles continuation only when the owner's
key handler allows a newline. An empty quote returns to ordinary text.
After menus and IME composition have finished, Escape clears an empty quote
line or moves the caret to the first ordinary line after the block, creating
one when needed. This takes precedence over cancelling a message edit.

## Single History & Transaction Boundary

`@lexical/history` (bounded by `COMPOSER_HISTORY_MAX_DEPTH = 100`) is the sole
undo/redo stack for composer text, mentions, quotes, and pasted-text chips:

- `splice` / `batch-splice` execute menu commits, external inserts, chip
  deletions, trailing-space deletions, and back-navigation inside Lexical with
  `HISTORY_PUSH_TAG` (or `HISTORY_MERGE_TAG` for coalesced edits), keeping
  offsets and selection atomic without clearing undo history.
- `hydrate-mentions` upgrades matching plain tokens in place with
  `HISTORY_MERGE_TAG`, aborts during IME composition or when `expectedText`
  diverges, and never calls `CLEAR_HISTORY_COMMAND`.
- `reset` is the only path that clears history (post-send clear, draft swap,
  external owner override), and immediately re-anchors `history.current` via
  `resetComposerHistory` / `anchorComposerHistory` so the first edit after mount
  or reset always has an undo baseline.
- `MentionNodeRange.meta` holds optional, product-neutral **immutable** pure JS
  payloads (such as frozen pasted-text or quote bodies). Lexical's copy-on-write
  `EditorState` snapshots retain them across undo/redo and V8 GC reclaims them
  on history eviction — never store mutable objects or `blob:` URLs in `meta`.

## Files

- `mention-root.tsx`: open state, triggers, values/ranges, registration and insertion.
- `mention-input-core.ts`: text/range algebra for insertions and edits.
- `mention-input.tsx`: the Lexical editor: mounting, owner sync, keys, IME, triggers, caret anchor.
- `composer-document.ts`, `mention-node.ts`: the string/document boundary and the chip node.
- `markdown-quotes.ts`: explicit quote lines shared with user bubbles, excluding fenced code and chip payloads.
- `composer-input.ts`: the element API for text, caret and geometry.
- `mention-content.tsx`: desktop floating listbox and input-width CSS variable;
  delegates mobile docking and drawer-safe portals to `mention-mobile-content.tsx`.
- `mention-item.tsx`, `mention-label.tsx`, `mention-chip-content.tsx`, and
  `mention-trigger.ts`: selection, labels, chip painting and trigger parsing.
