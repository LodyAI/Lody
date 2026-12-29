# Today outline notes

Status: draft
Translation: current

[中文](today-outline.zh.md)

## Scenario

When users open Lody each day they need a place to jot things down: prompts they plan to send later, memos,
and the conversations they are driving. Today is a minimal outline note, paged by day for each member. A node
can reference a Lody conversation and show its live status, and a node holding a written prompt can be
converted into a task in one step.

## Behavior

### Entry and surfaces

- A "Today" entry appears in the sidebar's top navigation on desktop and Web without requiring an experimental
  toggle; any legacy device-local opt-out has no effect.
- In the Chinese UI the feature is named 每日笔记 ("daily notes"; Obsidian likewise renders its "Today" short name
  as 日记), since 今天 reads oddly as a noun and 日志 suggests logs; the current day's heading stays 今天 and the
  return button 回到今天.
- The "Open Today" shortcut defaults to `⌘⇧D` (`Ctrl+Shift+D` on Windows/Linux; D for Daily, as Roam and Tana
  bind their daily page), the same on desktop and Web, and can be rebound or unbound in Settings → Preferences →
  Keyboard shortcuts. It is listed in the shortcuts list and the command palette by default; when pinned it moves the
  column like the sidebar entry.
  Hovering the sidebar's "New chat", "Today" and "Search" rows reveals their current binding as a pill at the row's
  end (the style of the ⌘1–9 pills shown while ⌘ is held), and holding the modifier shows them too.
- Covers desktop, Web (including mobile browsers, Capacitor and Android) and native iOS. On mobile Web,
  Capacitor and native iOS, a shortcut button appears directly in the home top bar and pushes Today (without
  taking a bottom tab).
- Today can fill the main area, or be pinned with the pin button at its top as a column right of the left
  sidebar (layout: left sidebar | Today | main area). Pinned state and column width are stored on this device
  only; the width is resizable. The pinned column is a page card like the main area's (the darker
  inset sheet, same radius and rim), anchored to the sidebar with 4px of window ground between it and the main
  card, so the two read as separate pages rather than one fused panel (user decision). Its toolbar row belongs to the
  window's top bar like the sidebar header and the main page's tab bar: pressing its empty space drags the window,
  and on macOS double-clicking it zooms or minimizes the window as System Settings choose (user decision). With the sidebar hidden the
  pinned column is the window's leftmost surface: the sidebar toggle and Back/Forward move to its toolbar (right of
  the traffic lights) and leave the main page, which no longer clears the traffic lights; its content tightens so the
  content lines up with the leftmost traffic light (x 16–30): bullet dots centre on its right edge (x=30), fold
  toggles centre on its left edge (x=16), the date heading stays aligned with the dots' left edge, and the end
  gutter is 16px (user decision).
- A fold toggle sits flush against its bullet (centres 14px apart) and shows only while its line is hovered, focused
  from the keyboard or being edited; at rest a folded node is marked by its ringed dot. Unpinning keeps the main area's current content and only hides the column.
- Filling the main area, the stream sits in a centred readable column of at most 720px (compare Obsidian's 700px,
  Notion's ~708px and AFFiNE's ~752px of text) that narrows with the window and keeps side gutters; nesting
  indents within it. "Full width" in the More menu spans the whole main area instead, a global preference stored on
  this device rather than per day. A conversation dropped in the gutter beside the column lands in the day at that
  height.
  While pinned, a Today link to this workspace or the sidebar's Today entry only moves the column to that day; the
  main area likewise keeps its content.
- On desktop, a button beside the pin (page or pinned column) opens Today in its own window at the day shown, one
  window per workspace (opening it again raises it); the source window is unchanged. That window shows only the day
  stream, and its pin instead keeps the window above all other windows. Conversations its mentions open, by click
  or Enter, show in the primary window; Convert to task keeps Today in place. The window loads none of the workspace
  shell (sidebar, notifications, badges, command palette) and starts no background conversation prefetch: it
  syncs only the pages, metadata and live status it shows.

### Page stream and dates

- Each member has one page per day in each workspace. A page's date is the writer's local `YYYY-MM-DD` when the
  page is created; it lives in the docId, so every viewer sees the same paging. "Today" at the top of the stream
  uses the viewer's own local date, including when viewing someone else's Today (the owner's time zone is not
  stored; across time zones this differs by at most one day).
- The stream scrolls vertically: today on top, then earlier non-empty dates downward, each with a date header.
  Today always shows, even when empty. Empty dates are skipped; a registered date whose content was cleared is
  not shown and its document is not deleted. Pending moves retain a separate recovery entry in the calendar.
- Future dates are not part of the stream. The calendar entry jumps to any past or future date (even empty); the
  stream re-anchors with that date on top, followed by earlier non-empty dates. Registered dates carry a mark in
  the calendar (documents are not loaded to decide emptiness). Away from today a "Back to today" button floats.
- A page is created and registered on the first input of that day; viewing alone creates nothing. At midnight a
  new today appears on top and the current scroll position stays put.
- Every date's content is directly editable.
- Your own Today shows by default. The top more menu has "View a member's Today", which switches to any member's
  Today and allows editing; it takes no permanent space. The member list reuses the workspace's existing member
  source, each member shown with their avatar; with a single member (such as a local OSS workspace) the item is hidden. The more menu also offers
  "Copy link" to a member's page for a day. v1 shows no remote cursors or presence; concurrent edits merge via CRDT.

### Outline editing

- A node's content is plain text (no bold or other inline formatting in v1; web addresses show as links, see
  [Links and embeds](#links-and-embeds)) and can be indented, folded and reordered. Shift+Enter inserts a line
  break inside the node.
- Keys (my call, following Logseq / BlockSuite conventions):
  - Enter splits at the caret; on an empty node that is nested and has no next sibling it outdents, otherwise it
    creates a sibling.
  - Tab indents under the previous sibling (expanding it if folded); Shift+Tab outdents directly, and the
    following siblings become its children (user decision).
  - Backspace at line start merges into the previous visible node, re-parenting children to it. On a to-do (open
    or done) it first turns the node back into plain text; the next press merges (user decision).
  - ↑/↓ cross nodes only from the first/last visual line, keep the visual column, and skip folded subtrees;
    moving past a day's first/last node enters the adjacent date.
  - `Mod+Shift+↑/↓` moves a node with its children; `Mod+↑/↓` folds/unfolds; `Esc` enters block selection
    (user decision).
- `Mod+A` widens step by step (user decision, after Logseq and the Obsidian Outliner plugin): while editing it first
  selects the node's text; once the text is all selected (or empty) it selects the node; each further press selects
  the parent (several selected nodes go to their lowest common ancestor); at the top it selects the whole day and
  then stops. It never selects across days.
- Block selection: Esc, or a drag-selection leaving a node, selects whole nodes; selected nodes can be copied,
  cut, deleted, dragged and indented. Selecting a node includes its whole subtree, and the highlight shows it.
  A selection spanning levels indents and outdents each run of adjacent siblings on its own, as one-by-one
  would; moving up or down applies only to one run of adjacent siblings under one parent, and does nothing
  otherwise. In block selection (also after it emptied the page) `Mod+Z` / `Mod+Shift+Z` undo and redo as
  usual, plus `Ctrl+Y` on Windows/Linux.
- Shift+↑/↓ while editing: away from the first/last line the browser extends the selection by a line inside the
  node; on the first/last line the selection first extends to the node's start/end; once it is already at that
  edge, the next press selects the current node only. Further Shift+↑/↓ extend or shrink from that anchor node,
  keep a block selection when shrinking back to it, flip past it, and never cross days. Esc on a selection made
  this way returns to the original text selection (user decision). On macOS ⌥⇧↑/↓ stay with the system's
  paragraph selection; moving nodes uses `Mod+Shift+↑/↓`. Cut and paste work across dates and across members'
  Today.
- Pasting multi-line text splits lines into sibling nodes, inferring hierarchy from indentation; Markdown keeps
  its structure (see [Node links, code blocks, tables and images](#node-links-code-blocks-tables-and-images)).
- To-dos (user decision): `Mod+Enter` cycles a node through plain text → to-do → done → plain text; with a block
  selection every selected row advances from its own state, as one undo step. A to-do shows a checkbox between its
  bullet and its text; clicking it swaps to-do and done, and a done node's text is struck through and dimmed. Enter in
  a to-do starts another unchecked to-do, and Enter on an empty to-do turns it back into text. Copies write Markdown
  task markers (`- [ ]`, `- [x]`), and pasting reads them back.
- Selection bar (user decision): once the pointer is released, a block selection shows a small bar floating above
  it (below when its top is scrolled out of view) with the to-do step, Convert to task, Move to today (on any other
  day), Copy and Delete. The bar never takes focus, so the selection's keys keep working.
- Copying blocks also writes rich text that other editors (Feishu, Google Docs, Word, Notion) keep: lists, to-dos,
  code, tables, links and the images themselves. The text is on the clipboard at once; when images still need
  preparing, a toast says they are being added and offers "Skip images", and "Copy without images" in the selection
  menus writes link lines instead. Images never leave as server links. Contract: `.agents/docs/today-rich-nodes.md` §5.
- A bullet shows a halo under the pointer, marking it as a control. A line with no text, no children and no to-do
  state hides its dot until its row is hovered, edited or selected (user decision).
- Fold state is stored in the page document and synced with it, and a page opens with its stored folds; but a
  peer folding or unfolding a node does not change the view of someone already looking at the page until they
  fold or unfold that node themselves (user decision). Folding is not an undo step.
- While an IME composition is active, Enter, Tab, Backspace and the `@` menu do not react.

### Links and embeds

User decision (2026-12-02), after Notion.

- Links are recognized when a node is shown, never stored: an `http://`, `https://` or `www.` address in a node's
  text is a link, ending at whitespace, a mention, a line break, or CJK / full-width punctuation, without trailing
  sentence punctuation or an unmatched closing bracket. The stored text and every client that reads it stay
  unchanged; attaching a link to other text is out of scope.
- A link keeps no accent colour: grey text over a lighter grey underline, the same in a static row and in the
  node being edited. A click on a static row's link opens it in the system browser instead of editing the row;
  in the node being edited a click places the caret and `Mod`+click opens the link.
- On desktop, a node whose whole text (ignoring surrounding spaces) is one YouTube video address or one X/Twitter
  post address also shows the video or post under its text; the address stays a link above it. An address that
  shares its node with other text is only a link. Embeds load once their row scrolls near the view, in every
  workspace, from YouTube's no-cookie player and X's post frame; links inside them open in the system browser.
  Mobile shows links only.

### Node links, code blocks, tables and images

User decisions (2026-12-17); the shared data and protocol contract is
[Today rich nodes](../.agents/docs/today-rich-nodes.md).

- Every node is an anchor addressed by its id. "Copy link" in the row's "⋯" menu (and the native node menu)
  copies the node's https address in cloud workspaces (its `lody://today` link in local-only ones), together
  with `[node text](address)` as rich text, so it pastes as the node's text elsewhere. Opening the address on
  the Web, or the `lody://` link on desktop, opens that node. Pasted into a Today node, a Today link becomes a
  reference that shows the target's current text and opens it on click. Agents use the same address through CLI
  and MCP; there is no separate agent item. A node moved to another day leaves a forwarding record on its old
  page, so its old links and references still open it (and agents act on it there).
- A node can be a multi-line code block (monospace, language label, copy button, horizontal scroll, long code
  folded to 20 lines) or a table (rendered as a grid with horizontal scroll inside its row; desktop and Web edit
  cells in place and insert, delete, move and align rows and columns). Two people editing one table at once,
  including adding columns or rows, always end with a well-formed table. Preserve unapplied edits as actionable conflicts during concurrent cell creation or first upgrades across versions. Typing ` ``` ` and Enter in an empty node
  starts a code block; a `$$` block pastes as a math code block.
- Any text node can hold one image below its text, inserted by paste, drop or the node menu on desktop and Web.
  Images are always uploaded, never stored in the page: to storage separate from conversation attachments that
  is never reclaimed, or to the machine's daemon in local-only workspaces. An image may be at most 10 MB; a larger
  still image is scaled and re-encoded before upload (screenshots stay sharp: lossless first, and long
  screenshots keep a readable width). Before an image loads its box shows a blurred preview. Dragging a bar on either side of an
  image changes its width with the aspect ratio locked (as in Notion); double-clicking a bar restores the natural width. Every client fits images to the column; an image taller than 480 px shows its top with a fade and
  "Expand", and a click opens a viewer with zoom and pan. On desktop and Web a small toolbar at the image's
  top-right (on hover or keyboard focus; after a tap on touch screens) offers View original, Download, Alt text,
  and a menu to replace, copy, reset the width or remove the image; replacing keeps the node and its alt text.
  Agents can change an image's alt text and width the same way.
- While an image is added it shows at once where it will go, in its final box, with its progress (compressing,
  uploading NN %, uploaded ✓), or "Upload failed" with Retry and Remove. Nothing is written to the page until the
  image is stored, so collaborators never see a half-uploaded image; the whole paste, drop or pick is then one undo
  step. Leaving or closing the window while an upload is pending asks first, and Convert to task waits until the
  node's images are added. A stored image says where it is kept (the cloud, readable by agents, or one machine).
- Pasting Markdown (text with a code fence, table or math block, several headings, or a heading with a list)
  keeps its structure; a single `# comment` line stays plain text. When the clipboard has both, the Markdown
  text wins over the rich-text copy chat apps add. Structure: each heading becomes a node
  holding the content below it, nested by heading level; code fences and tables become their own nodes; list
  nesting and task markers are kept; inline markers are dropped. Other multi-line text keeps the line rule above.
- Native iOS and Android show code blocks, tables and images and keep text editing; inserting images and editing
  table structure are desktop and Web only for now. Clients that predate these forms show the code or table
  source as text and omit images.

### Focus view

- User decision, after Workflowy and Logseq. A day's date heading opens that day alone; clicking a bullet (or `⌥→`)
  zooms into its node, showing only it and its subtree. The top-left of the Today toolbar then shows a breadcrumb,
  "Today › YYYY-MM-DD › ancestors › node", each part a way back; "Today" returns to the stream at the scroll
  position it had (anchored to the top visible row, so peers' edits above do not shift it). Middle ancestors fold
  into "…" past five parts.
- Zoomed in, the node's text is the view's editable title (no bullet) and its children list below from depth 0,
  even if the node is folded. Enter in the title starts a first child; the caret, Mod+A, drags and drops,
  Backspace/Delete merges and the caret after a deletion stay inside the subtree; the node itself is not indented,
  outdented, moved, merged or deleted from its own view, and its direct children do not outdent out of it: Enter on
  its empty last child adds another child instead (as in Logseq), so repeated Enter and Shift+Tab keep every line
  inside the subtree. A node deleted meanwhile shows "This node was deleted." with a way back.
- A zoomed node without children shows a "+" where its first child's bullet would be while the pointer is over the
  surface (always on touch screens); clicking it, or anywhere on the surface's empty area, starts that child with
  the caret in it, as one undo step (user decision, after Logseq's add button).
- Keys: `⌥→` zooms into the edited or selected node and `⌥←` goes up one level (node, parent, day, stream). On
  Windows and Linux they always apply; on the Mac, where `⌥←/→` move by word, they apply in block selection and
  while editing only from the node's end (`⌥→`) or start (`⌥←`). `⌘.`, `⌘,` and `⌘[` keep their app bindings;
  on the full page the browser's Back leaves the focus, since the focus is part of the route (`focus=day|<id>`).
  The pinned column and the Today window keep it in their own state.
- Hovering a row shows a "⋯" button left of its fold toggle (at the row's end when the column sits at the window's
  edge, where there is no margin); it and a right-click on the bullet open the node's menu: Zoom in, the to-do step,
  Convert to task, Move to today (on any other day), Copy and Delete. The node shows selected while the menu is open.

### Node drag and drop

- The bullet is the drag handle. Moving more than 5px starts a drag; otherwise it is a click that zooms into the
  node (Focus view).
- There is a single kind of drop target: an insertion line between two visible nodes, with depth chosen by the
  pointer's horizontal position; the node lands at the depth the line shows. A node with children, or folded,
  moves with its whole subtree; dragging a selected node carries every selected block. When the drop would make
  the node a child of a folded node, that node expands after a ~0.5s hover.
- A node can also be dragged into any other day shown in the stream, onto a line between two of its nodes with
  the same depth rules (user decision). It leaves its own day and arrives with its subtree, folds, to-dos and
  mentions. Where no day is under the pointer it shows "Can't drop here" and the card flies back on release. Esc
  during a drag only cancels the drag.
- "Move to today" (user decision) moves the node, or every selected block, to the end of today's page of the same
  member (the member whose Today is shown), where they stay selected. It appears for nodes of any day other than
  the viewer's today, also when today is not in the stream (the calendar jumped to an earlier day).
- Dragging a conversation from any section of the left sidebar between two nodes creates a node holding its
  mention. Its depth follows the dragged card's left edge, not the pointer inside the card: a card aligned with
  the node above lands as its sibling.
  Dropping into a node's text to make an inline reference is not supported.
- Visuals reuse the pinned section's floating card, 5px threshold and ~100ms settle animation, with an insertion
  line instead of opening a gap.

### Conversation mentions (mention blocks)

- A conversation appears as an inline mention block inside a node's text; text can be written before and after
  it. It shows the live title in link color, led by a status icon. In data each mention is one character
  (U+FFFC) of the node text carrying a `mention = {kind: 'session', id}` mark (`expand: none`); there is no longer
  a whole-row session node kind. An unknown `kind` shows as a grey placeholder and is kept as-is when copied.
- Insertion: typing `@` (or full-width `＠`) anywhere opens the conversation menu and inserts the mention in place;
  one undo returns to the `@query` text. Pasting a resolvable same-workspace `lody://session` link (bare or
  Markdown) anywhere converts it to a mention. Dragging a conversation from the sidebar between two nodes creates
  a node holding just that mention.
- Dragging out: a mention of an available conversation drags like its sidebar row. Dropped on an open conversation
  or the new-chat page it becomes a mention in that composer; the open conversation itself is not a drop target.
  Today ignores drags that started in Today, so releasing the mention inside the outline changes nothing. The status
  icon only opens its menu and never starts a drag; a deleted or loading mention does not drag.
- Caret: a mention takes one caret position. With the caret right after it, ← first selects the whole mention
  (highlighted); a second ← moves before it; → is symmetric. Backspace after it (Delete before it) first selects,
  the second press deletes; `Alt/⌘+Backspace` deletes at once. Enter on a selected mention opens the conversation,
  like clicking its title (in the main area when pinned, otherwise by navigating). Typing replaces a selected mention.
- Status matches the sidebar exactly by reusing its status grouping and unread, running and approval signals;
  Today derives nothing on its own. Icon priority (static 12px icons, circles except the hand):

  | Conversation status                       | Leading icon                                      |
  | ----------------------------------------- | ------------------------------------------------- |
  | Waiting for approval / question           | Blue raised-hand icon                             |
  | Running                                   | Blue ring, right half filled (static, no motion)  |
  | Later                                     | Blue clock ring + countdown (same blue, baseline) |
  | Done (settled), archived                  | Dimmed grey check ring, same grey as struck title |
  | Unread (not shown for agent-managed ones) | Blue ring with a solid centre dot; title not bold |
  | Idle                                      | Blue dashed ring                                  |

- Clicking the status icon opens a status menu that changes the conversation's status (writing the same session
  metadata as the sidebar): Mark as unread / Mark as read (whichever applies), Later (presets and custom, reusing
  the sidebar's), Done, Move to Focus (only when Later or Done).
- When the conversation was deleted or the current user cannot access it, the mention shows "Session deleted / No
  access" without a title; it stays until the user removes it. Removing a mention does not affect the
  conversation.
- In plain text (copy, the Convert to task prompt) each mention is written as
  `[@Title](lody://session/<id>?workspace=<id>)`.

### Member mentions

- The `@` menu also lists workspace members (user decision, after Feishu): tabs "All", "People" and "Sessions";
  "All" shows the first matches of each kind, people first. People show only in a workspace with other members.
- A member mention is the same one-character mention with `kind: 'member'` and the member's userId as `id`. It shows
  as a tinted pill with the member's avatar and current name; clicking it opens that member's Today. A member no
  longer in the workspace shows as "Unknown member". Mentioning someone sends no notification.
- In plain text a member mention is written as `@Name`. Clients that predate member mentions show the
  "Unsupported reference" placeholder and keep the mark.

### Convert to task

- The selection bar has "Convert to task" while one node (with its subtree) is selected, which opens the new-conversation page's own component in a dialog
  without leaving Today, so everything that page supports (project groups, attachments, Agent Roles, …) is
  available:
  - The prompt is pre-filled with the node's text and all its children (including folded ones), joined by
    indentation, and is editable. When the node has parents, the prompt by default nests it under them as one
    indented list (user decision); an "Include parent nodes" checkbox switches between the two forms while the
    prompt is unedited.
  - The prompt carries everything the node and its subtree hold (owner decision): to-dos, code blocks as
    fences, tables as GFM, and each image as the line `![alt](<node link>)` (the https link when the workspace
    has one, else `lody://today`). The agent fetches an image through `lody_today` `getImage` with that link,
    so nothing is uploaded again; one short note at the end of the prompt says so, only when it has images.
  - The dialog shows the included images as a thumbnail strip with their count. When the chosen machine
    cannot read an image (a local-only image stored on another machine), it says so and offers to pick that
    machine; it never copies the image elsewhere.
  - Machine, project, agent config and other defaults match the new-conversation page (the last choice); nothing
    is inherited from the outline context.
  - The dialog uses its own draft and leaves the page's draft untouched. Enter sends (not during IME composition).
- A selected node shows its subtree as selected too: what Convert to task will take.
- On success, if the node's text is unchanged, the line becomes a line holding only the new conversation's
  mention, its original children kept under it, folded; if the text was edited meanwhile, the mention is inserted
  at the line start without overwriting the edit. On failure the original node is unchanged. When pinned, the new conversation also opens in the main area on the
  right; otherwise Today stays.
- The new conversation is an ordinary conversation, listed in the sidebar with no extra marking.

### Mobile and native iOS

Mobile clients (mobile browsers, Capacitor, Android and native iOS) retain the full outline, day stream, member
switching, live conversation mentions and Convert to task capabilities, adapted to touch ergonomics (user decision):

- **Entry, navigation stack and cold start**:
  - Today opens from a shortcut icon in the home top bar (no bottom tab) and pushes onto the navigation stack. The
    day stream, Focus views and opened conversation details share one linear stack (Home → Today stream → Focus
    level(s) → Session detail); iOS edge-swipe back and Android Back pop one level at a time. Opening a conversation
    from Today and returning preserves Today's scroll position and focus stack.
  - Opening Today lands in clean browse mode (no automatic keyboard popup and no persistent bottom quick-add bar);
    tapping any line's text edits at that point, and tapping empty space at the end of today starts a new node.
- **Narrow-screen row geometry and indentation**:
  - No horizontal row swipe gestures and no horizontal scrolling of outline prose. Mobile indents 18px per level
    with faint vertical guide lines through each parent's tree marker; deeper reading goes through Focus view.
  - Column 1 of every row is its tree slot, whose mark's left edge meets the date heading's: a leaf,
    plain or to-do, shows `•` (tap = Focus view); a node with children shows `▸` folded or `▾` open in the dot's
    place (tap = fold or unfold). Nothing else marks folding: no row-end control, count pill or ringed marker.
  - A to-do adds column 2, its own checkbox after the tree slot, as on desktop. Mark, checkbox and text sit close
    as one unit; the touch targets grow invisibly instead (40px tall, the tree target reaching into the indent
    but stopping 8px short of the screen edge for the iOS edge-back swipe), and the two targets meet without
    overlapping, so a fold tap never ticks the box. A to-do leaf that gains children only turns `•` into `▾`, and
    its checkbox and text do not move. (User decision, superseding the trailing fold button
    and `▸ n` pill.)
- **Focus view and breadcrumbs**:
  - Tapping a date heading or a leaf's `•`, choosing Zoom in (first in the node menu), or the keyboard bar's Focus
    key pushes a Focus view onto the navigation stack: the top bar becomes a single-row
    `< Parent` bar, while the full-width tappable breadcrumb sits in the scroll canvas right above the editable hero
    title (scrolling away during editing instead of stacking two pinned bars). Long-pressing `< Back` on iOS jumps
    to any ancestor.
- **Keyboard accessory bar and editing top bar**:
  - While editing, the top bar's trailing controls swap to Undo, Redo and Done, freeing the keyboard accessory bar's
    primary slots for high-frequency outline actions: Indent, Outdent, to-do cycle, `@` mention, Move up and Move
    down; scrolling horizontally reveals line break (replacing `Shift+Enter`), Focus (zoom into the node being
    edited without dismissing the keyboard), Fold/Unfold, Convert to task and the node menu `⋯`.
  - iOS pins a Dismiss Keyboard button at the bar's trailing edge (and native iOS supports interactive scroll-to-dismiss);
    Android omits that button and relies on system Back / IME dismiss. Tapping toolbar buttons never steals focus.
- **Touch drag, node menu and multi-block selection**:
  - In browse mode, long-pressing anywhere on a row, its text or its tree slot (~300ms with light haptic) lifts it: releasing in place opens
    the node menu (Zoom in, to-do step, Convert to task, Move to today on another day, Select, Copy, Delete), while
    dragging past threshold enters reorder, also into other days in the stream, and dismisses the keyboard. Grabbing the row body keeps the left indent ladder uncovered by the
    thumb; a dragged subtree collapses into an offset compact card with a child-count badge, paired with a
    full-width insertion line, highlighted parent guide line and per-depth haptic ticks. Selecting part of a node's
    text uses the native text selection of edit mode (tap the text first).
  - Entering multi-block selection (from the node menu or toolbar `⋯`) immediately dismisses the keyboard so system
    Copy/Paste callouts never collide with the bottom safe-area batch action bar (to-do step, Indent, Outdent, Move
    up/down, Convert to task when single-selected, Move to today on another day, Copy and Delete; the buttons share
    the width, so all of them fit a 360px screen).
  - Multi-block selection is a mode entered only from Select in the node menu (or Select all); a long-press that
    selects its node as the menu's target leaves the page as it is. In the mode every row shows its select control
    and a tap on any row adds or removes it; the mode ends when the selection empties or on Cancel.
  - Move to today and a drag into another day do not enter multi-block selection on touch: from the node menu the
    node moves and a "Moved to today" toast confirms it (today may be off screen); from the batch bar the moved
    nodes stay selected in today, still in the mode (user asked to fix these mobile issues; my decision). The
    dragged card stays inside the screen.
- **Inline mentions, calendar, member switching and Convert to task**:
  - A conversation mention flows inline and wraps naturally across lines with surrounding prose (never forced onto
    its own truncated line with orphaned punctuation); its leading status icon and Later countdown stay attached
    to the start of the title, preserving atomic two-step highlight-then-delete backspace.
  - In browse mode, tapping a conversation mention opens a compact popover/sheet (full untruncated title, 44px
    status action row reusing the mobile Later sheet, primary "Open conversation" button and Copy link) without
    raising the keyboard; in active edit mode, tapping it selects the pill atomically (keeping the keyboard open)
    and surfaces contextual "Open" and "Status" buttons at the start of the keyboard bar.
  - The `@` picker docks directly above the keyboard without dismissing it, keeping the All / People / Sessions tabs
    with ≥44px rows.
  - The header date/calendar button opens a half-height month calendar sheet (Yesterday / Today / Tomorrow shortcuts
    and registered-date dots); viewing another member's Today pins a compact "Viewing <member>'s Today" strip with
    a one-tap "My Today" button.
  - Without a persistent sidebar, sessions enter Today via a session-list "Add to Today" action, pasting
    `lody://session` links, or the `@` picker; Convert to task opens the mobile new-chat sheet in place (with parent
    breadcrumb and "Include parent nodes" toggle), replaces the node on success and shows a non-blocking "Converted
    to task · Open" toast.
  - Native iOS reuses the `loro-crdt` WASM already bundled in `DataRuntime` together with the shared `today-outline`
    rich-text, tree and undo logic, paired with a single active editor and generation-fenced SQLite page snapshots
    for offline read/write; an encrypted workspace must be unlocked on the device first (Web and
    Capacitor support encrypted workspaces automatically).

## Data ownership

- One LoroDoc per page. Its docId is `today-<userId>-<YYYY-MM-DD>`, mapped to the Loro Stream
  `{workspaceId}:td:{userId}:{date}`. The docId is the loro-repo name (registration, local persistence,
  encryption binding); the Stream id is the network sync address, as with sessions, schedules and other docs.
- The userId inside the docId and the Stream id is always `encodeURIComponent`-encoded: local workspace userIds
  look like `local:…`, and the colon would otherwise break Stream id segmentation. docIds are parsed by taking the
  fixed-length date from the end. Today uses the same userId as `SessionMeta.userId`. The readable userId and
  date in Stream ids are visible to the server by design (content stays encrypted in encrypted workspaces).
- On a page's first write, `repo.upsertDocMeta` registers `{ userId, date }` in the meta flock. A member's dates
  are listed by docId prefix; the meta holds no content or summary.
- A failed registration or room join retries with exponential backoff, at most 5 minutes apart, while the page is
  open, so failures do not keep loading the backend. A local edit retries a registration (a local write) at once but
  never cuts a join's backoff short. A room whose subscription exists but whose first sync failed keeps that
  subscription and heals inside the SDK, as session rooms do. Opening a page that holds local content but was never
  registered registers it then, so one failure cannot leave notes local-only.
- Page content: a `LoroTree` holds the outline structure (fractional-index ordering); each node's data holds a
  `LoroText` for its text (conversation mentions are marked characters in it); fold state and the to-do state
  (`todo: 'todo' | 'done'`, absent for plain text) are stored alongside, as are a block form (`kind: 'code' | 'table'`,
  `lang`, and for tables a structured `table` whose GFM copy is kept in the node's text) and one image reference
  (`image`). A client that does not know a key ignores it and shows the node as text. The page also keeps a
  `redirects` map from nodes moved to another day to their new links.
- Data is workspace-shared: every member can read and write every member's Today; neither the UI nor the sync
  layer distinguishes the page owner.
- Encrypted workspaces: document rooms are encrypted by docId automatically and the meta flock is protected too,
  so Today needs nothing extra.
- Nothing is written to SessionMeta and no Flock row family is added.

## Implementation constraints

- Each node's editor is Lexical. Only the node being edited mounts one; the rest render as identically styled
  static text, and a click computes the caret position from its coordinates before mounting. Cross-node caret
  movement and drag-selection are intercepted at node boundaries and hand focus over manually.
- A thin, plain-text-only binding between LoroText and Lexical is written in-house: remote changes apply as
  in-place deltas that also transform the caret, and are buffered during composition.
  `@datalayer/lexical-loro` and `@llui/lexical-loro` are not used; they are incompatible with this repository's
  Lexical 0.53.
- One Loro `UndoManager` per page, with Lexical's own history disabled. Split, merge, multi-line paste and
  conversion are each one undo step; undo and redo restore the node and caret. A move between dates (a drag or
  Move to today) is one step on each page, joined: one undo or redo on either page steps both pages, as long as
  neither page changed since (by this client or a peer). Later ordinary edits undo independently. Under the [independent plugin proposal](workspace-plugins.md), undo or redo of the move requires complete restoration on the other side and a recoverable original. Stop at that step otherwise. Concurrent deletion is recoverable from the source date. Cut and paste across dates stays one step on each page, with no linked undo.
- The stream lazy-loads on scroll and releases documents far out of view; a date holding focus, a selection or a
  drag source is never released.
- Performance target (user decision): a single day of 30,000 nodes, 7 levels deep and about a million characters
  scrolls and edits without visible stutter. A day of 200 or more visible rows mounts only the rows near the
  viewport, plus the row being edited wherever it is (unmounting it would end its editor and IME composition).
  The page model keeps its snapshot incrementally: typing updates only the edited rows, and a structural change
  rebuilds the visible rows from a JS mirror of the tree without reading every node from the document. The
  `Today/Stress` story holds the benchmark outline.
- The sidebar's pinned-row pointer drag bridge has a hover callback that draws the insertion line. It runs through
  pinned-section dragging and needs regression coverage there.
- Add the deep link `lody://today/<userId>/<date>?workspace=<workspaceId>[&focus=<encodedFocus>]` and register it in
  [deep links](deep-links.md); its `userId` and optional `focus` (`day` or `<counter>@<peer>`) accept normalized `%XX`
  encoding, a deliberate exception to session links. Chat Markdown renders these links as clickable chips in live
  workspaces and inert chips in read-only shares.
- CLI and MCP access (owner decision 2026-12-07): expose `lody today` (`[read]`, `list`, `search`, `export`, `open`,
  `add`, `edit`, `todo`, `move`, `rm`) and two thin daemon-routed MCP tools (`lody_today` read-only and
  `lody_today_edit` write, plus `lody_catalog` `members`) over one shared `TodayCommandService`. Members may read and
  write any workspace member's Today subject to workspace write authorization; session mentions respect
  `resolveSessionVisibilityState` and redact deleted or inaccessible sessions to `Unavailable`. Reads never register
  empty pages, `export`/`search`/`rm` traverse `getAllNodes()` (including folded subtrees), `add` creates a single node
  unless `--outline` is passed, `move` is same-page only in v1, and `lody export` includes `today/` unless `--no-today`
  is passed.

## Out of scope

- Inline formatting, several images in one node, a link on text other than its address, embeds beyond YouTube and X, and embeds
  on mobile. Hiding or archiving done nodes; completing a parent does not touch its children.
- Moving to tomorrow or to a chosen date in CLI/MCP (`move` is same-page only in v1); CLI `convert` to task; a backlog
  area; rolling unfinished items over automatically.
- Remote cursors and presence, restricting edits to the page owner.

## Open question

- Whether the hosted backend allowlists Stream id segments; if so it must accept the new `td` segment. This
  repository cannot establish it.

## Evidence

- Existing doc prefixes and Stream mapping: `packages/shared/src/index.ts` (`getLoroStreamIdForDocId`),
  `packages/shared/src/schedule-registry.ts`
- Doc metadata registration and reads: `packages/components/src/lib/doc-meta-batch.ts`,
  `packages/shared/src/repo-doc-meta.ts`
- Encrypted room classification: `packages/shared/src/workspace-streams-content.ts`
- Session mention source and links: `packages/components/src/components/mentions/mention-session-source.ts`,
  `packages/shared/src/session-link.ts`
- New-conversation defaults and selectors: `packages/components/src/lib/chat-landing-defaults.ts`,
  `packages/components/src/components/chat/chat-landing-selectors.tsx`
- Sidebar drag bridge: `packages/components/src/lib/session-mention-drag.ts`
- Live status: `packages/shared/src/live-activity-summary.ts`; status grouping in PR #2948
- Today window: `apps/electron/src/main/today-windows.ts`, `packages/components/src/routes/$workspaceName/today-window.tsx`
- Moves between dates and their joined undo: `packages/shared/src/today-outline.ts` (`moveTodayNodesBetweenPages`,
  `createTodayLinkedHistory`), `packages/components/src/components/today/editor/today-editor-controller.ts`;
  validated by `packages/shared/tests/today-outline.test.ts` and `packages/components/tests/today-editor.test.ts`
  ("Today move between days", "Today moves between days")
- Links and embeds: `packages/components/src/components/today/today-links.ts` (recognition),
  `today-links-view.tsx`, `editor/link-highlights.ts`; Electron frame policy and the YouTube referrer:
  `apps/electron/src/main/embed-frames-core.ts`, `apps/electron/src/renderer/index.html` (`frame-src`).
  Validated by `packages/components/tests/today-links.test.ts`, `packages/components/tests/today-editor.test.ts`
  ("Today links and embeds") and `apps/electron/src/main/embed-frames.test.mjs`.
