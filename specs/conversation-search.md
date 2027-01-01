# Conversation content search

Status: draft · pending owner review (extends previously approved [revision `53ce15be1`](https://github.com/LodyAI/Lody/blob/53ce15be1af4f22b315d268b61ed8b6cc1d4e426/specs/conversation-search.md) of 2026-12-05 to cover Roost Sessions in plaintext cloud and local workspaces)
Translation: current

[中文](conversation-search.zh.md)

A user remembers something said in an earlier conversation, such as a decision,
an error message or a phrase, but not which Session it was in. Conversation
search finds it across the Sessions of the current workspace and opens the
Session at that message. Without it, the sidebar and command palette match only titles
and metadata, and in-session search covers one Session at a time.

The owner made the product decisions below on 2026-12-05 in the coordination
session for the native engine integration. For legacy `loro_doc` Sessions, the
engine-side design is
[`rust/docs/text-index.md`](https://github.com/loro-dev/loro-repo/pull/378) in
loro-repo, capability `text_index`. For Roost Sessions in plaintext cloud and
local workspaces, this draft adds a local, rebuildable SQLite FTS5 index in
`lody-client` fed incrementally from locally synced Roost history; encrypted
workspaces' Roost Sessions remain unindexed in this revision.

## Behavior

**What is searched.** User messages, assistant reply text and plans. Reasoning
and tool calls (titles, inputs and outputs) are not searched (C1). The owner's
reason: "Tools make it too complex, and they are usually not what people are
looking for." Session titles keep their existing in-memory search; the palette
merges title matches with content matches.

**Scope.** Only the current workspace (A1). Only Sessions whose documents or
Roost history are on this device can match; indexing never downloads full
remote Roost history just to build the index. The search screen states how many
Sessions are not yet synced to this device. Legacy `loro_doc` and Roost matches
merge into the same result list. Encrypted workspaces' Roost Sessions are
excluded and remain unindexed in this revision.

**Results.** Results are grouped by Session (B1). Each group shows the title,
the time of its latest match, the number of matches and the two most recent
snippets. Each snippet is labeled as the user, the assistant or a plan, and its
matches are highlighted. Selecting a snippet opens that Session at the message:
about 30 messages before and after it are loaded and the message is briefly
highlighted. The search panel stays open, so the user can step to the previous
or next match, including into the next Session.

**Order.** The default order is by time (O1): Sessions are ordered by their
latest match, and matches within a Session by time. A "Most relevant" toggle
orders by text relevance with a recency decay, weighting user messages above
plans and plans above assistant replies.

**Matching.** A query matches text that contains it, after Unicode
normalization, case folding and Traditional-to-Simplified Chinese folding.
Single Chinese characters, partial words and identifiers (`whenVisible`,
`room_expiry`) all match. Typing debounces and cancels the previous query.

**Coverage.** Indexing runs in the background, newest Sessions first. The screen
always shows how far indexing has reached ("812 of 1000 Sessions indexed;
everything since 3 November"), and when new content is still being indexed.
New messages become searchable within a few seconds.

**Availability.** The feature exists only where the native engine runs (the
desktop app and the daemon, behind the native engine switch). It is not
available on Web or in the mobile webview. A setting turns it off; turning it off
deletes the local index.

## Guarantees

**Access.** A search can return only Sessions the user may read under
[session access](session-access.md). Main admits the workspace, passes the
readable Sessions to the engine as an allow-list, and checks every hit again
before replying. Replies started before access loss are discarded. The renderer
supplies only the query and its admitted workspace. It never names a document,
and results carry Session and message identifiers, not engine room ids.

**Plaintext on the device (addition to the native engine Spec §6).** This adds
one local surface to
[§6 of the native engine Spec](native-engine-cloud-e2ee.md#6-plaintext-stays-on-the-device-new-surfaces):

- The device keeps a plaintext index of the searched text in separate files per
  workspace next to the engine database (one `text_index` file for legacy
  `loro_doc` Sessions, and one rebuildable SQLite FTS5 file for plaintext
  cloud/local Roost Sessions under `native-repo/v1/roost-search/`). Neither is
  separately encrypted; protection equals the engine's local snapshots.
- No wire or cloud data format changes: the index is strictly local and never
  uploaded, replicated or included in Streams traffic.
- Queries and snippets never appear in logs, diagnostics or crash reports;
  diagnostics carry counts only.

**Deletion.** The index for a Session is removed when the Session is deleted or
expires. The whole index file is removed on member removal, device revocation,
leaving or deleting the workspace, sign-out, and when the user turns search off.
Each removal is persisted and resumes after a crash. Deletes zero the removed
content in the file (FTS5 `secure-delete` with SQLite `secure_delete`, then a
truncating WAL checkpoint). The owner chose to enable SQLite `secure_delete` for
both the index and the engine database.

**System backups.** Local stores and search indexes — including for encrypted
workspaces — stay in OS system backups (Time Machine, etc.) and are not
excluded, per the owner's 2026-12-06 decision in
[§6 of the native engine Spec](native-engine-cloud-e2ee.md#6-plaintext-stays-on-the-device-new-surfaces).

## Open questions

- Pinyin matching for titles is deferred. It would belong to the in-memory title
  search, not the content index.
- Whether recency decay, field weights, and cross-format relevance score
  calibration (legacy `text_index` vs. Roost SQLite FTS5) need tuning after real
  use.
- When and how to extend Roost content search to encrypted workspaces.

## Evidence

- Intended behavior: owner decisions of 2026-12-05 (A1, B1, C1, O1 and SQLite
  `secure_delete` for the index and the engine database), relayed in the
  native engine coordination session.
- Engine design and measurements: loro-repo
  [#378](https://github.com/loro-dev/loro-repo/pull/378)
  (`rust/docs/text-index.md`, roadmap M4.11). The measurements were run locally
  by the author and have not been re-run independently.
- Implementation: `packages/shared/src/node/native-conversation-search.ts`,
  `packages/components/src/lib/conversation-search-native.ts`,
  `packages/components/src/components/commands/command-palette.tsx`,
  `apps/cli-rs/crates/lody-client/src/desktop_workspace/search.rs`, and the
  draft Roost SQLite index in
  `apps/cli-rs/crates/lody-client/src/desktop_workspace/roost_search_index.rs`.
  In-session search: `packages/components/src/hooks/use-incremental-search-blocks.ts`.
  Read authorization: `apps/electron/src/main/services/native-session-read.ts` and
  `apps/cli-rs/crates/lody-client/src/desktop_workspace/access.rs`.
