# Purpose-specific realtime content primitives

Status: implemented
Translation: current

[中文](2026-10-26-e2ee-realtime-content-primitives.zh.md)

## Abstract

Realtime traffic needs separate presence, request, response and notification encryption without widening document signing authority. `@lody/e2ee-core` composes the content-v1 format into eight purpose-specific APIs over opaque bytes. They own temporary plaintext and derived keys, check the independently trusted signer before decryption, and preserve the document workflow boundary. Encrypted RPC and notifications use them in the product; the presence pair has no product caller. Body encoding, target-machine authority and permission freshness belong to the callers.

## Responsibility and alternatives

`@lody/e2ee-core/protocol` exposes paired seal/open APIs for purposes 7 (presence), 8 (request), 9 (response) and 11 (notification). They reuse `deriveContentKey`, content-v1 AEAD, P-384 device signatures and the content bounds. The caller supplies the trusted genesis, epoch and resource, an installed opaque epoch key, and a signer or the independently expected signer: its deviceId and registered P-384 key. No resource-prefix convention, body codec, request identity, deadline or room TTL is selected here. The first version used content-v0 and Ed25519; the [post-quantum change](2026-12-03-e2ee-pq-signatures-and-checkpoints.md#5-device-signatures) replaced both.

Reusing `sealDocument` would incorrectly broaden a ledger-authorized document operation. A generic public signing/encryption API would also expose more authority than needed. Instead, each public function fixes one purpose while sharing a private implementation. A successful open proves only cryptographic authenticity under the supplied scope and signer; it grants no permission or execution authority.

The [service architecture](2026-10-16-e2ee-core-service-architecture.md) owns module boundaries. The [realtime contract](2026-10-26-e2ee-realtime-contract.md), [body codecs](2026-10-28-e2ee-realtime-body-codecs.md) and [execution journal](2026-10-26-e2ee-realtime-journal.md) own the semantics above these primitives. The primitives do not change membership or device management, export private keys, or enable a transport.

## Ownership and failure behavior

Sealing is inert until its Effect runs. It captures mutable inputs before asynchronous signing, borrows the epoch key and signer, and wipes its plaintext copy and derived leaf key on success, failure or interruption. The existing uninterruptible native-signing boundary settles before those buffers are released. Opening checks scope and strict signer identity before deriving/decrypting, disposes the derived key on authentication failure, and returns plaintext for the caller to wipe. Borrowed epoch keys remain usable after local failures.

Callers must retain exact returned frames for retry, independently establish current epoch/rotation gates, and supply the original target's verified signer for responses. Holding the same epoch key does not permit another device to satisfy that signer requirement. Request correlation and progress/final/error classification belong to the body codecs.

## Evidence and limits

Fixed full-frame vectors in [`content-v1-vector.json`](../../../../packages/e2ee-core/test/content-v1-vector.json) cover presence frames with and without additional-data binding, and the request and response frames. A [standalone Python generator](../../../../packages/e2ee-core/test/generate-content-v1-vector.py) uses no TypeScript or Rust production code. Regeneration is a review action.

[Behavioral tests](../../../../packages/e2ee-core/test/realtime-content.test.ts) cover scope/purpose/epoch/target/signer substitution, signed ciphertext with the wrong AEAD context, bounds before copying, mutable-input capture, signer/random failures, cleanup, recovery and native-signing interruption. They do not cover product RPC, iroh, packaged platforms or latency.
