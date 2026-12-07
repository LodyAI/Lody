# Roost session history Streams wire and encryption format

Status: approved · [approval](../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#post-quantum-signatures-and-checkpointed-ledger-whitepaper-021)
Translation: current

[中文](roost-streams-format.zh.md)

Roost session history moves from per-machine publication streams in a dedicated bucket to a shared workspace stream synchronized through `@loro-dev/streams-crdt/effect` (`makeDurableStream`) across web browsers, mobile WebViews, the CLI daemon, and the future Rust native engine (`loro-repo-engine` / `loro-repo-crypto`). This specification fixes the stream naming, plaintext batch framing, size ceilings, and `LSCE v2` + content-v1 encryption contract shared by all implementations. Stage 2A enables encrypted Roost over the JS Streams bridge. The native `RoomKind::RoostStream` adoption remains a separate milestone.

The encryption contract is content frame v1 from [whitepaper 0.21](e2ee/whitepaper.md#42-content-updates) and [formats-v1 §11](e2ee/formats-v1.md#11-content-frames-v1): a 32-byte signer deviceId, a 96-byte ECDSA-P384 device signature, and `/v1` content domains.

## Stream identity and buckets

- **Buckets**: Roost session history uses the existing workspace buckets — `lody` for ordinary workspaces and `lody-ec` for encrypted workspaces — never a dedicated Roost bucket.
- **Canonical stream ID**: `{workspaceId}:sh:{sessionId}`, built and validated by `getLoroSessionHistoryStreamId` / `parseLoroSessionHistoryStreamId` in [`loro-streams-routing.ts`](../packages/shared/src/loro-streams-routing.ts).
  - `workspaceId` satisfies the [Loro Streams UserSpace](../.agents/docs/loro-streams-user-space.md) `space_id` syntax (`^[A-Za-z0-9-][A-Za-z0-9_-]{0,127}$`, no leading `_`, `:`, `/`, whitespace, NUL, or `..`).
  - `sessionId` is non-empty printable ASCII (`0x21..0x7e`) without `:`, `/`, or `..`.
  - The full `streamId` is at most 512 UTF-8 bytes so it fits both Durable Streams path limits and content-v1 resource bounds.

## Plaintext wire format and batch size limits

- **Logical append framing**: Each Durable Streams append is one logical message carrying `N >= 1` non-empty Roost wire items encoded with `@loro-dev/streams-crdt` `encodeItems`: big-endian `u32` byte length followed by raw item bytes, concatenated (`u32be(len) || item`). Empty batches and zero-length items are rejected.
- **Backward reads**: Readers restore complete logical message boundaries via `readBackwardMessages()` before calling `decodeItems` (and decryption when encrypted), avoiding cross-page raw-byte reassembly.
- **Size limits** (owned by [`roost-stream-format.ts`](../packages/shared/src/roost-stream-format.ts)):
  - **Protocol read ceiling**: `ROOST_STREAM_MAX_CONTENT_BYTES = 16 MiB` (`16,777,216` bytes), aligned with `@lody/e2ee-core` `MAX_CONTENT_BYTES` and `@loro-dev/streams-crdt` `DEFAULT_EXPLICIT_MAX_BATCH_PLAINTEXT_BYTES`.
  - **Writer batch budget**: `ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES = 16 MiB - 4 KiB` (`16,773,120` bytes), reserving `ROOST_STREAM_MAX_SEAL_OVERHEAD_BYTES = 4096` bytes so every encrypted batch stays within the 16 MiB ceiling of `admitStreamsUpdateBatchEffect` (`+190 B` wire overhead).

## Encrypted wire format (`LSCE v2` + content-v1)

Encrypted workspaces protect Roost history streams with `makeStreamsUpdateBinding` / `streamsDocumentBinding` (`model: 'roost'`) and admit uploads with `admitStreamsUpdateBatchEffect` (`model: 'roost'`):

- **Content purpose**: `roost-update`, purpose code `10` (`0x0a`) in `ContentPurpose` (`PURPOSES` index 9; existing codes `1..9` are unchanged).
- **Document key leaf**: `isDocumentPurpose('roost-update')` is `true`, so key derivation uses HKDF-SHA-256 with salt `lody-content-hkdf/v1\0` and info `lody-document-key/v1\0 || D` (`docEpoch = 0`). Authentication context `C = D || 0x0a` separates AEAD AAD and device signatures from `doc-update` (`1`), `doc-snapshot` (`2`), `flock-update` (`3`), and `flock-snapshot` (`4`).
- **Logical resource identity**: `encryptedRoostRoom(workspaceId, { kind: 'roost', streamId })` and `encryptedRoostHistoryRoom(workspaceId, sessionId)` bind `resource = "roost:{workspaceId}:sh:{sessionId}"` and `model = 'roost'`, failing closed on cross-workspace or malformed stream IDs. `encryptedWorkspaceRoom` handles `meta`, `doc`, and `flock`. E2EE content hosts accept the Roost room through its explicit descriptor.
- **Update-only / no snapshots**: `makeDurableStream` seals `clearBatch = encodeItems(items)` into one `LSCE v2` `update_batch` envelope with provider header `[3]` (`"LSCE" | 2 | 1 | u16be(1) | 0x0000 | 3 | content-v1`), wrapped in outer `encodeItems([envelope])` (`+190 B` total). Snapshot contexts (`kind: 'snapshot'`) and header `[4]` are rejected by `makeStreamsUpdateBinding({ model: 'roost' })` on both seal and open, and `model: 'roost'` is rejected by `admitStreamsSnapshotEffect` and `authenticateStreamsSnapshotEffect`.
- **Envelope AAD**: Roost passes `makeStreamsUpdateBinding` directly to `makeDurableStream` (outside `loro-repo`), so `additionalData` is the 51-byte `streams-crdt` LSCE v2 envelope AAD (`"loro-streams-crdt-payload-protection/v2\0" || LSCE_PREFIX_11B`), without a `loro-repo/streams-room-aad` wrapper. Genesis, epoch, workspace/session resource, and purpose `10` are already bound in content-v1 `C`, and this matches `admitStreamsUpdateBatchEffect` byte-for-byte.
- **Native engine alignment (Milestone 8)**: When `loro-repo-crypto` enables `RoomKind::RoostStream`, it maps `(RoomKind::RoostStream, PayloadKind::UpdateBatch)` to `ContentPurpose::RoostUpdate = 10` (rejecting snapshots), uses resource `"roost:{workspaceId}:sh:{sessionId}"` and the 51-byte `lsce::envelope_aad` directly, matching the `roost` case of the fixed vector below byte-for-byte.

## Scope and verification limits

- This specification locks the wire and cryptographic contract shared by plaintext and Stage 2A encrypted Roost sync (`lody` / `lody-ec`, `@loro-dev/roost` `0.4.0`, and `specs/native-engine-cloud-e2ee.md` §7); adopting `RoomKind::RoostStream` in the Rust native engine remains a separate milestone.
- Verification in this change exercises real `e2ee-core` cryptography, independent pure-Python synthetic vectors, and in-memory HTTP tests of `@loro-dev/streams-crdt/effect` `makeDurableStream`; it does not cover deployed Streams servers or Rust `loro-repo-crypto` execution.

## Evidence

- Core protocol & Streams binding: [`content-format.ts`](../packages/e2ee-core/src/internal/foundation/content-format.ts), [`streams.ts`](../packages/e2ee-core/src/internal/content/streams.ts), [`document-binding.ts`](../packages/e2ee-core/src/adapters/loro-streams/document-binding.ts)
- Shared routing, room domain & codec: [`loro-streams-routing.ts`](../packages/shared/src/loro-streams-routing.ts), [`workspace-streams-content.ts`](../packages/shared/src/workspace-streams-content.ts), [`roost-stream-format.ts`](../packages/shared/src/roost-stream-format.ts)
- Cross-implementation vectors & tests: [`content-v1-vector.json`](../packages/e2ee-core/test/content-v1-vector.json) and [`content-v1-vector.test.ts`](../packages/e2ee-core/test/content-v1-vector.test.ts), [`crypto.test.ts`](../packages/e2ee-core/test/crypto.test.ts), [`foundation.test.ts`](../packages/e2ee-core/test/foundation.test.ts), [`roost-stream-format.test.ts`](../packages/shared/tests/roost-stream-format.test.ts), [`workspace-streams-content.test.ts`](../packages/shared/tests/workspace-streams-content.test.ts)
