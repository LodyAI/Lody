# Today rich nodes: contract

Status: proposed (2026-12-17), pending owner confirmation. Behavior lives in
[Today outline notes](../../specs/today-outline.md); this page is the shared
contract every implementation (TS editor, Node CLI/MCP, Rust daemon/MCP,
`lody_client` + UniFFI, iOS, Android, backend Worker) builds against. When an
implementation needs a change here, change this page first in its own PR.

## Owner decisions (2026-12-17)

- Node links: the per-row "⋯" menu gets "Copy link". Clipboard carries an https URL for
  cloud workspaces (`lody://` for local-only) plus `[node text](url)` as HTML and Markdown.
  One link serves people and agents; there is no separate agent menu item.
- Images reuse the attachment pipeline shape but live in dedicated storage that is never
  reclaimed, never with session attachments (those are reclaimed).
- Every image is uploaded (to the cloud, or to the daemon store in local-only workspaces);
  image bytes are never inlined in the page document. An image may not exceed 10 MB; larger
  ones are compressed by the client before upload (§3).
- Native iOS/Android render code, tables and images (text stays editable); inserting
  images and editing table structure are desktop/Web only in this round.
- Markdown paste: a heading becomes a parent node; its level decides nesting, so content
  under `##` nests below the nearest shallower heading.
- Work runs in parallel per surface after this contract lands.

Second round (2026-12-17), after the best-practice research:

- Tables are structured CRDT data; the GFM `text` is a derived projection (§1). Text-backed
  tables corrupt under concurrent structural edits (a `|` lands inside a cell, header and
  delimiter widths diverge) and no surveyed product repairs that after a merge.
- A node moved to another day leaves a redirect record on its old page, so old links and
  agent references follow it (§2). A global node id is deferred.
- Images carry an optional ThumbHash placeholder (§1, §3).
- The Node CLI does not add an image encoder: it refuses an image the §3 rules would
  compress and names the Rust daemon, which compresses (§6).
- `uploadImage` keeps reading any local path the daemon can read; URL fetches get SSRF
  guards (§6).

## 1. Node data (LoroTree `outline`, node data map)

Existing keys stay: `text` (LoroText, mentions as U+FFFC + `mention` mark), `collapsed`,
`todo`. New keys; a missing key means today's behavior:

| Key     | Type                         | Meaning                                                      |
| ------- | ---------------------------- | ------------------------------------------------------------ |
| `kind`  | `'code' \| 'table'` (string) | Absent = text node. Unknown values render as text.           |
| `lang`  | string                       | `kind: 'code'` only. Lowercase fence info word, may be `''`. |
| `table` | LoroMap (see below)          | `kind: 'table'` only. The table's structure.                 |
| `image` | JSON object (see below)      | Any text node may carry one image, shown below its text.     |

- `code`: `text` holds the code verbatim, no fences, no mentions, `\n` line breaks. `todo`
  is ignored on code nodes. Old clients show the code as multi-line text.
- `table` (AFFiNE-style; TS `today-table.ts`, Rust mirrors it): a LoroMap holding
  - `cols`: LoroMovableList of column ids (`c_` + 10 base32 chars);
  - `rows`: LoroMovableList of row ids (`r_` + 10), `rows[0]` being the header row;
  - `cells`: LoroMap `<rowId>:<colId>` → LoroText; a missing cell reads as `''`. Inserting
    a row or column creates its cells in the same commit, so no two peers create one cell;
  - `align`: LoroMap colId → `'left' | 'center' | 'right'`; absent = none.

  Concurrent row/column inserts, moves and cell edits merge without breaking the table.
  A cell edit is a minimal splice of that cell's LoroText. No mentions in cells in v1.
  Every write through the shared functions also rewrites the node's `text` (by minimal
  diff, same commit) to the canonical GFM projection: header row, delimiter row (`---`,
  `:--`, `--:`, `:-:`), body rows, `|` escaped as `\|`, line breaks as `<br>`. Clients and
  agents that predate the structure read and show that text. Readers that know `table`
  derive everything from the structure and ignore `text`, which can lag after a merge until
  the next write. A table node without `table` (written by an old client or old version)
  is read from its `text` and gets its structure built on its first structured write.
  Making the node text again deletes `table` and keeps the projection as its text.
  Ops (TS `TodayOutline.editTable`): `cell`, `insertRow`, `insertColumn`, `deleteRow` (never
  the header), `deleteColumn` (never the last), `moveRow`, `moveColumn`, `align`, and
  `replace` (a whole table from GFM: ids kept by position, cells changed by minimal edits).

- `image` is one plain JSON value written whole (last writer wins), so every runtime reads it
  without nested containers. Keys:

  | Key              | Type   | Notes                                                                                  |
  | ---------------- | ------ | -------------------------------------------------------------------------------------- |
  | `assetId`        | string | `ta_<26 char ULID>`; unique per upload.                                                |
  | `transport`      | string | `'cloud'` or `'local'` (local-only workspace, daemon store).                           |
  | `machineId`      | string | `transport: 'local'` only.                                                             |
  | `mime`           | string | `image/png`, `image/jpeg`, `image/webp`, `image/gif`.                                  |
  | `bytes`          | number | Original size.                                                                         |
  | `width`,`height` | number | Intrinsic pixels.                                                                      |
  | `displayWidth`   | number | Optional CSS px the user chose; absent = auto.                                         |
  | `displayHeight`  | number | Optional free height; still honoured, but no client writes it now (width-only resize). |
  | `alt`            | string | Optional; agent uploads default to the file name. Edited in place (§4 toolbar, §6).    |
  | `encryption`     | string | Encrypted workspaces: the JSON manifest of §3.                                         |
  | `thumbhash`      | string | Optional ThumbHash, standard base64 (≤ 36 chars) (§3).                                 |

  A malformed value reads as no image. TS: `readTodayImageRef`; ids from `createTodayAssetId`.

  Old clients ignore `image` and show the node's text (often empty). Removing an image
  deletes the `image` key; the asset object is not deleted (undo and history may restore it).

## 2. Links and anchors

- Anchor: the Loro TreeID `counter@peer` (existing `focus`). It is stable across moves on
  the same page. A move to another date creates a new node with a new id.
- Redirects: the page document's root LoroMap `redirects` maps a moved-away TreeID to the
  `lody://today` link of the node that replaced it, for every node of each moved subtree.
  The cross-day move writes it in the same commit as the deletion (TS
  `moveTodayNodesBetweenPages` when the target page supplies `nodeLink`), so undo removes
  it and redo restores it. Entries are never pruned. Resolution (TS
  `followTodayRedirects`): when the focused id is not on its page, follow `redirects` page
  by page, at most 8 hops, within the same workspace, stopping on a loop. UI opens the
  final node (and shows "moved" briefly); agents act on it and reply `moved: true` with its
  current `link`. A node absent with no redirect is "not found" as before.
- Forms, all resolving to `{workspaceId, userId, date, focus}`:
  - `lody://today/<enc userId>/<date>?workspace=<workspaceId>&focus=<enc id>` (exists).
  - `https://<app origin>/<workspaceSlug>/today?member=<enc userId>&date=<date>&workspace=<id>[&focus=<enc id>]`;
    `buildTodayWebUrl` / `parseTodayWebUrl` in `@lody/shared/session-link`. The slug routes
    the Web app; `workspace` identifies the page for agents and survives a slug rename.
    Trusted origins: `lody.ai`, its subdomains, and origins the caller passes (the app's own).
    Unknown or duplicate parameters, credentials and fragments are rejected.
- Copy (Web/desktop row menu and native node menu): `text/plain` = the URL;
  `text/html` = `<a href="url">node text</a>`; Markdown consumers get `[node text](url)`.
  The label is the node's plain text (mentions as their titles), trimmed to 80 chars;
  an empty node uses the date.
- Paste of a Today link into a Today node: becomes a mention `{kind: 'today', id: <lody://
link>, label: <snapshot text>}`. The `mention` mark on its U+FFFC stores all three keys
  (`label` optional; readers that ignore it still get `kind` and `id`). It renders the target
  node's live text when its page is loaded, the `label` otherwise, and clicking opens the node. Old clients show the existing
  unknown-kind grey placeholder. Chat composer and chat Markdown render Today links as the
  existing chips, labelled with the Markdown link text.
- CLI/MCP target refs accept both URL forms (https only from `lody.ai`, `*.lody.ai` or the
  configured app origin) and bare TreeIDs, and every node in read output keeps `link`
  (`lody://`) and gains `webUrl` (https, omitted for local-only workspaces).

## 3. Image assets

Cloud protocol (DTOs, paths and the HTTP transport in `packages/cloud-api/today-assets`;
paths below are relative to the API's `/api` prefix, as session images are). The hosted service keeps
Today assets in storage separate from session attachments and never reclaims them
on the session-attachment schedule; that service is not in this repository. Any
workspace member may read and write (Today is workspace-shared):

- `POST /workspaces/:ws/today-assets/upload` multipart `{assetId, file}`, plaintext
  workspaces; 10 MB cap, the four image MIME types; idempotent per `assetId`. Replies
  `{asset: {assetId, mime, bytes}}`; 413 and 415 mean too large and unsupported type.
- `GET /workspaces/:ws/today-assets/:assetId` and `/thumbnail?width=` (resized
  server-side, like session images).
- `PUT /workspaces/:ws/today-assets/:assetId/chunks/:n` and `GET …/chunks/:n`:
  opaque encrypted chunks for encrypted workspaces (4 MB, at most 3 chunks). The
  service never sees keys and makes no thumbnails.
- Deleting a workspace or account deletes its Today assets.
- Progress (Web/desktop): a plaintext upload reports request bytes sent through XHR upload
  events (`fetch` cannot); an encrypted upload reports each stored chunk's plaintext share;
  a local-only store completes at once.

Size limit and client compression (Web/desktop and Rust daemon; the Node CLI refuses
instead, §6). TS `planTodayImageUpload` is the reference; Rust mirrors its numbers.

- Hard limit 10 MB per uploaded image, enforced by the service and by every client.
  Inputs over 50 MB are refused before decoding.
- Target size: scale (never up) so the image has at most 16,000,000 pixels (under
  Safari's 16,777,216 canvas cap) and its long side is at most 4096 px, or 16384 px for a
  long image (long side ≥ 3 × short side, i.e. scrolling screenshots, which keep readable
  text). An image already within both and ≤ 5 MB is uploaded unchanged.
- Otherwise re-encode at the target size, aiming at ≤ 5 MB: first lossless (PNG for PNG
  sources, which are usually screenshots; WebP lossless where available), then lossy WebP
  (JPEG where the runtime cannot encode WebP: Safari's `toBlob` silently returns PNG, so
  check the returned type; the Rust daemon uses the `webp` crate) with quality bisected in
  0.6–0.92, and only then scale down further by 0.85 steps. Keep the original when the
  re-encode saves under 10 % and the original is within the limits. Apply EXIF orientation,
  then drop metadata (EXIF, GPS); convert to sRGB. `width`/`height` record the uploaded image.
- An animated GIF is uploaded as is when at most 10 MB and refused with a message otherwise.
- A result still over 10 MB is refused with a message; nothing is inlined.
- ThumbHash: the uploader computes it from the uploaded image scaled to ≤ 100 px and
  writes it with the ref. Readers draw it in the reserved box until the image loads (it
  matters most in encrypted workspaces, which have no server thumbnails). Absent = a
  neutral box.

Encryption reuses `encrypted-attachment.ts` with associated-data context
`{purpose: 'today-asset', workspaceId, assetId}` instead of the session context. Each
chunk's AES-GCM associated data is the JSON array `['lody-encrypted-attachment-v1',
'today-asset', workspaceId, assetId, resourceId, kind, sizeBytes, fileName, mimeType,
4194304, chunkIndex]` (session attachments keep `[…, workspaceId, sessionId, …]`). The
manifest has `kind: 'file'` (the `image` kind is capped at the 5 MB session limit),
`fileName` = the asset id, `mimeType` = the ref's `mime`, and `parts` = `["0", "1", …]`,
the chunk indices of the `chunks/:n` route. It is stored as JSON in the ref's
`encryption`, which readers check against the ref (`assetId`, `mime`, `bytes`) before
decrypting. Chunk routes take the workspace's encrypted-attachment grant as bearer; the
plaintext routes take the account bearer. TS: `uploadTodayAsset`/`downloadTodayAsset`
in `@lody/shared` over a `TodayAssetTransport`.

Local-only workspaces: the daemon stores `<lodyDataDir>/today-assets/<ws>/<assetId>` with
no retention sweep, served through the existing `previewFile` path. Desktop reaches it
through local control `today/asset-store-local` `{machineId, workspaceId, assetId, mime,
base64}` and `today/asset-resolve-local` `{machineId, workspaceId, assetId}` → `{path}`
(same-machine local socket only); other machines show
a "stored on <machine>" placeholder.

Clients resolve an `image` to a displayable URL through one function per runtime:
TS `resolveTodayImage` (blob URL cache shared with `session-image-cache`), Rust
`lody_client::today::assets::fetch(asset) -> PathBuf` (disk cache) used by the daemon and
UniFFI.

## 4. Rendering standards (every client)

- Code: monospace, language label, copy button, horizontal scroll, no wrap; more than 20
  lines folds to 20 with "Show all". Syntax colouring where the platform already has a
  highlighter (Web: the chat highlighter with the chat's theme colours, also while the block
  is edited); none required on
  native. Editing a code block changes no size, only its edge colour.
- Table: header row emphasized, horizontal scroll inside the row, never widening the page;
  cells wrap up to 320 px wide. On Web it shares the code block's materials: hairline grid,
  8 px outer radius, faint header fill.
- Image: width = `min(displayWidth ?? width, available)`, height by aspect (or
  `displayHeight` scaled by the same factor). Rendered height caps at 480 px: taller images
  crop from the top with a bottom fade and "Expand"; expanded shows the full height. Tap/click
  opens a viewer with zoom and pan. Load lazily near the viewport; reserve the box from
  `width/height` so rows do not jump, filled with the ThumbHash when present.
- Image resize (desktop/Web): width only, aspect locked. Slim bars on the image's left and right
  edges show on hover or focus without moving anything; the image keeps its left edge, so the
  right bar widens it by the pointer's travel and the left bar by the opposite. Widths clamp
  between 64 px and the column, with the width shown while dragging. Nothing is written during
  the drag: one `displayWidth` write on release (one undo step, which also drops any
  `displayHeight`); Esc or a cancelled pointer restores it. Double-click resets to auto (no
  `displayWidth`). A focused bar steps 16 px with ←/→, written once when the key is released or
  focus leaves.
- Table editing (desktop/Web): click a cell to edit it in place (Enter commits, Shift+Enter
  breaks the line, Tab / Shift+Tab move, Tab on the last cell adds a row, Esc cancels). The
  editor overlays the cell at the same geometry, so editing never resizes the table. The edited
  cell carries a visible "⋯" (no hover needed) whose menu inserts, deletes, moves and aligns rows
  and columns. Each action is one `editTable` call and one undo step.
- Making blocks (desktop/Web): the node menu's "Turn into" offers Text, To-do, Code block and
  Table. Text and code keep the node's text (a table turned into text keeps its GFM
  projection). Into a table: an empty node becomes an empty 2×2 table (header and one body
  row) with its first header cell editing; GFM text becomes that table; other text becomes the
  first header cell. Typing a GFM header row (`| a | b |`, two or more cells) and Enter makes
  that header plus one empty body row, its first body cell editing. A code block's language
  is a compact label in its header that opens a searchable list of common languages; any
  typed word is taken too, Enter commits the first row, and "Plain text" clears it; each
  change is one `setBlock` and one undo step.
- After the day's last node, when it holds anything, desktop/Web shows a "+" where the next
  node would go; it adds an empty top-level node and edits it (also after a code block or a
  table).
- Image toolbar (desktop/Web): a small bar floats at the image's top-right, inside the right
  resize bar, on hover, on keyboard focus within the image, or while one of its popups is open;
  on touch screens it shows after a tap on the image instead (the tap no longer opens the
  viewer). It is absolutely placed, so showing it moves nothing. Buttons: View original (the
  zoom viewer), Download (the original bytes as `<alt or assetId>.<ext>`, through the host's
  save path), Alt text (a popover; one `image.alt` write, one undo step, empty removes it) and
  ⋯ with Replace image, Copy image, Reset width and Remove image. Replace uploads through the
  same prepare/upload pipeline and swaps the ref on the same node in one undo step, keeping
  `alt`, and keeping `displayWidth` only when the new aspect ratio is within 5 % of the old.
- Convert to task (desktop/Web, mobile Web): the prompt holds the node and its subtree with
  their to-dos, code fences and GFM tables; each image is the line `![alt](<node link>)`, the
  node's https link when the workspace has one, else its `lody://today` link with `focus`. Only
  when the prompt has images, one fixed note ends it naming `lody_today` `getImage` and
  `lody today image get <link> --out <path>` (owner-approved agent text). The dialog shows the
  included images as thumbnails with a count, and warns when the chosen machine cannot read a
  local-only image held by another machine, offering to choose that machine; it never uploads.
- Editing (desktop/Web): paste or drop of image files inserts into an empty current node or
  new sibling nodes. Until stored, each image is a pending upload held by the controller
  (`editor/today-image-uploads.ts`), never in the page: its row shows the picked file as a
  preview in the final box with the phase (compressing, uploading NN %, uploaded ✓ briefly),
  or a failure with Retry (same asset id; the routes are idempotent) and Remove. A paste,
  drop or pick is written in one undo step once all of its images are stored or failed; a
  retried image is written alone. The same bytes pasted again in a session reuse the stored
  asset. While uploads are pending, unload and in-app navigation ask first, and Convert to
  task on a node with a pending image is refused with a notice. A stored image's toolbar
  carries a quiet mark of where it is kept (cloud, readable by agents; or one machine).
  Typing ` ``` ` + Enter in an empty node, or a fenced paste, makes a code node; in a
  code node Enter inserts a line and Tab indents. Leaving it (the common pattern of block
  editors: Tiptap `exitOnTripleEnter` / `exitOnArrowDown`, ProseMirror `exitCode` on
  Mod-Enter, Lexical's triple Enter): `Mod+Enter`, or a third Enter on two empty trailing
  lines (which are taken out), makes a new text sibling right after it; on the page's last
  row, ↓ on the last line or → at the very end does the same, and elsewhere they move into the
  next row as in text; Esc leaves editing with the node selected. Each is one undo step.

## 5. Markdown import and export

One grammar, implemented in TS (`packages/shared/src/today-markdown.ts`) and Rust
(`parse_today_markdown`), both validated against the shared fixtures
`packages/shared/tests/fixtures/today-markdown/` (`*.md`/`*.txt` → `*.json`). Paste entry
`parseTodayPaste`: input is Markdown (`parseTodayMarkdown`) when it has a code fence, a `$$`
block or a GFM table, two or more ATX headings, or one ATX heading plus a list item or
quote (`looksLikeTodayMarkdown`); a lone `# comment` line (shell, Python) is not enough.
Anything else keeps today's line rule (`parseTodayPasteText`). On paste, clients prefer
the clipboard's `text/plain` when it is Markdown by that test: chat UIs put a lossy HTML
re-render beside the original Markdown.
Rules:

- ATX/Setext headings: node with text; nests under the nearest previous heading of a
  shallower level; following blocks nest under the last heading.
- Lists (`-`, `*`, `+`, `1.`) nest by indentation; `[ ]`/`[x]` set `todo`.
- Paragraphs: one node each (soft breaks joined with `\n`); indented lines after a list item
  join that item.
- Fenced code (` ``` ` or `~~~`): one `code` node, `lang` from the info string. Indented
  code is not recognized (indentation means nesting in an outline).
- Setext headings (`===`/`---` under a single line) count as levels 1 and 2.
- `$$` … `$$` blocks: one `code` node with `lang: 'math'`, body kept verbatim.
- GFM tables: one `table` node, normalized; inserting it builds its structure (§1).
- Blockquotes: their content as nodes, `> ` stripped. `---` rules dropped.
- Inline formatting markers are removed (`**a**` → `a`, `` `a` `` → `a`); links keep
  `text (url)` unless text equals url; images `![alt](url)` stay as text `alt (url)`.

Export (`lody today export`, MCP `markdown`, and block copy with the image line below) writes code as fenced blocks (`math`
as `$$`), tables as the GFM projection of their structure, images as `![alt](<webUrl or lody asset link>)`, all indented under their
list item. A code or table node is written as its block alone at the node's indent, without a
`- ` bullet, so the parser nests it under the item above again (TS:
`serializeTodayOutlineMarkdown`).

- Paste into a node: a fragment list containing a code, table or image node never merges
  into the node's text. It fills the node when that node is an empty text node without
  children or image, and otherwise lands as siblings after it (`TodayOutline.paste`), in
  one commit. Inserted images use the same rule.

### Block copy for other apps (Web and desktop)

A block copy or cut writes three formats at once in the `copy` event:

- `text/plain`: the Markdown export above, except that an image is the line
  `[Image: <alt or "Image">](<node link>)` (labels in the UI language; the node link is its
  https address in cloud workspaces, `lody://` otherwise). A plain-text copy never mints an
  asset URL.
- `application/x-lody-today+json`: the structured payload, unchanged, for a lossless paste
  into Today.
- `text/html` (`today-clipboard-html.ts`): nested `<ul>`, to-dos as a `☐`/`☑` prefix, code as
  `<pre style="white-space:pre"><code class="language-x">`, tables as `<table><thead>`, mentions as
  `<a href>` with their label, and images as `<img src="data:…" alt width=displayWidth>`. Today
  stores no heading level, so the HTML has none. The root element carries the structured
  payload in `data-lody-today`, and Today paste reads it when the clipboard only kept HTML.

Images go in as bytes, never URLs, the same in cloud, encrypted (decrypted into the
clipboard; the owner accepted that it becomes plaintext there) and local-only workspaces.
Each is read through the normal image resolve path, scaled to a 2048 px long edge and
written as JPEG q0.85, or PNG when it has transparency, as a data URL cached by asset id.
Selecting blocks prepares their images in the background (`prepareSelectionImages`), so a
copy usually finds them ready. One copy inlines at most 20 images and 20 MB of them; the
rest, and any image that cannot be read, are link lines `Image: <alt> (Open in Lody)`.

When a copy finds images not ready, the text payload (with link lines) is on the clipboard
at once. In the same gesture the client calls `navigator.clipboard.write` with a
`ClipboardItem` created synchronously (WebKit bug 222262) whose `text/html` resolves once the
images are ready (at most 10 s; late ones stay links), plus `text/plain` and, where
`ClipboardItem.supports` it, `web application/x-lody-today`. A copy with only images also
puts the first as `image/png` (Notion, Slack, Obsidian take only a picture); a copy with
text never does, because Notion would then drop the text. Today paste prefers its own
payload over a picture on the clipboard.

The upgrade stops, leaving the text payload, when the user skips it (the progress toast's
"Skip images" action, or Esc outside a node being edited), when the window loses focus or
the page is hidden, or when any later copy or cut happens in Lody: a late write must never
replace something copied elsewhere. Toasts: after 300 ms "Text copied. Adding N images…";
then "Copied with images", "Copied; N images as links", "Copied (images as links)" after a
skip, or "Images were not added. Copy again to include them" after focus loss. "Copy
without images" (selection bar, node menu, mobile menu) writes the text payload with link
lines and never prepares an image. Native iOS and Android clients follow later.

## 6. Agent surface (Node CLI and Rust daemon, identical JSON)

Read node JSON adds `kind` (`'text' | 'code' | 'table'`), `lang`, `image`
(`{assetId, mime, width, height, displayWidth?, displayHeight?, alt?}`), `webUrl`.
`lody_today_edit` / `lody today` gain:

- `add` / `edit` accept `kind`, `lang`, and `markdown` (parsed by §5). A table in `add`
  Markdown creates a structured table; `edit` of a table node with a GFM table in `text`
  is a `replace` (ids kept by position).
- `uploadImage {target, path | url, alt?, displayWidth?}` reads the local file (or downloads
  the URL), applies the §3 size rules, uploads it (or stores it in the daemon store for
  local-only workspaces) and sets `image` on the target node; `removeImage {target}`;
  `editImage {target, alt?, displayWidth?}` changes the image in place (same asset): an empty
  `alt` removes it, `displayWidth: null` goes back to auto, and a width write drops any
  `displayHeight`, as the editors do. At least one of the two is required.
- `getImage {target, out?}` downloads the original to a file path and returns it. `target` takes
  the node's https webUrl or its `lody://today` link, the forms read output and task prompts write. MCP also
  returns an inline image content block only when a copy scaled to a 1568 px long side
  encodes to ≤ 1 MB (larger inline images cost agents far more tokens than they help);
  otherwise only the path.
- `cell {target, row, col, text}` rewrites one table cell (row 0 = header). Structural
  table changes go through `edit` with the whole table (`replace`).
- Every node reference that points at a node moved to another day resolves through §2
  redirects: targets, `todo`/`rm`/`move` refs, the anchors of `add` and `move`, and
  `read`'s `under` (owner decision). A reply about one node (`edit`, `cell`, the image
  actions, `read` with `under`) carries `moved: true` and the node's current `link` (the
  reply's `node.link`, or its top-level `link` for `getImage` and `read`; no extra field). A
  reply for several refs (`add`, `todo`, `move`, `rm`) carries
  `movedRefs: [{ref, link}]`, one entry per moved ref in input order (`ref` as given,
  `link` the current `lody://today` link), omitted when none moved. Resolved refs keep
  each op's page rules: `move` and `add` anchors must land on one page; `todo` and `rm`
  may span pages.

Details the Node implementation (`apps/cli`, unit E) fixed; the Rust daemon follows them:

- `markdown` is a boolean: `text` holds the Markdown. On `edit` it must describe exactly
  one node without children (a fence makes it a code node). `kind` and `lang` accept
  `'text' | 'code'`; omitting `kind` on `edit` keeps the node's form.
- Tables are written only through the structured functions of §1; nothing writes table
  `text` directly. Table JSON in read output adds `table: {header, align, rows}`.
- `uploadImage`, `editImage` and `removeImage` belong to `lody_today_edit`; `getImage` belongs to the
  read-only `lody_today`. Their node field is `target`. `out` and relative `path` resolve
  against the calling Session's working directory; without `out`, a local-store image
  returns its store file and a cloud image a temp file. The JSON reply is
  `{ok, link, path, image, bytes}`.
- Images are sniffed from their bytes (the file extension is ignored); `alt` defaults to
  the file name. The Node CLI has no image encoder: it refuses an image the §3 rules would
  compress, naming its size and dimensions and that the Rust daemon compresses. Both
  agent surfaces implement the §3 encrypted format (as the Web client does) rather than
  refusing encrypted workspaces.
- `path` may be any file the daemon user can read (owner decision); it must sniff as one
  of the four image types and is size-checked before it is read whole.
- `url` fetches: `http`/`https` only; resolve the host locally and refuse loopback,
  private, link-local, CGNAT, multicast and unspecified addresses (IPv4 and IPv6,
  including IPv4-mapped IPv6); follow at most 3 redirects, re-checking each hop before
  following it; 20 s timeout; stop reading past 50 MB. Without a proxy, connect to the
  checked address (no second lookup). The fetch honours the proxy settings of the
  surface's other network calls (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`; CONNECT for
  https): the host is still checked locally, then the request goes through the proxy,
  which resolves the host again. That second resolution cannot be pinned, so a host whose
  DNS answer changes between the check and the proxy's lookup (DNS rebinding) can still
  reach an address the check refused; the owner accepts this residual risk for proxied
  fetches.
- Cloud routes are under the server API prefix: `/api/workspaces/:ws/today-assets/…`.
- `webUrl` uses the configured app origin (`SITE_URL`, default `https://lody.ai`) and the
  workspace slug; it is omitted for local-only workspaces and workspaces without a slug.
  Markdown writes an image as `![alt](<node webUrl, else node lody:// link>)`.
- The read reply carries `webUrl` only on nodes, not on the page.
- Parity is checked against the self-host backend (`apps/cli-rs/parity-e2e/mobile-selfhost-server.mts`,
  whose today-assets routes mirror the hosted ones): `today-rich-selfhost-parity.test.mts`
  compares the reply shapes of both surfaces on a cloud workspace, and
  `today-cloud-sync-and-e2ee.test.mts` compares the image actions on an encrypted one.
  Read `markdown` still differs: the Node CLI tags every node with its `[id]`, the daemon
  does not.

## 7. Work split

| Unit | Repo / area                                                                           | Depends on |
| ---- | ------------------------------------------------------------------------------------- | ---------- |
| A    | Contract: shared TS types, link builders/parsers, Markdown parser + fixtures, Spec    | —          |
| B    | Hosted backend: Today asset storage and routes (private repo)                         | §3         |
| C    | Web/desktop: row-menu link copy, paste-to-mention, code + table nodes, Markdown paste | A          |
| D    | Web/desktop images: upload, render, resize, viewer, encrypted path                    | A, B       |
| E    | Node CLI/MCP (`apps/cli`)                                                             | A, B       |
| F    | Rust: `lody_client` model + parser + assets, daemon MCP, UniFFI rows                  | A, B       |
| G    | iOS rendering (`lody-ios` + LodyKit)                                                  | F          |
| H    | Android rendering (`lody-android`)                                                    | F          |
| I    | Docs: `site-docs` en/zh, built-in MCP skill, `LodyAI/skills`                          | C–F        |
