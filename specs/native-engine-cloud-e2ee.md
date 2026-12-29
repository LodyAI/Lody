# Cloud sync and encrypted workspaces on the native engine

Status: draft · implemented parts approved ([approval](../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#implemented-state-as-of-2026-12-23))
Translation: current

[中文](native-engine-cloud-e2ee.zh.md)

On the desktop and the daemon, local workspaces can already use the native
loro-repo-rs engine for Workspace Meta, the `wf`/`mf`/`sr` Flock tables and the
Session, `schedule-*` and Preview comment Loro documents. Section 9 adds Prompt
Shortcuts, the Code Collab file index and Today pages. That path is behind a
default-off switch. With the switch off, cloud and encrypted (E2EE) workspaces use
the legacy JS loro-repo path.

A user who signs in on that desktop expects their cloud and encrypted
workspaces to behave as they do today. Their phone, the Web app and older
desktops keep working in the same workspace. The server never sees plaintext.

This Spec decides how the native engine joins those workspaces.

## Owner decisions

The owner gave these on 2026-11-20, and this document does not reopen them.

1. The engine seals, signs and opens encrypted content with the SDK keyring.
   Core installs keys and the device signing seed into it through one dedicated
   path, and provides no general export. The data process is trusted, so an
   extra holder is acceptable. Under whitepaper 0.21 the signing material
   installed is the device P-384 key that core derives, never the signature
   seed (§5).
2. Encrypted workspaces ship before plaintext cloud workspaces.
3. Writer-bound connections (K1) are a phase 1 prerequisite. Peer-process
   verification is not planned.
4. Keep the design minimal:
   - the data process alone owns storage, sync and crypto;
   - main and the daemon hand it keys and keep them current;
   - the renderer only reads plaintext through main and never touches keys.

## Decisions

### 1. Same streams, same bytes; no cloud migration

Native rooms sync to the **existing Loro Streams streams in the existing
formats**:

- the same bucket, the same `<workspaceId>:meta`, `:s:`, `:schedule:`, `:pc:`,
  `:wf:`, `:mf:`, `:sr`, `:shortcut-index`, `:shortcut:`, `:fi:`, `:fis:` and
  `:td:` stream ids (the SDK's Lody route table);
- length-prefixed update appends, the shared snapshot codec and HEAD/bootstrap
  catch-up;
- for encrypted workspaces, LSCE v2 with provider headers `[3]`/`[4]`, the
  loro-repo room AAD wrapper over namespace `lody-e2ee:<genesis>` (Roost history
  streams use the envelope AAD without this wrapper, section 7), and the
  current [content frame v1](e2ee/formats-v1.md#11-content-frames-v1) with
  deviceId signers and ECDSA-P384 signatures.

No existing wire or persisted format changes. Nothing in this design requires
one. The post-quantum revision changes the content frame for every client, not
because of this design; the engine writes the same frame as the JS client.
Because the formats match:

- **Cloud data is not migrated.** Old and new clients write the same streams,
  and convergence is the ordinary Loro/Flock merge it is today.
- **Old and new clients share a workspace without new rules.** That covers
  legacy desktop, Web, the mobile webview, and the server-side writers for
  session bootstrap, submissions and PR webhooks.
- **A native client adopts the legacy store on first use.** It adopts the
  installation's legacy local store through the
  [workspace bundle](workspace-export-import.md#native-migration)
  `legacy-repo` source adapter. Raw room bytes and the stream checkpoint move
  together, and edits that were never uploaded are queued for upload under
  their original writer.

The native engine's own local storage has no released data, so it keeps no
compatibility layer for its own earlier formats.

Format equality is a precondition, not an assumption. Phase 0 proves it with
recorded frames from the current product client and the server writers, not
with the SDK's own reimplementation.

If the SDK ever needs to differ, for example in snapshot compression, it must
add an option that reproduces the legacy bytes. The format itself does not
change.

### 2. One local owner per device; cloud is only in the cloud composition

The native host stays one process per platform data directory, held by
`files.lock`. The daemon and Electron main each hold a connection. A device
therefore has one replica per room, and the renderer↔daemon local data plane is
not needed for native rooms.

Remotes, token providers and keyring material are installed only by the cloud
composition, after workspace admission. The OSS desktop never configures a
remote and makes no cloud request.

Remote configuration may persist, but tokens stay in RAM. A host restarted with
no token provider stops at `auth_required`. A host with no installed keys stops at
`protection_blocked`. Neither state sends anything.

### 3. What stays live

These rooms are always live while their workspace is open:

- Meta;
- the `wf`, `mf` and `sr` catalogs.

A Session, schedule, Preview comment, Prompt Shortcut, Code Collab file index or
Today room is live while a renderer view or a daemon replica has it open. Any
other room is pulled when it is opened.

The daemon learns of new remote input through the Meta and machine rooms it
already watches, as it does today.

Live interest must be per room. A whole-namespace pass over thousands of
Session rooms is not acceptable on a user path. This needs an SDK primitive
(S1).

### 4. Offline, reconnect and terminal boundaries

**Offline and reconnect.**

- A local commit is accepted once it is durable in the engine.
- The SDK outbox keeps it until the server acknowledges it.
- Sealed rows are re-sent byte for byte, never sealed again.
- Pull checkpoints advance only after the imported state is durable.
- After the server trims history (48 h after a snapshot), a `410` re-bootstraps
  from the snapshot.

This keeps the
[runtime lifecycle](workspace-runtime-lifecycle.md) guarantee: committed
offline edits survive close, and close does not wait for upload.

**Terminal boundaries.** Quit, sign-out and workspace deletion follow
[failure containment](../.agents/docs/failure-containment.md):

- give the outbox drain a bounded deadline;
- report rows still pending;
- terminate.

The pending rows stay in the engine's durable outbox and upload on the next
start.

**Turning native off.** Turning native off for a cloud workspace is safe. The cloud already holds
everything that was uploaded. The legacy store catches up from the cloud. The
existing write-back hands the legacy store only the rows that were never
uploaded, so the legacy path uploads them.

For an encrypted workspace, switching off always takes effect, also while the
engine still holds rows it could not upload. The daemon writes them back into its
legacy store, and the legacy client uploads them. Limit, approved by the owner in
the coordination session on 2026-12-03: this happens only when the engine is
turned off with such a backlog. The backlog can hold rows the desktop's writer
wrote; the daemon's legacy client then uploads them under the machine's
signature. Both identities belong to the same member, but the signer of those
rows becomes the machine.

**Current state (rollout pause).** The automatic write-back above is suspended for
cloud workspaces, plaintext and encrypted. With the switch off, the daemon opens its
legacy store directly and does not read the native outbox. Rows held only by the
engine stay in its local storage: they are neither lost nor uploaded until they are
recovered separately ([design document](../.agents/docs/native-workspace-meta.md)).

**Turning native on.** A legacy store can hold writes its remote never
confirmed (written offline, or refused). They are not lost or hidden when the
engine takes over. Each process replays its own: the daemon queues them under its
machine writer, and the desktop hands them to main as ordinary writes, which main
checks with its Session write rules and queues under the desktop writer. Writes
the remote already confirmed are never re-signed. A Session's turns are replayed
only once the engine holds the history the remote confirmed, so they land after
it; until then they wait, and while offline such a Session can briefly show
without them. Limit: the desktop replays its Meta edits as new metadata commands,
stamped when they are replayed, so an offline edit can overwrite a later edit of
the same field made on another device in between. The daemon imports its own
with their original clocks.

**Rollback controls and diagnostics.** The owner approved these in the
coordination session on 2026-11-30, so problems after release are visible and
reversible.

- _Environment variables._ `LODY_NATIVE_WORKSPACE_META` and `LODY_NATIVE_E2EE`
  are the only way to turn the engine on, for development and tests. Main
  resolves the switch once per start and hands the result to its daemon. A change
  applies after a restart; turning the engine off takes the path above.
- _Setting, hidden._ Desktop Settings had an "Experimental: native engine"
  switch, stored on the device. The owner decided in the coordination session on
  2026-12-04 to show it to nobody, team members included, so users do not turn
  the engine on out of curiosity. A value saved earlier no longer turns the
  engine on, because nobody could see that it is on: the next start after the
  upgrade runs legacy and takes the path above. Any user-facing way to turn the
  engine on, this setting included, needs the owner's approval first.
- _Remote switch (cloud builds only)._ `nativeEngine:getSwitch` returns
  `{ disabled }`, one global flag with no permission logic. "Disabled" wins
  over the environment variables. The desktop caches the last value, so offline
  starts keep it; until it first receives one, the environment variables decide.
  A running engine applies it on the next start and asks the user to restart.
  Local builds make no product-cloud request and have no remote switch.
  Current state: no shipped client reads this flag. The desktop resolves the switch
  from the environment variables alone, so "disabled" has no effect today.
- _Diagnostics._ The machine bug report gains a native engine section: the switch
  and its source; the engine version and connection state; host launches,
  takeovers, disconnects, reconnects, stalls, migration and write-back failures, with
  whole minutes since the latest ones; the host's hardening records; and, for the
  reported workspace, the live transport requested and each remote's health,
  pending, sealed and unsealed outbox rows, blocked rooms, open failures and the
  class of its last error (`tls_untrusted`, `network`, `auth`, `server` or
  `other`, classified on the device; the error's text is never sent). It
  holds only counts, minutes, states and short codes, never IDs, absolute times,
  key material, plaintext, tokens, URLs or free-text errors. Encrypted
  workspaces' reports carry this section alone (section 6). From the engine's
  sync counters (0.2.0-next.2) it also reports each remote's live rooms by the
  transport they actually use, WebSocket-to-SSE fallbacks and WebSocket
  reconnects, whole minutes since its last successful pull and push, and the
  workspace's open failures by reason (decryption, signature, unadmitted writer,
  missing key, no provider). An engine without them leaves these out.

### 5. Encrypted workspaces: the engine does the crypto

The engine seals, signs and opens content itself, using the SDK keyring
(`LodyKeyringProtector`: LSCE v2, the `[3]`/`[4]` headers and the content frame
of section 1). No crypto reverse RPC remains.

Core in main and the daemon keeps every authority decision: ledger
verification, key receipt and distribution, rotation, recovery and machine
sharing. It only hands the engine the material to act on, and it updates that
material when its state changes.

**What is installed.** For each encrypted namespace:

- the pinned genesis;
- the verified epoch keys, excluding abandoned epochs;
- the seal epoch;
- every historically admitted device public key;
- this process's device P-384 signing key, if the device may write. Core
  derives it from the signature seed and never installs the seed, so the engine
  cannot derive the control key or produce a control signature.

**Who installs.** Electron main installs for the personal device and the daemon
for its machine identity. A renderer never installs anything and never
receives key material.

**Notifications.** Each trigger has one owner. For every trigger except the last
three rows below, the owner runs the same idempotent full sync
(`EngineKeyringSync.sync`). The table names the change that matters for that
trigger:

| Trigger | Who pushes | What the engine receives |
| ------- | ---------- | ------------------------ |
| Content-open admission, with a usable key in core | main or daemon | full install |
| New epoch committed and installed in core | the same | install that epoch, then move the seal epoch to it |
| Ledger advances or a new device is admitted | the same | admit the new public keys |
| This device loses write permission (Guest, role change, exhausted 15-minute epoch budget) | the same | hold sealing for its writer and turn the namespace's snapshot upload policy off; admission and older epochs stay |
| The host restarts, reconnects or hands off to a new build | the same, on reconnect | full reinstall (the keyring never persists) |
| The workspace needs a newer app version | the same | hold receiving and sealing for its writer; keep the keys |
| This device's member is removed | the same | remove the remote, drop the namespace; the drop also clears the keyring |
| This device is revoked while its member stays | the same | hold sealing and remove this writer's signer; remove the remote and drop the namespace only when no other identity of this installation is current (owner decision, 2026-11-22) |

A revoked or removed member's public key stays admitted, so their historical
frames stay readable as core requires. Rows written before keys arrive wait in
`protection_blocked` and fall back to nothing.

**Why it does not leak to other applications.**

- **Write only.** No engine request returns key material. The engine exposes
  content sealing and opening, never a general signing call.
- **Same-user access only.** On macOS and Linux the socket and `engine.json` are
  mode 0600 in the user's data directory. When that path is too long for a socket,
  the socket is in a private mode-0700 directory under `/tmp`. Windows uses a named
  pipe.
- **One channel.** Keys travel only from main or the daemon to the engine, in
  binary frames. They never pass through a renderer, disk, JSON or logs.
- **Writer-bound connections (K1).** Only the connection that installed a
  writer's signing key can seal content as that writer. Another local process
  has no key to install and cannot use one installed by someone else.

**Accepted cost.** The host is a third process holding keys and device signing
keys in memory. The owner accepts this because the data process is trusted and managed
by Lody. Its one mitigation is that the host process attaches no crash reporter
and, on macOS and Linux, disables core dumps. The core dump part does not cover
Windows yet.

**Removal and cleanup.** On credential-confirmed member removal, or on revocation
of this device when no other identity of this installation is current, Lody:

1. writes a durable *pending wipe* marker (`pending-wipes/` in the engine data
   directory);
2. removes the remote;
3. drops the namespace (E1), which also clears its keyring.

A successful `dropNamespace` reply is the confirmation, and only that reply
clears the marker.

If the host is down at that moment, there are no keys to clear, because the
keyring never persists. On the next connect, Lody finishes steps 2 and 3 before
any other request for that namespace. While the marker exists, opening the
namespace finishes the wipe first and fails if the drop fails. A failed wipe is
retried on the next connection, and on a backoff while the connection stays up
when the engine reports `NAMESPACE_DROP_BUSY`; it blocks nothing else. A retry
does nothing once the marker is cleared.

**Unchanged rules.**

- Content is sealed at upload with the seal epoch in force at that moment, so a
  device removed while offline never uploads its later edits.
- No remote is configured before authenticated mode classification. A
  contradicting answer retires the provisional plaintext namespace unsent.
- Room encryption policy is fixed at creation.
- Snapshot upload keeps today's encrypted policy (S3).
- Ledger, members, devices, [recovery](e2ee/recovery-vault.md) and
  [machine sharing](e2ee/machine-sharing.md) are unchanged.

**Invariant amendment** (drafted here and applied in the implementation PR;
approved by owner decision 1).

`packages/e2ee-core/INVARIANTS.md`, after "Epoch keys have no public byte
export":

> The single exception is `installIntoEngineKeyring`. It copies verified epoch
> keys, admitted public keys and the caller's own device signing key (never
> the signature seed) only into the
> local native engine connection of the same installation, in binary install
> frames. It wipes every copy afterwards. The engine exposes content sealing
> and opening only: it never signs ledger or governance records, never returns
> key material, and never becomes ledger authority.

`packages/e2ee-core/src/internal/keys/AGENTS.md`, extend "Never add a generic
secret export …" with:

> except `installIntoEngineKeyring`, which borrows through
> `InstalledEpochKeys`.

### 6. Plaintext stays on the device; new surfaces

Ciphertext is all that leaves the device: updates, snapshots and Flock bundles
are sealed before upload. Presence keeps its approved allowlist on its separate
channel.

**At rest.** Local engine storage is plaintext, as the legacy stores are.
[Whitepaper §1.2](e2ee/whitepaper.md#12-scope-and-assumptions) keeps local
content in existing storage, so this is not a new at-rest exposure.

**System backups.** Local stores — including encrypted workspaces — are **not**
excluded from OS system backups such as Time Machine (owner decision on
2026-12-06, superseding the 2026-12-05 exclusion). E2EE protects data in transit
and against cloud compromise or MITM, not against a compromised user device;
local data availability and recoverability from user backups take precedence.

The design adds two local surfaces.

**Renderer remote reads.** Plaintext now reaches the renderer by paged IPC
instead of a replica. Main must check every request:

- **Workspace scope.** The namespace must be the renderer's currently admitted
  workspace.
- **Session read access.** A Session is readable only under the existing
  [session read rules](session-access.md). Cloud workspaces contain other
  members' private Sessions, so the local-only single-workspace check is not
  enough.
- **Access loss.** On access loss, every view in that namespace closes and late
  replies are discarded.
- **Writes.** Write authorization is unchanged: `humanInputReceipts` is stamped
  only for the current local user, and signed execution intents stay in main.

The renderer holds less plaintext than it does today, but it must not be able
to name an arbitrary room.

**The engine socket.** It is covered by section 5: it is write-only for keys,
same-user only, and writer-bound.

**Logs and diagnostics.** Engine errors and diagnostics must not carry
plaintext.

**Bug report diagnostics metadata.** A bug report filed from an encrypted
workspace on the desktop may upload native engine diagnostics: counts, whole
minutes since events, states and each remote's last-error class from a fixed
list, with no content, keys, tokens, IDs, absolute times or error text. The
error class is a state field within the scope the owner approved on
2026-11-30, added in the coordination session on 2026-12-04. The user sends it deliberately and sees the exact text first,
included by default and removable with one click. The server accepts this
attachment, and no other, from encrypted workspaces, under a strict shape and
size limit (`@lody/cloud-api/native-engine-diagnostics`). The owner approved
this on 2026-11-30.

### 7. Roost

Roost history remains a distinct session history backend alongside native Loro
rooms; neither format migrates into the other. Native Loro and Flock rooms carry
Meta, catalogs, and the Session control document, while Roost session history
stays on `{workspaceId}:sh:{sessionId}`.

Plaintext and encrypted Roost history streams both sync directly over workspace
Loro Streams (`{workspaceId}:sh:{sessionId}`) via explicit mode, using the
`encodeItems` batch framing and encryption contract locked in
[Roost Streams format](roost-streams-format.md). Plaintext uses bucket `lody`;
encrypted workspaces use bucket `lody-ec` protected with `LSCE v2`
(`roost-update`, purpose code `10`, 51-byte `envelope_aad`, update batches
only — never snapshots), with independent inner Roost author keys and signed
`e2eeIntent` execution verification for both user turns (`entry.e2eeIntent`,
kind `1`) and tool permission responses (`outcome.e2eeIntent`, kind `4`,
binding the rendered prompt and outcome). Under workspace-wide epoch keys,
Roost shares the same accepted shared-workspace content boundary as Loro
([session access](session-access.md#accepted-trust-boundary-and-later-phases));
cryptographic isolation against unshared members is enforced on execution and
permission verification rather than per-session stream encryption. Encrypted
Roost history RPC (`session/history-read` and `session/history-write`) is
removed.

Under the native engine switch (`LODY_NATIVE_WORKSPACE_META` /
`LODY_NATIVE_E2EE`), both the daemon/CLI (`apps/cli`) and Electron desktop
(`apps/electron` via Main IPC and
`@lody/shared/node/native-roost-{client,session}`) use the native engine's
`RoostStream` (`roost_stream`) rooms when the host advertises the `roost_v04` +
`roost_sync` capabilities, over that identical `{workspaceId}:sh:{sessionId}`
stream and `encodeItems` + `LSCE v2` wire format:

- **Crypto and author identity.** Encrypted desktop and daemon Roost rooms reuse
  the host-resident engine keyring (§5). `e2eeIntent` (kind `1` / kind `4`)
  signing and verification stay in Electron main and the daemon
  (`@lody/e2ee-core`), and account-scoped desktop Ed25519 Roost author seeds
  stay in main as atomic `0o600` files — never exposed to renderers.
- **Switch-on adoption and rollback.** Turning the switch on adopts daemon
  legacy Roost streams and replays unconfirmed legacy browser Roost IndexedDB
  (`lody-roost-replica-v2:*`) offline backlog through main before Loro Session
  `mq` deduplication (§4;
  [design document](../.agents/docs/native-workspace-meta.md#desktop-native-roost-sessions)).
  Legacy desktop and CLI Roost JS transition paths (browser
  `RoostHistoryReplica` and `@loro-dev/roost-node`) remain behind the switch-off
  rollback path until Phase 3 default-on soak completes.
- **Web and mobile interop.** Web and mobile webviews keep the JS
  `RoostHistoryReplica` (§8) and interoperate over the identical wire format.

Session read authority is backend independent. Plaintext and encrypted Roost
both use the same [session read admission](session-access.md). This design adds
no backend-specific grant.

### 8. Web and the mobile webview

Browsers have no native engine. Web and the mobile webview keep the JS
loro-repo, streams-crdt and IndexedDB stack with `@lody/e2ee-client`.

They interoperate with native desktops only because the wire formats are
identical (section 1). That is why format equality is a release gate.

A WASM build of the engine is not part of this design.

### 9. Prompt Shortcuts, the Code Collab file index and Today pages

The owner decided on 2026-12-05, in the coordinating session, that these three
move to the engine under the same switch, in this order. Each keeps its streams
and formats (section 1), so Web and mobile stay on the legacy path and
interoperate.

| Data | Rooms | Shape on desktop and daemon | Why |
| --- | --- | --- | --- |
| Prompt Shortcuts | Flock `<ws>:shortcut-index`, documents `<ws>:shortcut:<body>`; local-only Flock `shortcut-local:*` and documents `shortcut-working:*` | A renderer replica through main, as for schedules. The engine stores and syncs; the renderer's separate shortcut repo, IndexedDB and Streams connections are not opened. | Small and edited in the renderer; one data process per device (section 2). |
| Code Collab file index | Flock `<ws>:fi:<session>` and `<ws>:fis:<session>` | The daemon writes the engine room; a renderer reads rows through main on demand and keeps no replica. | Written only by the daemon, read when a file tree is shown. |
| Today | documents `today-<user>-<date>`, stream `<ws>:td:<user>:<date>` | A renderer replica, as for schedules and Preview comments. The editor, cursor and undo stay in the renderer's Loro document. | Rich-text editing needs a local document; the owner accepts the JS engine in the renderer for it. |

- **Visibility does not change.** Every member of a workspace reads its Prompt
  Shortcuts and Today pages, encrypted workspaces included. A write needs the
  existing write role, which main checks on every commit, not only the renderer.
- **Local-only rooms stay local.** Shortcut working copies and their outbox
  ledger never reach a remote.
- **File index retention.** The 180-day retention is an SDK room-expiry
  primitive: an expired room is deleted locally and stops syncing, and it is
  never longer than the stream's own TTL. The rooms keep their Flock registry
  entry with `expiresAt`, as today, and never enter the document catalogue
  (`e`/`m`).
- **Today routing.** A Today room keeps its document id, so its AAD does not
  change. Mapping it to its stream needs a generic SDK route rule that splits a
  fixed-length tail.
- **Switching off** writes back as for every other room. Shortcuts live in a
  renderer store the daemon cannot write, so the daemon leaves a handoff file
  that the renderer merges once; the
  [design document](../.agents/docs/native-workspace-meta.md) defines it.

## SDK primitives

They are ordered by what they block. The names are drafts. The SDK stays free
of Lody domain concepts.

| ID | Blocks | Primitive (draft) |
| -- | ------ | ----------------- |
| K0 | E2EE | **Host-resident keyring.** Install requests in binary frames: `keyringConfigure(ns, genesis, { contentVersion: 1 })`, `keyringInstallEpoch`, `keyringSetDeviceSigner(ns, writer, deviceId, signingKey)`, `keyringAdmitDevices` and `keyringClear`. Lody uses these content-v1 forms; `keyringSetSigner` and `keyringAdmit` are the older content-v0 forms, which cannot seal encrypted Roost rooms. The host zeroizes on clear, drop, handoff and exit, and no request returns key material. |
| K1 | E2EE | **Writer-bound connections.** Only the connection that installed writer W's signing key may write or seal as W. |
| K2 | E2EE | **Seal policy separate from admission:** `keyringSetSealEpoch(ns, epoch)` and `keyringHoldSealing(ns, writer)` / `release`. A hold keeps admission and older epochs, unlike `revokeWriterPubkey`. |
| S1 | cloud | Per-room live interest and pull: `setRoomInterest(ns, rooms, {live})` and `syncRooms(ns, rooms)`. Fix the binary Loro-update subscription so that it counts as interest. |
| S2 | cloud | The token reply carries `{token, expiresAt?, baseUrl?, bucket?, shardUrls?}`. Refresh the token before it expires. Encrypted content tokens last 8 minutes and carry their own bucket. |
| S3 | cloud, E2EE | Snapshot upload policy per remote: `{debounceMs, minBytes, maxBytes}`, a pushed `setSnapshotUpload(ns, allowed)` gate, and `uploadSnapshotNow(ns, room)` for repair requests. Snapshot bytes must match the legacy codec. |
| S4 | cloud | Remote imports are never rejected by a local `docSchema`. Verify this first; add the primitive only if it fails. |
| E1 | E2EE | `dropNamespace(ns)`: drain, close and durably delete a namespace's database and outbox. A durable reply confirms completion. |
| R1 | file index | Room expiry: `setRoomExpiry(ns, room, expiresAt)`. An expired room is deleted locally and stops syncing; local expiry never outlives the stream TTL. |
| R2 | Today | A route rule that splits a fixed-length tail of `{rest}` into `{head}` and `{tail}`. |
| N2 | — | Streaming live transport (SSE or WebSocket) instead of long-poll. |

The npm releases must contain every primitive the shipping build uses. 0.1.0
predates most of them.

## Delivery plan

The line counts are rough Lody product-code estimates and exclude the SDK.
Encrypted workspaces ship first (owner decision 2).

| Phase | Scope                                                                                                                                                                                                                                                                 | Acceptance                                                                                                                                                                                                                                                                                                                               | Rollback                                                                                                                                                 | Lines        |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| 0     | Prove format equality. Land K0–K2, S1–S4 and E1 in a release.                                                                                                                                                                                                         | Keyring frames open in the real `@lody/e2ee-core`, and core frames open in the keyring. Coverage: Loro and Flock updates and snapshots, rotation with old-epoch reads, held sealing, authors revoked later, and tampered AAD, document or epoch. Recorded plaintext and encrypted frames from the product client and the server writers. | None needed.                                                                                                                                             | ~400 (tests) |
| 1     | **Encrypted** workspaces on desktop and daemon, behind their own switch: the sync core (remotes after admission, token provider, live interest, legacy adoption, terminal drain), the install and notification table, pending-wipe cleanup, and renderer read gating. | Private E2E with a native device: persistence, snapshots, recovery, collaboration, the canary egress audit; layer-B `skew-convex-slow` (live rotation) and `transient-503`. A mixed native desktop and JS Web device. Host kill and handoff with reinstall. Removal while the host is down.                                              | Switch off (environment variables, or the remote switch on cloud builds): the legacy store re-syncs from the cloud and unuploaded rows are written back. | ~1700        |
| 2     | Plaintext cloud workspaces on the same core.                                                                                                                                                                                                                          | CLOUDSYNC-001 and the cloud journeys with native on; layer-B WAN profiles; W6 clock skew; switch off and on again.                                                                                                                                                                                                                       | Same as phase 1.                                                                                                                                         | ~500         |
| 3     | Default on after soak, then remove the legacy desktop and daemon path. Web and mobile are unchanged. `streams-crdt` stays: presence, machine-monitor and prompt-suggestions use it as ephemeral channels.                                                                                                                                                                  | Full `verify:release`.                                                                                                                                                                                                                                                                                                                   | Release revert.                                                                                                                                          | net negative |

## Open questions for the owner

None.

## Evidence

- **Intent.**
  - Owner direction relayed on 2026-11-20: E2EE-first, Roost as default, local
    permission checks, no format change, availability first.
  - Owner decisions 1–4 given in the coordinating session on 2026-11-20 and
    recorded on [#2955](https://github.com/LodyAI/Lody/pull/2955).
  - The owner approved the previous revision (`f4bd8d1c0`) on 2026-11-20 ([record](https://github.com/LodyAI/Lody/pull/2955#issuecomment-7028570219)).
  - Section 9: owner decisions of 2026-12-05 in the coordinating session (the
    three data kinds, their shapes and Shortcut visibility), approved by the
    owner on 2026-12-06 ([record](../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#native-engine-prompt-shortcuts-code-collab-and-today)).
- **Inspected.**
  - The native stack: draft PRs #2902–#2942 (top `native-desktop-acceptance-fixes`
    @ `840f6d05`) and its design doc `.agents/docs/native-workspace-meta.md`.
  - Section 7 native Roost adoption (Milestone 8): PRs #4022, #4024, #4099,
    #4110, #4079 and #4130, [Roost Streams format](roost-streams-format.md), and
    [Desktop native Roost sessions](../.agents/docs/native-workspace-meta.md#desktop-native-roost-sessions).
  - loro-dev/loro-repo `main` @ `ad97aa3`:
    - `rust/packages/client`: remote, auth and status types;
    - `rust/npm/engine`: `ContentKeyring`;
    - `rust/crates/loro-repo-types`: there is no keyring request;
    - `rust/docs/architecture.md` and the `lody-routes` table.
  - Lody: [Workspace Streams content](workspace-streams-content.md),
    [E2EE foundations](e2ee-foundations.md), [whitepaper](e2ee/whitepaper.md),
    [platform E2EE rules](../packages/platform/AGENTS.md#e2ee-workspace-control),
    [core invariants](../packages/e2ee-core/INVARIANTS.md),
    [key rules](../packages/e2ee-core/src/internal/keys/AGENTS.md),
    [client rules](../packages/e2ee-client/AGENTS.md) and the
    [bootstrap guide](../.agents/docs/e2ee-workspace-bootstrap.md).
- **Keyring equality with core:**
  [`engine-keyring.test.ts`](../packages/e2ee-core/test/keys/engine-keyring.test.ts)
  runs the SDK keyring against the real core package.
- **Backend.** Backend-specific details are in the private repository's design
  document.
