# Roost writers are public IDs, not signing keys

Status: implemented
Type: architecture
Translation: current

[中文](2026-12-22-roost-unsigned-writer-ids.zh.md)

## Abstract

Roost wire v1 signed every sealed Turn and hashed the stream name into the seal, so a
history could not move to another workspace ID and every host had to guard a private
seed. Nothing in Lody relied on that signature. Lody now reads wire v1 and v2 and
writes only v2: seals carry a content hash without the stream name and no signature,
and a writer is a public 32-byte ID. Existing hosts keep their stored seed solely to
derive the same ID. An older build cannot read v2 Turns, so readers must be widely
upgraded before Roost becomes the default.

## Decision

- **The owner is the public key wire v1 derived from the stored seed.** Turns, receipts
  and `state:` segments written before the change therefore still belong to the same
  writer, and an unfinished v1 Turn can be continued and sealed.
- **Seeds stay where they are, in the same format.** The Node identity database, the
  desktop seed file, browser storage and the mobile seed file are unchanged, so the Node
  and Rust daemons can share data and an older build can still open its own identity.
- **A seed must never be passed as an owner.** Every frame publishes its owner, and both
  are 32 bytes. TypeScript APIs therefore take `{ ownerId }` and identity loaders return
  only the derived owner; Rust fields are named `owner_b64`.
- **Stored download progress is versioned with the wire.** A TypeScript host running the
  older SDK drops v2 frames while its cursor moves on. `ROOST_STREAM_PROGRESS_VERSION`
  makes the upgraded host ignore that progress and download each stream once more.
  The [recovery](../../../../packages/shared/src/roost-download-state.ts) reads forward
  from the start: joining at the tail would leave skipped turns missing inside cached
  history. It saves each page, so a crash resumes. A 404 stays an error when the old cursor
  proves the stream existed. The Rust daemon keeps its own cursor for plaintext workspaces
  and [renames its key](../../../../apps/cli-rs/crates/backend/src/roost_transport.rs) instead.

## Alternatives

- **Re-sign on migration.** Turn hashes change, so receipts, edits and branches that
  refer to them would have to be rebuilt.
- **Drop only the stream name and keep signatures.** Any writer is accepted
  (`allowedOwners: 'any'`) and no key is bound to a member or device, so a signature
  proves only that some key was used. Encrypted workspaces already sign each upload and
  each execution intent with the device key.
- **Replace seeds with random IDs.** Unfinished Turns would lose their writer, and an
  older build could no longer open the data.

## Consequences

- A participant who can write to a stream can write under another writer's ID. Stream
  authorization, and device signatures in encrypted workspaces, remain the boundary.
- Turns sealed under v1 keep the stream name in their hash and cannot move to another
  workspace ID. Turns sealed under v2 can.
- A client on the older SDK shows v2 conversations incompletely until it is upgraded.
- Two replicas must not share one owner. An identity stays with the installation; it is
  not copied with a workspace directory.
- A history rewritten into another local generation before its first upload now
  [synchronizes](../../../../apps/cli/src/session/roost-streams-sync.ts) under the shared
  stream name. It stays paused, and usable locally, in three cases: an earlier generation
  may have reached the remote, even without confirmation; it holds a v1 seal, which names
  the local stream; or the remote holds a v1 message, whose seal it could not verify.

## Verification

- [Identity suite](../../../../apps/cli/tests/roost-history-local-owner.test.ts) and
  [desktop owner suite](../../../../packages/shared/tests/native-roost-session.test.ts):
  the loaded owner is the derived public key and never the stored seed.
- Skipped history is downloaded again by the
  [daemon sync](../../../../apps/cli/src/session/roost-streams-sync.test.ts),
  [remote reader](../../../../apps/cli/src/session/roost-remote-read-sync.test.ts) and
  [web replica](../../../../packages/components/tests/roost-history-replica.test.ts) and
  [Rust daemon](../../../../apps/cli-rs/crates/backend/tests/assumptions/roost_transport/wire_v2_upgrade.rs).
- [Rust daemon suite](../../../../apps/cli-rs/crates/engine/tests/support/roost_tests.rs):
  the machine owner equals the v1 public key computed independently.

These suites reconstruct the progress an older build leaves behind. A manual check on
Linux also used the released older packages: data written by `roost-node` 0.4.0 is read,
finished and reopened by 0.4.0, and the engine takes over data and a running process from
`0.2.0-next.11`. Deployed Streams servers and physical mobile devices were not exercised.
