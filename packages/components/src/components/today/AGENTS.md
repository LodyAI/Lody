# Today outline surface

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Behavior: [Today Spec](../../../../../specs/today-outline.md). Files: [README.md](README.md).

- One Lexical editor serves a whole Today surface and is mounted on the node being edited;
  other nodes render static text with identical metrics. Do not mount an editor per node.
- Text reaches LoroText only through `bindLoroText` and the page undo (`editText`);
  structural edits go through `TodayOutline` inside `undo.structural`. Lexical history stays off.
- Outline keys are guarded against IME composition (`isComposing`, keyCode 229, `Process`).
  Nothing is written while a composition is open, so disposing a binding writes what it still held:
  leaving a node mid-composition must never drop the preedit.
- A day of 200+ visible rows is virtualized; the row being edited always stays mounted. Rows take only their
  own node and state as props, never the visible array, and the page model's snapshot stays incremental
  (`Today/Stress` is the benchmark): a change that walks every node per keystroke is a regression.
- Node actions live in the selection bar, which never takes focus (the surface keeps the selection's keys);
  a to-do state changes only through `TodayOutline.cycleTodo`/`setTodo` inside `undo.structural`.
- Viewing a day never creates it remotely: a page joins its room only once registered.
  A failed registration or join retries with backoff (capped at 5 minutes) while the page is open,
  and typing never cuts a join's backoff short. Never leave a page with local content unregistered,
  and keep a joined subscription even if its first sync failed.
- A conversation mention is one U+FFFC carrying the `mention` mark. Node text is read and
  written only through `readTodayText`/`insertTodayRich` (never `toString()` slices), so
  marks survive split, merge, paste and the binding ([why](../../../../../.agents/notes/implemented/architecture/2026-11-20-today-inline-mentions.md)).
- Links are recognized from node text at render time and never stored ([Spec](../../../../../specs/today-outline.md#links-and-embeds)).
  Static rows wrap them in `<a data-today-link>`; the node being edited draws them only through the CSS
  highlight in `editor/link-highlights.ts`, never as Lexical nodes or extra DOM, so the binding and caret
  geometry see unchanged text. Embeds come only from `todayEmbedFor` and sit below the text column.
- Mentions read status from the sidebar's signals and `statusViewTier`, and the status
  menu writes through `useSessionActions`; Today never derives or writes status its own way.
- A mention is one caret position everywhere: static rows and editor decorators render the
  same `TodayMention`, and caret geometry counts `[data-today-mention]` as one character.
- A mention drags out only through `startSessionMentionDrag` with `source: 'today'`, never a private
  channel; the outline surface refuses that source (no line, no drop, no editor text drop), and the
  editor's `DRAGSTART_COMMAND` leaves a drag from `[data-today-mention]` alone.
- Nodes move between two days' pages only through `moveTodayNodesBetweenPages` with the target's
  `nodeLink` (so the source page records redirects), followed by recording the controller's
  `createTodayLinkedHistory`, so one undo steps both pages; never extract and delete across pages
  by hand. Opening a node focus or a Today mention follows redirects only through the controller's
  `resolveTodayLink` / `todayLinkText` (`followTodayRedirects`).
- Folds go through `TodayOutline.setCollapsed` (a `sys:` commit, never an undo step); a peer's fold
  change never refolds an open page's view (`viewFolds` in the outline).
- `TodayToolbar` takes `surface: 'page' | 'pinned' | 'standalone'`: every surface is a window-top
  row that carries window drag chrome (drag, and the macOS double-click zoom) and exempts every
  control. Only `'page'` and `'standalone'` pad for the Windows caption buttons, because the pinned
  column never reaches the window's right edge. `TodayPinnedCard` lays a `WindowDragStrip` over
  its window ground, and its sash stays drag-exempt above the toolbar so it resizes along its
  whole height. Only main-window surfaces (`'page'` / `'pinned'`) show `SidebarHistoryControls`
  while the sidebar is hidden. Main pages read `mainPageAtWindowEdgeAtom` (not raw sidebar visibility) for those
  controls and traffic-light clearance.
- Import `../../providers/*` relatively: the Electron web build maps `@/providers` elsewhere.
- The fallback desktop Today window route stays outside the `_auth` workspace layout and its runtime passes
  `backgroundWork: false`: it must not mount the sidebar, notifiers, badges or window-ownership election,
  nor start eager-sync. Its mentions open conversations in the primary window through main.
- On local desktop, closing Today can retain one renderer outside the workspace route while another
  product window remains. Reveal it only for the current day binding. On timeout replace it with
  a cold open. [Decision](../../../../../.agents/notes/implemented/architecture/2026-11-25-today-window-local-open.md).
- A shared-renderer Today companion uses its source runtime and its own document for editor
  events and popup placement. Its binding ends with the source workspace scope.
  [Decision](../../../../../.agents/notes/implemented/architecture/2026-11-25-today-shared-renderer.md).
- Canonical Today deep links accept optional `focus` (`TodayFocus`: `'day'` or `TodayNodeId`),
  validated via `@lody/shared`'s `parseTodayFocus` and forwarded through `useOpenToday`,
  `__root.tsx`, `today.tsx`, and `todayPinnedTargetAtom`.
- Code and table nodes ([contract](../../../../../.agents/docs/today-rich-nodes.md)) render as static
  rows like any other node; only the code node being edited mounts the one editor, laid transparent over the
  same highlighted lines in one grid cell and scroller (`TodayCodeBlock`), so editing keeps the
  colours and changes no size; an IME preedit shows the editor's own glyphs until it commits. Code tokens use
  the chat code block's theme colours (the shared shiki palette); never give Today its own token
  palette. Tables share the code block's border, radius and fill.
  A table is never edited as text: activating the node selects it, and a cell edits in place in
  `TodayTableView`, its editor overlaying the cell at the same geometry, every cell write and
  row/column action being one `TodayOutline.editTable` call inside `undo.structural`. Text never
  merges into a block. Blocks are made through `TodayEditorController.turnInto` (the node menu's
  "Turn into" group) or the typed shortcuts in the contract's §4.
- A row's handlers ignore presses whose target is outside the row's DOM: React bubbles presses
  in portaled popups (a cell's menu, the language list) through the row, and handling them
  remounts the popup before its click lands.
- An image is written to a node only after its bytes are stored, through `insertImages` (pending in
  `TodayImageUploads` with its progress until then, never in the page; one commit per paste), `replaceNodeImage` (same node, one undo step) or `setNodeImageWidth` on release (a drag
  changes only local state until then); alt text changes through `setNodeImageAlt`, once per save.
  The image toolbar is absolutely placed and never moves the row; a ref never carries bytes, and an image held by
  another machine's daemon store renders a placeholder, never a remote file read.
- Convert to task builds its prompt only through `buildConvertPrompt`: images are `![alt](<node link>)`
  lines from the controller's `nodeLink`, never re-uploaded, plus `TODAY_CONVERT_IMAGE_HINT` once when
  there are images. The dialog's image strip (`TodayConvertImages`) warns about local images on another
  machine and only offers to switch machine; it never moves bytes ([why](../../../../../.agents/notes/implemented/feature/2026-12-18-today-convert-images-by-link.md)).
- A block copy writes Markdown text, the structured payload and HTML in the `copy` event, with
  prepared images inline as data URLs and the rest as link lines; an image is never written as an
  asset URL. Images still preparing are added by one `navigator.clipboard.write` whose
  `ClipboardItem` is created inside the gesture, and that upgrade stops on skip, focus loss,
  a hidden page or any later copy, so it never replaces something copied elsewhere. Only an
  image-only copy adds `image/png` ([contract §5](../../../../../.agents/docs/today-rich-nodes.md)).
- Reuse `@lody/shared`'s `renderTodayRichText`, `serializeTodayOutlineMarkdown`, and
  `topLevelTodaySelection` in `editor/block-selection.ts` so UI clipboard/export and headless
  CLI/MCP stay single-source.
