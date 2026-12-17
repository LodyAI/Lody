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

## 1. Node data (LoroTree `outline`, node data map)

Existing keys stay: `text` (LoroText, mentions as U+FFFC + `mention` mark), `collapsed`,
`todo`. New keys; a missing key means today's behavior:

| Key     | Type                         | Meaning                                                      |
| ------- | ---------------------------- | ------------------------------------------------------------ |
| `kind`  | `'code' \| 'table'` (string) | Absent = text node. Unknown values render as text.           |
| `lang`  | string                       | `kind: 'code'` only. Lowercase fence info word, may be `''`. |
| `image` | JSON object (see below)      | Any text node may carry one image, shown below its text.     |

- `code`: `text` holds the code verbatim, no fences, no mentions, `\n` line breaks. `todo`
  is ignored on code nodes. Old clients show the code as multi-line text.
- `table`: `text` holds a canonical GFM table: header row, delimiter row (`---`, `:--`,
  `--:`, `:-:`), body rows; each line `| a | b |`; `|` inside a cell escaped as `\|`;
  in-cell line breaks as `<br>`. No mentions in v1. Cell edits rewrite only the changed
  cell range (via `text-diff`) so concurrent edits to different cells merge. Writers
  normalize with the shared `normalizeTodayTable` (TS) / `normalize_today_table` (Rust);
  readers accept any valid GFM table and ragged rows (padded on render).
- `image` is one plain JSON value written whole (last writer wins), so every runtime reads it
  without nested containers. Keys:

  | Key              | Type   | Notes                                                        |
  | ---------------- | ------ | ------------------------------------------------------------ |
  | `assetId`        | string | `ta_<26 char ULID>`; unique per upload.                      |
  | `transport`      | string | `'cloud'` or `'local'` (local-only workspace, daemon store). |
  | `machineId`      | string | `transport: 'local'` only.                                   |
  | `mime`           | string | `image/png`, `image/jpeg`, `image/webp`, `image/gif`.        |
  | `bytes`          | number | Original size.                                               |
  | `width`,`height` | number | Intrinsic pixels.                                            |
  | `displayWidth`   | number | Optional CSS px the user chose; absent = auto.               |
  | `displayHeight`  | number | Optional; set only when the user unlocked the aspect ratio.  |
  | `alt`            | string | Optional; defaults to the file name.                         |
  | `encryption`     | string | Encrypted workspaces: the JSON manifest of §3.               |

  A malformed value reads as no image. TS: `readTodayImageRef`; ids from `createTodayAssetId`.

  Old clients ignore `image` and show the node's text (often empty). Removing an image
  deletes the `image` key; the asset object is not deleted (undo and history may restore it).

## 2. Links and anchors

- Anchor: the Loro TreeID `counter@peer` (existing `focus`). It is stable across moves on
  the same page; a move to another date creates a new node and the old link dangles.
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
link>, label: <snapshot text>}`. It renders the target node's live text when its page is
  loaded, the `label` otherwise, and clicking opens the node. Old clients show the existing
  unknown-kind grey placeholder. Chat composer and chat Markdown render Today links as the
  existing chips, labelled with the Markdown link text.
- CLI/MCP target refs accept both URL forms (https only from `lody.ai`, `*.lody.ai` or the
  configured app origin) and bare TreeIDs, and every node in read output keeps `link`
  (`lody://`) and gains `webUrl` (https, omitted for local-only workspaces).

## 3. Image assets

Cloud protocol (DTOs and paths in `packages/cloud-api`). The hosted service keeps
Today assets in storage separate from session attachments and never reclaims them
on the session-attachment schedule; that service is not in this repository. Any
workspace member may read and write (Today is workspace-shared):

- `POST /workspaces/:ws/today-assets/upload` multipart `{assetId, file}`, plaintext
  workspaces; 10 MB cap, the four image MIME types; idempotent per `assetId`.
- `GET /workspaces/:ws/today-assets/:assetId` and `/thumbnail?width=` (resized
  server-side, like session images).
- `PUT /workspaces/:ws/today-assets/:assetId/chunks/:n` and `GET …/chunks/:n`:
  opaque encrypted chunks for encrypted workspaces (4 MB, at most 3 chunks). The
  service never sees keys and makes no thumbnails.
- Deleting a workspace or account deletes its Today assets.

Size limit and client compression (every uploader: Web/desktop, Node CLI, Rust daemon):

- Hard limit 10 MB per image, enforced by the service and by every client before upload.
- A still image over 5 MB, or with a side longer than 4096 px, is compressed before upload:
  scale so the longest side is at most 4096 px, re-encode (keep PNG when it has transparency
  and fits, else WebP, falling back to JPEG where WebP encoding is unavailable) at quality
  0.85, then step quality and scale down until it is at most 5 MB. `width`/`height` record the
  uploaded image. Very long screenshots keep their full height by scaling only the long side
  limit to 16384 px when the short side would drop below 1080 px.
- An animated GIF is uploaded as is when at most 10 MB and refused with a message otherwise.
- The result that still exceeds 10 MB is refused with a message; nothing is inlined.

Encryption reuses `encrypted-attachment.ts` with associated-data context
`{purpose: 'today-asset', workspaceId, assetId}` instead of the session context.

Local-only workspaces: the daemon stores `<lodyDataDir>/today-assets/<ws>/<assetId>` with
no retention sweep, served through the existing `previewFile` path; other machines show
a "stored on <machine>" placeholder.

Clients resolve an `image` to a displayable URL through one function per runtime:
TS `resolveTodayImage` (blob URL cache shared with `session-image-cache`), Rust
`lody_client::today::assets::fetch(asset) -> PathBuf` (disk cache) used by the daemon and
UniFFI.

## 4. Rendering standards (every client)

- Code: monospace, language label, copy button, horizontal scroll, no wrap; more than 20
  lines folds to 20 with "Show all". Syntax colouring where the platform already has a
  highlighter (Web: the chat highlighter); none required on native.
- Table: header row emphasized, horizontal scroll inside the row, never widening the page;
  cells wrap up to 320 px wide.
- Image: width = `min(displayWidth ?? width, available)`, height by aspect (or
  `displayHeight` scaled by the same factor). Rendered height caps at 480 px: taller images
  crop from the top with a bottom fade and "Expand"; expanded shows the full height. Tap/click
  opens a viewer with zoom and pan. Load lazily near the viewport; reserve the box from
  `width/height` so rows do not jump.
- Editing (desktop/Web): a corner handle resizes with locked aspect, Shift unlocks; the
  write sets `displayWidth` (and `displayHeight` only when unlocked) as one undo step.
  Paste or drop of image files inserts into an empty current node or new sibling nodes.
  Typing ` ``` ` + Enter in an empty node, or a fenced paste, makes a code node; in a
  code node Enter inserts a line, Tab indents, `Mod+Enter` / ↓ on the last line exits to a new
  sibling.

## 5. Markdown import and export

One grammar, implemented in TS (`packages/shared/src/today-markdown.ts`) and Rust
(`parse_today_markdown`), both validated against the shared fixtures
`packages/shared/tests/fixtures/today-markdown/` (`*.md`/`*.txt` → `*.json`). Paste entry
`parseTodayPaste`: input with an ATX heading, a code fence or a GFM table is Markdown
(`parseTodayMarkdown`); anything else keeps today's line rule (`parseTodayPasteText`).
Rules:

- ATX/Setext headings: node with text; nests under the nearest previous heading of a
  shallower level; following blocks nest under the last heading.
- Lists (`-`, `*`, `+`, `1.`) nest by indentation; `[ ]`/`[x]` set `todo`.
- Paragraphs: one node each (soft breaks joined with `\n`); indented lines after a list item
  join that item.
- Fenced code (` ``` ` or `~~~`): one `code` node, `lang` from the info string. Indented
  code is not recognized (indentation means nesting in an outline).
- Setext headings (`===`/`---` under a single line) count as levels 1 and 2.
- GFM tables: one `table` node, normalized.
- Blockquotes: their content as nodes, `> ` stripped. `---` rules dropped.
- Inline formatting markers are removed (`**a**` → `a`, `` `a` `` → `a`); links keep
  `text (url)` unless text equals url; images `![alt](url)` stay as text `alt (url)`.

Export (copy, `lody today export`, MCP `markdown`) writes code as fenced blocks, tables as
the stored GFM, images as `![alt](<webUrl or lody asset link>)`, all indented under their
list item.

## 6. Agent surface (Node CLI and Rust daemon, identical JSON)

Read node JSON adds `kind` (`'text' | 'code' | 'table'`), `lang`, `image`
(`{assetId, mime, width, height, displayWidth?, displayHeight?, alt?}`), `webUrl`.
`lody_today_edit` / `lody today` gain:

- `add` / `edit` accept `kind`, `lang`, and `markdown` (parsed by §5; `edit` with
  `kind: 'table'` replaces the table text).
- `uploadImage {target, path | url, alt?, displayWidth?}` reads the local file (or downloads
  the URL), applies the §3 size rules, uploads it (or stores it in the daemon store for
  local-only workspaces) and sets `image` on the target node; `removeImage {target}`.
- `getImage {target, out?}` downloads the original to a file path and returns it; MCP also
  returns it as an image content block when ≤ 5 MB.
- `cell {target, row, col, text}` rewrites one table cell (row 0 = header).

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
