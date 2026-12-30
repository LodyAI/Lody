# lody-mobile-uniffi

UniFFI facade (`MobileLodyClient`) over `lody-client` for the native iOS and
Android shells. Invariants live in [`apps/cli-rs/AGENTS.md`](../../AGENTS.md#mobile-and-e2ee-client-hard-invariants)
and the module docs of `src/lib.rs`; this page lists API surfaces native
sessions build on.

## Next sessions on mobile

Create one [`MobileNextSession`](src/next_session.rs) per scene from the active
account, workspace and `next_generation()`. Invalidate that generation before
switching credentials, deployment or membership. Call `release()` on scene
teardown. Use a worker for `read_directory` and `read_history`. Redeem each ticket
once on the originating scene within five seconds. History requires a listed
session on a visible machine in a verified, owner-accessible plaintext
workspace. It supports Roost pages only. Pass `None` for a fresh tail or the
current page's `before` or `after` cursor. Call `close_history()` when leaving.

For [input](src/next_input.rs), copy the displayed page's session ID, history
ID, epoch, source revision and `page.revision` into `MobileNextInputTarget`.
Call `input_state` on a worker. Enable `submit_input` or `stop_turn` only when
the corresponding single-use ID is present. A stop applies only to the
observed processing turn. Its acknowledgement still requires a fresh read
to show the result. If a submit reply is missing or unknown, keep the draft
and original input ID. Read a fresh tail in the same scene and use
`input_receipt`. Never resend automatically. The scene retains the last 32
attempt IDs in memory. Clear the view on lost authority. Native shells need
matching generated bindings before enabling these operations.

The [self-hosted test](tests/selfhost_e2e.rs) covers scene isolation, history
navigation, receipt lookup after reopening, and interruption of a held turn.

## Machine presence after resume

Run the opt-in regression from `apps/cli-rs` with `riverrun-sqlite` on `PATH`.
It starts a temporary loopback server and keeps one Meta presence subscription
through three background cycles. Each cycle requires a new heartbeat from a
second engine. Synthetic timestamps exercise expiry without a 90-second wait.
The final update removes the machine. This covers the SDK and projection,
leaving native lifecycle callbacks and UI rendering to device tests.

```sh
cargo test --locked -j1 -p lody-mobile-uniffi --lib machine_presence_survives_repeated_mobile_resume -- --ignored
```

## Account pairing

When `e2eePairStart` in requester mode recognizes a verified pending request
shown by a new device, `MobileClientError.Failed.code` is
`e2ee_pairing_shown_by_new_device`. The shell can use the same code in
approver mode to show the device for review. Approval still requires an explicit
user action. A generic `conflict` never triggers this switch.

## Returning after a key rotation

During activation, `syncLedger` can recover the current epoch key for an
unlocked personal device from a committed publication, even if a mailbox
copy never arrived. The publication must match the locally verified ledger
and contain a valid envelope for this device. Both activation and explicit
refresh also check the ordinary mailbox when staged delivery is unavailable.
A device that still lacks the key remains in `awaiting_keys`.

## Encrypted Roost sessions

The iOS and Android shells use `runtime_call` for the same session operations.
With `preferRoost` enabled, a new encrypted session uses Roost when the target
advertises `sessionHistory >= 5` and `e2eeRoostStreams >= 1`. Otherwise it uses
encrypted Loro history. An existing Roost session keeps its backend. Losing
machine support blocks new Roost writes.

The [self-hosted test](tests/selfhost_e2e_chat_turns.rs) pairs the mobile client
with either the TypeScript daemon or the signed-in, paired Rust daemon using
separate site, control and Streams origins.
It waits for the machine in the catalog and encrypted presence, answers an edit
request twice, checks the agent received one approval, and sends a follow-up.
A fresh offline client opens the same session through `openSession`. The test
checks that the `lody-ec` history stream contains data, that the workspace has
no streams in `lody`, and that synthetic markers are absent from audited traffic
and Riverrun and mailbox database files.

Run from the repository root with Node 24, the CLI dependencies and the
ACP runtime submodules installed.

```sh
LODY_PLATFORM=cloud pnpm --filter lody run dev:build
cd apps/cli-rs
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}"
cargo build --locked -p lody --features connected,dev-custody -p lody-scripted-acp
export LODY_PARITY_RUST_BIN="$CARGO_TARGET_DIR/debug/lody"
export LODY_SCRIPTED_ACP_BIN="$CARGO_TARGET_DIR/debug/lody-scripted-acp"
cargo test --locked -p lody-mobile-uniffi --test selfhost_e2e_chat_turns
cargo test --locked -p lody-mobile-uniffi --test selfhost_e2e_chat_turns \
  -- --ignored --exact selfhost_e2e_encrypted_roost
cargo test --locked -p lody-mobile-uniffi --test selfhost_e2e_chat_turns \
  -- --ignored --exact selfhost_e2e_rust_encrypted_roost
```

## Long Loro sessions

The mobile session coordinator coalesces path notifications before reading local
data. Each observer batch uses one room version. Appends read the new rows or
items. A gap, an ambiguous list edit or a missing baseline requires a fresh
local snapshot. Older normalized Loro rows retain the metadata needed for
execution, billing and composer state. `loadOlderSession` restores their bodies
from the local room. The visible window stores tool summaries. `itemDetail`
reads the original row on demand. Both reads tolerate streaming in other turns.
They verify row identity, reject stale reads and leave the live observer's
version unchanged so intervening edits are still delivered. Send and control
operations read authoritative data independently of this display cache.

When a normalized Loro window exceeds the 12 MiB iOS session limit, the
coordinator drops older complete turns from the displayed window and advances
its anchor. It stops advertising earlier pages that would exceed the same limit.
The document stays intact. A single oversized turn still uses the
shell's overflow handling. Cold reads and recovery can still load a full snapshot.

The [self-hosted projection journey](tests/selfhost_e2e_projection_today.rs)
uses a second Repo client to seed 27 turns with 700 KiB of synthetic tool output
per turn. It checks the six-turn initial window, edits inside and outside that
window, and the original tool result after paging. Use the build setup above
and run `cargo test --locked -p lody-mobile-uniffi --test selfhost_e2e_projection_today`.

## Today rich nodes

Contract: [Today rich nodes](../../../../.agents/docs/today-rich-nodes.md).
Native clients render code, tables and images; inserting images and editing
table structure stay desktop/Web only. Every addition is additive: existing
fields and functions are unchanged.

`MobileTodayRow` (rows of `today_open_page`, `today_command`, `today_get_subtree`
and `TodayPageUpdated`) gains:

| Field   | Type                       | Meaning                                                          |
| ------- | -------------------------- | ---------------------------------------------------------------- |
| `kind`  | `MobileTodayNodeKind`      | `Text`, `Code` (monospace `text`, no wrap) or `Table`.           |
| `lang`  | `Option<String>`           | Code blocks: lowercase fence language, may be empty.             |
| `table` | `Option<MobileTodayTable>` | Table rows: the grid to render; `text` holds its GFM projection. |
| `image` | `Option<MobileTodayImage>` | One image shown below the row text.                              |

`MobileTodayTable`: `header: Vec<String>`, `align: Vec<Option<MobileTodayTableAlign>>`
(`Left` / `Center` / `Right`, `None` = unaligned), `rows: Vec<Vec<String>>`. Every row
has one cell per header column; cell text is plain (pipes unescaped, `<br>` as
newlines).

`MobileTodayImage`: `asset_id`, `transport` (`Cloud` / `Local`), `machine_id`
(local only), `mime`, `bytes`, `width`, `height`, `display_width?`,
`display_height?`, `alt?`, `encrypted`, `thumbhash?` (standard base64; draw it in the
reserved box until the file loads, a neutral box when absent).

Functions:

- `MobileLodyClient::today_resolve_image(workspace_id, user_id, date, node_id) -> String`:
  the image of a node on an open page as a local file path. The first call downloads
  from `/api/workspaces/:ws/today-assets/:assetId` with the host session token (an
  encrypted image: its `chunks/:n` with the workspace attachment grant, then decrypts)
  into `<base_data_dir>/today-assets/<ws>/<assetId>`; later calls return the cached
  file. `NotFound` when the node has no image, `Unavailable` when a local-only image
  lives on another machine (show "stored on <machine>"); a locked or revoked encrypted
  workspace fails like `e2ee_attachment_token`.
- `today_thumbhash_rgba(hash) -> MobileTodayThumbHashImage { width, height, rgba }`:
  decodes `MobileTodayImage.thumbhash` into a small RGBA bitmap (≤ 32 px per side) to
  scale into the image box as a placeholder; `InvalidInput` for a malformed hash.
- `today_image_display_box_for(image, available, expanded) -> MobileTodayImageBox`:
  the §4 box (`width`, `height`, `full_height`, `cropped`); reserve it before the file
  loads so rows do not jump; `cropped` means show the bottom fade and "Expand".
- `today_node_link(workspace_id, user_id, date, node_id, label_text, web_origin?, workspace_slug?) -> MobileTodayNodeLink` returns the "Copy link" payload with `plain_text`
  (the https address for cloud workspaces, else `lody://`), `html`, `markdown`,
  `label`, `lody_url`, `web_url?`. Pass the node's displayed text (mentions as titles)
  as `label_text`; pass `web_origin` and `workspace_slug` only for cloud workspaces.

## Android host requirements

Build the Android library with Rust 1.98 or later. Earlier Android standard
libraries can compile the engine but report an unsupported operation when
acquiring its exclusive directory lock.

After loading the library, the Android host passes the application context
to both static methods on `app.lody.android.runtime.rust.AndroidTls` before
creating any client. `initialize(Context)` supplies the class loader for
HTTP and `initializeStreams(Context)` does the same for the Streams verifier.
These two dependencies currently use separate JNI and verifier versions.
The host needs the matching rustls verifier Android support library and
must preserve the JNI names when shrinking. Treat an initialization failure
as an unavailable Rust runtime.
