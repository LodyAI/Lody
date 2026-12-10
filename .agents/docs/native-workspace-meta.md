# Native Workspace Meta

How the desktop and daemon read and write Workspace Meta (the `e/m/ef/efx`
document catalogue) through the native loro-repo-rs engine instead of their two
legacy Meta Flock replicas. Binding rules live in
[`packages/shared/src/node/AGENTS.md`](../../packages/shared/src/node/AGENTS.md#native-repo-native-repots-native-workspace-metats);
the decisions and rejected alternatives are in the
[decision note](../notes/implemented/architecture/2026-11-19-native-workspace-meta.md).

The mode is opt-in and, by the owner's decision of 2026-12-04, reachable only
through the environment variables `LODY_NATIVE_WORKSPACE_META` and (cloud builds)
`LODY_NATIVE_E2EE`, for development and tests. The "Experimental: native engine"
row in Settings > General > Advanced is shown to nobody
(`NATIVE_ENGINE_SETTING_AUDIENCE`), and a value it stored earlier in
`<data dir>/native-engine.json` no longer turns the engine on
(`NATIVE_ENGINE_SETTING_ENABLES`), so nobody runs the engine without seeing it.
Desktop main resolves the switch once at startup (`native-engine-switch.ts`). A
remote "disabled" wins over everything: a signed-in cloud window reads
`nativeEngine:getSwitch` (capability `cloudSync`) and main caches the last value
in the same file, so offline starts keep it. Local builds make no such request. A remote "disabled" that reaches a running
native engine asks the user to restart. The machine bug report carries a
`native-engine.json` section (`native-diagnostics.ts`, the v1 shape in
`@lody/cloud-api/native-engine-diagnostics`): the switch and its source, engine
version and connection state, this process's host lifecycle counts and
migration or write-back failures with whole minutes since the latest ones, the
host's hardening records, and for the reported workspace the live transport
requested and each remote's outbox counts, blocked rooms, open failures and
last-error class (`classifyRemoteError`: `tls_untrusted`, `network`, `auth`,
`server` or `other`, from the engine's text, which stays on the device). With
the engine's `diagnostics` capability it adds, from `getDiagnostics` matched to
each remote by its id (which is not sent), live rooms per transport,
WebSocket-to-SSE fallbacks and reconnects, whole minutes since the last pull and
push (null when none since the engine started), and the workspace's open
failures by reason; without the capability, or if the call fails, those fields
are left out and the rest of the report is unchanged. It
holds counts, minutes, states and short codes only; never add IDs, absolute
times, key material, plaintext, tokens, URLs or the engine's free-text errors.
An encrypted workspace's desktop report attaches desktop main's copy alone,
after the user previews it (`app.collectNativeDiagnostics`). Main hands the result, with its source, to
every CLI process it launches, so the daemon never disagrees with main until the
next start. A change therefore applies after a restart; turning the switch off
takes the write-back path below on that start. A standalone CLI reads only the
environment variables. The mode applies to the local platform's unencrypted workspaces, and, in
the cloud composition, to encrypted workspaces as phase 1 of the
[native engine cloud/E2EE Spec](../../specs/native-engine-cloud-e2ee.md) wires
them in (see [Encrypted workspaces](#encrypted-workspaces)). The settings page does
not enable the mode. Main registers the native service only when enabled and tells
the product window's preload whether that service is present. With it off, the
renderer uses its legacy Repo without calling native IPC.

## Processes and connections

```mermaid
flowchart LR
  subgraph Desktop
    R1[Renderer window] -- "nativeWorkspaceMeta IPC<br/>views + commands" --> M[Electron main]
    R2[Renderer window] -- IPC --> M
  end
  D[CLI daemon / one-shot command]
  M -- "connectEngine<br/>(one connection)" --> H
  D -- "connectEngine<br/>(one connection per process)" --> H
  H[native-repo-host process<br/>ensureEngineHost + files.lock] --> S[(engine data dir<br/>native-repo/v1)]
```

- **Host.** `dist/native-repo-host.js` is a separate entry of the CLI bundle
  ([`native-repo-host.ts`](../../packages/shared/src/node/native-repo-host.ts)). It
  calls `ensureEngineHost`, closes its own client and exits when the engine idles out
  sixty seconds after the last connection closes. A second launch loses `files.lock`
  and exits.
  Before anything else, it calls the engine's `hardenHostProcess`. That sets a
  zero core-file limit, and on Linux it also makes the process undumpable, so a
  crash leaves no core file holding keys. The result, with no key material, is
  appended to `host.log` in the data directory.
  The host is started by the engine's `spawnDetachedHost`, which gives it none of
  the launcher's descriptors or handles, only stdio on the null device. Otherwise
  the long-lived host would keep whatever started Lody (a test runner, a script,
  an IDE) waiting for end-of-file until it idles out: Electron main leaves what it
  inherited without close-on-exec, and on Windows libuv would start the host with
  handle inheritance on. On POSIX the host gets its own session and no descriptor
  above stderr; on Windows `CreateProcessW` passes it only the null device, with
  no console, in a new process group. The daemon loads the engine package itself;
  desktop main, whose bundle does not ship it, loads the embedded CLI's copy from
  the CLI entry (`bundledNativeRepoHostLauncher`).
- **Connection.** [`connectNativeRepo`](../../packages/shared/src/node/native-repo.ts)
  is process-wide and memoized per data directory. If nothing holds `files.lock` (or
  only a dead host's `engine.json` remains), it launches the host once (the daemon
  with its own Node, desktop main with the embedded CLI runtime) and waits up to ten
  seconds for publication. A holder that is still starting or stopping
  (`EngineNotServingError`) is waited for, never joined by a second launch: the
  engine bounds both phases (30 s each), and the host runs with `exitOnStall`, so
  one past its limit records `engine.stalled.json` and exits, releasing the lock.
  A stalled holder is counted (`hostStall`) and the attempt fails; the next one
  launches. Only an earlier build's host gets a longer bounded wait, for this
  build's host to take it over. Its reconnect factory never gives up: after a host
  crash, whichever process reconnects first relaunches the host. Neither side ever stops the
  host, so one side quitting does not affect the other.
- **Renderer.** A window never sees the engine. Main admits only the local
  platform's single workspace and exposes `available/open/release/commit/importLegacy`
  ([`native-workspace-meta-ipc.ts`](../../apps/electron/src/main/ipc/services/native-workspace-meta-ipc.ts)).
  Views are owned per window and dropped only when the window is destroyed or its document is replaced. In-page routing retains views.

## Host upgrades

The host outlives the desktop and the daemon that started it, so after an
upgrade the new Lody can find an earlier build's host still serving the data
directory. The engine reports its protocol, release (`version`, SemVer) and
capabilities in `engine.json` and `engine_info`. A newer protocol, else a newer
release, supersedes an older engine; at the same release a strict capability
superset does (development builds). Capabilities are never removed within a
protocol version and stay the runtime check of what a host serves.

`connectNativeRepo` (daemon and desktop main alike) never uses a host that lacks
a capability of the engine this Lody ships: it launches its own host and
connects once that host has taken the directory over. A host of an earlier
release that serves everything (a bug-fix upgrade) is used at once, and this
Lody's host is started beside it to take over; connections move to the
successor when the handoff completes. The takeover is the SDK's
`ensureEngineHost`: it asks the older engine to hand off (`engine_handoff`).
That engine refuses new requests and lets those in flight finish; if they do
not within its drain limit it keeps serving and refuses (`HANDOFF_TIMEOUT`), and
the request is repeated. Drained, it stops completely (runtime and its blocking
work joined, engine and storage dropped) before it removes `engine.json` and
releases `files.lock`, so the successor never shares the directory with a live
writer. An engine that predates handoff is waited out until it idles. An earlier
Lody meeting a newer host attaches to it; a newer protocol stays
`ENGINE_PROTOCOL_MISMATCH`.

The host entry exits once its engine has stopped. Launched as Electron-as-Node
(the desktop's launch), the process otherwise stayed alive after an idle stop,
one leaked process per host lifetime; it held no lock.

Covered by `native-workspace-meta.test.ts` (an earlier build's host, and an
earlier release with the same capabilities, still running) and the SDK's
handoff tests (loro-repo `lody/engine-handshake-handoff`).

## One observation lifecycle

`observe` in [`native-repo.ts`](../../packages/shared/src/node/native-repo.ts) is
the only subscription state machine; `observeFlock`, `observeFlockRegisters` and
`observeLoroDoc` differ only in their subscription and initial load. `observeFlock` subscribes to changed
keys from the current head with no snapshot (`snapshot: false`), so no frame grows
with the room. It then reads initial state as bounded `flockScanPage` pages, each a
fresh `start`-bounded query at its own head. A change that arrives while pages are
loading is kept only if its `roomTxId` is newer than the page that returned its key.
The listener receives one `snapshot`, then `changes`; disconnect or a gap emits
`invalidated`. After the SDK resubscribes on reconnect, or after a gap, the same
load runs again, so every view recovers from a new snapshot.

`observeFlockRegisters` is the same lifecycle with a different load: the
subscription also carries each change's clock (`registers: true`), the initial
state is the room's complete raw export, and buffered or repeated changes merge
in any order because they are Flock records with clocks.

`observeLoroDoc` subscribes to a `loro_doc` room's binary updates and loads its raw
snapshot. Updates that arrive during the load import in any order because Loro
merges idempotently.

## Named Flock documents

The workspace catalog (`<ws>:wf:workspace`), every machine Flock
(`<ws>:mf:<machine>`) and the schedule registry (`<ws>:sr`) are owned natively by
the same switch (`isNativeFlockDocId`), which also covers the
[Prompt Shortcut](#prompt-shortcuts) and [Code Collab file index](#code-collab-file-index) rooms. Its consumers keep using `repo.openFlockDoc` and the in-memory wasm
Flock: the repo is given loro-repo's external Flock owner
([`native-flock-docs.ts`](../../packages/shared/src/node/native-flock-docs.ts)), so the
replica is loaded from the native room's raw export, receives changes with clocks,
and commits local changes on the existing persistence barriers (`flush`,
`persistFlockDocNow`, `syncOnce`) with `importRoomState`. Owned documents are never
written to local storage and never routed to the local data plane. The renderer
opens and commits them through main (`openFlockDoc`/`commitFlockDoc`), which admits
only the workspace's owned ids. Migration imports the fixed ids plus every owned
document in each legacy replica's inventory; write-back walks the Flock registry
in the written-back Meta, so documents first created in native mode (a new
machine's Flock) return too.

Writers: the daemon and each renderer hold their own replica and commit
independently. The same key resolves by Flock clock (last writer wins) in every
replica and the native room; different keys are all kept. A commit that fails
(host down) rejects its barrier, keeps the change pending in the replica, and the
next barrier commits it; it is never reported as committed.

Real sizes from a long-lived local workspace on the development machine (1,296
documents, 106k Meta registers) bound the in-memory trade-off: `wf` 24 rows / 8 KB
file, the largest of ten `mf` rooms 524 rows / 100 KB, `sr` 97 rows / 12 KB. Each
replica is the whole room, as with the legacy storage-backed replica.

## Session documents

Session Loro documents (`session-*`, `isNativeDocId`) are owned natively by the same
switch. Their roughly 170 call sites keep using `repo.openPersistedDoc` and the
in-memory `LoroDoc`: the repo is given loro-repo's external document owner
([`native-docs.ts`](../../packages/shared/src/node/native-docs.ts)). On open the
replica loads the room's raw snapshot (`exportLoroRaw`) and then receives binary
updates from an update subscription (`observeLoroDoc`, the third load on the one
observation lifecycle). Local changes commit as Loro updates with
`importRoomState` on the existing persistence barriers. A reload after reconnect
delivers the snapshot again, which imports as an update. A renderer holds
replicas only of Schedule and Preview comment documents: `openDoc`, `commitDoc`
and the legacy-replica import admit those ids alone (`isNativeReplicaDocId`), so
no raw Loro update from a renderer reaches a Session room.

Writers merge as Loro CRDT updates: concurrent appends from the daemon and a
renderer are both kept in every replica. A failed commit stays pending in the
replica and is retried by the next barrier, as for named Flock documents.

Migration is lazy and per document: the first open from a source imports that
source's complete legacy snapshot (a lossless Loro merge), checks with
`inspectDocCausal` that the room's version covers the legacy oplog version, and
then publishes `['loro_doc', <id>, <source>]`. A native write marks
`['loro_doc', <id>, 'native']`. Write-back walks those markers and merges each
room's export into the legacy CLI store before removing its markers.

Opening does not project the whole history. The Loro Session reader serves the
latest directory page and older pages on request
(`readLatestDirectoryPage`/`readOlderDirectoryPage`), so the conversation view
uses the same windowed path as Roost; turn ids are found by scanning back from the
tail. The document itself is still loaded whole. A repo that unloads a document
whose changes were all committed keeps its bytes (loro-repo
`externalDocsRetainBytes`, default 64 MiB): reopening imports them locally and
asks the owner only for the ops past that version (`exportLoroSince`; through
main, `openDoc` with `since`).

### Remote Session documents (no renderer replica)

By the owner's decision, a native renderer holds no Session document: everything
in it is read from the engine, which loads rooms lazily, and written through main.
`createSessionStore` composes `native-remote-session-store.ts` for native Session
ids instead of opening a replica.

- **Reads.** [`remote-loro.ts`](../../packages/shared/src/session-data/remote-loro.ts)
  pages the history (`readDocListFields`) for the windowed ConversationView. Body
  reads issued in the same task are served together, one page per contiguous run,
  and a directory page reads on past the engine's byte bound so it stays
  contiguous. Display reads match the in-process display reader: the engine's
  item filter (`where`/`omit`, loro-repo `lody/list-field-item-filter`) returns
  every item but child-run transcripts, and each run's latest step is read from
  its end; `readSubagentRun` selects one task by `taskId`. The fact table asks
  only for the item types its derivation declares (`goal`, `tool_call`,
  `proposed_plan`), which cut its sweep's reads from 50 MB to 14 MB at 50,000
  prose turns; renderer peak memory did not change measurably. [`remote-document.ts`](../../packages/shared/src/session-data/remote-document.ts)
  keeps every control root (`session`, `mq`, `humanInputReceipts`, `cancelRequest`,
  `forkOperation`, `notification`, `preview`, `externalHistoryCursor`,
  `acpRuntimeConfig`) as small JSON. One `doc_subscribe_paths` observation
  (`shareObservation`) serves both: list and id edits become structural ranges,
  other history edits changed turn ids, and a changed control root is re-read.
- **Writes.** The renderer computes JSON patches and main applies them with
  `applyDocPatch`. Session rooms persist a `DocSchema` derived from the Mirror
  schema (`engine-doc-schema.ts`): objects become maps and arrays lists, strings
  stay primitive, declared streaming fields are texts, and `mq` is a movable list
  whose items expose `$cid`. A test compares the containers and JSON with what the
  HistoryWriter and the Mirror write. Control changes (queue rows by `$cid`,
  receipts, Stop) commit in order: each is diffed from the state the previous one's
  reload confirmed and applied at the head that state was read at (`rebase`). The
  optimistic state replays the writes not yet settled over the confirmed one, so a
  refused write simply drops out. History commands the renderer uses
  (`appendTurn`, `replaceTurn`, `respondPermission`, `user-status`) reuse the
  HistoryWriter's planners and validation on the stored JSON of the turns they
  touch; appends are `rebase`, edits `cas` with bounded retries. Positional diffs
  edit only changed fields, so a concurrent stream into the same turn is kept.
  `replaceEditableTail`, imports and stored copies are refused.
- **Authorization and outcomes.** Main admits patches only to `history`, `mq`,
  `humanInputReceipts` and `cancelRequest`; a receipt only as a set for the current
  local user (`authorizeSessionPatch`). In an encrypted workspace the writer must
  also be allowed to edit the Session (below). A renderer's legacy replica of a
  Session is not imported: it is a copy of what the daemon (local) or the cloud
  (encrypted) already holds, and a raw import would bypass these checks. A refused write rolls the optimistic state
  back to the engine's; a lost reply is `RemoteWriteIndeterminateError` and is never
  treated as unwritten. Receipts are committed before the turn is written or
  activated (`commitSessionState`).
- **Why not a write replica in main.** Running the HistoryWriter in main would
  need `loro-crdt` in the Electron main bundle (it ships only with the embedded
  CLI); routing writes to the daemon would reintroduce proxy authoring, which the
  CLI rules forbid. The schema is derived from the Mirror; the SDK's earlier
  Session preset, which did not match it, is removed (`lody/remove-session-preset`).
- **Parity.** The renderer's commands share the HistoryWriter's planners and
  validation, but apply through JSON patches rather than the writer's Loro
  operations. Moving the writer onto the same patch application would touch its
  streaming paths and legacy text/primitive representations, so a differential
  test instead runs every renderer command through both and compares the stored
  JSON and containers.

Measured choices for the primitives: JSONPath (`LoroDoc.jsonpath`) was not used
for the batch read — per-item projections drop absent fields, so results do not
align; the first query on a loaded 100k-item document costs about 150 ms whatever
it selects; filters cost 0.5–0.8 s; and results are unbounded. Changed paths come
from the document's own events (0.01–0.1 ms per commit at 100k items), not
`LoroDoc::diff` between versions (160–1,150 ms). `subscribeJsonpath` only signals
that a path may have changed, with no position, so it cannot name changed turns.

### Daemon: replicas only for running Sessions

The daemon opens a replica (`getOrCreateSessionDoc`) when it runs or is about to
run a Session, and reads every other Session of its own machine from the engine
(`LoroDocumentManager.openIdleSessionReader`). The boundary is drawn by what a
call does after it reads, not by who calls it.

**Synchronous, on a replica.** A call that checks and then writes in one decision
needs the in-process document, because the check and the write must see the same
state with no await between them. These are: the permission response (find the
request, answer it), auto-seen (scan scalars, commit with its guard), the import
cursor recheck and history write, the editable-tail replacement and its rollback,
local-project import and Edit & Resend, queue pushes and the dispatch watcher,
`markMessageQueueSignalChecked`, `TurnHistoryGate`, and an observation that
subscribes and captures its initial directory without a gap. All of them run on a
Session that is running or about to run, so taking a replica for them costs
nothing extra. They keep the synchronous rules in the
[session-data contract](../../packages/shared/src/session-data/AGENTS.md).

**Asynchronous, remote.** A read whose result is only reported needs no replica:
MCP `lody_session_list`/`status_many` (the execution snapshot), `session_history`,
quote resolution, the queue list, `lody session status`/`show`, and the GC's
goal check for an evicted document. These go through a read port
(`openNativeSessionReader`, typed as `SessionReadPort`: history, directory, turns, transcript, queue, latest goal, metadata and control changes).

How the rules are kept:

- The read port has no write methods, so a check-then-write cannot be built on a
  remote read: a caller that writes must take the replica path, where the
  no-await rules already apply. A remote read is a snapshot and never authorizes
  a later write; writers recheck inside their own transaction, as before.
- A cached replica always wins (`peekSessionDoc`): it can hold committed local
  changes the engine has not yet received, and reads must see the process's own
  writes. Another machine's Session keeps the transient synchronized read.
- An idle read never opens a replica, so it does not arm auto-seen, model summary
  or the GC cache, and a status read cannot mark a turn seen.
- The execution snapshot reads the last 128 directory rows and the queue, and
  reads the whole directory only when that tail holds no assistant turn. The goal
  check reads turn items back from the tail in pages of 32 and stops at the first
  goal; a Session without any goal reads all its items once, without retaining
  them.

The same port serves automation and schedule condition reads (turn finalized,
pending provider work, schedule run settled), `lody session history`, and
`lody session observe`: an observed idle Session follows the engine's changed-path
observation, whose reset after a host restart re-reads the directory. Every path
goes through `openSessionReadPort`, which also refuses Roost Sessions (their
history is not in the document). Writes outside a turn (rename, archive, queue
edits from the CLI) and the dispatch-default reads that precede a send still open
a replica.

`lody session history` reads only as far back as its limit needs. Visibility
depends on each item's type and whether its text is blank, so the read projects
turns back from the tail in pages of 64 (`selectTranscriptTail`) until it has the
limit plus one more visible turn, which sets `hasMore`; then it reads the selected
turns whole. The local replica does the same through the writer's ranged query.
With the owner's agreement the JSON output reports `hasMore` instead of a total;
only `--all`, which reads everything anyway, still reports `total`. Default 50
turns: 16–33 ms through the engine and 6–10 ms on a replica, the same at 5k and
50k turns (it was 4.1–4.4 s and 10.1–11.3 s). Roost Sessions keep their owner's
whole-history transcript reply, which is a wire format; `hasMore` is derived from
its count.

## Schedule and Preview comment documents

Schedule documents (`schedule-*`) use the same external document owner and lazy
per-document migration as Session documents; `isNativeDocId` covers both, and
`isNativeSessionDocId` selects the Session-only paths (remote store, idle reads,
remote reads and patches through main). A Schedule document holds one definition,
its prompt, message and recent activity, so every process keeps a replica: there
is no history that grows. Each room declares its own Mirror's roots
(`engineDocSchemaFor`), never the Session schema. Write-back walks them with the
Session documents.

Preview comment documents (`preview-comment-*`) are owned the same way and also
kept as replicas: they hold the visual comments of one Session. Only renderers
open them, so the CLI would never reach its lazy migration; instead it imports
every Preview comment document in its legacy store when native mode starts
(the storage inventory lists them, and a published source is skipped).

Legacy agent configuration (`agent-*`) and Machine (`machine-*`) rooms have no
document bodies: their state is Meta records (`getDocMeta`/`upsertDocMeta`), which
native Workspace Meta already holds, and current agent configurations live in the
natively owned Machine Flock. Nothing opens their bodies, so they need no document
owner. Legacy `session-comment-*` documents are not Sessions and stay on the
legacy store.

## Prompt Shortcuts

The owner moved Prompt Shortcuts to the engine on 2026-12-05
([Spec section 9](../../specs/native-engine-cloud-e2ee.md)). Their rooms keep
their legacy ids and streams:

| Room                                         | Kind          | Remote                                          |
| -------------------------------------------- | ------------- | ----------------------------------------------- |
| `<ws>:shortcut-index`                        | Flock         | its stream, encrypted in an encrypted workspace |
| `<ws>:shortcut:<body>`                       | Loro document | its stream                                      |
| `shortcut-local:<ws>:<user>` (outbox ledger) | Flock         | never: a skip route                             |
| `shortcut-working:<id>` (working copy)       | Loro document | never: a skip route                             |

`isNativeShortcutFlockDocId` and `isNativeShortcutDocId` add them to the owned
ids. With the switch on, `PromptShortcutProvider` runs the same
`LocalShortcutStore` and `PromptShortcutRuntime` over a repo whose every room is
an engine replica through main (`lib/prompt-shortcut-native.ts`); it opens no
IndexedDB and no Streams connection. The runtime's remote is the engine: an open
room is live, `sync` is a bounded pull (`syncShortcutRoom`) so a save builds on
the revisions the remote holds, and a save counts as published once the engine
has committed it, because the engine owns the upload. Local workspaces keep no
remote, as before.

Main checks every request (`authorizeNativeShortcutRoom`): a ledger is only its
own member's, and in an encrypted workspace the index and bodies are written
only with the write role, so a Guest's commit is refused even if the renderer
allowed it. Every room a window opens or writes is recorded in the migrations
room, because the engine has no room listing and write-back needs the list.

**Migration.** The member's legacy IndexedDB store, when it exists, is replayed
through main as ordinary writes (`replayLegacyShortcutStore`, the
`native-legacy-backlog` replay with Shortcut ports). The store keeps no
confirmed version the engine could trust, so everything is replayed; an
operation the engine already holds merges as a no-op. Progress is the engine's
and a write-back resets it, and a window on the legacy path marks the store
used, so edits made while the switch was off are replayed again. An encrypted
workspace's unpublished edits arrive this way too: they are in the replayed
ledger, and the runtime publishes them from the engine.

**Write-back.** The legacy store is a renderer's, so the daemon cannot write it.
On write-back the daemon writes one handoff per member that has a ledger,
`<data dir>/native-repo/shortcut-handoff/<sha256(workspace \0 user)[0..40]>.json`:

```json
{
  "v": 1,
  "workspaceId": "…",
  "userId": "…",
  "flocks": [{ "id": "…", "file": "<base64 Flock file>" }],
  "docs": [{ "id": "…", "snapshot": "<base64 Loro snapshot>" }]
}
```

It holds the shared index and bodies, every working copy and that member's
ledger. Only the daemon writes it, atomically (temporary file and rename) with
owner-only permissions. With the switch off, `PromptShortcutProvider` asks main
for its member's file (`readShortcutHandoff`, a file read that starts no
engine), merges it into the store before the ledger opens, then asks main to
remove it (`ackShortcutHandoff`), which happens only if the file's SHA-256 still
matches what was read. Flock and Loro imports are idempotent, so a crash before
the removal merges the same file again and creates no Shortcut twice. An
encrypted workspace writes back when Shortcut rooms are recorded even with
nothing pending upload, because the ledger never uploads.

## Code Collab file index

A Session's file index `<ws>:fi:<session>` and its signal `<ws>:fis:<session>`
are owned by the same switch (`isNativeFileIndexFlockDocId`), as the owner decided
on 2026-12-05 ([Spec section 9](../../specs/native-engine-cloud-e2ee.md)).

- **Daemon writes.** The daemon publishes through `repo.openFlockDoc` as before.
  Its replica (at most the file index budget) commits to the engine room through
  the external Flock owner.
- **Renderer reads without a replica.** A renderer never opens or commits these
  rooms as Flock replicas; main refuses both. It reads through
  `observeFileIndex`: main pulls the room once, bounded, and sends its rows and
  then changed rows (`observeNativeFlockRows`). The renderer keeps only the
  projection (`lib/code-collab-file-index-native.ts`) and builds it with the
  same functions as the legacy reader.
- **Encrypted workspaces.** The room follows its Session's read rules.
- **Catalogues.** The rooms never enter the document catalogue (`e`/`m`). The
  repo still registers them in the Flock registry with `expiresAt`, as the legacy
  path and Web do, because the daemon passes the same `flockDocRetentionMs`.
- **Retention.** The streams keep their 180-day `Stream-TTL` from the route
  table. Locally, the engine's room expiry (`setRoomExpiry`, capability
  `room_expiry`) is set once per room per process on the daemon's first commit,
  with the same TTL:
  - the room expires 180 days after its last change;
  - a room with rows still to upload never expires;
  - an engine without the capability keeps the room, as before.
- **Migration and write-back** are those of every owned named Flock: the CLI
  imports each one in its legacy inventory, and write-back merges each one the
  Flock registry lists.

## Today pages

Today pages (`today-<user>-<date>`, stream `<ws>:td:<user>:<date>`) are engine
replicas in the renderer, as the owner decided on 2026-12-05
([Spec section 9](../../specs/native-engine-cloud-e2ee.md)).

- **Editing stays in the renderer.** Lexical, the LoroText binding, the cursor
  and the `UndoManager` keep working on the page's Loro document. The engine
  delivers remote changes as imports, so undo and redo cover only this device's
  edits, as before. Local commits reach the engine on loro-repo's persistence
  path.
- **Opening a page.** A page's room is created locally when a page is opened, but
  nothing uploads until there is content. Joining is immediate, because the
  engine already pulled the room when it was opened.
- **Routing.** The room keeps its document id, so the encrypted AAD is
  unchanged. Its stream needs the SDK route rule with a fixed-length tail
  (`route_tail`), because `{rest}` cannot turn the dash between user and date
  into `:`. An encrypted workspace's engine owns Today pages only while it
  advertises `route_tail` (`ownsTodayPages`). Until then they stay on the legacy
  path everywhere: in the renderer's owner, its backlog replay, main's admission
  and the CLI's import. So an engine never uploads a page to a wrong stream.
  Local workspaces have no remote and always use the engine.
- **Access.** In an encrypted workspace a write needs the write role. Every
  member reads every member's page, as on the legacy path.
- **Migration.** The CLI imports every Today page in its legacy store when native
  mode starts, as for Preview comments. A renderer imports its own replica of a
  page on first open. Encrypted unconfirmed edits are replayed through main.
  Write-back is that of every owned document. Web and mobile keep the legacy path
  and read the same bytes.

## Workspace Meta

[`native-workspace-meta.ts`](../../packages/shared/src/node/native-workspace-meta.ts)
keeps one observation per workspace per process and projects only changed keys
into rows. It implements loro-repo's incremental external metadata adapter
(`loro-external-metadata-v2`), so every existing `repo.getDocMeta` / `upsertDocMeta`
/ `watch` caller keeps its API:

- reads come from the indexed in-memory view;
- each command reads only its own keys or prefixes with `flockReadMany`, then writes
  with `flockBatchConditional` against that read set (a conflict re-reads, at most
  four times), and resolves after the observation has delivered the commit;
- updates carry only changed rows to the controller and the UI event bus.

The daemon passes the adapter to `LoroRepo.createWithExternalMetadata` and joins no
legacy Meta room. Its recovery treats local external Meta as ready while still
sweeping independent Session rooms. The renderer bootstraps document metadata
using the Repo's projected rows, not a legacy Meta Flock. It accesses them
through an IPC adapter
([`providers/native-workspace-meta.ts`](../../packages/components/src/providers/native-workspace-meta.ts)).
The four CLI helpers that scanned the raw Meta Flock read `repo.listDoc()` in this mode.

## Migration from legacy replicas

Every native room (Meta and each owned named Flock document) uses the legacy key
layout unchanged and migrates with the same `importLegacyRoom` step. Each legacy
replica is a
_source_: the CLI SQLite store (`cli-sqlite`) and each renderer IndexedDB store
(`renderer:<db>`). For each source:

1. **Freeze.** In native mode the source's legacy Meta is never opened for writing,
   so its export is final.
2. **Import.** The complete Flock JSON export (tombstones, clocks, unknown fields) is
   merged with `importRoomState` (no outbox). Flock is LWW per key, so importing a
   stale or repeated source cannot override newer native state.
3. **Verify.** Bounded pages compare every legacy key's state. Keys that differ are
   imported once more and re-read: an older record cannot change a key that holds
   a newer register, so a changed key proves an incomplete import.
4. **Publish.** A marker `['meta', source]` in the `lody-migrations` Flock room ends
   that source's migration; startup skips published sources.

This is the room-level step a workspace import also needs (merge an exported room
into an existing workspace), so the general export/import feature can call
`importLegacyMeta` per room rather than adding another framework.

Turning the flag off writes native state back. Native mode leaves a
`native-meta-published` file beside the CLI SQLite store. A legacy-mode daemon that
finds it merges the native room's complete export (`exportFlockRaw`, with clocks
and tombstones) into its legacy Meta Flock and named Flock documents, and every
owned document's body into the legacy store. The documents are those with a
migration marker plus every owned id in the merged directory, because a Session
written only through renderer patches has no marker. It then clears every
migration marker, of every source, and removes the file. Renderers receive the
merged catalogue over the existing local data plane. Because the markers are gone,
enabling the flag again re-imports every replica, the CLI's and each renderer's,
including edits made while the flag was off: a renderer asks main
(`needsLegacy`) instead of remembering its import locally.

A never-enabled profile has no marker and neither creates the engine directory
nor launches a host. A marked profile can restart the host for write-back. The
daemon publishes the legacy Repo only after write-back and SQLite persistence
succeed. The renderer's local workspace bootstrap also waits for the marker to
clear before opening its legacy replica. Missing engine storage or a write-back
error retains the marker and refuses the stale workspace, so the next start can
retry.

An encrypted workspace switched off runs legacy at once. If its namespace still
holds rows not yet uploaded (`nativeEncryptedPendingUpload`), or the CLI imported
its replica (the marker file), the daemon writes the engine's state back into
its legacy replica. The engine counts pending rows per remote, so a namespace
whose content remote was never configured (a first native start offline) would
read as empty: the attachment keeps a local row in the never-synced migrations
room until the first configuration, and while it is there the namespace counts
as holding unuploaded rows. A missing Meta room is skipped. Meta and owned Flocks merge by clock, and a document is
written only when the engine holds operations the replica lacks. The legacy
client then uploads them. The rows also stay in the namespace, so a later start
repeats the check without growing the replica. The start-up log names the
backlog per remote (counts, health, last error with URL queries removed, and
blocked rooms as a hash of their id). Limit, approved by the owner on
2026-12-03 ([Spec](../../specs/native-engine-cloud-e2ee.md)): the backlog may
hold rows the desktop's writer wrote, which the daemon's legacy client then
uploads under the machine's signature. Nothing is started where the engine was
never used.

## Encrypted workspaces

Each platform has its own engine directory (`nativeRepoDataDir(platform)`). An
encrypted workspace's namespace is registered as encrypted before its first room
exists, so every Meta, Flock and Loro room is created encrypted. Local migration
markers stay plaintext and are routed off the remote.
[`attachNativeEncryptedWorkspace`](../../packages/shared/src/node/native-encrypted-workspace.ts)
then, after the caller's content-open admission:

1. finishes a pending wipe if one is recorded, then opens a fresh namespace (the
   caller passed admission again, which is a new pairing);
2. registers this process's keyring writer for the namespace, installs keys through
   core's `EngineKeyringSync` (the caller's `syncKeyring`), sets the encrypted
   snapshot policy (writers only, 30 s quiet, 1 MiB minimum, 4 MiB forced) and
   registers the content token with its expiry;
3. configures the `e2ee-content` remote: the bucket and gateway from the content
   token, `aadDomain: lody-e2ee:<genesis>`, and the Lody route table, so rooms map to
   the same `<base>/ds/<bucket>/<ws>:s:<id>` streams legacy clients use.

Opening never waits on the network. The engine persists the remote, and each
install (attach, refresh or reconnect) configures it until a content token is
issued; offline edits stay queued meanwhile. The host connection stays up while
the network is down, so no reconnect follows the network's return. An
unconfigured remote is therefore retried on its own backoff from 1 s, doubling to
30 seconds, until it is configured or the attachment closes: until then nothing
uploads or pulls, so a longer cap held offline writes for minutes after the
network returned. A refresh restarts the backoff. Desktop main logs the first
failed attempt and every tenth (`content remote not configured yet`). A failed
key install (the account not open yet) no longer fails the attachment, so
admission does not send a window to the legacy path for its whole run: the
writer stays pending as after a host restart, the install is retried on the same
backoff and on every refresh, and a write waits for the writer like any write in
a restart window (`NATIVE_WRITER_WAIT_MS`). The engine refuses a write whose
writer is not bound on this connection, so a write past that wait fails visibly,
as an encrypted send does while the account cannot sign. Main logs the first
failed install and every tenth (`engine keys not installed yet`). A daemon start
that still has to import its replica writes under that writer too, so with the
keys not installed it defers instead (`NativeMigrationDeferredError`): that start
stays on the legacy path and a later one migrates, as when the content bucket is
not known yet. A migrated workspace opens without writing.

The engine answers reads from its local copy, so a room only another device wrote
reads empty until something pulls it. Once the remote is configured, the
attachment holds room interest in Meta, the Workspace Flock, the Schedule registry
and (on the daemon) its own Machine Flock (`nativeLiveRooms`), which keeps them
replicated while nothing observes them. Every other room is pulled on its first read
(`syncNativeColdRooms`), bounded at 5 s:

- the first observation of a Meta, Flock or Loro room in a process, before its
  first snapshot, after which the live observation keeps it current;
- every remote Session port (`createNativeRemoteHistoryPort`), because the daemon's
  idle reader has no observation.

A failed or timed-out pull reads local state and is retried by the next read. So
loro-repo's `firstSyncedWithRemote`, which an external owner resolves on open,
follows a pull attempt rather than an empty local room. An offline cold read
still sees only local state.

Live rooms read their remote over the engine's default WebSocket transport. When
`LODY_LORO_STREAMS_WS_ENABLED` is set and not `1`/`true`
(`isNativeLoroStreamsWebSocketEnabled`), each install also selects SSE with
`setLiveTransport`, so the switch that turns WebSocket off for the JS clients turns
it off here too. Desktop main uses the value it hands the embedded daemon, because
both share the namespace on one engine.

The keyring, snapshot policy and live transport live in engine memory, so they are reinstalled on
every reconnect (host restart or build handoff). Until that reinstall, the engine refuses
a local write to an encrypted room that names this process's writer
(`WRITER_NOT_BOUND`), because only the connection that installed a seed may write
as it. The attachment therefore tracks whether its writer is bound
(`setNativeWriterState`). Every write that names the writer goes through
`withNativeWriter`: it waits, bounded at 30 s, until the writer is bound, and on a
`WRITER_NOT_BOUND` refusal it waits for the next install and writes again. A
streamed turn or a renderer patch in a host-restart window therefore lands once
the seed is back, instead of failing. A read-only or retired writer has no seed to
wait for and fails at once. `refresh()` reruns the install
for the Spec's notification table. Daemon and main share the namespace, and each
installs its own writer. The engine seals a writer's rows only for the connection
that installed its seed (K1), so every local write names this process's writer
(`nativeWriteOptions`). A replica's local edits are imported with
`enqueueOutbox` (`nativeLocalImportOptions`); without it the engine marks them
synced and never uploads them. The writer that may write registers its token at
a higher priority, so an append never uses a read-only token.

When the engine holds a room it cannot open yet (an unknown key, or a writer the
installed ledger does not admit, because the Streams data arrived before the
ledger), `onOpenPending` asks the caller for the same spaced, single-flight
catch-up a key-pending JS frame gets. The daemon calls `contentCatchUp.pending()`;
main calls `nativeCatchUp`, which ingests the ledger and receives keys. Both end
in the notification table's reinstall. Forged frames (`invalid_frame`) never
trigger it.

Credential-confirmed member removal calls `wipe()`, which removes the remote and
then drops the namespace. The drop also clears the namespace's keyring, writer
bindings and keyring participants, and any connection may send it. A separate
`keyringClear` is refused to a connection that never configured the namespace while
another process still does, so the wipe does not use one (loro-repo #351). Device revocation follows owner
decision A (2026-11-22). It always retires the revoked writer, and it also wipes
when no other identity of this installation is still current
(`removeNativeLocalIdentity`). The namespace is shared, so a wipe triggered while
the other identity is still current would destroy that identity's data and its
unuploaded rows. Keeping the namespace after the last identity is revoked would
leave decrypted content on a lost or stolen computer.

Each attaching process records its writer in the engine data directory
(`nativeLocalIdentities`): main records `personal:<key>`, the daemon records
`machine:<key>`. A recorded entry is only a candidate. Whether its device is
current (an admitted device of an active member) is decided against the revoked
process's own verified ledger:

- the daemon reads `executionLedger()`;
- main reads its host's `keyDeliveryTarget`, inside the removal's account turn,
  before the workspace closes.

Each process decides only for its own identity, so neither needs the other's
custody or ledger. The decision runs under a machine-wide file lock and removes
the revoked entry in the same step. If both identities are revoked, the later
decision therefore no longer finds the earlier one's entry and wipes, even if its
ledger has not yet ingested the earlier revocation. An unknown entry counts as
current, so a decision fails toward retiring rather than wiping. A wipe drops the
registry with the namespace. With the host unreachable (removal while it is down),
`wipeNativeNamespace` finishes the drop as soon as the connection is back. The
pending-wipe marker (`nativePendingWipeMarker`) lives in the engine data
directory, beside the namespace. The daemon writes it as soon as
the removal is recorded. A removed workspace never attaches again, so the
daemon's start-up refusal (`finishPendingNativeWipe`) finishes an interrupted
wipe; only a completed drop clears the marker.

The daemon attaches through `CliE2eeWorkspaceLegacy.attachNativeEngine`. It runs
only in the cloud composition, with `LODY_NATIVE_WORKSPACE_META=1` and
`LODY_NATIVE_E2EE=1`. Its writer is `machine:<signing public key>`, and the seed
reaches the engine only through custody's purpose-limited `withEngineSeed`.
Content-token refusals go to the same credential-failure handler as Streams
tokens, and the install reruns after every verified background refresh.

On the desktop, main attaches on the first native request a window makes while it
holds the workspace's E2EE reader lease
([`native-encrypted-access.ts`](../../apps/electron/src/main/services/native-encrypted-access.ts)).
Its writer is `personal:<signing public key>`, and the desktop host's
`syncEngineKeyring` installs the seed through the same `withEngineSeed`. The host
reports every successful key round and ledger ingest, and main then reinstalls.
When the last reader leaves, main stops reinstalling. Each Session document request
is checked with the shared
[`session-visibility.ts`](../../packages/shared/src/session-visibility.ts) rules,
the same functions the renderer lists and edits Sessions with: reads need the
Session to be visible, writes need it to be editable (`isSessionEditableToUser`)
and a device the verified ledger lets write (a non-Guest member). A Preview
comment document follows its Session. The inputs are the Session's Meta row, its
parent, and the host's verified sharing view for its machine; the machine's owner
is the view's verified owner membership compared with this device's, never a Meta
field, which any writer can set and a paired machine leaves empty
([`native-session-read.ts`](../../apps/electron/src/main/services/native-session-read.ts)).
Every request is fenced by the workspace's access generation
([`native-views.ts`](../../apps/electron/src/main/services/native-views.ts)): a view
is registered only after it is established and only if access was not lost
meanwhile, and a reply started before a loss is discarded. Once the removal receipt
is durable, `removeLocalWorkspace` closes the workspace's views, then retires
main's writer or drops the namespace. Main's first connection finishes any pending wipe
(`finishPendingNativeWipes`). The renderer tries native Meta for protected
content too. A window without a lease, or an attach that fails, stays on the
legacy path, so the switch never blocks opening a workspace.

Each client and namespace registers one token provider, because the client
replays registrations and cannot remove one. It serves the current attachment's
tokens, and a closed attachment (an account switch or a wipe) serves none.
The engine asks the matching connections in rank order, and a provider that fails
(throws, drops or times out) passes the request to the next one (loro-repo
#350). A closed attachment's provider throws, and a revoked device's token request
fails with its revoked credential, so another process on the same host still
serves the namespace. The client sends one rule per connection, the union of its
domains at its highest priority, so a role change cannot lower a registered
priority. That only matters when two different members share one host and one is
downgraded: the personal device and machine identity of one installation
normally belong to the same member and change role together.

The daemon imports its legacy encrypted replica when the engine first opens the
workspace. What the legacy remote confirmed (each stream's cursor lower bound,
`cliLegacyConfirmedVersions`) imports as synced; the rest is queued under the
daemon's machine writer, exactly what the legacy client would have uploaded
next, so a write made offline or refused reaches other devices once the remote
accepts it, and nothing already confirmed is re-signed. A stream with no cursor
was never synced and is queued whole. Cursors are keyed by the content bucket,
which is read at each lookup: the live token's, or before the first token the one
encrypted bucket the replica's own cursors recorded. When neither is known, no
lookup guesses (`LegacyConfirmationUnavailableError`): the daemon attaches
nothing and runs that start on the legacy path, migrating on a later start, and a
desktop window retries its replay until the bucket is known.

A desktop window replays its own legacy replica's backlog through main
(`replayRendererLegacyBacklog`): main still refuses the replica as an import,
and an encrypted desktop has no local plane to the daemon. `replayLegacyBacklog`
cuts each room the same way and sends what is unconfirmed as the window's
ordinary writes: Meta rows as metadata commands, named Flocks and Schedule or
Preview comment documents as their usual commits. Every Session waits for a
completed pull (`sessionVersion` reports it; a stream the remote does not hold
completes empty), and one the legacy remote confirmed also until the engine's
version covers that, so a turn never lands ahead of, or repeats, the history it
followed; then new
turns, new permission answers on existing turns (`respondPermission`, never a
whole-turn replacement), receipts, and queued inputs that have not become turns
are sent as checked patches. Other changes to existing turns are left as they
are and counted. Main applies its Session write rules and
`authorizeSessionPatch`, and queues under the desktop writer.

Each item is replayed, refused for good, or deferred. Only a recognized refusal
is final (`isPermanentReplayRefusal`: main's Session or patch rules, an invalid
write, a refused metadata command, a deleted Session); anything else is retried.
While items are deferred and the window is open, `replayLegacyBacklogUntilDone`
runs again as soon as the content remote replicates (`waitForContentRemote`), or
after a backoff bounded at five minutes; a retry covers only the rooms the
previous round deferred (`deferredScope`). A round that defers nothing settles
`replica-done`, after which no start reads the replica's documents. A confirmed
Session the remote no longer holds, or Meta marks deleted, is refused as
`session_deleted` instead of waiting forever. Settled items are kept per renderer
source in the migrations room (`readLegacyBacklogProgress`), so a write-back
resets them with every other marker and a later enable replays what the replica
holds then. A window that opens the replica on the legacy path (switch off, or
a refusal) first records that in local storage (`markLegacyReplicaUse`); the
next replay on the engine then asks main to restart (`beginLegacyBacklog`
`restart`, `resetLegacyBacklogProgress`) and reads the whole replica again, so a
"done" from before those writes is not trusted. The mark is cleared after a
complete replay unless another legacy use was recorded meanwhile. Main lets one
window of a replica replay at a time. Limits: the Meta
edits are replayed with the replay's timestamp (see the Spec), and a replica
that never synced a document and has no configured gateway counts all of its
Meta as unconfirmed.

Limit: content tokens are per remote, not per writer; the gateway checks only
the token's scope today, and per-writer tokens become an SDK gap if the host ever
enforces submitter = signer.

## Plaintext cloud workspaces

Plaintext (non-encrypted) cloud workspaces run on the same native core behind
`LODY_NATIVE_WORKSPACE_META=1` (phase 2 of the
[native engine cloud/E2EE Spec](https://github.com/LodyAI/Lody/blob/main/specs/native-engine-cloud-e2ee.md);
`LODY_NATIVE_E2EE=1` remains separate for encrypted workspaces).
[`attachNativeCloudWorkspace`](../../packages/shared/src/node/native-cloud-workspace.ts)
registers the namespace as `plaintext` (failing closed if already registered
encrypted), marks it cloud-synced so local replica imports enqueue to the outbox
without a keyring writer, sets the plaintext snapshot policy (5 s quiet, zstd),
registers the in-memory Streams token provider, and configures the `cloud-streams`
remote (`LORO_STREAMS_BUCKET_ID`, `encrypted: false`, Lody route table excluding
local-only Prompt Shortcut prefixes) only after the first valid
`/api/loro-streams/token` grant succeeds (retrying on a 1 s–30 s backoff when
offline).

On the daemon, `LoroDocumentManager.create` attaches plaintext cloud workspaces
using `options.streamsTokens` and migrates legacy SQLite state split by
`cliLegacyConfirmedVersions(..., () => LORO_STREAMS_BUCKET_ID)`; switching the
flag off writes unuploaded native state and Prompt Shortcut handoffs back into
the legacy SQLite replica and cloud handoff directory. On the desktop, Electron
main admits plaintext cloud workspaces via
[`native-cloud-access.ts`](../../apps/electron/src/main/services/native-cloud-access.ts)
(refusing any workspace with an E2EE identity, classifying online via
`/api/loro-streams/token`, caching the classification and Convex visibility
snapshot for offline restarts, and revoking views on account switch or 401/403),
enforces the same `session-visibility.ts` rules on Session and Preview comment
reads and writes, and refuses raw renderer imports so the renderer replays its
unconfirmed IndexedDB backlog through `replayRendererLegacyBacklog`.

## Desktop native Roost sessions

When the connected native engine host advertises `roost_v04` and `roost_sync`
(`nativeWorkspaceMeta.roostSupported`), desktop renderers read, write, and observe
Roost-backed Sessions (`historyBackend === 'roost'`) through Main IPC
([`native-workspace-meta-ipc.ts`](../../apps/electron/src/main/ipc/services/native-workspace-meta-ipc.ts))
over the shared [`RepoRoostNativeClient`](../../packages/shared/src/node/native-roost-client.ts)
and [`NativeRoostSessionHandle`](../../packages/shared/src/node/native-roost-session.ts),
rather than maintaining a browser IndexedDB Roost replica.

- **Admission and backend verification (`admitRoostSession`)**: validates the
  `sessionId` against `RoostSessionId` (blocking `:`, `\0`, and `comment-*`),
  admits the workspace (local, plaintext cloud, or encrypted), enforces
  `assertNativeWriteAllowed` on all write IPCs (`upgradeRequired` throws
  `e2ee_upgrade_required` before `!mayWrite` throws `native_doc_write_denied`),
  and verifies Session visibility/editability via `authorizeNativeSessionAccess`.
  When local Meta lacks the row, holds a local tombstone, or has an unset
  `historyBackend`, main first checks authoritative SQLite state via
  `readDocFresh`. In cloud and encrypted workspaces, if SQLite still cannot
  confirm the backend, main pulls the `meta` room before deciding: a failed pull
  throws the retryable `native_roost_meta_unpulled` rather than a permanent
  mismatch, and only a completed pull whose `readDocFresh` row is missing,
  deleted, or non-Roost throws `native_roost_session_mismatch`.
- **Author identity and desktop seeds**: `roostAcceptUserTurn` derives
  `expectedUserId` strictly in main from the admitted account or local snapshot.
  Account-scoped 32-byte Ed25519 Roost author seeds stay in main (`0o600` files
  under the native engine data directory) and are never exposed to renderers.
- **Bounded caching, view buckets, and teardown**: main caches at most 128
  `NativeRoostSessionHandle` entries in an LRU map keyed by
  `(workspaceId, accountScope, sessionId)`, protecting entries with
  `inFlight > 0` or `activeObserverCount() > 0` from eviction. Live
  subscriptions (`roostObserve`) run under `NativeViews` bucket `roost` (limit
  64 per window), isolate all `sender.send` pushes, and emit
  `{ observationId, invalidated: true }` on `nativeWorkspaceMeta.roost` when
  invalidated. Workspace access loss (`onNativeAccessLost`) closes all cached
  Roost handles and `RepoRoostNativeClient` adapters for that workspace and
  prunes unreferenced in-memory seed entries; single-window detach
  (`onNativeSenderWorkspaceClosed`) fences and invalidates only that window's
  views and in-flight calls.
- **Legacy browser Roost IndexedDB replay**: `replayRendererLegacyBacklog` runs
  a strict three-phase pass — **Meta / Flocks / non-Session Loro docs → shared
  browser Roost IndexedDB (`lody-roost-replica-v2:*`) → Loro Session docs (`mq`,
  receipts, Loro history)** — so offline Roost turns land before Loro `mq`
  deduplication queries `hasTurn` (`roostSync` + `roostReadTurns`, converting
  transient scope/unpulled/read errors into retryable `native_roost_pull_incomplete`).
  Because browser Roost IndexedDB is shared across all windows of a workspace
  (no `windowId`), Phase 2 claims an independent workspace-level source
  (`formatRendererRoostSource`: `renderer:roost.<sha256>`) and tracks legacy
  toggle-backs through `markLegacyRoostUse` separately from per-window Loro
  `markLegacyReplicaUse`. Multiple unconfirmed `state:` records for the same
  `businessId` collapse to the latest update without overwriting already-resolved
  remote system proposals, and only confirmed deleted or non-Roost sessions
  (`session_deleted` / `native_roost_session_mismatch`) settle `'refused'`.

## Slices and budgets

| Slice    | Content                                                                                               | Product-line budget   |
| -------- | ----------------------------------------------------------------------------------------------------- | --------------------- |
| 1 (this) | Host, shared connection, observation, Meta adapter, migration, daemon/main/renderer wiring, packaging | 1,500 (actual ≈1,300) |
| 2        | Write-back on flag-off                                                                                | 400 (actual ≈60)      |
| 3        | Workspace catalog (`wf`) on the same lifecycle                                                        | 600 (actual ≈390 net) |
| —        | Switch to the released SDK packages when loro-repo #290/#308 ship                                     | manifests only        |
| 4        | Machine Flock (`mf`) and schedule registry (`sr`)                                                     | 800 (actual ≈40)      |
| 5        | Session Loro documents through the external document owner                                            | 700 (actual ≈490)     |
| 6        | Paged Session directory; reopen from retained bytes plus ops since its version                        | 400 (actual ≈140)     |
| —        | Cold 100k-turn opens: owner decision pending (segmented history or SDK transfer work)                 | to be sized           |
| 10       | Daemon reads idle Sessions from the engine; replicas only for running Sessions                        | 300 (actual ≈160)     |
| 11       | Automation, schedule, `session history` and `observe` reads on the same port                          | 250 (actual ≈140 net) |
| 12       | Schedule documents (`schedule-*`) on the same owner                                                   | small (actual ≈20)    |
| 13       | Preview comment documents (`preview-comment-*`) on the same owner                                     | small (actual ≈30)    |
| —        | Legacy agent/machine rooms: Meta records only, covered by slice 1; no document owner needed           | none                  |
| —        | Cloud replication of native rooms (needs remote Meta design)                                          | separate proposal     |

## Performance

**Today page open** (300 lines, `LODY_NATIVE_META_BENCH=1`, Linux x64, 200
samples): engine replica p50 7.1 ms, p95 21.5 ms; legacy store p50 8.1 ms,
p95 36.6 ms. The legacy side is loro-repo's filesystem storage, not IndexedDB.
The engine side opens over a second connection without Electron main's IPC hop,
which adds one structured clone of the page's bytes.

Linux x64, Node 26.13.1, release engine from loro-repo `0fa4fb92` (identical
to the build measured before #306/#307 merged). One host process; the daemon-side repo and a second
connection (standing in for main) share it. Synthetic legacy Meta: three registers
per document; half the documents are soft-deleted and a third have a tombstoned
field. 20 warm-up and 200 measured samples; milliseconds.
Reproduce with `LODY_NATIVE_META_BENCH=1` on
[`native-workspace-meta.benchmark.test.ts`](../../packages/shared/tests/native-workspace-meta.benchmark.test.ts).

| Docs (registers) | Operation                                                       |   p50 |   p95 |   p99 |
| ---------------: | --------------------------------------------------------------- | ----: | ----: | ----: |
|        10k (33k) | `getDocMeta` (product read)                                     | 0.004 | 0.007 | 0.034 |
|      100k (333k) | `getDocMeta` (product read)                                     | 0.004 | 0.006 | 0.013 |
|              10k | bounded engine read (`e` key + `m` prefix)                      | 0.589 | 0.872 | 1.050 |
|             100k | bounded engine read                                             | 0.604 | 0.865 | 1.077 |
|              10k | single-field `upsertDocMeta` (read, conditional write, visible) | 1.306 | 2.214 |  42.6 |
|             100k | single-field `upsertDocMeta`                                    | 1.995 | 2.907 | 504.7 |
|              10k | write → other connection's repo event                           | 3.506 | 4.705 |  49.2 |
|             100k | write → other connection's repo event                           | 4.356 | 9.858 | 512.1 |

Startup load (open plus paged initial view) takes 332 ms at 10k and 3,413 ms at
100k; it is the one path proportional to catalogue size, because the UI lists
every document. One-time migration takes 0.8 s and 19.0 s. The write p99 tail
grows with the room and is not caused by Lody: it matches the engine's periodic
whole-room auto-compaction inside the write path, an SDK follow-up.

Owned named Flock documents, same machine and method (milliseconds; open = new
repo plus loaded replica; write = `put` plus committed `persistFlockDocNow`;
update = write until the other connection's replica shows it):

|   Rows (file) | Operation |  p50 |  p95 |  p99 |
| ------------: | --------- | ---: | ---: | ---: |
|   24 (0.6 KB) | open      | 1.69 | 2.78 | 6.27 |
|            24 | write     | 1.00 | 1.68 | 3.57 |
|            24 | update    | 0.66 | 1.69 | 3.18 |
|  524 (4.4 KB) | open      | 3.84 | 4.91 | 5.95 |
|           524 | write     | 0.96 | 1.75 | 12.2 |
|           524 | update    | 0.62 | 1.54 | 9.39 |
| 5,000 (37 KB) | open      | 10.2 | 21.9 | 24.9 |
|         5,000 | write     | 0.94 | 1.22 | 76.0 |
|         5,000 | update    | 0.93 | 1.58 | 84.1 |

Session documents: synthetic histories written with the real `HistoryWriter`
(alternating 200-character user turns and 1,500-character assistant turns);
milliseconds. _Raw export_ is one `exportLoroRaw` through a second connection;
_append visible_ is `appendTurn` plus the committed barrier until the other
replica shows the turn (50 samples after 10 warm-ups). Reproduce with
`LODY_SESSION_LOAD_BENCH=1000,10000,100000` on
[`session-doc-load.benchmark.test.ts`](../../packages/shared/tests/session-doc-load.benchmark.test.ts).

|   Turns | Snapshot | Raw export | Append visible p50 / p95 / p99 |
| ------: | -------: | ---------: | -----------------------------: |
|   1,000 |   0.4 MB |        8.4 |               2.2 / 3.4 / 10.0 |
|  10,000 |   3.8 MB |       78.6 |                2.0 / 3.6 / 4.1 |
| 100,000 |  38.5 MB |        877 |               2.0 / 4.4 / 10.1 |

Appending is within the 50 ms target at every size.

First screen: the renderer's real composition (`createConversationSession`) until
the view is ready with its tail hydrated, then a lease on the latest 50 turns,
with idle passes run as soon as they are scheduled. _Load_ is the in-process
import (legacy) or `openPersistedDoc` through the native owner on one host
connection; _reopen_ is the same repo after `unloadDoc`. Milliseconds, total
(load + view + last 50). Reproduce with `LODY_SESSION_FIRST_SCREEN_BENCH=1000,10000,100000`
on [`session-first-screen.benchmark.test.ts`](../../packages/components/tests/session-first-screen.benchmark.test.ts).

|   Turns | Legacy, whole directory | Legacy, paged | Native cold, whole | Native cold, paged | Native reopen, paged |
| ------: | ----------------------: | ------------: | -----------------: | -----------------: | -------------------: |
|   1,000 |                      82 |            33 |                 86 |                 35 |                   20 |
|  10,000 |                     246 |            23 |                480 |                167 |                   35 |
| 100,000 |                   4,793 |           331 |              5,654 |              1,579 |                  197 |

The paged directory meets the 200 ms target everywhere except the 100k cold
opens. Their cost is loading the whole document: a 104 ms import plus about
220 ms of first reads for legacy; for native, 1.5 s, of which the engine
re-encodes the snapshot (about 600 ms), base64 JSON transfer and decoding take
about 250 ms, and the import the rest. A reopen in the same process asks only for
newer ops. The SDK framer fix (`lody/framer-chunks`) is required: without it the
client recopied its receive buffer per socket chunk, and a 38.5 MB open took
10–12 s.

Remote store (no replica: control roots plus the paged history view),
`LODY_SESSION_FIRST_SCREEN_PATHS=remote`; _cold_ follows a host restart, so it
includes launching the host and opening the namespace. Total ms: 1,000 turns 82
cold / 9 warm; 10,000 turns 34–45 / 8–11; 100,000 turns 304–310 / 11–12. The
renderer's RSS does not grow measurably; the engine host adds about 60 MB for a
loaded 100k-turn room. Launching and connecting to the host take about 196 ms of
the 100k cold open (once per app start).

Three engine costs were removed on the way:

- `lody/compact-by-bytes`: a migrated snapshot stayed update-encoded, and the
  first read after a restart took 6.0 s and 1.18 GB.
- `lody/declared-root-reads`: reading below an undeclared root looks it up through
  the document's shallow value, which registers every container of a freshly
  loaded document (~240 ms at 100k). Session rooms declare `history` as a list
  (`createDocRoom`), and declared roots resolve by type.
- `lody/declared-root-reads`, second commit: re-declaring an identical schema on
  a new connection no longer reloads and revalidates the document.
- The view itself: see below.

ConversationView keeps only loaded rows of a paged reader (holes elsewhere, a
stable sentinel per requested hole), and whole-history loops start at
`loadedFrom`. With an instant reader at 100k turns: open 43 → 1.3–2.6 ms, heap
36.9 → 1.6 MB, and the refresh after each appended turn p50 105 → 1.1 ms (p95
124–136 → 1.3–2.2 ms); the refresh had rebuilt every position on each append.
With the sparse view, the legacy path's 100k first screen is 219 ms and the native
replica's reopen 48 ms.

Daemon reads of idle Sessions (`LODY_DAEMON_IDLE_BENCH=4x50000`, four 50k-turn
Sessions, 19.2 MB snapshot each). Before: each read opened a replica that the
daemon cache retained. After: engine reads.

| Per Session                     | Replica (before)       | Engine (after)       |
| ------------------------------- | ---------------------- | -------------------- |
| Status snapshot, cold           | 580–715 ms open + ~1 s | 208–257 ms           |
| Status snapshot, warm           | ~1 s (whole directory) | 6.1–6.3 ms           |
| Latest 50 directory rows (list) | —                      | 2.9–3.6 ms           |
| Latest turn body                | 0.2–0.8 ms             | 0.8–1.3 ms           |
| Daemon RSS, all four            | +254 MB                | +0.6 MB              |
| Engine host RSS, all four       | +118 MB (already warm) | +161 MB (cold rooms) |

The host launch (186 ms) is excluded; cold engine reads are the room load.

Memory with one 100k-turn Session open: the replica adds about 65–90 MB to the
opening process (in-process measurement 87.5 MB), and the engine host 10–15 MB
for a loaded room; RSS deltas below 20 MB are within measurement noise.

## Limits

- Session documents require unreleased SDK branches: binary Loro update
  subscriptions (`lody/loro-doc-updates`), the external Loro document owner
  (`lody/external-docs`), the client framer fix (`lody/framer-chunks`), exports
  since a version (`lody/loro-export-since`), retained reopen
  (`lody/external-docs-reuse`), list-field reads and changed paths
  (`lody/doc-list-read`), size-triggered compaction (`lody/compact-by-bytes`) and
  declared-root reads (`lody/declared-root-reads`). Local builds are used only through an uncommitted
  override.
- The remote store's measurements use one engine connection; the renderer adds a
  main-process IPC hop per read, which the benchmark does not measure, and no
  packaged desktop run exists yet. The daemon reads idle Sessions from the engine
  for the paths listed above; the others still open a replica.
- The engine host unloads least recently used idle rooms past 16 per namespace
  and past 64 MiB of their encoded size (loro-repo #325).
  Twenty idle 20k-turn Sessions read once: host +275 MB with the count alone,
  +140 MB with the budget. A loaded room costs about 4.5 times its encoded size,
  so the default budget can keep about 300 MB of idle rooms resident.
- On Linux glibc the host kept memory freed by unloaded rooms mapped: six 50k-turn
  Sessions read in cycles reached 412–699 MB against a live set of about 312 MB.
  The engine now trims after unloading rooms (loro-repo #326): 337–375 MB, flat
  across cycles. Other allocators were not measured.
- A Meta commit is classified by whether its write was sent. Everything before it
  (opening the observation, the read-set read, a disconnected client) is a certain
  non-commit (`ExternalMetadataNotCommittedError`). An `ENGINE_HANDING_OFF` refusal
  of the conditional batch applied nothing: the commit waits (30 s at most) for the
  connection to the successor and retries. A batch that returned a transaction id is
  committed; after a lost connection it is confirmed by the reload that follows,
  rather than by the old subscription. Only a batch sent when the host dies, with no
  reply, is an unknown outcome, which per the SDK contract latches that repo's
  metadata writes until it is recreated; reads continue.
- No signed installer, real-window acceptance or platforms other than Linux x64
  have been exercised (see Pending acceptance).

## Desktop acceptance (Linux x64)

The built desktop with native Workspace Meta, run through the E2E harness
(`LODY_NATIVE_WORKSPACE_META=1` passes its allowlist; data stays under the run's
`LODY_DATA_DIR`), found faults unit tests could not reach:

- The CLI's and the renderer's connection state both counted health from a
  joined legacy Meta room. With external metadata they now count Meta as joined
  and synced, never join a room, and the renderer runs the first-sync duties
  (capability refresh, first-synced latch) without background eager-sync.
- The renderer's first metadata scan read the legacy Meta Flock outside its
  `try`; it now falls back to `listDoc`.
- Main dropped a window's native views on in-place route changes; only a
  cross-document navigation drops them now.
- Presence reached a renderer only after it joined a room; the data plane now
  has an explicit `subscribe`.
- The host kept the desktop's inherited descriptors open after quit; it closes
  them on start (loro-repo #327).
- After a renderer's follow-up turn, the daemon's replies stayed uncommitted:
  auto-seen writes inside the import of that turn, and loro-repo counted those
  local ops as committed. The baseline now advances by the import's own spans
  (`lody/external-import-baseline`), covered by a daemon test.

### Large Session streaming

Measured on a seeded workspace (3,000 Sessions, one of 50,000 turns), reopening
the desktop from the same copied profile each run: 20 s idle after the large
Session's first screen, then a 64 KB reply streamed as 200 chunks.

| Large Session                  | Before (`d150201c4`) |            After |
| ------------------------------ | -------------------: | ---------------: |
| Idle: renderer long tasks      |         155 / 11.0 s |       22 / 2.3 s |
| Streaming: renderer long tasks |         403 / 55.3 s |       54 / 6.5 s |
| Streaming: renderer read IPC   |  13,507 calls, 29 MB | 69 calls, 0.1 MB |
| Streaming: main event-loop max |               159 ms |            32 ms |
| Renderer RSS after GC          |               600 MB |           659 MB |

Streaming chunks were not the cost: each chunk re-reads only its turn, and those
reads coalesce behind the one in flight. Opening the Session started whole-history
work that re-rendered every whole-conversation consumer (outline, fact table,
configuration sources) per page and per 32-turn chunk, and every append on a
paged view announced a structure change from position 0, which dropped every
derived fact and re-read all bodies. A send also read the whole directory to
order two turns. The fixes and their invariants are in the
[ConversationView rules](../../packages/components/src/lib/conversation-view/AGENTS.md).
Renderer RSS before GC still peaks above 1 GB: the completed fact sweep reads
every body once, and the heap after GC stays near 250 MB.

Memory attribution: idle after startup, before the large Session is opened, the
daemon holds 640–690 MB in every run, its baseline with or without the large data.
The host holds about 123 MB after a fresh start and 240–270 MB once the large
Session has been read and streamed; a host that had also performed the seeding
import held 497 MB. After the large stream the daemon holds 720
MB to 1 GB, from its 50,000-turn replica and the replay below.

The large Session's reply still appeared about 36 s after sending, with the
renderer idle; the rest was the daemon. Measured on its own (the daemon's
`LoroDocumentManager`, 50,000 turns, a cold reopen, legacy and native side by side):

| Daemon, 50,000 turns              |   Legacy | Native |
| --------------------------------- | -------: | -----: |
| Open the Session replica          | 4,241 ms | 781 ms |
| `user-status` write, before       |   145 ms | 650 ms |
| Write plus flush, after the index |     1 ms |   2 ms |
| First id lookup after open        |   158 ms |  1.1 s |

Opening is not slower in native mode. Every `user-status` write scanned the whole
history for copies of the turn, and an assistant entry's first open scanned it for
an id that did not exist yet. Native multiplied that cost: loro-crdt 1.17 serves
every container read about five times slower on a replica loaded with
`LoroDoc.fromSnapshot` (the native feed's form, and legacy's after compaction) than
on one built from updates, and reading the whole state does not warm it. The
writer and the Loro reader now look ids up in one per-document index, so only
its one-time build pays that cost; in the desktop the assistant entry's open went
from 837 ms to 13 ms. Dispatch reads the whole directory on every check; the Loro
reader now caches its rows and seeds the index from a complete read, so only the
first check after opening pays the cold read (862 ms native) and later checks take
about 40 ms instead of about 800 ms. The remaining wait is the scripted agent's: it does not advertise
resume, so the daemon rebuilds the prompt by replaying the whole history (about
18 s); agents that resume skip it.

## Pending acceptance

These checks wait for the real desktop acceptance run:

- macOS: repeat the load/unload cycle above (six large idle Sessions read
  repeatedly, so the byte budget unloads rooms) and record the host RSS per
  cycle. The trim fix applies only to glibc; macOS uses its own allocator.
- A packaged desktop with its main-process IPC hop, on each shipped platform.
- Packaging: the bundled `@loro-dev/loro-repo-engine-linux-x64-gnu` platform
  package carries an older addon. Local runs load the main package's own binary
  first, so they are unaffected; switching to the released packages replaces both.

## Appendix: loro-crdt reads after `fromSnapshot`

For the Loro team. A `LoroDoc` loaded from a snapshot (`LoroDoc.fromSnapshot`
or `import` of snapshot bytes) serves container reads about 5.7 times slower
than the same document built from update bytes, and it stays slower: repeated
passes and a full `toJSON()` do not warm it. Lody meets it because a native
replica, and a legacy replica after compaction, load from a snapshot; before
the history id index, a 50,000-turn status write took about 700 ms instead of
130 ms.

loro-crdt 1.17.0, Node 26.13.1, Linux x64; 50,000 rows, each a map with three
strings and a text (snapshot 8.4 MB, updates 39.7 MB). One pass reads every
row's `id`:

| Load                             |    Load | Pass 1 | Pass 2 | Pass 3 |
| -------------------------------- | ------: | -----: | -----: | -----: |
| `LoroDoc.fromSnapshot(snapshot)` |   10 ms | 439 ms | 430 ms | 431 ms |
| `new LoroDoc().import(snapshot)` |   12 ms | 451 ms | 459 ms | 474 ms |
| `new LoroDoc().import(updates)`  | 1045 ms |  78 ms |  76 ms | 117 ms |
| snapshot, then `toJSON()` once   |  833 ms | 433 ms | 411 ms | 457 ms |

Getting a row's handle (`list.get`) costs the same either way (30 ms against
35 ms for 50,000 rows); the slowdown is in reading the map's values: one `get`
per row 430 ms against 78 ms in the script below, and on a Lody-shaped history
sixteen `get`s 1,046 ms against 403 ms, `getShallowValue` 1,151 ms against 447 ms. Reproduce
with `node snapshot-read.mjs [rows]` wherever `loro-crdt` resolves:

```js
// Minimal repro: container reads on a LoroDoc loaded from a snapshot are slower
// than on the same document built from updates, and stay slower.
// Usage: node snapshot-read.mjs [rows]   (run where `loro-crdt` resolves)
import { LoroDoc, LoroMap, LoroText } from 'loro-crdt';

const rows = Number(process.argv[2] ?? 50000);
const source = new LoroDoc();
const list = source.getList('history');
for (let i = 0; i < rows; i++) {
  const row = list.insertContainer(i, new LoroMap());
  row.set('id', `row-${i}`);
  row.set('role', i % 2 ? 'assistant' : 'user');
  row.set('status', 'handled');
  row.setContainer('body', new LoroText()).insert(0, 'x'.repeat(i % 2 ? 1200 : 200));
}
source.commit();
const snapshot = source.export({ mode: 'snapshot' });
const updates = source.export({ mode: 'update' });

const time = (label, run) => {
  const started = performance.now();
  run();
  return `${label} ${(performance.now() - started).toFixed(0)} ms`;
};
const readIds = (doc) => {
  const history = doc.getList('history');
  for (let i = 0; i < history.length; i++) history.get(i).get('id');
};
const loads = {
  'LoroDoc.fromSnapshot(snapshot)': () => LoroDoc.fromSnapshot(snapshot),
  'new LoroDoc().import(snapshot)': () => {
    const d = new LoroDoc();
    d.import(snapshot);
    return d;
  },
  'new LoroDoc().import(updates)': () => {
    const d = new LoroDoc();
    d.import(updates);
    return d;
  },
  'snapshot, then toJSON() once': () => {
    const d = LoroDoc.fromSnapshot(snapshot);
    d.toJSON();
    return d;
  },
};
console.log(
  `loro-crdt rows=${rows} snapshot=${snapshot.byteLength}B updates=${updates.byteLength}B`
);
for (const [label, load] of Object.entries(loads)) {
  let doc;
  const opened = time('load', () => {
    doc = load();
  });
  const first = time('ids pass 1', () => readIds(doc));
  const second = time('ids pass 2', () => readIds(doc));
  const third = time('ids pass 3', () => readIds(doc));
  console.log(`${label.padEnd(32)} ${opened} | ${first} | ${second} | ${third}`);
}
```
