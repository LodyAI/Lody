# lody-mobile-uniffi

UniFFI facade (`MobileLodyClient`) over `lody-client` for the native iOS and
Android shells. Invariants live in [`apps/cli-rs/AGENTS.md`](../../AGENTS.md#mobile-and-e2ee-client-hard-invariants)
and the module docs of `src/lib.rs`; this page lists API surfaces native
sessions build on.

## Today rich nodes

Contract: [Today rich nodes](../../../../.agents/docs/today-rich-nodes.md).
Native clients render code, tables and images; inserting images and editing
table structure stay desktop/Web only. Every addition is additive: existing
fields and functions are unchanged.

`MobileTodayRow` (rows of `today_open_page`, `today_command`, `today_get_subtree`
and `TodayPageUpdated`) gains:

| Field   | Type                       | Meaning                                                            |
| ------- | -------------------------- | ------------------------------------------------------------------ |
| `kind`  | `MobileTodayNodeKind`      | `Text`, `Code` (monospace `text`, no wrap) or `Table` (GFM `text`). |
| `lang`  | `Option<String>`           | Code blocks: lowercase fence language, may be empty.               |
| `image` | `Option<MobileTodayImage>` | One image shown below the row text.                                |

`MobileTodayImage`: `asset_id`, `transport` (`Cloud` / `Local`), `machine_id`
(local only), `mime`, `bytes`, `width`, `height`, `display_width?`,
`display_height?`, `alt?`, `encrypted`. Encrypted images cannot be resolved yet (the
`today-asset` attachment context is not specified); show a placeholder.

Functions:

- `MobileLodyClient::today_resolve_image(workspace_id, user_id, date, node_id) -> String`:
  the image of a node on an open page as a local file path. The first call downloads
  from `/api/workspaces/:ws/today-assets/:assetId` with the host session token into `<base_data_dir>/today-assets/<ws>/<assetId>`;
  later calls return the cached file. `NotFound` when the node has no image,
  `Unavailable` when a local-only image lives on another machine (show "stored on
  <machine>") or the image is encrypted.
- `today_image_display_box_for(image, available, expanded) -> MobileTodayImageBox`:
  the §4 box (`width`, `height`, `full_height`, `cropped`); reserve it before the file
  loads so rows do not jump; `cropped` means show the bottom fade and "Expand".
- `today_node_link(workspace_id, user_id, date, node_id, label_text, web_origin?,
  workspace_slug?) -> MobileTodayNodeLink`: the "Copy link" payload — `plain_text`
  (the https address for cloud workspaces, else `lody://`), `html`, `markdown`,
  `label`, `lody_url`, `web_url?`. Pass the node's displayed text (mentions as titles)
  as `label_text`; pass `web_origin` and `workspace_slug` only for cloud workspaces.
