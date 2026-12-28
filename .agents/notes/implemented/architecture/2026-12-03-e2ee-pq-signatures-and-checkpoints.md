# E2EE post-quantum signatures and checkpointed ledger

Status: implemented
Translation: current

[中文](2026-12-03-e2ee-pq-signatures-and-checkpoints.zh.md)

## Abstract

The [X-Wing change](2026-12-03-e2ee-xwing-hpke.md) protected epoch keys but left every E2EE signature on Ed25519. Anyone able to forge 256-bit elliptic-curve signatures, including a malicious service, could have admitted its own device to the permission ledger and received every later epoch key, or forged execution intents that run commands on members' machines. Trust-root objects (ledger records including checkpoints, possession evidence, machine-sharing policies and member-invitation offers) now carry a composite ML-DSA-65 + ECDSA-P384 signature built as in RFC 10073, and every other device signature uses a separate ECDSA-P384 key. Device IDs are 32-byte fingerprints of the new keys, and automatic pairing uses the 128-bit scan-or-paste code. Hybrid signatures make the ledger about five times larger: ordinary records take about 3.5 KB and admissions about 7 KB. A checkpoint at every 129th position, joins from anchors authenticated out of band, and possession evidence kept off the ledger keep joins bounded. A native iOS signature module, ReInit, iroh channel binding and post-quantum transport key exchange are not implemented, and no external audit is recorded here.

## Context

**Before this change.** The X-Wing change protects epoch-key envelopes against harvest-now-decrypt-later. It explicitly kept Ed25519 for signatures, because quantum forgery is a real-time threat rather than a harvest risk, and because ML-DSA would have enlarged every record, frame and message. Lody's ledger differs from a chat session in one respect. Its records are verified again months or years later by devices that join from history, so a future forgery capability threatens trust that was established earlier. Formats were current-only and no production E2EE workspace existed, so the suite could change without migration.

**December 2026 signals, with their certainty.**
- The ONCD/NSA/CISA joint statement says frontier AI companies disclosed discoveries affecting "some cryptographic systems currently in use". It assesses that these "do not present an immediate and widespread threat" and names no algorithm.
- The NSA advisory *Immediate Actions to Push Toward Post-Quantum* asks National Security System operators to inventory algorithms not approved in CNSA 1.0/2.0. Its examples include elliptic curves other than P-384/P-521 and EdDSA. It accepts hybrid key exchange per RFC 10024 and names RSA-3072 or P-384 as the base size for roots. This repository could not fetch the PDF; the wording is as quoted by [Valsorda](https://words.filippo.io/nsa-advisory/).
- [Valsorda](https://words.filippo.io/nsa-advisory/) infers that 256-bit curves are "likely broken or significantly weaker" and that P-384 "might be fine as an interim solution". [Hurst](https://unmitigatedrisk.com/2026/12/why-the-nsa-wants-you-to-hurry/) notes that the list would read the same without a new attack.
- Eight companies [support](https://openai.com/index/joint-statement-post-quantum-cryptography/) moving to the NIST post-quantum standards.
- The owner chose to treat 256-bit curves as untrusted for new formats. Larger curves fail later under both quantum and classical progress, which buys migration time for real-time forgery risks, while post-quantum hybrids protect confidentiality and trust roots.

**What others do (public survey, December 2026).**
- No surveyed deployed group E2EE product signs membership or authorization changes with post-quantum signatures: Signal, WhatsApp, iMessage PQ3, Wire, Webex, Discord DAVE, RCS, Keybase, Tailscale Tailnet Lock, Keyhive and Matrix. They use post-quantum algorithms only for key establishment.
- Transparency logs and PKI are adopting ML-DSA. They sign checkpoints or tree heads rather than individual entries ([C2SP tlog-checkpoint](https://c2sp.org/tlog-checkpoint@v1.1.0), [MTC](https://ietf-plants-wg.github.io/merkle-tree-certs/draft-ietf-plants-merkle-tree-certs.html)).
- [RFC 9980](https://www.rfc-editor.org/info/rfc9980) makes ML-DSA-65+Ed25519 mandatory to implement in OpenPGP.
- [RFC 10073](https://www.rfc-editor.org/rfc/rfc10073.html) defines composite ML-DSA, including ML-DSA-65 with ECDSA-P384. It forbids reusing component keys, and warns that composites are not SUF-CMA.
- Membership systems give new members signed current state rather than full history. MLS uses Welcome and GroupInfo. Tailscale appends a checkpoint every 50 entries and compacts older ones.

## Goals

- **Trust roots.** No trust-root signature relies on elliptic curves alone. This covers anything that admits or revokes a device or member, changes roles, keys, capabilities or execution grants, or endorses state; each needs both ML-DSA-65 and P-384.
- **Device signatures.** No E2EE device signature uses a 256-bit curve.
- **Small hot paths.** Content frames and execution intents grow by tens of bytes, not kilobytes.
- **Bounded joins.** What a new device downloads and verifies to join depends on how far its anchor lies from its admission, normally one snapshot and at most 128 records, never on the ledger's age. An old invitation link or a delayed pickup pages further.
- **One suite per genesis.** No algorithm negotiation and no downgrade path.

## Non-goals

- Post-quantum signatures on content frames, RPC frames or execution intents. These wait for a compact standardized scheme such as FN-DSA, which can be adopted in place under a post-quantum root.
- Changing iroh's identity algorithm. iroh fixes EndpointIds to Ed25519 by design ([FAQ](https://docs.iroh.computer/about/faq), [issue #3849](https://github.com/n0-computer/iroh/issues/3849)).
- Forward secrecy or MLS.
- Private-key cryptography in environments without WebAssembly, in v1. A native iOS build is not implemented (see [Consequences](#consequences)).

## Anti-goals

- Per-record algorithm identifiers, runtime negotiation or downgrade paths.
- Silent fallback to weaker algorithms or to pure-JavaScript private-key code.
- A new interactive pairing protocol.

## Decision

### 1. Suite

`suiteId = 1` was redefined before the freeze. Encrypted development and staging workspaces had to be recreated; there is no migration.

| Purpose | Algorithm |
| --- | --- |
| Content and backups | XChaCha20-Poly1305 (unchanged) |
| Epoch-key envelopes | HPKE Base, X-Wing `0x647A` / HKDF-SHA256 / ChaCha20Poly1305 (unchanged) |
| Control signatures | Composite ML-DSA-65 + ECDSA-P384, constructed as RFC 10073 `id-MLDSA65-ECDSA-P384-SHA512` |
| Device signatures | ECDSA-P384 with SHA-384 |
| Hashes and KDF | SHA-256, HKDF-SHA-256; SHA-512 as the composite pre-hash; HKDF-SHA-512 for signature-key derivation (§2) |

### 2. Device keys

Every device kind uses the same key set: personal devices, machines, recovery devices R and Guest devices. A device simply does not use keys its role does not need.

| Key | Algorithm | Used for |
| --- | --- | --- |
| Encryption key | X-Wing (existing 32-byte seed) | Receiving epoch-key envelopes |
| Device signing key | ECDSA-P384 | Content and RPC frames, execution intents, envelope outer signatures, other device-signed objects (§5) |
| Control key | ML-DSA-65 + a second ECDSA-P384 key | Ledger records including checkpoints, possession evidence, machine-sharing policies, member-invitation offers (§5) |
| Transport key | Ed25519 (the existing Ed25519 seed, renamed) | iroh EndpointId only; never used for E2EE signatures |

- **Per workspace.** A device holds a separate key set for each workspace it belongs to.
- **New seed.** Each device draws a new random 32-byte signature seed.
- **Derivation.** HKDF-SHA-512, with no salt (RFC 5869's all-zero default), derives each key from the seed under its own info label:
  - `lody-e2ee/key/control-ml-dsa-65/v1\0` gives the 32-byte ML-DSA key-generation seed ξ.
  - `lody-e2ee/key/control-p384/v1\0` and `lody-e2ee/key/device-p384/v1\0` each give 56 bytes. Read as a big-endian integer c, they become the private scalar d = (c mod (n − 1)) + 1, the FIPS 186-5 "extra random bits" method.
- **Where keys are derived.** WebCrypto cannot import a bare P-384 scalar: JWK import also needs the public coordinates (RFC 7518 §6.2.2), and WebKit rejects PKCS#8 private keys that omit the public key ([bug 233705](https://bugs.webkit.org/show_bug.cgi?id=233705), still reported in 2026). The WebAssembly module that provides ML-DSA-65 therefore also reduces each scalar and computes its public point, and emits PKCS#8 that includes the public key. The client imports it as a non-extractable WebCrypto signing key and zeroes the temporary buffers. The same module derives the transport public key from its seed, which browsers did in JavaScript before. JavaScript never performs arithmetic on secret scalars.
- **Custody.**
  - The Node custody body is 112 bytes (80 before).
  - Client custody (web, iOS and Android) has a wrapped `signature-seed` purpose, covered by the shared custody vector and the native keychain plugins.
  - Recovery packages use format version 2, which adds the new seed. The 48-byte Ed25519 PKCS#8 and the X-Wing seed that version 1 stores remain; the Ed25519 key now serves as R's transport key. [Formats v1](../../../../specs/e2ee/formats-v1.md) fixes the exact package and the custody purposes.
  - The platform host-identity interface ([host identity keys](../../../../specs/host-identity-keys.md)) is not connected and still exposes an Ed25519/X25519 pair. It adopts this key set when it is connected and is not part of v1.
- **Key separation.** The two P-384 keys are distinct because RFC 10073 forbids using composite component keys standalone; a bundle whose two P-384 points are equal is invalid.

### 3. Device ID and key uniqueness

A device's 32-byte identifier is:

```
deviceId = SHA-256("lody-e2ee/device-id/v1\0" || controlPublicKey || signingPublicKey
                   || encryptionPublicKey || transportPublicKey)
```

- **Inputs.** `controlPublicKey` is the ML-DSA-65 public key (1,952 B) followed by the control P-384 point; `signingPublicKey` is the device P-384 point. Both P-384 points are SEC1 uncompressed (97 B), which matches WebCrypto `raw` export. `encryptionPublicKey` is the X-Wing key (1,216 B); `transportPublicKey` is the Ed25519 key (32 B). The key bundle is 3,394 B.
- **Where it applies.** deviceId replaces the Ed25519 public key wherever a 32-byte device identifier appeared before: record signer fields, frame headers, intent records and snapshot rows. Code that only stores or compares the identifier keeps its 32-byte shape.
- **Key changes.** Replacing any key, as a machine key replacement does, produces a new device.
- **Uniqueness.** A new deviceId does not by itself prove its keys are fresh, so admission checks each component separately:
  - Across every device ever admitted to the workspace, each component public key (ML-DSA-65, control P-384, device P-384, X-Wing and transport Ed25519) must be new. The committed state keeps a 32-byte digest of every component key of every device ever admitted, so full replay and snapshot-origin verifiers reach the same decision. This extends the earlier rule that rejected a reused encryption key anywhere in history.
  - Among active devices, each transport key belongs to exactly one device.
- **Keys without proof of possession.** Possession evidence (§7) proves the two signing keys. The X-Wing key cannot sign, and the transport key signs nothing in E2EE, so the joining device's signatures bind them without proving possession. Someone who copies such a public key from a pending request in the same workspace can make that request fail the uniqueness check. The copy gains nothing else: envelopes to that key open only with its private key, and transport identity is never authority (§14). The affected device retries with new keys.

### 4. Composite control signature

- **Construction.** Follow RFC 10073 for `id-MLDSA65-ECDSA-P384-SHA512`:
  - The message representative is `M' = Prefix || Label || len(ctx) || ctx || SHA-512(M)`, with prefix `CompositeAlgorithmSignatures2025` and label `COMPSIG-MLDSA65-ECDSA-P384-SHA512`.
  - `ctx` is the Lody domain of the signed object; for ledger records this is `lody-e2ee/sig/v2\0`, the successor of the `sig/v1` record-signing domain.
  - ML-DSA-65 signs `M'` with the label as its context. ECDSA-P384 signs `M'` with SHA-384.
- **Domains.** A composite signature passes the object's domain as `ctx` and signs the bare encoding as `M`. A device P-384 signature (§5) signs `domain || encoding`. An object signed both ways, such as possession evidence, applies each rule to the same encoding.
- **Lody encoding.** `mldsaSignature (3,309 B) || ecdsaSignature (r||s, 96 B)`, 3,405 bytes in total. RFC 10073 encodes the ECDSA component in DER; Lody deliberately uses fixed-length `r||s`, and standard test vectors are compared after converting between the two.
- **Signing.** The signer normalizes the ECDSA component to low-S before output. WebCrypto returns high-S about half the time: a review sample on Node 26.14 produced 31 high-S signatures out of 64.
- **Verification.** It succeeds only if both components verify and the ECDSA component is low-S.

### 5. Device signatures

**Signature rules.** All device signatures use ECDSA-P384 with SHA-384 and are encoded as fixed 96-byte `r||s`.
- Signers normalize to low-S, and verifiers reject high-S.
- Verifiers check inputs before calling any library, so WebCrypto and hosted JavaScript accept exactly the same set, as `packages/e2ee-core/INVARIANTS.md` requires. A public key is 97 bytes, starts with `0x04`, has both coordinates below p and lies on the curve. A signature has 1 ≤ r < n and 1 ≤ s ≤ (n − 1)/2.
- Every signed object keeps its own domain string. The domain version increases wherever the algorithm changes.

**Changed formats:**

| Object | New format | Change in size |
| --- | --- | --- |
| Content update frames | `version=1 \| orgEpoch \| docEpoch \| signerDeviceId(32) \| nonce(24) \| sealed \| signature(96)`; every content domain moves from `/v0` to `/v1`: key derivation, HKDF salt, AAD and signature, including the bound variants | Fixed overhead 143 → 175 B |
| Content snapshot frames | As update frames, plus the existing `u16be length \| continuationOffset` after the signer field; signature and AEAD keep binding these bytes | 175 + 2 + offset bytes |
| RPC frames | Content frame v1, as above | +32 B |
| Execution intents, including kind 3 schedule declarations | `version=2 \| kind \| signerDeviceId(32) \| ledgerPosition(8) \| ledgerHead(32) \| signature(96)`; domain `lody-e2ee/execution-intent/v2\0`; the signature covers the ledger claim (§9). A schedule declaration carries the claim made when it was signed. | 98 → 170 B |
| Epoch-key envelopes | Outer signature 96 B; domain `lody-e2ee/epoch-env/v3\0`; HPKE info unchanged | +32 B |
| Other device-signed objects | P-384 with bumped domains | +32 B per signature |

**Which signature each object uses.** Anything that admits or revokes, changes roles, keys, capabilities or execution grants, or endorses state uses the composite control signature.

| Signature | Objects |
| --- | --- |
| Composite control signature | Ledger records, including checkpoints; possession evidence (§7); machine-sharing policies; member-invitation offers, which would gate automatic admission (not implemented: unattended automatic admission is refused) |
| Device P-384 signature | Content and RPC frames; execution intents and schedule declarations; epoch-envelope outer signatures; installation reports; staging requests; credential bindings; machine offers and bootstrap records |
| HMAC with the pairing secret, no signature | Account-pairing requests and approvals |
| Retired | Snapshot endorsements and head attestations (`snapshot/v1`, `head-attest/v1`), replaced by checkpoints (§8); the automatic P-256 pairing exchange (§11) |

**Machine-sharing policies use the composite control signature.** A machine owner's policy grants others execution on that machine and project, so it is a trust root.
- The composite signature covers the complete policy, bound to its machine, generation, version and grants.
- Existing rules keep a policy valid after its signing device is revoked, but snapshots keep control keys only for active devices. Each policy therefore carries its signer's full public key bundle. The verifier recomputes the deviceId from the bundle and checks it against the verified table of devices ever admitted, before applying the existing machine-sharing rules.
- Inside the sealed frame the plaintext is `[policy, signerKeyBundle, compositeSignature]`. The frame keeps its outer device signature, which the hosted backend can check without decrypting.
- A machine's generation is its initial deviceId (before, its initial signing key). A device that joined from a checkpoint takes machine bindings and generation facts from its verified state (§10) instead of from ledger-included admission originals.

**Envelope outer signature.** It stays a device signature, not a composite. After decryption, recipients already check the epoch key against the commitment in the composite-signed ledger, so a forged outer signature cannot inject a different key.

### 6. Ledger records

- **Envelope and hash.**
  - A record is `[body, controlSignature]`.
  - The record hash is `SHA-256("lody-e2ee/rec/v2\0" || body)`. It covers the to-be-signed body only, not the signature, so composite signatures can never give one record two different hashes.
  - `previousHash` links bodies.
- **Positions.** Positions are zero-based: genesis is position 0, and after the record at position n the ledger length is n + 1.
- **Signer field.** `signer` is the signing device's `deviceId`.
- **Genesis.** Genesis carries the creator's full key bundle.
- **Admissions.** `admitMember` (tag 1) and `admitDevice` (tag 4) carry the new device's key bundle and a 32-byte `possessionDigest` (§7) instead of inline consent and possession signatures. They keep their other fields, such as the request ID, user ID and expiry of tag 1.
- **Byte layouts.** The key bundle is the CBOR array `[controlPublicKey, signingPublicKey, encryptionPublicKey, transportPublicKey]`. [Formats v1](../../../../specs/e2ee/formats-v1.md) fixes the exact tuples of genesis, admissions and both evidence formats.
- **New tag 12 `revokeDeviceAndPublishEpoch`.** Fields: `[12, targetDeviceId, epoch, commitment, history(72)]`.
  - It is exactly tag 5 followed by tag 7 in one record. It is valid only if both would be valid in that order at its position, so it grants no new authority: the target must be another device of the signer's own membership, never the signer itself, and the signer must be allowed to rotate (an Owner or Admin personal device).
  - It inherits tag 7's staging, read-back and commit rules; its envelope recipients are the active devices after the revocation.
  - For the self-service quota it counts like the tag 5 it contains.
  - Tag 5 followed by tag 7 stays valid. A Member revoking its own device still uses tag 5, and an Owner or Admin later publishes tag 7.
- **New tag 13 `checkpoint`.** Fields: `[13, parentPosition, stateDigest(32)]`; see §8 and §10.
- **Base operation set.** Tags 12 and 13 belong to the v1 base set and are not gated by a capability declaration, because they were added before the format freeze. Ledger position 1 must declare at least capabilities 1 and 2, so the per-membership device limits apply from the start (§10). Tags 14 to 16, for cloud machines, were added later in the same record format.

**Sizes**, from the v1 ledger vector (before) and `packages/e2ee-core/test/ledger-v2-vector.json` (now):

| Record | Before | Now |
| --- | --- | --- |
| Genesis | 1,408 B | 6,902 B |
| Member or device admission | 1,465–1,527 B | 6,920–6,997 B |
| Role change, revocation, epoch publication, removal | 156–264 B | about 3.5–3.6 KB |
| Revocation with rotation (tag 12) | 172 + 247 B as two records | 3,623 B |
| Checkpoint | — | 3,516 B |

### 7. Possession evidence off the ledger

**Two evidence formats.** Each is canonical CBOR in the existing ledger CBOR subset, signed by the joining device with both new keys: a device P-384 signature and a composite control signature.
- **Member admission evidence (tag 1).** Domain `lody-e2ee/join-evidence/v1\0`; fields: genesis, request ID, user ID, expiry and key bundle. It replaces the earlier join-request signature.
- **Device admission evidence (tag 4).** Domain `lody-e2ee/possess/v3\0`, the successor of `possess/v2`; fields: genesis, membership ID, device kind, machine ID where present, and key bundle.

Verifiers compare each field with the admission record field by field. Evidence is about 7.0 KB: a 3,394 B key bundle plus 3,501 B of signatures and the remaining fields.

**At admission.**
- The approving device and the hosted backend each verify the full evidence before admitting the device. The backend is outside this repository; the statements about it here are its contract.
- Every admission append carries its evidence bytes, including registering recovery device R and admissions that R approves while restoring. The hosted backend checks them against the record's digest and persists the exact bytes before the admission compare-and-swap, in the same transaction as the writer reservation. Retries after an unknown outcome reuse the same bytes.
- The ledger record stores only `possessionDigest = SHA-256("lody-e2ee/possess-evidence/v1\0" || evidence)`.

**Client limits.**
- The account-pairing client allows 16 KiB for each row's proof (1,024 B before). One account-pairing request covers up to 64 workspaces, so its evidence can reach about 460 KB (about 920 KB as hex). Request rows do not repeat the fields the evidence already carries, such as the public keys, and the hosted request limit and storage must fit it.
- The member-join key package has one hex layer, and its limits fit 16 KiB of evidence. The earlier double encoding was capped at 24,576 characters, and evidence alone would have needed about 27,600.

**Retention.** The backend keeps the exact evidence bytes immutable for the workspace's whole life and erases them only with the workspace. Auditors fetch the evidence and check it against the digest.

**The trust trade-off.** Readers replaying the ledger accept the approver's composite signature as attestation that possession was checked. This mirrors a certificate authority, which verifies a request's self-signature but does not embed it in the certificate. The added trust is small:
- An approver who wants to admit a device it should not can already do so directly.
- Outside parties cannot forge the approver's composite signature.

Keeping evidence in the ledger instead would push admissions over the 8 KiB record limit and make the ledger about 35% larger.

### 8. Checkpoints, joins and catch-up

**Fixed positions.**
- Checkpoints occupy exactly the positions that are multiples of 129. Genesis is checkpoint 0 at position 0, and the checkpoint at position 129k follows 128 ordinary records.
- Every verifier, the hosted backend included, rejects any other record at those positions and a checkpoint anywhere else. Nobody can skip or add a checkpoint, and enforcing the cadence needs no extra state.
- The next writer appends it: any active device of any kind, including machines and recovery device R, whose recovery submission path accepts checkpoints too. Concurrent writers retry on the same parent head through the existing compare-and-swap. Checkpoints do not count toward the self-service quota.
- A writer whose next position is a checkpoint position appends the checkpoint first, or adopts the one another writer appended, and only then signs its own record. Flows that journal exactly one signed original per command take this step before signing.
- Writing a checkpoint grants no authority. Trust in a checkpoint never comes from its signer's role (see below), so workspaces whose administrators are inactive still get checkpoints.

**What a checkpoint commits to.**
- A checkpoint at position `n + 1` commits to the authorization state after its parent record at position `n`, whose hash is its `previousHash`; it never commits to its own hash (§10).
- Every device that replays across a checkpoint recomputes the digest and treats a mismatch as an invalid record. The hosted backend does the same before accepting the append. A device therefore never extends the chain past a checkpoint it has not verified.
- The hosted backend already verifies every record with the core library. It builds the snapshot from its own verified state and stores it before it accepts the checkpoint, so a checkpoint never exists without its snapshot and no device has to upload one. Joining devices still check the snapshot against the digest.

**How a new device joins.** Each entry path authenticates an anchor out of band. The device never trusts a checkpoint because of role claims inside the snapshot it commits to.

| Entry path | Anchor authenticated out of band | How the device uses it |
| --- | --- | --- |
| Account pairing | The approval MAC, keyed by the pairing secret, binds each workspace row's genesis and the hash of the admission record the approving device appended | Joins from the latest checkpoint before that record, replays to it, and checks that its hash matches and that it admits this device's own key bundle |
| Remote machine pairing | The command the user pastes on the machine pins genesis, the approving personal device's deviceId and the position and hash of the latest checkpoint that device verified. It also carries that device's P-384 key, so the machine can check the command's signature before any network step | Replays from that checkpoint to its own admission record, checking on the way that the signer is an active personal device of the expected membership. Another personal device of the same member may finish an interrupted pairing |
| Same-machine pairing | The desktop app hands the local CLI genesis, its own deviceId and P-384 key, and its latest verified checkpoint over the same-user local socket, which does not pass through the server | As for remote machine pairing |
| Member invitation by link | The inviting device generates the link, and the administrator sends it outside the server. Next to the genesis pin it carries the position and hash of the latest checkpoint that device verified | Replays from that checkpoint, verifying on the way the authority of whoever approved the admission (the inviter or another administrator), paging archived records if the hot segment has moved on |
| Email invitation | None beyond the server, as the [invitation trust](../../../../specs/e2ee/invitation-trust.md) Spec states | Keeps first-use trust in server-provided state until the user compares a safety code |

- Before the first checkpoint, the anchor chain starts at genesis.
- Links, deep links, machine pairing commands and local handoffs carry the genesis hash instead of the genesis record. A v2 genesis record is about 6.9 KB, more than a QR code holds (at most 2,953 bytes); the joining device fetches the record and checks its hash. Before admission a machine needs only the hash, which its evidence names; it fetches the genesis record with the rest of its anchor during activation. The signed member-invitation offer also stays off the link: the link carries the offer without its composite signature, which the approving device checks.
- A machine keeps the anchor from the first command of a pairing, which always precedes its admission. When another device finishes an interrupted pairing with a newer command, the machine still replays from that first anchor, so it keeps checking who signed its admission against its retained preparation.
- The same paths serve devices approved by Members, which replayed the full history before.
- A device whose admission is older than the hot segment pages archived records from its anchor. Before installing keys it confirms it is still active at the head.
- Possession evidence names the device's membership before any anchor exists. A new account-pairing device therefore takes its membership ID from the workspace list, and the approving device, which belongs to that membership, checks it before admitting. Until its admission verifies, the device treats that ID as unconfirmed. When a request expires or the membership changes, the approving device first looks for the prepared keys in its verified ledger. An admission still in force is delivered again; otherwise the new device sends a new request, with new keys if those keys were admitted and later revoked, or with the same keys and new evidence if they were never admitted.
- A device whose identity was admitted before catches up from its own pin to decide whether that identity was lost, instead of replaying from genesis. An identity that was prepared but never admitted has no pin and is handled as new.
- Replay from genesis is an audit operation for administrator devices and auditors.

The approving party's device verified the checkpoint before extending past it, so the out-of-band anchor also vouches for the checkpoint. This keeps the rule that snapshot trust is anchored in a party authenticated out of band.

**What this replaced.** Before, an endorsing device signed a snapshot and a head attestation for each join: snapshot-first invitations delivered them through the join mailbox, and account pairing sent an invitation snapshot through the pairing relay. [Checkpoint joins](../../../../specs/e2ee/snapshot-join.md) retired both. The joining device fetches the snapshot by digest from hosted storage, so no join message carries the whole authorization state.

**How an existing device catches up.**
- A device never drops its rollback pin. It replays from its pin, fetching archived records when its pin lies in an archived segment.
- Catch-up is paged and resumable: each page is at most 8 MiB, and progress is persisted between pages. There is no hard limit; a user may instead re-pair a far-behind personal device.
- Recovery device R replays from genesis in the same resumable pages, because its package holds genesis, head and length but not the state at that position. It checks that the chain passes through the pinned head and length, then confirms R is still valid. This needs no online administrator, and the approved recovery rule that the package head must appear in the chain still holds.
- A client keeps its join anchor: genesis, or the checkpoint it joined from and that snapshot's digest. When a local storage format changes, it rebuilds by replaying from that anchor instead of from genesis.

**Hosted storage** (contract for the backend, which is outside this repository).
- The hot segment starts at the latest checkpoint, and the existing 8 MiB stream budget applies to it.
- The hot segment's start advances only after the earlier segment and the new checkpoint's snapshot are durably stored in the cold archive.
- Clients read records by position through one interface that spans archived and hot records, and they check continuity through `previousHash`. Segment boundaries are a storage detail that clients never need.
- Archived records and snapshots are immutable, readable by the workspace's devices, and deleted only with the workspace.

At about 4.4 KB per record on average, a hot segment of one checkpoint and up to 128 records is about 0.57 MB.

### 9. Fork detection

**Execution intents carry a ledger claim.** Each intent carries the signer's verified ledger position and head (40 bytes), covered by its signature. Only after the signature and the signer's execution authority verify does the target machine classify the claim:

| Result | Meaning | Action |
| --- | --- | --- |
| Match | The machine's chain has the same head at that position | Proceed |
| Unknown | The machine has no hash for that position: it is behind, or joined from a later checkpoint | Proceed, and recheck when the position becomes verifiable |
| Conflict | The machine has a different verified head at that position | Refuse that input and record the signed intent as evidence |

**Positions before the anchor.** A machine that joined from a later checkpoint makes an earlier position verifiable by fetching the archived records between that position and its anchor and checking the hash chain back from the anchor, which needs no signature checks. It does this in the background, in the same resumable pages as catch-up, so claims in long-lived schedule declarations are checked too.

**Halting.** Two validly signed records with the same parent do not prove that the server forked the ledger: every writer that loses a compare-and-swap leaves one behind, and any signer can produce such a pair on purpose. The hosted backend signs nothing, so no record pair proves a fork.
- A conflicting claim from another member's device only refuses that input. The machine records it and shows it to the machine owner.
- A conflicting claim from a device of the machine owner's own membership also stops the machine from starting inputs for that workspace, because the owner decides for their own machine. It resumes once the owner resolves the conflict, for example by comparing safety codes.
- The machine records each resolution by workspace, signing device, position and both heads. A conflict already resolved never halts the machine again, even when the same schedule declaration is verified at its next run; inputs carrying it stay refused.

**Safety code.** Unchanged from the [whitepaper](../../../../specs/e2ee/whitepaper.md): it binds the protocol, organization, genesis, the current verified position and head, and the authorization-state digest at that position, computed as in §10. Devices compare codes at the same position; a device that is behind syncs first. Deriving the code from the latest checkpoint instead would miss anything after it, such as a newly admitted member's substituted key.

**Not carried in v1.** RPC requests, presence and content frames carry no ledger head.

### 10. Authorization-state digest and snapshot format v7

**The digest.**
- Checkpoints commit to a canonical authorization-state digest, defined once and frozen with the ledger format. It is versioned independently of snapshot transport formats, because every future client must reproduce it byte for byte when it replays a checkpoint.
- The digest covers genesis, suite ID, the parent position and head, and every fact replay needs to verify the next record identically to a full replay. That is at least every field snapshot v6 stored, keyed by deviceId, plus the new facts:
  - memberships, with user ID and role;
  - every device ever admitted: its membership, kind (personal, machine or recovery), whether it is active, the digest of each component key, and its device P-384 key for attribution;
  - machine bindings and generation facts, which distinguish an atomic key replacement from a revocation followed by readmission;
  - epoch commitments, history packets, the base epoch of each abandoned epoch, and whether rotation is required;
  - closed joins;
  - capabilities.
- Tables are committed as Merkle roots over canonical entries sorted by key, using the Merkle tree hash of RFC 9162 §2.1: leaf hashes are `SHA-256(0x00 || entry)`, interior nodes are `SHA-256(0x01 || left || right)`, and the RFC defines the empty tree and uneven splits.
- Each device entry is self-contained: its deviceId, membership, kind, status, machine binding and the digest of every component key. Full public keys travel in the snapshot and are checked against those digests. A later snapshot transport, such as a Merkle device table, can then prove one device's entry without carrying every device's keys, and checkpoints never need a new format for it.
- Independent vectors cover genesis through the first checkpoint, including both machine-generation cases.

**Snapshot format v7** is the first transport for this state; later transports must reproduce the same digest.
- `DEVICE_ROW` is keyed by `deviceId`. Every device ever admitted keeps its component key digests and its device P-384 key (97 B), so content it signed can still be attributed after revocation.
- Each active device also stores its encryption key (1,216 B), control key (2,049 B) and transport key (32 B).
- Archived snapshots stay immutable for the workspace's life. A later transport either keeps a reader for v7 or re-encodes archived snapshots; the transport-independent digest verifies either result.

**Capacity.**
- An active device costs about 3.4 KB, and active devices per workspace are capped at 4,096. That is the limit of the epoch-staging protocol (a rotation must stage an envelope for every active device). The cap applies to the active count after an operation, so an atomic machine-key replacement still works at the cap. Any other admission waits until a slot frees, including one that recovery device R signs; R cannot revoke the lost device itself.
  - New workspaces therefore declare capability 2 together with capability 1, so the [control-plane availability](../../../../specs/e2ee/control-plane-availability.md) limit of 32 active devices per membership applies from the start. Without it, one member's self-service admissions could fill the cap within the byte quota in a few months, and an Owner left with only R could not restore until someone freed a slot. Capability 2 brings its existing rules with one amendment: a Guest membership may admit personal devices and its own recovery device R, never machines, so Guests keep recovery as the permission ledger intends. R cannot admit a new personal device for a membership that already has 32 active devices. An atomic machine-key replacement still works at 32 active devices. Admissions over time are not limited; the former cap of 128 was [removed](2026-10-28-e2ee-spec-approval.md#lifetime-device-password-change-and-sharing-list-limits-removed).
- 4,096 active devices take about 14 MB. History keeps growing even when the device count does not: about 300 B per revoked device and 104 B per rotation. A maximal workspace replacing devices every 2.5 years passes 16 MiB after about four years.
- Snapshots therefore have no format size limit. They are stored and sent in chunks of at most 2 MiB, and the 16 MiB figure is a planning budget, not a cap: refusing admissions could not stop rotations from growing the history, and a checkpoint must always be able to store its snapshot. Client retention budgets scale with the snapshot.
- A client still bounds every download before it can verify it. Each record adds at most one membership, device, join and epoch, so the snapshot at an authenticated position n is at most n times the largest such contribution, about 4 KB. Where the position is not authenticated, as on the first use of an email invitation, the client applies its own download budget instead. The client checks chunks as they arrive within the budget, and replaces its stored snapshot and anchor atomically only after the digest matches.
- A Merkle-table snapshot transport, which lets a joining device skip history it does not need, is the later optimization for very large workspaces and needs no checkpoint format change.

### 11. Pairing

**The change.** The automatic P-256 comparison exchange is removed. [Account pairing](2026-11-01-e2ee-account-personal-pairing.md#code-only-approval-2026-12-04) owns the current flow.
- Automatic requests remain. Approval requires scanning or pasting the existing 128-bit pairing code: a QR code, or 28 characters with a checksum. Both approved directions of the [manual protocol](2026-11-01-e2ee-account-personal-pairing.md) still apply, including deselecting any workspace before approving. The approval MAC identifies the approving device by its deviceId.
- Instant QR, the bearer-code mode removed on 2026-11-27, stays removed.

**Why.**
- In the removed exchange, both the comparison code and the pairing secret derived from the ephemeral P-256 exchange alone. A relay able to solve P-256 within the ten-minute window could therefore substitute device keys without changing the comparison code.
- Making the 6-digit path post-quantum would need a new KEM-based protocol and its own review.
- The code path transfers its secret out of band and uses only hashes and MACs.

**Payload.** The pairing request carries each workspace's possession evidence (§7), about 5.6 KB more per workspace than before. The hosted request limit must fit it.

### 12. Other encryption paths

**`rpc-secret`.** v2 message types use X-Wing HPKE instead of `ECDH-P256-AES-256-GCM`.
- **Negotiation.** Released machines silently drop requests they cannot parse, so a client cannot learn the version by trial. Machines advertise v2 in their machine protocol capabilities, which clients already read before using newer workflows, and a client sends a secret only to a machine that advertises it. It never retries a business request under another version.
- **What v2 authenticates.** Each v2 envelope authenticates its own version label, its `keyId`, and the context its call site binds. Several flows encrypt only one direction, and not every context carries a nonce.
- **v1 is gone.** The proposal kept v1 for ordinary workspaces during a transition, covering remote automation control, Sorbet provider management (`machine/sorbet-control`), simulator viewer URLs, and OAuth code and authentication-input envelopes. The current code accepts only v2, in ordinary and encrypted workspaces alike.

**Session-share delivery.** RSA-2048 OAEP is replaced by `version: 2`, X-Wing HPKE, keeping version 1's binding of request ID and origin.
- **Direction.** The CLI that will read the share creates the key pair and sends its public key in the request; the web or desktop client encrypts to that key.
- **Retries.** A request keeps the key it was created with across CLI restarts and retries.
- **Version 1 is gone.** The proposed dual-key transition is over: there is no RSA key and no RSA fallback.

**Without WebAssembly.** Clients without WebAssembly (§13) also lack the `rpc-secret` and share-delivery features of ordinary workspaces.

### 13. Runtime

- **Private-key operations.** X-Wing, ML-DSA-65, P-384 key derivation and transport public-key derivation run only in WebAssembly; P-384 signing runs only in WebCrypto, except in the native engine below. Native iroh derives its own EndpointId from the same transport seed.
  - The [native engine](../../../../specs/native-engine-cloud-e2ee.md) on desktops and machines seals and signs content itself. Core installs only the device P-384 private key it derives, never the signature seed, so the engine cannot derive the control key or produce a control signature. The engine signs with the same RustCrypto `p384` code and normalizes to low-S.
  - Clients have no pure-JavaScript fallback. Without WebAssembly they fail closed with guidance, so iOS Lockdown Mode is unsupported ([WebKit bug 273824](https://bugs.webkit.org/show_bug.cgi?id=273824)).
  - The client X-Wing JavaScript fallback (`xwing-hpke-js.ts`) is removed.
- **Verification only.** Code that verifies with public data alone may use JavaScript from an established library where WebAssembly is unavailable, for example in hosted backend isolates.
- **Signature module build.** The ML-DSA-65 and P-384 derivation module compiles from Rust to WebAssembly with a pinned toolchain and a reproducible build, like `wasm/xwing-hpke`.
- **Libraries.** The module uses RustCrypto [`ml-dsa`](https://crates.io/crates/ml-dsa) and [`p384`](https://crates.io/crates/p384). `ml-dsa` is the most widely adopted pure-Rust ML-DSA crate; it implements final FIPS 204, including key generation from ξ and context strings, and its CI builds for `wasm32-unknown-unknown`. It had never been independently audited as of December 2026. Callers use its context-taking signing and verification functions, because its generic `Signer` interface fixes an empty context. The 56-byte P-384 reduction uses the `crypto-bigint` types that `p384` re-exports.
- **`ed25519-strict`.** This WebAssembly module is removed, because nothing verifies Ed25519 E2EE signatures; iroh verifies its own handshakes natively.

### 14. iroh

- **Binding.** EndpointIds remain Ed25519. Admission records register each device's transport key, and a dialer finds a machine's EndpointId there. The dialer's transport identity is never authority: the receiver authorizes each frame by its device signature, so listeners need no EndpointId allowlist.
- **Not implemented:**
  - Channel binding: after the handshake, each side signs iroh's exported keying material (RFC 5705) with its device P-384 key. iroh maintainers suggest this kind of in-connection binding ([discussion #4532](https://github.com/n0-computer/iroh/discussions/4532)).
  - Post-quantum transport key exchange: `tls-aws-lc-rs` with X25519MLKEM768 ordered first.
- **Version.** `packages/iroh-native` uses iroh 1.6.0. Nothing in this repository requires relay protocol v3 for [GHSA-6c8f-xpqm-ff3v](https://github.com/n0-computer/iroh/security/advisories/GHSA-6c8f-xpqm-ff3v).

### 15. Limits

| Limit | Before | Now |
| --- | --- | --- |
| Ledger record (`MAX_RECORD_BYTES`) | 8,192 B | 8,192 B (admissions about 7.0 KB) |
| CBOR byte string (`MAX_BSTR_BYTES`) | 2,048 B | 4,096 B |
| Envelope frame | 2,048 B | 2,048 B (about 1.4 KB used) |
| Authorization snapshot | 2 MiB | No format limit; chunks of at most 2 MiB; 16 MiB planning budget |
| Active devices per workspace | 4,096 by the staging limit | 4,096, also enforced at admission |
| Hosted ledger stream budget | 8 MiB, whole stream | 8 MiB, hot segment |
| Catch-up page | — | At most 8 MiB, resumable |
| Recovery history read | 256 pages | Paged and resumable, no total cap |
| Realtime RPC body (frame cap 1 MiB unchanged) | 1 MiB − 143 B | 1 MiB − 175 B |
| Snapshot continuation offset (under the SDK's 4,096-byte sealing overhead) | 3,950 B | 3,918 B |
| Machine-sharing policy frame | 256 KiB + 143 B | 256 KiB + 175 B + about 6.8 KB for the signer's key bundle (3,394 B) and composite signature (3,405 B), carried next to the encoded policy so the policy's own CBOR limits stay unchanged |
| Account-pairing row proof (client) | 1,024 B | 16 KiB |
| Member-join key package (client) | Request 8,192 hex characters, wrapped hex in JSON in hex, 24,576 characters overall | One hex layer; fits 16 KiB of evidence |
| Account pairing request | 1 MiB encoded | 2 MiB encoded, for up to 64 workspaces of evidence |
| Self-service device quota | 10 records/hour, 30/day per membership | Byte-based; defaults 96 KiB/hour and 256 KiB/day per membership; checkpoints exempt |

### 16. Sizes and performance (estimates)

**Three-year ledger totals.** Assumptions: 2–5 devices per person plus one recovery device, each device replaced about every 2.5 years, and 15% member turnover per year.

| Workspace | 2 devices each | 5 devices each |
| --- | --- | --- |
| 10 people | 0.11 → 0.6 MB | 0.24 → 1.2 MB |
| 20 people | 0.22 → 1.2 MB | 0.49 → 2.5 MB |
| 50 people | 0.56 → 2.9 MB | 1.2 → 6.3 MB |
| 200 people | 2.2 → 11.6 MB | 4.9 → 25 MB |

**Verification speed.** These measurements were taken during design review on an Apple M5 Pro with Node 26 and have not been re-run.

| Operation | Time |
| --- | --- |
| ML-DSA-65 verify, pure JavaScript | 1.2–1.6 ms |
| ML-DSA-65 sign, pure JavaScript | about 7 ms |
| P-384 verify, Node WebCrypto | about 0.3 ms |
| P-384 verify, pure JavaScript | 2.25–3.85 ms |
| Ed25519 verify, current WebAssembly | about 0.07 ms |

**WebAssembly build.** Measured on 2026-12-04 on an M-series Mac across Node 26, Chrome, Firefox, Safari, Electron and the iOS simulator: `ml-dsa` 0.1.2 with `p384` 0.14 at `opt-level = "s"` and `wasm-opt -Os` was 80,509 B (32,719 B gzipped), or 127,574 B if merged with the X-Wing module. ML-DSA-65 key generation takes 0.48–0.78 ms, signing 1.60–2.72 ms and verification 0.39–0.53 ms. The module first shipped at 116,204 B. Phone hardware is unmeasured.

Since 2026-12-23 the module is built with `opt-level = 3` (191,865 B) and keeps the last 8 expanded ML-DSA public keys, because ledger replay is dominated by verification. In Node 26 on a busy Linux server, median verification fell from 1.41 to 0.35 ms and signing from 3.17 to 1.46 ms. The faster build uses up to 420 KiB of stack instead of 265 KiB, so `pqsig_wipe` now clears 512 KiB; a test compares the two.

**iOS key import.** WebKit bug 233705 was still open. Safari 27.0.1 and the iOS 26.5 simulator import the 185-byte PKCS#8 that includes the public key, then sign and verify; they reject the 80-byte form without it, as expected. iOS 16.4 itself is untested, because current Xcode installs no iOS 16.4 simulator.

**Hosted backend.** Convex's default runtime compiles WebAssembly synchronously in queries, mutations and actions and provides `crypto.subtle` ECDSA P-384, per its documentation and runtime source, so it can verify with the same module. The 1-second user-code limit and 64 MiB heap bound how much a single transaction replays, not single verifications. No production deployment check is recorded here.

## Alternatives considered

| Alternative | Why not chosen |
| --- | --- |
| Keep Ed25519 everywhere until signals harden | ReInit is not implemented, and a later migration needs Ed25519 to still be trustworthy. The ledger is verified long after signing. The owner's posture rejects 256-bit anchors for new formats. |
| ML-DSA-65 + Ed25519 composite (OpenPGP algorithm 30) | Standard and about 33 B smaller per key, but it keeps a 256-bit curve in the trust root, against the owner's posture. |
| P-521 or Ed448 | RFC 10073 pairs them only with ML-DSA-87, making the ledger about 40% larger. WebKit's P-521 support is uncertain. They buy no quantum resistance over P-384. |
| ML-DSA-44 | About 26–32% smaller. ML-DSA-65 matches the category of ML-KEM-768 and keeps margin against lattice cryptanalysis. |
| ML-DSA on content frames or intents | 2.4–3.3 KB per frame or user turn. No surveyed messaging product does this. |
| Pairwise MACs or side-stream signatures for intents | New protocol state and machinery for every device–machine pair. |
| FN-DSA (Falcon) | Not yet standardized; constant-time sampling is hard. It remains a later in-place option for device signatures. |
| Possession evidence in the ledger | About 35% larger ledger, and admissions over 8 KiB. |
| 6-digit KEM-SAS pairing | A new protocol, with a comparison of only about 20 bits. |
| Pure-JavaScript fallback | Doubles the audit surface, and JavaScript cannot guarantee constant-time secret operations. |
| Merkle device table now | At the 4,096 active-device cap a full snapshot is about 14 MB plus history, carried in chunks; the Merkle-structured digest (§10) lets a Merkle-table transport arrive later without a new checkpoint format. |
| Hybrid signatures on some record types only | Almost every record type changes keys or permissions. |
| Signing only ledger heads, or batching | Each record's authority must come from its actor. Write rates are low. |
| Trusting the latest checkpoint because its signer is an Owner or Admin in the state it commits to | The checkpoint would vouch for itself: with only a genesis pin, a malicious service could fabricate a state that names its own key as Owner. |
| A Merkle accumulator or skip links in checkpoints, so returning devices skip archived records | Catch-up becomes bounded, but it proves only that the old head is included, not that the skipped records were authorized. Replaying from the pin keeps today's rollback and authorization rules. |
| Halting a workspace on any conflicting ledger claim | One misbehaving member could stall everyone's inputs. Only the machine owner's own devices can halt their machine. |
| Treating two validly signed records with the same parent as fork evidence | A writer that loses a compare-and-swap leaves such a pair, and any signer can make one on purpose, so one device could halt every machine. |
| A hard 16 MiB snapshot limit that refuses further admissions | Rotations keep adding history even when admissions stop, so a full workspace would eventually be unable to write the snapshot for its next checkpoint. |
| A checkpoint whenever 128 records have passed, enforced only by the hosted backend | Verifiers could not tell a skipped or extra checkpoint from a valid one. Fixed positions make the cadence a ledger rule that every verifier checks. |
| Generating P-384 keys inside WebCrypto instead of deriving them from a seed | Every custody format and recovery package would have to store two exported PKCS#8 keys beside the ML-DSA seed. Seed derivation keeps one 32-byte secret per device and makes vectors reproducible. |

## Consequences

- **Formats.** All E2EE ledger, frame, intent, envelope, snapshot, policy, custody and recovery formats changed. Vectors come from an independent implementation, and earlier development and staging encrypted workspaces cannot be read.
- **Reversals.** This decision reverses:
  - the X-Wing note's rejection of signature migration in v1;
  - the X-Wing change's client JavaScript fallback (§13);
  - the 2026-10-29 client custody approval's pure-JavaScript Ed25519 and X25519 private keys;
  - the 2026-10-28 approvals that kept `possess/v2` and recovery package `formatVersion: 1` with its 48-byte PKCS#8 key;
  - the 2026-11-27 decision that automatic pairing uses only the six-digit path;
  - the v1 execution-intent format;
  - the iroh rule that EndpointId equals the ledger signing key;
  - the endorser-signed snapshot and head attestation of the approved [snapshot-first invitations](../../../../specs/e2ee/snapshot-join.md) Spec, replaced by checkpoint joins.
- **Audit.** An external audit must also cover ML-DSA WebAssembly, the composite construction, P-384 key derivation and handling, possession evidence, the state digest, checkpoints and archive handling. No such audit is recorded in this repository.
- **Lockdown Mode.** iOS users in Lockdown Mode cannot use encrypted workspaces, nor the `rpc-secret` and share-delivery features of ordinary workspaces. Compiling the same Rust code natively for iOS would lift this and keep secret keys out of the web view; it is not implemented. Such a build must pass the same vectors, and verification should move with it, because Lockdown Mode also turns off JavaScript JIT.
- **Large workspaces.** A workspace holds at most 4,096 active devices. A new device joining one at the cap downloads about 14 MB of snapshot plus history, which grows slowly with every revocation and rotation; a Merkle-table transport is the later fix.
- **No precedent.** No surveyed deployed product offers a precedent to copy.
- **Not implemented.** The native iOS signature module; iroh channel binding, X25519MLKEM768 key exchange and a relay protocol v3 requirement (§14); ReInit; unattended automatic member admission; the Merkle-table snapshot transport; and the key set in the unconnected platform host-identity interface.

## Verification

The owner approved the matching Spec revision, whitepaper 0.21, on 2026-12-04 ([approval](2026-10-28-e2ee-spec-approval.md#post-quantum-signatures-and-checkpointed-ledger-whitepaper-021)).

- **Vectors.** Independent Python generators in [`packages/e2ee-core/test`](../../../../packages/e2ee-core/test/generate-ledger-v2-vector.py) cover the [ledger, both evidence formats, state digests, snapshot v7 and recovery package v2](../../../../packages/e2ee-core/test/ledger/ledger-v2-vector.test.ts), [composite signatures and key derivation](../../../../packages/e2ee-core/test/pq-signature.test.ts) including an RFC 10073 vector, [content frames](../../../../packages/e2ee-core/test/content-v1-vector.test.ts), and envelopes, execution intents, pairing, policies and member offers.
- **State and joins.** [State v7](../../../../packages/e2ee-core/test/ledger/state-v7.test.ts), [replay](../../../../packages/e2ee-core/test/ledger/replay.test.ts), [checkpoint joins in core](../../../../packages/e2ee-core/test/ledger/checkpoint-join.test.ts) and [in the client](../../../../packages/e2ee-client/test/checkpoint-join.test.ts).
- **Rotation.** [Epoch rotation](../../../../packages/e2ee-core/test/keys/epoch-rotation.test.ts), including tag 12.
- **Machine sharing.** [Policies signed by a later-revoked device](../../../../packages/e2ee-core/test/machine-sharing.test.ts).
- **Forks.** [Claims and resolutions in the execution journal](../../../../apps/cli/src/lib/e2ee/realtime-journal.test.ts).

Hosted-backend enforcement and archiving, phone performance, iOS 16.4 and an external audit are not verified in this repository.

## Related notes

This decision changes or partially supersedes:
- [X-Wing HPKE](2026-12-03-e2ee-xwing-hpke.md): its signature alternative and its client JavaScript fallback were reversed.
- [Account personal pairing](2026-11-01-e2ee-account-personal-pairing.md): the automatic comparison path, the inline snapshot invitation and the endorser pin were replaced.
- [Signed execution intents](2026-11-10-e2ee-signed-execution-intent.md): the record format changed.
- [iroh transport](2026-11-10-e2ee-iroh-transport.md): EndpointId is no longer the signing key.
- [Ledger records](2026-10-11-e2ee-ledger-records.md): the record envelope, signing and hash domains changed.
- [Format freeze review](../../rejected/architecture/2026-10-28-e2ee-format-freeze-review.md): the v1 record format is no longer frozen as reviewed there.
- [WebAssembly Ed25519](../../archived/architecture/2026-10-20-e2ee-wasm-ed25519.md): retired, because nothing verifies Ed25519 E2EE signatures.
- [MCP share link delivery](../feature/2026-09-16-mcp-share-link-delivery.md): delivery moved from RSA-2048 to X-Wing as `version: 2`.
- [Current decisions](2026-10-15-e2ee-current-decisions.md) and [Spec approvals](2026-10-28-e2ee-spec-approval.md): the approvals listed under Consequences changed.
- [Compact ledger state](../../rejected/architecture/2026-10-20-e2ee-compact-ledger-state.md): the shared state encoding became the authorization-state digest and snapshot v7.
- [Machine sharing](2026-10-28-e2ee-machine-sharing.md), [machine ledger binding](2026-10-27-e2ee-machine-ledger-binding.md), [remote machine pairing](../feature/2026-10-27-e2ee-remote-machine-pairing.md) and [machine pairing journal](2026-10-26-e2ee-machine-pairing-journal.md): policy signatures, possession and pairing anchors changed.
- [Team joining](../feature/2026-10-28-e2ee-team-joining-native.md), [open contracts](../../proposed/architecture/2026-10-15-e2ee-open-contracts.md) and [realtime contract](2026-10-26-e2ee-realtime-contract.md): joins start from checkpoints, and the iroh key is a transport key.
- [Recovery vault desktop](../feature/2026-10-30-e2ee-recovery-vault-desktop.md): package keys use format version 2.
- [Host identity keys](../../proposed/architecture/2026-10-10-host-identity-keys.md): the unconnected interface does not have the new key set yet.
- [Personal desktop join](../../rejected/architecture/2026-10-26-e2ee-personal-desktop-join.md): fully replaced by checkpoint joins.

## Evidence

- **Record sizes.** The v1 ledger vector as of PR #3749, and `packages/e2ee-core/test/ledger-v2-vector.json`, decoded per record type.
- **Code facts before the change** (as of PR #3749).
  - The automatic pairing exchange took its comparison code and secret only from P-256 ECDH.
  - The `rec/v1` record hash covered signature bytes.
  - Tag 5 revoked only the signer's own devices, and reused encryption keys were rejected across history. Both still hold (`packages/e2ee-core/src/internal/ledger/policy.ts`).
  - Epoch staging already had a 4,096-recipient limit (`packages/e2ee-core/src/host/staging.ts`).
  - Machine RPC responses encrypted to the caller's `responseKey`, as they still do (`packages/loro-streams-rpc/src/machine-rpc-server.ts`).
- **iroh.** Identity is Ed25519 in `iroh-base` and `iroh/src/tls/verifier.rs` (v1.4.1, v1.6.0), and in the [FAQ](https://docs.iroh.computer/about/faq).
- **ML-DSA library survey (crates.io, 2026-12-04).** Downloads, total and last 90 days: `ml-dsa` 7.26 M and 4.88 M, `fips204` 1.76 M and 0.96 M, `libcrux-ml-dsa` 0.45 M and 0.29 M. `aws-lc-rs` does not target `wasm32-unknown-unknown` ([platform support](https://aws.github.io/aws-lc-rs/platform_support.html)), and the `pqcrypto` crates are unmaintained.
- **Standards and analysis.**
  - [RFC 10073](https://www.rfc-editor.org/rfc/rfc10073.html), [RFC 9980](https://www.rfc-editor.org/info/rfc9980) and [RFC 9162](https://www.rfc-editor.org/rfc/rfc9162.html).
  - [FIPS 204](https://doi.org/10.6028/NIST.FIPS.204).
  - [draft-ietf-mls-pq-ciphersuites](https://datatracker.ietf.org/doc/draft-ietf-mls-pq-ciphersuites/): no hybrid-signature suite.
  - [Roetteler et al. 2017](https://eprint.iacr.org/2017/598): quantum resources for P-256 versus P-384.
