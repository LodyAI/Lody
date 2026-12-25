# E2EE foundation boundary

Status: approved · post-quantum signatures and checkpointed ledger, whitepaper 0.21 ([proposal](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md), [v1 byte layouts](e2ee/formats-v1.md)) · [approval](../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#post-quantum-signatures-and-checkpointed-ledger-whitepaper-021)
Previously approved revision: [approval](../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#ga-control-plane-outage-and-explicit-email-approval)
Translation: current

Also pending: the pre-freeze X-Wing HPKE / genesis 7-tuple / Snapshot v6 revision
([decision note](../.agents/notes/implemented/architecture/2026-12-03-e2ee-xwing-hpke.md)).
Its genesis tuple and Snapshot v6 have since been replaced by the v1 layouts linked above.
Approval: 2026-11-24, owner Zixuan Chen (zxch3n) approved this specification and the
inline machine-sharing, derived-work, automatic current-workspace pairing, and instant QR join
increments; [approval record](../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#ga-control-plane-outage-and-explicit-email-approval).
Approval: 2026-11-10, the owner approved the mobile seed handoff (WebView portable host
to one purpose-limited native iroh plugin);
[approval record](../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#mobile-seed-handoff).
Approval: 2026-11-10, the owner approved the signed execution intent revision;
[revision and approval record](https://github.com/LodyAI/Lody/pull/2510).
Previous: [`122dfeaf`](https://github.com/LodyAI/Lody/blob/122dfeaf1e88d7c2bb872d4206213e91e0bb6ae1/specs/e2ee-foundations.md)
(2026-11-10, mobile seed handoff);
[`4d7b46d4`](https://github.com/LodyAI/Lody/blob/4d7b46d41165e062f8b0ed942a7e5c2fa088d4b9/specs/e2ee-foundations.md)
(2026-11-10, iroh preferred route); earlier
[`623d2ed7`](https://github.com/LodyAI/Lody/commit/623d2ed750adef6e87f20631faf45bee8ae69121)
([PR #2487](https://github.com/LodyAI/Lody/pull/2487)); original approval 2026-10-28,
[PR #1894](https://github.com/LodyAI/Lody/pull/1894).

[中文](e2ee-foundations.zh.md)

A client receiving encrypted bytes first needs an unambiguous format and a
signature tied to the organization and document it intended to open. The
foundation package provides that check without enabling an encrypted workspace.

Each device holds, per workspace, an X-Wing encryption key, an ECDSA-P384 device
signing key, a control key (ML-DSA-65 plus a second, distinct ECDSA-P384 key) and
an Ed25519 transport key used only as its iroh EndpointId. Its 32-byte deviceId is
the SHA-256 fingerprint of those four public keys, so replacing any key creates a
new device. Record signers, frame headers, execution intents and snapshot rows carry
the deviceId
([proposal §2–§3](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#2-device-keys)).

The caller supplies the independently trusted organization genesis, document
resource, epoch and purpose, and takes the signer's device P-384 key from its own
verified ledger state by the frame's deviceId. None is trusted merely because
it appears in a packet or URL. Content keeps `docEpoch = 0`; unsupported
versions and generations fail. Updates use content v1: version byte 1, u32be Org
epoch, u16be document epoch, 32-byte signer deviceId, 24-byte nonce, ciphertext/tag,
96-byte ECDSA-P384 signature (175 bytes overhead), with every content domain at `/v1`.
Snapshot purposes insert a u16be length and the exact ASCII continuationOffset
immediately after the signer field; their overhead is 175 + 2 + offset bytes. Exact v1
bytes are fixed by the independent vectors; the earlier v0 format (32-byte Ed25519
key, 64-byte signature, 143 bytes overhead) is recorded in the
[appendix](#content-frame-and-api-details). The complete header binds signature and AAD. Document context binds genesis and resource; purpose and
optional external binding participate in authentication. The five document purposes
(Loro and Flock updates and snapshots, and Roost updates) share key-derivation context,
not authentication bytes.

Byte wrappers copy public material. Canonical CBOR rejects alternate encodings,
trailing input and unsupported types, with size/depth/array limits.

No E2EE signature uses Ed25519 or another 256-bit curve
([proposal §4–§5](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#4-composite-control-signature)).
A control signature, the RFC 10073 composite of ML-DSA-65 and ECDSA-P384, covers
ledger records including checkpoints, possession evidence, machine-sharing policies
and member-invitation offers; it verifies only when both components verify and the
ECDSA component is low-S. Every other device signature (content and RPC frames,
execution intents, envelope outer signatures and the other device-signed objects)
uses the separate device key: ECDSA-P384 with SHA-384, a fixed 96-byte `r||s`,
normalized to low-S. Before calling any library, verifiers require a 97-byte public
key that starts with `0x04`, has both coordinates below p and lies on the curve, and
a signature with 1 ≤ r < n and 1 ≤ s ≤ (n − 1)/2, so WebCrypto and hosted JavaScript
accept exactly the same set. The earlier strict Ed25519 preflight (rejecting
invalid signatures, noncanonical or mixed-torsion points, identity A and R and
S >= L, in both pure and native verification) has left E2EE paths, because nothing
verifies Ed25519 E2EE signatures.

Signature validity is only one prerequisite. The signature and AEAD primitives of
`@lody/e2ee-core/protocol` do not by themselves verify current
membership, freshness, write permission, snapshot history or server admission.
The separate AEAD primitive derives a scoped content key with HKDF-SHA-256 and
validates XChaCha20-Poly1305 tags using caller-supplied context/header and binding.
New encryption requires a secure random 24-byte nonce. Tag validity alone does
not establish author identity or authority. The AEAD primitive exposes no signer, private-key export, platform storage,
transport or production feature switch. The same entry separately exports the device signer
(`makeDeviceKeySigner`) and full content sealing and opening (`sealDocument`, `openDocument`);
platform custody sits behind its own ports ([client custody](e2ee/client-custody.md)). Spec approval is not product or all-platform acceptance.

The separate HPKE epoch primitive uses fixed Base X-Wing (`0x647A`, ML-KEM-768 + X25519) /
HKDF-SHA-256 / ChaCha20-Poly1305, info `lody-e2ee/hpke-epoch/v2\0` and the canonical four-field
ledger AAD `[genesis, epoch, sender deviceId, recipient deviceId]`. It seals only a 32-byte epoch
key to `enc1120/ct48` under a 1,216-byte X-Wing public key (max envelope frame 2,048 bytes),
accepts externally owned opaque device key handles, and exposes no delivery or installation
workflow. The envelope's outer signature is a 96-byte ECDSA-P384 device signature under
`lody-e2ee/epoch-env/v3\0`, ledger CBOR allows `MAX_BSTR_BYTES = 4096`, and genesis carries the
creator's full key bundle, its exact tuple fixed by the independent vectors. The earlier
X-Wing format instead used an Ed25519 outer signature under `epoch-env/v2`, `MAX_BSTR_BYTES = 2048`
and the genesis 7-tuple `[1, suiteId=1, signer, userId, membershipId, encryptionPublicKey(1216B),
epochCommitment]`. Host secure randomness is
required; async native completion precedes temporary-buffer cleanup and cancellation
completion. Outer signatures, current eligibility and epoch commitments remain
mandatory caller responsibilities; HPKE validity does not establish sender identity.

In the TypeScript hosts, private-key operations run only in WebAssembly (X-Wing, ML-DSA-65, P-384 key derivation
and transport public-key derivation) or in WebCrypto (P-384 signing with non-extractable
keys), with no pure-JavaScript fallback: a client without WebAssembly, such as a WebView on iOS in
Lockdown Mode, fails closed with guidance. In those hosts native
code is the exception in two places: iroh holds the transport key, and the
[native engine](native-engine-cloud-e2ee.md) on desktops and machines signs content
frames with the device P-384 key that core derives for it. The engine never receives
the signature seed, so it cannot derive the control key or produce a control signature.
The Rust clients (`apps/cli-rs`: the optional Rust daemon, the native iOS app's core and the
Android app's optional Rust runtime) are separate implementations: they hold all of the
device's private keys and make every signature, including control signatures, in native code.
P-384 verification with public data alone may use an established JavaScript library or
`node:crypto`. ML-DSA-65 verification, and so every control signature check, needs
WebAssembly on TypeScript hosts; hosted isolates load a precompiled module
([proposal §13](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#13-runtime)).

## Realtime RPC and presence (M5 review draft)

Remote execution needs the same authority and execution evidence whichever route
wins. The route order is **iroh → encrypted Streams RPC → encrypted history/Meta durable
dispatch** as the final fallback. Keep every later route available when an earlier
one fails; all of them reach the same actual-start claim, not a second execution
path. Iroh is the preferred route where the host supports it
([route decision](#preferred-route-iroh)). Ordinary workspaces keep
their existing behavior. RPC and durable content never fall back to plaintext;
MVP presence is the separately approved minimal plaintext metadata channel below.

**This concrete byte revision is approved as recorded above.** The owner approved both format
choices below on **2026-10-28**: the 1 MiB RPC limit includes content v0's
143-byte overhead, and
RPC resources use canonical unpadded base64url of the ledger machineId bytes.
The RPC body layout follows PR-25, merged as
`c7b3c71512e2bdf26b14817fc8ff56cbd730f509`, with source pinned at
`daee5751fde6698e50960ca6a5627191c887e297`; that code is evidence of candidate
bytes, not final Spec approval or a shipped realtime capability. Under the 0.21
revision RPC frames are content v1 frames, so the same whole-frame 1 MiB limit
includes their 175-byte overhead; the resource spelling and the RPC body layout do
not change.

### Shared content frame and resource bytes

Each encrypted RPC message carries exactly one content v1 frame:
`header39 || nonce24 || ciphertext || tag16 || signature96`, whose header carries
the signer's deviceId (content v0 carried the Ed25519 key and `signature64`). Derive
with the existing `deriveContentKey` under the v1 content domains: pinned genesis,
current epoch, `docEpoch=0`, purpose 8/9 and the exact resource. Purpose is authenticated despite being absent from
the header. Use no extra content additionalData in this profile. Request,
response, presence and document leaves never substitute for each other.
Transport metadata supplies no authority; the host separately checks the fixed
genesis-to-workspace binding and independently trusted target/signer.

**Resource choice — owner approved (2026-10-28):** requests and responses use
`rpc:<encodedMachineId>`, where encodedMachineId is RFC 4648 section 5 base64url
of the exact ledger machineId's strict UTF-8 bytes, **without `=` padding**. The
ledger permits 1..256 bytes, preserves a leading BOM, rejects lone surrogates and
malformed UTF-8, and performs no Unicode normalization. Encode those original
bytes without trimming, case folding, URL decoding or other normalization.
The encoded segment uses only `A-Z a-z 0-9 - _`, is 2..342 ASCII bytes, and the
complete resource is at most **346 ASCII bytes** including `rpc:`. For example,
`a` becomes `rpc:YQ`, and `机器` becomes `rpc:5py65Zmo`.
Reject padding, alternate alphabets, whitespace, impossible lengths, nonzero
unused pad bits and any spelling that fails exact decode/re-encode equality;
also validate the decoded 1..256-byte strict UTF-8 ledger identity. Thus every
valid ledger ID has exactly one lossless resource spelling, including IDs longer
than 128 bytes or containing non-ASCII characters. A decoded name alone grants
no machine authority. This resource codec is absent from PR-25's body codec; it is
implemented separately in
[`e2ee-resource.ts`](../packages/loro-streams-rpc/src/e2ee-resource.ts).

### MVP presence: minimal plaintext (owner approved 2026-10-28)

Encrypted workspaces use the existing plaintext `presence` ephemeral channel
with its **90-second TTL** (`LODY_PRESENCE_TTL_MS = 90_000`), not encrypted
presence. Keep the existing 30-second heartbeat and bounded publication rules.
These IDs, state enums and timestamps are metadata the service can infer from
connections, traffic and accounts; encrypting them offers little additional
privacy while adding complexity and availability risk. This is the selected
metadata disclosure, not a plaintext fallback for RPC or document content.

Before any encrypted-workspace presence publication, construct a new record by
this **closed allowlist**, including its nested status fields:

| Record kind       | Allowed fields                                                        |
| ----------------- | --------------------------------------------------------------------- |
| `machine`         | `kind`, `machineId`, `instanceId`, `updatedAt`                        |
| `session`         | `kind`, `sessionId`, `machineId`, `instanceId`, `status`, `updatedAt` |
| `session-viewing` | `kind`, `userId`, `instanceId`, `sessionId`, `since`, `updatedAt`     |

`kind` is one of the three literal tags above. Session `status` contains only
`type` = `running` / `requestPermission` / `initializing`, plus the existing
optional enum fields: `activity` = `image_generation`, `phase` = `finalizing`,
and `stage` = `git-clone` / `managed-runtime` / `acp` / `resuming`, where valid
for that status type. IDs must remain actual existing identifiers, not labels
or text carriers; `since` and `updatedAt` are validated timestamps.

**The current code allows two more items.** `MinimalLodyPresenceStateSchema` in
[shared presence](../packages/shared/src/presence.ts) also passes an optional `o` on
`session` (whole seconds since the daemon last saw visible output, a nonnegative integer) and a
fourth record kind, `desktop-foreground`, with `kind`, `userId`, `instanceId` and
`updatedAt`. Both were added after the approval above; this Spec links no approval for them.
The schema also accepts only fixed ID formats, so an arbitrary string cannot pass as an ID.

**Strip every unlisted field before it enters the local ephemeral store or any
local/cloud presence publisher.** In particular, never publish `status.detail`,
free-text progress/errors, machine/user/session names, titles, paths, commands,
prompts or content snippets. A length limit or read-side stripping is insufficient:
the plaintext must already be filtered before transmission. Preserve existing
room/account access checks, freshness and online/offline/unknown semantics;
presence grants no execution authority, enters no journal/history, and a malformed
entry cannot block unrelated documents. Ordinary-workspace payloads are unchanged.

**Encrypted presence is outside the MVP.** Purpose 7 seal/open primitives and the
presence body codec merged by [#1990](https://github.com/LodyAI/Lody/pull/1990)
are **reserved, unused by the MVP**. Their 64 KiB body and ≤60-second encrypted-body
TTL belong only to that reserved codec; they are not MVP presence limits and must
not replace the existing 90-second TTL. No `presence:<roomId>` content resource or
purpose-7 frame is sent by the MVP. RPC continues to use purposes 8/9 unchanged. The
0.21 revision does not change MVP presence, which carries no ledger head.

### RPC body bytes and limits

Bodies use fixed fields, not an outer JSON object. Integers are unsigned big
endian; u64 values must be at most `2^53-1`. `text16` is a u16 byte length and
exact ASCII bytes (a strict UTF-8 subset); `bytes32` is a u32 byte length and
exact opaque bytes. Reject truncation, trailing bytes, unknown tags, invalid
text/integers and size limits before allocation/copying. Decoded byte fields
own their storage, including for offset Buffer inputs.

| Purpose    | Plaintext field order                                                                  | Limit                                                                       |
| ---------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 8 request  | `version:u8=0, requestId:16, expiresAt:u64, method:text16, params:bytes32`             | Complete sealed frame ≤1,048,576 bytes; method 1..128 bytes in `0x21..0x7e` |
| 9 response | `version:u8=0, requestId:16, requestDigest:32, kind:u8, sequence:u32, payload:bytes32` | Each complete sealed frame ≤1,048,576 bytes                                 |

**RPC limit choice — owner approved (2026-10-28):** body size is the 1 MiB frame limit
minus the content-frame overhead, not 1 MiB plus that overhead: at most **1,048,401 bytes**
(`1,048,576 - 175`) with content v1 under the 0.21 revision, and 1,048,433 bytes
(`1,048,576 - 143`) with the earlier content v0. Request body size is
`31 + methodBytes + paramsBytes`; response body size is `58 + payloadBytes`.
Transport envelopes are outside these RPC content-frame bounds. Generic document
content limits do not change.

Response kind is exactly 0 progress, 1 final success, or 2 final error. A final
error's entire payload is `code:text16, detail:bytes32`, **without another version
byte**. Code is 1..64 ASCII letters, digits, `_` or `-`; payload size is
`6 + codeBytes + detailBytes` and at most the RPC body bound minus 58 bytes
(1,048,343 bytes with content v1; 1,048,375 with the earlier content v0), leaving the response's 58-byte prefix inside the
RPC body bound. Both response encoding and decoding
validate this nested error layout. Empty params, success/progress payloads
and error detail are permitted by the RPC body codec; the method schema applies
its own requirements after authentication.

Request IDs are host-generated secure random 16-byte values. RPC timestamps are
nonnegative Unix UTC milliseconds. Expired means `now >= expiresAt`. The RPC body
codec does not check current time, replay state, permissions or request freshness.

**Signed execution intents (approved by the owner on 2026-11-10; [approval record](https://github.com/LodyAI/Lody/pull/2510)).** Every encrypted input that may run carries one signature stored beside its
content in the same commit: a sent turn row, a queue item (which promotion copies) and a
schedule declaration. The signing device signs a domain-separated message
(`lody-e2ee/execution-intent/v1`) over the kind (member input, machine input or
schedule declaration), genesis, workspace, target machine, scope (session or schedule),
message ID and the SHA-256 of the canonical content: the whole input configuration as
the history writer stores it, without the `resume` that promotion supplies, plus
`derivedFrom` or `scheduleRun` for machine inputs; a declaration signs its definition
fingerprint. The signed bytes depend on no document operation, frame or epoch, so a
snapshot, a trimmed stream or a key rotation cannot invalidate them, and a different
document engine can keep the same meaning. The session document stores no exact
encrypted request originals.

At start the machine recomputes the digest from what will run and verifies the
signature for this workspace, machine, session and message. It then checks the signer
against its current verified ledger; an unknown signer is refused only after an
authenticated latest read, and waits while no read can complete. Refusals carry their
reason: `e2ee_signature_missing`, `e2ee_signature_invalid`, `e2ee_scope_mismatch`,
`e2ee_sender_not_authorized` (the only one shown as a sender without rights),
`e2ee_machine_not_member` and `e2ee_machine_not_shared`. A row's display account never
selects the requester, and an encrypted row never chooses its resume target. Nothing on
the execution path judges a message by time: a dispatch request's `expiresAt` is always
0 (its opener rejects any other value; every other method still requires a real
deadline and rejects 0), and a machine that was offline for days still starts a message
once. The execution journal identifies a start by message ID and content digest: an ID
starts at most once, a different content under a started ID is refused, and an input
cancelled before it started is retired so that it never starts later. An edit keeps the
message ID and is signed again by the editor. Accepted consequences, also per the owner:
an empty journal (for example after reinstalling) does not know earlier IDs, the server
can delay delivery, revocation takes effect through this machine's ledger reads, and
waiting inputs persist with event-driven rechecks and a fallback of at most five
minutes. E2EE has no production data, so this format has no compatibility path.

**Execution intent v2 under the 0.21 revision.** The stored intent becomes
`version=2 | kind | signerDeviceId(32) | ledgerPosition(8) | ledgerHead(32) | signature(96)`
(98 → 170 bytes): an ECDSA-P384 device signature under `lody-e2ee/execution-intent/v2\0`
that also covers a ledger claim, the signer's verified ledger position and head. A
schedule declaration carries the claim made when it was signed. Only after the
signature and the signer's execution authority verify does the machine classify the
claim against its own verified chain
([proposal §9](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#9-fork-detection)):
a match proceeds; an unknown position (the machine is behind, or joined from a later
checkpoint) proceeds and is rechecked once that position is verifiable; a different
verified head at that position refuses that input and records the signed intent as
evidence for the machine owner. A conflicting claim from a device of the machine
owner's own membership also stops the machine from starting inputs for that workspace
until the owner resolves it, for example by comparing safety codes. Resolutions are
recorded by workspace, signing device, position and both heads, so a resolved conflict
never halts the machine again, while inputs carrying it stay refused. Two validly
signed records with the same parent are not fork evidence, because a writer that loses
a compare-and-swap leaves one. Exact bytes are fixed by the
[independent vectors](../packages/e2ee-core/test/execution-intent-v2-vector.json); the
other rules above are unchanged.

**Current v2 details.** A fourth kind, permission response, signs the answer to an agent's
permission request the same way. The two fork outcomes add refusal reasons:
`e2ee_ledger_fork_conflict` for an input whose claim conflicts, and `e2ee_fork_halted` while
the machine waits for its owner. One input has no signed row of its own: an Inbox result
continuation, for which the machine authorizes every source turn through its signed human
root ([continuations](../.agents/notes/implemented/architecture/2026-10-31-e2ee-shared-member-derivation.md#inbox-result-continuations)).
The Node CLI implements these claim and fork rules. They do not cover the optional Rust
daemon yet.

Method params, success/progress and error details remain exact opaque bytes for
the authorized method codec; JSON methods use their explicit UTF-8 JSON codec,
without reserialization for hashing. Binary output requires an explicit codec.
Decoded payloads cannot select another method, signer, target, ID or deadline.
Error detail is an explicitly permitted encrypted method DTO; raw exceptions,
paths, stacks and provider output stay in the trusted host's diagnostics unless
explicitly part of that DTO.

`requestDigest` is SHA-256 of the **entire original signed encrypted request**. It
correlates one transport exchange only; execution identity is the signed intent above
(approved).
Sequence starts at zero and strictly increases per request without u32 wrapping;
exact duplicate frames are ignored, different bytes at the same sequence
conflict. A terminal frame ends progress; gaps allow lost progress but never
create success. Stateful correlation and sequencing belong to integration, not
the pure body codec.

One durable response owner atomically saves each exact sealed response frame and
its allocated sequence **before publication**, then retries those original bytes.
Restart never re-encrypts under a committed sequence. An uncertain commit must be
reconciled before another seal or publication. If the response outbox is
unavailable/invalid, use a separately authorized result query rather than inventing
another original response. Publication or cleanup failure cannot replace a saved
business outcome. No response evidence is automatically collected.

Responses/progress must match the caller's retained original ID/digest, genesis,
target and epoch, signed by the independently bound target device **while it
remains valid**. Another member holding the epoch key cannot reply for it.
Request expiry blocks a new start, not delivery/query of a retained result.
Lookup itself needs authentication and read authorization; an ID/digest grants
no access. A retained outcome may become a fresh response to a separate authorized
query; that does not re-sign/re-encrypt the original request for retry.

**Known gap:** the current feature receiver does not publish a response, even a retained one,
once the request's `expiresAt` has passed, and no separate result-query method exists yet.

### Machine binding and current-only development state

Machine `AdmitDevice` signs the exact machineId and device public keys together;
machine possession (off-ledger evidence under the 0.21 revision) also covers that
machineId. Obtain `machineId → deviceId` and the machine's registered keys, including
the transport key that iroh dials, only from a genuine locally verified ledger, never
directory rows, addresses or possession of an epoch key. Keep existing member/account
and machine ownership/sharing checks. The credential binding still binds the pairing
exchange to its session (since the 0.21 revision a device P-384 signature under
`lody-e2ee/device-credential-binding/v2\0`, replacing v1); it is not the machineId proof.

At most one active device binds a machineId in a workspace, counting active cloud machines
(ledger tags 14–16, [formats §4.8](e2ee/formats-v1.md)). Replacement names the
same member's currently active device with that machineId and revokes that device in
the same signed record. The earlier pre-freeze machine tag4/possession format with inline
possession signatures added no new operation or capability
declaration; under the 0.21 revision tag4 instead carries the new device's key bundle
and the digest of its possession evidence
([proposal §6–§7](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#7-possession-evidence-off-the-ledger)). See the
[permission-ledger contract](e2ee/permission-ledger.zh.md) and the public
[machine binding decision](../.agents/notes/implemented/architecture/2026-10-27-e2ee-machine-ledger-binding.md).

Old development ledgers without the required machineId are unsupported: recreate
them with the current format. They do not retain a document-sync compatibility
path; do not add legacy decoding, migration, metadata guesses or re-signing of
history. Production has no encrypted workspaces requiring that compatibility.
This does not authorize erasing uncertain operations or execution evidence.

### Machine sharing policy (owner approved 2026-11-24)

**Increment status: approved.** Owner Zixuan Chen (zxch3n) approved this increment on
2026-11-24 ([approval record](../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#ga-control-plane-outage-and-explicit-email-approval)).
The existing approved machine identity and execution contracts remain in force.

Each machine binding generation has one complete encrypted owner-personal policy:
machine sharing plus shared localProjectIds. New generations and absent projects
are private. Enabling a project also enables its machine atomically; disabling
the machine retains project records. Workspace Owner/Admin has no cross-member
override. All-team includes future qualified members; Guest/recovery never execute.

Generation is the initial machine admission's device identifier (its deviceId) of the current
uninterrupted atomic-replacement chain. Genuine ledger inclusion and exact replaces
links prove it; server counters or resource metadata cannot choose it. Atomic replacement
preserves this root and policy. Revocation/removal followed by readmission starts
a new root/resource even for the same member/machineId. The old generation remains
terminal. New sharing requires new explicit owner intent and starts at revision
1/null parent, without importing old grants, pins or deleted policy history.

Signed current-only policy (v4 today; v3 at the approval above) binds workspace ID, pinned genesis, machineId,
owner membership instance, generation, revision/previous original-frame digest,
requestId, complete state, personal signer and descriptive issuedAt. A distinct
business signature/AAD domain and generation-qualified resource use existing
content encryption (content v1 today), docEpoch zero; no ledger record or state format changes.
The v4 state also lists read-only conversation grants, each for the whole team or one user;
they do not depend on the machine switch and never permit execution
([layout](e2ee/formats-v1.md#182-machine-sharing-policy-frame-v4)).
Under the 0.21 revision the policy, as a trust root, carries a composite control
signature instead of a device signature
([proposal §5](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#5-device-signatures)):
the sealed plaintext becomes `[policy, signerKeyBundle, compositeSignature]` in a
content v1 frame, the frame keeps its outer device signature, which the hosted backend
checks without decrypting, and the plaintext limit grows by 7,168 bytes to 269,312 bytes
to fit the bundle and signature (269,487 bytes for the whole frame) while the policy's own
256 KiB CBOR limit stays unchanged.
Within a generation, server CAS orders immutable originals and checks current
ledger generation plus full head status/scope/position in the same transaction.
Old pending requests cannot cross removal, even when numeric positions match.
Sharing withdrawal is a new signed policy; physical cleanup is scoped to the
closed generation and cannot erase successor commits. Storage tombstones never
substitute for verified pins. Exact retry receipts never resurrect cleaned frames.

Before each start and later authorized action, check current ledger eligibility,
actual machine key/generation and the current owner-personal policy; actual local
projects also need their own switch. Verify only the latest original: its signature,
resource/binding/generation, and a revision no lower than the local pin; equal
revisions require equal digests. Intermediate policy history is not required. Under
the 0.21 revision the verifier first recomputes the signer's deviceId from the carried
key bundle and finds it in the verified table of devices ever admitted, because
snapshots keep control keys only for active devices.
The latest service-accepted policy signed by a historically admitted owner-personal
device keeps authorizing after that device is revoked. Settings show a nonblocking
review-and-re-sign reminder; a current personal device re-signs the complete list
unchanged, or edits it first. This relies on the service checking current device
eligibility at commit time, refusing revoked devices, and not maliciously accepting
or withholding policies. That is an owner-accepted service-trust premise, not a
cryptographic proof of signing time.
Withdrawal blocks new starts/later actions without killing already running tasks.
A separate account display query returns only ciphertext/untrusted metadata.

Observed withdrawal invalidates authorization immediately. A strictly less than
15-minute memory cache (see [outage windows](e2ee/execution-freshness-outage.md) for
the machine's own member) bounds time since this machine's authenticated latest read
started, intersected with ledger/request deadlines. It does **not** prove an unknown
withdrawal takes effect within 15 minutes if the server continuously withholds new
heads: signatures/chains detect known rollback/forks, not globally latest state.
On 2026-10-28, the owner confirmed acceptance of trusting the server not to
continuously withhold newer heads; the MVP adds no signed freshness proof. Restart or
clock uncertainty requires revalidation; unrelated content/local work stays usable.
The machine-sharing host performs these reads, caches and execution checks for the CLI;
product enablement remains separate.

The Node CLI enforces the machine-sharing and execution-freshness rules in this section. The
optional Rust daemon enforces the execution-freshness limits; the other guarantees do not cover
it yet, and the rules remain its requirement. See the [proposed sharing decision](../.agents/notes/implemented/architecture/2026-10-28-e2ee-machine-sharing.md).

**Derived work (owner approved 2026-11-24).** On 2026-10-31 the owner chose to restore
work that a shared member's turn derives through the machine (child Sessions, chat,
Roles, continuations, agent control) by reusing the signed-original chain. The machine
writes such an input with `derivedFrom: { sessionId, userTurnId }` inside the signed
row, only while its driving turn is active and only for this machine. At start, the
machine verifies the origin as the member's own signed, non-derived Turn and authorizes
the member's rights ∩ the owner's sharing policy ∩ every reached project. Per the owner
decision of 2026-11-10 (approved), no start deadline applies; only the active-turn and
per-origin bounds do. Member hops inherit the same human-signed root and share
at most 20 durable starts across restarts. Owner same-machine delegation retains
and rechecks its root, has no such quota, may steer and may resume after its driving turn ended. Owner cross-machine delegation
rechecks the root before sending, then retains the existing machine-signed path
without local-only provenance. Member cross-machine derivation remains unsupported; a future version would use a user-approved signature
from the originating member's personal device. See [derived work](../.agents/notes/implemented/architecture/2026-10-31-e2ee-shared-member-derivation.md).

### Permission freshness and the separate durable expiry clock

A verified ledger proves continuity, not a fresh latest read. Tokens, timestamps,
forwarded proofs and received frames do not grant execution freshness. Before a
new start **and each later action**, check current member/device roles and existing
machine ownership/sharing rules; Guest and recovery devices cannot execute.
Read queries need read permissions. Known revocation, an incompatible epoch or
conflicting evidence stops affected sends/execution across all delivery routes.
**`rotationRequired` is an administrator advisory only:** keep prompting for key
rotation, but the flag alone blocks neither new sealing, sending nor execution.
Current verified authorization and usable epoch keys remain necessary.

The execution machine initiates its own authenticated latest-ledger read and
records local start time **before network I/O**. Verify through that read's latest
boundary; cache only the remaining part of a maximum **15 minutes from that
start**, in memory. Slow or failed reads and forwarded/cached pages cannot renew
it. When a read gets no answer, the machine's own member keeps the longer windows of
[execution freshness during a backend outage](e2ee/execution-freshness-outage.md),
counted from the same start. Intersect with request/upstream deadlines and reserve clock/stop margin;
never wait on network under a global account lock. Restart discards this grant
and requires online authenticated revalidation before new remote execution.
Use the greater wall/monotonic elapsed time, as specified in the outage decision;
suspend or a wall-clock correction alone does not invalidate the live cache.
The Node CLI and the optional Rust daemon implement this window.
Retained verified-history checkpoints, ledger checkpoint records and journal
timestamps cannot restore execution freshness.
Offline documents/editing and retained results remain available; expired freshness
blocks new remote execution, not unrelated local work. Revalidation never restarts
an uncertain operation.

The journal's **persistent expiry clock is a different mechanism**, not an
execution grant. Per the owner decision of 2026-11-10 (approved), it applies only to
feature requests: execution records carry no deadline, so no clock, skew check or floor
applies to them. Current schema 3 retains an observation per `(genesis, workspaceId)` across
reopen. With an independently authenticated current reference, claim rejects local time or the retained floor more than 600,000 ms
ahead; accepted claims use `max(reference, retainedFloor)`. Without a reference,
use `localNow` and replace the observation, so an untrusted local peak cannot
lock new requests after clock correction. A corrected clock may admit a previously
unclaimed frame again within its original deadline; durable IDs still prevent
any already-started request from executing twice. Never use frame timestamps
as trusted time. Explicit evidence-preserving reset can clear a poisoned floor
while retaining retired request IDs; it neither renews original deadlines nor
restores freshness or replay authority. Follow the public
[journal recovery decision](../.agents/notes/implemented/bug-fix/2026-10-27-e2ee-realtime-journal-recovery.md).

### Routes and latency acceptance

Iroh carries realtime frames when a connection to the target device exists;
otherwise, and whenever iroh fails, encrypted Streams RPC carries them. If both are
unusable, retain **encrypted history/Meta durable dispatch as the final fallback**. A
transport retry reuses the original ID and exact signed ciphertext. All three routes carry
the same signed execution intent (approved, above) for the same message ID, pass the same
actual-start claim and current authorization, and a durable arrival never starts a second
operation. Delivery never depends on an iroh connection or native module being available.

The acceptance target is **send-to-actual-execution-start ≤1 second**, measured
from sender acceptance of the send to the machine's actual-start boundary, not
to a receipt ACK or business completion. Measure ordinary/encrypted paths and
transport/fallback selection separately under stated conditions. Offline durable
catch-up has no one-second delivery guarantee; per the owner decision of 2026-11-10
(approved), no deadline applies to an execution input, however late it arrives. No latency
result is claimed by this documentation revision.

### Preferred route: iroh

The owner deferred iroh from the MVP on 2026-10-28 and made it the preferred route
on **2026-11-10**. Iroh is only a transport: it carries the same signed frames and the
same signed execution intent (approved, above), with the same request ID and signed
ciphertext, and a connected peer still passes shared-frame, verified-binding,
current-permission and execution-journal checks. An execution input is identified by
message ID and content digest and has no deadline on any route; only feature requests
keep their own freshness checks. Transport authentication is never authority.

- **Identity.** EndpointId is the device's Ed25519 transport key (the existing
  Ed25519 seed, renamed), never a ledger signing key: the device's admission record
  registers it and its deviceId covers it, and a dialer finds a machine's EndpointId
  in its verified ledger entry. The transport key signs nothing in E2EE, and transport
  identity is never authority: the receiver authorizes each frame by its device
  signature, so listeners need no EndpointId allowlist
  ([proposal §14](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#14-iroh)).
  Only the trusted host hands the transport seed to
  the native transport, which derives its EndpointId from that seed and wipes its copy when the endpoint closes: the Electron
  main process and the CLI in-process, and on mobile the WebView portable host, which
  already holds the seed, once per session over one purpose-limited native plugin
  that exposes only open, connection status, send and receive. That bridge call
  serializes the seed into a JavaScript string that cannot be wiped and lives until
  garbage collection; bridge logging stays off. There is no desktop renderer export,
  no seed returned to JavaScript and no arbitrary-sign interface. One transport key has at most one live
  endpoint per process. The key signs only TLS 1.3 handshakes and relay handshakes,
  both domain-separated; address-lookup records are not used. Binding the channel by
  signing iroh's exported keying material with the device P-384 keys, and a
  post-quantum transport key exchange, are optional and do not block v1.
- **Reachability without the control plane.** A dialer addresses the target with
  every configured relay, so the first packets reach the peer on whichever relay it
  chose as home; no address is published to the backend. Direct paths follow from
  hole punching. Until Lody operates its own relays, the official build configures
  n0's public relays (owner decision, 2026-11-10). They carry only end-to-end
  encrypted traffic but can observe device transport keys (EndpointIds), IP addresses
  and which devices communicate; they are rate limited and carry no availability guarantee,
  so Streams RPC and durable dispatch remain the fallback.
- **Optional capability.** Hosts without the native transport or relay configuration,
  including the local-only desktop, keep encrypted Streams RPC and durable dispatch.
  Establishing an iroh connection never delays a usable later route: without a live
  connection a request uses Streams RPC while the connection is prepared.
- **Retiring Streams RPC.** Encrypted Streams RPC stays until every supported platform
  has migrated to iroh and compatibility is verified; removing it needs a further
  revision of this Spec. Browser iroh is out of scope; the mobile WebView reaches
  iroh only through its native plugin.

Implementation rationale and evidence:
[iroh transport decision](../.agents/notes/implemented/architecture/2026-11-10-e2ee-iroh-transport.md).

### Durable identities, actual start and retained outcomes

Before a realtime send, retain the exact signed ciphertext and fixed ID. Before
receipt ACK, save the original in the shared journal. Identity is
`(genesis, workspace, targetMachineId, requestId)`; requester, original bytes and
original expiry are immutable. Another requester or another original at that
identity is a conflict, not another execution. Forwarding never renews expiry. The
actual start is keyed by message ID with its content digest (approved, above).
The sender has one exception: when the epoch changed and its retained frame no longer opens
(`epoch-mismatch`), it seals a replacement under the current epoch and stores that as the
original. A dispatch then gets a new request ID and a newly signed intent for the same
message ID and content; a feature request keeps its request ID and gets a new deadline. The
actual-start claim and the receiver's conflict check still prevent a second execution.

The journal retains received, started, completed and uncertain outcomes. Atomically
claim received **immediately before the first business side effect**; one winner
gets a start permit. A crash after claim remains uncertain even if no side effect
can be proved. Never automatically take over or replay. Reconcile using existing
userTurnId/steer/fork evidence, including arrivals through encrypted history/Meta.
A reception-only journal cannot fence durable dispatch after restart.

`session/dispatch-turn` returns an `offerRpcTurn` delivery ACK, not completed agent
work. Accepted/queued is progress tied to the original userTurnId, not journal
completion. The actual agent-start boundary claims the journal; business completion
saves the final outcome. Other methods retain their documented completion semantics.

Persist the business outcome before response delivery or auxiliary cleanup.
Completed results remain immutable and queryable after response loss or expiry.
Journal errors block only dependent work; preserve evidence and original causes,
allow reopening after I/O recovery, and never treat unreadable state as empty.
Timeouts cannot steal ownership.

**No automatic collection:** expiry or acknowledgement deletes neither originals,
results, responses nor deduplication evidence, and never makes an ID reusable.
Confirmed member removal is the exception: it erases that identity's local encrypted state,
including this journal.
Later bounded retention needs an approved policy for result consumption, uncertain
work, durable retired IDs and backup rollback. Until then, exhausted capacity
rejects new work without evicting evidence. MVP presence follows the separate
minimal-plaintext allowlist and 90-second ephemeral channel contract above.

### Revision evidence and limits

The [public source audit](../.agents/notes/implemented/architecture/2026-10-26-e2ee-realtime-contract.md#source-audit-and-integration-boundary)
pins merged primitives, machine binding and schema-3 journal to public main
`76a4f28e8f22c0b405e57b731fb0a1e49c42d8a3`. Candidate body bytes and independent
vectors from merged #1990 are pinned to [PR-25 source](https://github.com/LodyAI/Lody/blob/daee5751fde6698e50960ca6a5627191c887e297/packages/loro-streams-rpc/src/e2ee-wire.ts)
and its [vectors](https://github.com/LodyAI/Lody/blob/daee5751fde6698e50960ca6a5627191c887e297/packages/loro-streams-rpc/tests/fixtures/e2ee-wire-v0.json).
Those pins evidence content v0 bytes; content v1 and execution intent v2 are implemented
and covered by independent vectors in `packages/e2ee-core/test/`.
Existing presence fields and 90-second TTL are defined in
[shared presence](../packages/shared/src/presence.ts) and the
[channel contract](loro-ephemeral-presence-channel.md). Its general schema still
allows free-text `status.detail`; encrypted workspaces filter through the separate minimal
schema before publication and on receipt.
Those pinned subsets do not establish resource encoding, authenticated transport/freshness,
the sender outbox, actual execution and durable fallback wiring, or iroh custody; these were
implemented later. Result queries are not implemented, and installed-platform and latency
acceptance are not established here.
The complete Spec revision `e4351fda` was approved on 2026-10-28 through the
owner-authorized coordinator review recorded above. Spec approval does not enable
product channels or establish runtime acceptance.

## Format compatibility

**v1 backward-compatibility baseline.** Ledger v1 (its record format, signing and hash domains, the authorization-state digest that checkpoints commit to, and the operation codes in the [permission-ledger Spec](e2ee/permission-ledger.zh.md)) locks its backward-compatibility baseline when a production deployment first enables encrypted workspace creation, because only then can a ledger exist whose existing records must never break. Merging code does not lock it. Until that point the format may still change with owner approval, and the same change regenerates `packages/e2ee-core/test/ledger-v2-vector.json` with its independent generator; development and staging ledgers created earlier may stop verifying. The 0.21 revision is such a pre-freeze change ([proposal §6](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#6-ledger-records)). Record v2, `[body, controlSignature]`, replaces record version 1 and its `sig/v1` and `rec/v1` domains: composite control signatures use `lody-e2ee/sig/v2\0`, the record hash is `SHA-256("lody-e2ee/rec/v2\0" || body)` over the signed body only, and signers are deviceIds. Tags 12 (`revokeDeviceAndPublishEpoch`) and 13 (`checkpoint`, at exactly the positions that are multiples of 129) join the v1 base operation set without a capability declaration, as did tags 14–16 (the cloud-machine registry) later, and the authorization-state digest, versioned independently of snapshot transports, freezes with the ledger format. Its vectors come from an independent generator written from the phase 1 layouts, and development and staging encrypted workspaces are recreated. Production creation must not be enabled before a format review confirms that the record shapes, operation codes, signing domains, the state-digest encoding and the open items in permission-ledger §9 (for example rotation after self-revocation; the recovery vault encoding is now settled in the [recovery vault Spec](e2ee/recovery-vault.md)) need no change to how existing records encode or verify. Once the production v1 backward-compatibility baseline is locked, `ledger-v2-vector.json` is never regenerated and future evolution proceeds strictly forward.

**What stays backward-compatible.** Every record that v1 accepts at a position must stay accepted by every later client, with the same bytes, hashes and resulting ledger state. New behavior, including relaxed or extended permissions, evolves strictly forward and takes effect only through records after a capability declaration or across a ReInit link to a new ledger; it never breaks or changes how an existing v1 record verifies.

Ledger evolution is append-only:

- A new operation becomes valid only after a capability declaration (operation tag 9) earlier in the same ledger. The declaration lists strictly ascending nonzero u32 capability codes, is signed by an Owner or Admin personal device and is monotonic. A client that does not implement a declared capability verifies the preceding records and stops at the declaration with `upgrade-required`; it never reports corruption or skips the record. Writers and hosts refuse a declaration they do not implement and any operation whose capability was not declared earlier. Position 1 of every ledger is such a declaration and must include capabilities 1 and 2.
- Changing the cipher suite or another genesis-level parameter creates a new ledger with a new genesis. The old ledger is never rewritten; it ends with a link record introduced through a capability, as MLS ReInit links a replacement group.

Every other format remains current-only. Content, journal, local-store and snapshot formats have no deployed data: support only the current format for each entrypoint, with no old-format decoders, dual readers, schema upgrades, legacy imports or compatibility facades. Snapshots can always be rebuilt from full v1 history, so a snapshot format change does not break ledger compatibility as long as it reproduces the frozen state digest (snapshot v7 is the first transport under the 0.21 revision); a client that joined from a checkpoint rebuilds local state by replaying from that join anchor instead of from genesis. Unsupported formats fail without application-level rewriting of their schema or committed evidence. SQLite may perform its own transaction rollback recovery and WAL checkpoint while opening or closing a database, including before the application can identify and reject an unsupported version; these native operations may change physical files but must preserve committed logical data and format. This does not permit application migrations or rebuilding an unsupported store. The host execution journal has a narrow operator-recovery exception: rename and retain an unsupported store, report its evidence path, and require explicit local reset before provisioning a fresh journal. Reset never imports or automatically re-executes archived work; current-format request IDs remain fenced across reset. A provably empty interrupted first creation may finish initialization. The code also widens a few device-local SQLite stores in place when it opens them: the ledger-feed metadata, the ledger pin's halt records, the submission and machine-pairing journals, the checkpoint download store and the execution journal's control store. These steps add or rebuild tables and columns and keep the existing rows; they never convert ledger, content or snapshot bytes. See the [MVP recovery decision](../.agents/notes/implemented/bug-fix/2026-10-27-e2ee-realtime-journal-recovery.md). Normal reopening of current stores, verified history within the current ledger and epoch-key history recovery remain required. This scope choice does not select any pending replacement format or approve production activation.

## Machine identity before the ledger freeze

The owner-approved pre-freeze change extends existing machine AdmitDevice (tag4),
without a new operation, capability code or tag9 declaration. Both the approving
record and machine possession proof bind machineId using the same strict UTF-8
byte string, 1..256 bytes, with no normalization. Producers reject invalid strings;
verifiers reject invalid UTF-8, empty and oversized identities. Byte-distinct IDs
stay distinct. Personal-device possession carries no machineId. Under the 0.21
revision the proof becomes device admission evidence kept off the ledger (domain
`lody-e2ee/possess/v3\0`, naming genesis, membership, device kind, machineId where
present and the key bundle): the approving device and the hosted backend verify it and
compare it field by field with the record, which stores only its digest. Session IDs remain one-time
pairing context bound by the separate bindingSignature, never permanent ledger facts.

Only one device, counting active cloud machines, may currently bind a machineId within one workspace. Replacing it
requires the existing same-member personal-device authority and revokes the exact
old device while admitting the new one in the same record. Historical keys stay
non-reusable, under the 0.21 revision for every component key of every device ever
admitted; rotationRequired advises administrators to update keys without blocking
new seals or workspace use. Snapshot and retained state (version 6 in the X-Wing
revision, version 7 now) preserve the binding and historical device kind; under the 0.21 revision the
state digest and snapshot v7 also carry the generation facts that distinguish an atomic
key replacement from a revocation followed by readmission.
Old developer machine records require workspace recreation, without a legacy reader
or migration. The independent v1 vector is regenerated under this explicit pre-freeze
approval. This does not approve production activation. The generic advisory permission
policy is adopted from [#1956](https://github.com/LodyAI/Lody/pull/1956); this ledger
change adds no send guard.

## Account-wide personal device pairing (owner approved 2026-11-01)

**Increment status: approved.** Owner Zixuan Chen (zxch3n) approved this increment on
2026-11-01 ([approval](../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#account-wide-personal-device-pairing)). Approval is not deployment or
real-device acceptance. The string format, the security argument and the rejected
alternatives are in the [proposal](../.agents/notes/implemented/architecture/2026-11-01-e2ee-account-personal-pairing.md).
The 0.21 revision keeps this flow and changes what it carries and how N joins: rows
carry N's possession evidence, the approval binds each workspace's admission record as
N's join anchor, and A publishes no snapshot invitation
([proposal §7–§8](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#8-checkpoints-joins-and-catch-up),
[§11](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#11-pairing)).
Scanning or pasting this code also becomes the only way to approve an automatic request
([below](#automatic-current-workspace-pairing-owner-approved-2026-11-24)).

**Scenario.** A signed-in user opens an encrypted workspace on a new device N. Desktop
and mobile start automatically; Web starts only after the user chooses "Request
access". N creates an independent protected personal identity for every encrypted
workspace its account lists. It then draws a fresh 128-bit secret S and shows a QR code
and a copyable pairing string, both encoding S.

**Request.** N submits one account-scoped request carrying:

- N's display name and an expiry;
- per workspace, the genesis, N's possession evidence and credential hash. The
  evidence carries N's key bundle and the membership ID that N takes from the workspace
  list and treats as unconfirmed until its admission verifies, so the row drops the
  separate public keys; it takes about 7 KB per workspace (at most 16 KiB), and the client and hosted
  request limits are 2 MiB for at most 64 workspaces;
- a lookup ID derived one-way from S;
- an HMAC over the canonical request, keyed by a key derived from S.

S never reaches the service. The service relays the request to the user's approved
personal devices and pushes a notification showing the device name, an approximate
location estimated from the IP address it sees (labeled "approximate, for reference
only") and the request time. It holds no keys, never signs and cannot approve.

**Who may approve.** Any active personal device of the same user, whatever the user's
role. Machines and recovery devices never approve.

**Approval.** On an approving device A, the user scans N's QR code or pastes its string.
A checks the string's checksum and derives the lookup ID, then fetches the request,
which only the same account can read. It then verifies the HMAC. If the HMAC fails,
the request was altered after N created it: A refuses it and shows a warning. On
success A shows the request details. The reverse direction is also supported, for
example a new phone and an approving desktop: A generates S and shows the QR code, N
scans it and submits its request under that S, and A then verifies it in the same way.

**Confirmation and warning.** Before signing, A shows this warning: "Only scan or paste
a code that is showing on another device of your own. Never enter a code someone sent
you. Once approved, this device gets access to the selected workspaces and all their
history." The confirmation names the specific target device and its scope:

- the number and names of the workspaces to join, each deselectable;
- the device name, labeled "provided by the requesting device";
- the location, labeled "approximate, estimated by the server".

After a successful approval, every approved personal device of the user and the
account's email receive a "new device added" notice with a link to revoke it.

**Threat-model limit.** Whoever holds `S` cannot tell an attacker's device, which the user
was talked into approving, from the user's own device. An attacker who knows the
account password can create a genuine request and persuade the user to scan or paste its
code; every MAC then verifies and the service need not misbehave. The warning, the scope
display and the after-the-fact notice reduce and expose this social-engineering risk but
do not prevent it, as with Signal's linked-device warning.

**Approval covers the account.** After the user confirms, A authorizes every workspace
in which it is an active personal device of the same user's membership. All are
selected by default and the user may deselect any. For each selected workspace, A
verifies N's possession evidence against its own pinned genesis, including the
membership it names, and appends the personal `AdmitDevice` record with N's key bundle
and the evidence digest. The append carries the evidence bytes, which the hosted
backend verifies and stores before the admission compare-and-swap. No new ledger
operation is introduced. A then publishes an approval HMAC under S, which binds the
request digest, A's deviceId and, per workspace, the genesis and the hash of the
admission record A appended. N verifies that HMAC, joins from the latest checkpoint
before that record, replays to it and checks that the record's hash matches and that
it admits N's own key bundle. Signed snapshot invitations and A's endorsement key are
retired: N trusts that checkpoint because A verified it before extending past it.
Current and historical keys use the existing mailbox and history paths. Workspaces A
cannot sign for stay pending for another approver.

**Lifetime and refusal.**

- The request's own expiry is covered by its MAC and is at most 10 minutes. A checks it
  independently before signing, and N checks it before accepting an approval; a late
  approval is refused.
- A and N each persist the terminal states they know: approved, declined, expired, and
  each `S` already used. A restart or retry can neither extend nor revive a request, and
  N destroys its `S` after use.
- Requests are rate-limited per account, and any approver may decline. An approval
  authenticator replayed for any other request is refused.
- **Limit.** If another approving device already declined or consumed the request and
  the service hides that fact, the MACs cannot reveal it. One-time use is therefore
  guaranteed only within each client's local state and the 10-minute expiry, which also
  bounds the impact of a leaked string.

**Progress and failure.**

- A journals each workspace's exact signed admission, with the evidence bytes its
  append carries, before any network step. It resumes per workspace, retries the
  original bytes, reconciles unknown outcomes and never re-signs.
- Ledgers are independent, so there is no cross-workspace atomicity. Each workspace is
  either admitted with its key delivered, admitted and awaiting delivery, or not
  admitted.
- N advances automatically and opens the workspace once the current key is installed.
- Revocation and removal semantics are unchanged.
- Manual pairing uses the same string when push is unavailable or the devices pair in
  person.
- Ledger details move to an advanced diagnostics view.

**Where the current code differs.**

- The service returns no location yet, so A shows it as unknown.
- The user's other devices show a new-device notice inside the App, taken from the verified
  ledger. No account email is sent for an ordinary approval yet.
- A signs one more time only when the verified ledger shows a different record in the
  journaled admission's position, so that original can never commit. When N's device is
  already admitted, A delivers the original admission again instead of signing.
- The Rust client requests and approves one workspace at a time. The journaling, per-workspace
  check and terminal-state guarantees above describe the TypeScript clients and do not cover
  the Rust client yet. It joins by replaying the ledger from genesis, because its hosted
  adapter does not download checkpoint snapshots yet.

### Member approvers deliver history instead of a snapshot (approved increment)

**Increment status: approved by the owner by merging [#2203](https://github.com/LodyAI/Lody/pull/2203) (2026-11-02,
`f2e3fbae`).** It is implemented in [#2240](https://github.com/LodyAI/Lody/pull/2240).

**The 0.21 revision supersedes this increment.** Checkpoint joins treat every approver
alike: no row carries a snapshot invitation, and a device approved by a Member joins
from the latest checkpoint before its admission record, as described above. It verifies
the full history from genesis only when that checkpoint is genesis. The rest of this section records the approved
increment for the earlier endorsement-based implementation.

**Problem.** Any active personal device of the user may approve, whatever the user's
role. A Member can append the personal `AdmitDevice` for its own new device, but it
cannot endorse a manager snapshot, so it cannot produce the signed snapshot invitation
this section requires. Without this increment, a user who is only a Member of a
workspace cannot use account-wide pairing to add a second device there. They have to
fall back to the per-workspace pairing exchange.

**Decision.**

- **Rows without an invitation.** An approval row may name the workspace's genesis and
  admission record without a snapshot invitation. The approval HMAC still binds the
  request digest, A's signing key and every row.
- **Full history verification.** For such a row, N fetches the workspace's complete
  signed ledger history and verifies it from the genesis that the row names. It then
  checks four things:
  - its own admission record is present, with the authenticated record hash;
  - that record's signer is an active personal device of N's own membership;
  - the admitted keys are N's retained keys;
  - the history verifies with no gaps.

  It then pins that genesis and that endorser, exactly as the existing per-workspace
  history path does.

- **Unchanged.** Owners and Admins keep delivering snapshot invitations, and N keeps
  verifying them as before.

**Why security is unchanged.**

- **The genesis is authenticated.** The genesis in each row is covered by the approval
  HMAC, keyed from `S`, which the service never sees. A substituted genesis fails the
  MAC with probability about 2⁻¹²⁸. So N anchors trust on the same approver-confirmed
  genesis that a snapshot invitation would carry.
- **History replay cannot be forged.** Full history verification checks every
  signature and permission from that genesis. The service can withhold or delay
  records, but it cannot forge one, and N accepts only a history that contains its
  own authenticated admission.
- **Freshness is no weaker.** It is the same as the existing per-workspace history
  path. Withholding later records only delays N, as it can with any approval.
- **Same authority.** The approver's authority is unchanged. A Member may already admit
  its own personal devices, and this increment adds no permission.

**User impact.**

- **With this increment.** A Member pairs a second device for all their workspaces at
  once, the same as an Owner or Admin.
- **Without it.** Workspaces where the user is only a Member stay awaiting delivery
  after an account-wide approval, and need the per-workspace pairing exchange. Opening
  them may take longer, because N verifies the whole history rather than one endorsed
  snapshot.

## Retained verified state (proposed)

**Current state: implemented as version 7**, with the byte layout in
[formats §8](e2ee/formats-v1.md#8-retained-local-state-v7). The CLI and core's `LedgerFeed` restore
it on open. The text below is the earlier proposal. The code differs from it as follows:

- `stateDigest` is the canonical authorization-state digest, a tree over the state tables. When
  the caller supplies it, restore recomputes it from the decoded tables instead of hashing
  the retained bytes.
- The envelope also keeps the verified record hashes it holds, the join anchor of a checkpoint
  join and the original epoch publication records, so a restored view can still stage keys for
  epochs published before the restore point.
- A higher version fails with `upgrade-required`, and the client keeps the state and halts
  instead of rebuilding. A lower version fails with `unknown-version` and is rebuilt.

Full replay costs about 5.4 ms per record on an idle desktop-class host (4,096 records: 22 s); extending a held view by one record costs about 5 ms. Replaying from genesis on every request is therefore not viable for a host or a client. This section proposes a core entry that lets a party resume from **its own** previously verified state. It does not change the ledger v1 record format. See the [proposal note](../.agents/notes/rejected/architecture/2026-10-19-e2ee-retained-ledger-state.md).

- **Export.** `exportVerifiedState(view)` returns the canonical state encoding (the same deterministic encoding that snapshot bodies use, so one state has exactly one byte representation), its genesis, length, head and `stateDigest`. The digest is computed once, at export.
- **Restore.** `restoreVerifiedState({ bytes, genesis, length, head, stateDigest? })` decodes canonically and rejects malformed input with typed errors. It does not re-verify signatures or re-validate key curve points: the bytes come from the same party's own storage, which that party already trusts. When the caller passes the `stateDigest` it stored with the bytes, restore recomputes it from the bytes (one SHA-256, no second encoding) and fails with `state-digest-mismatch` on a difference. This detects corrupted or mismatched rows, not a writer who can replace both values; without the digest, restore behaves as before. A restored view supports `extendLedger` exactly like the view that was exported.
- **Scope of authority.** Retained state is authority only for the party that exported it, for its own decisions (a host's write admission, a client's local view). It is never accepted from another party. Joining another party's state uses a checkpoint snapshot that the entry path's out-of-band anchor vouches for; the 0.21 revision retires endorsed snapshots and head attestations (`snapshot/v1`, `head-attest/v1`) ([whitepaper §5.2](e2ee/whitepaper.md#52-a-verifiable-sequential-ledger)).
- **Continuation.** New records are read from the retained length onward; the first must reference the retained head. A mismatch means the external store rolled back or forked and fails closed. This check is about untrusted storage, not about the retained state.
- **Completeness.** Retained state must contain every replay fact needed to verify the next record identically to a full replay: every membership ever admitted with its user, every device ever admitted with its encryption key and membership, current roles and device kinds, closed joins, epoch state, history packets, and declared capabilities once any exist. Under the 0.21 revision this is the fact set the authorization-state digest covers ([proposal §10](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#10-authorization-state-digest-and-snapshot-format-v7)): keyed by deviceId, it adds every device's component-key digests and device P-384 key and the machine generation facts. Used keys, membership IDs and commitments are these tables, and every device ever admitted keeps its historical author. Original epoch publication records are not retained: a restored view reports them unavailable, so it cannot stage keys for epochs published before its restore point.
- **One state encoding.** Retained state, endorsed snapshots and the comparison digest share one authorization-state encoding, so all three sources (full replay, qualified snapshot import, retained restore) agree on the state, its digest and every author at the same position. Under the 0.21 revision checkpoint snapshots replace endorsed snapshots, and the shared digest becomes the canonical authorization-state digest that checkpoints commit to and safety codes bind; it is versioned independently of the snapshot and retained encodings, which must reproduce it. The proposal does not settle whether restore's integrity check stays one SHA-256 over the retained bytes or recomputes that digest. The retained envelope adds only the verification source, which survives a round trip and is never upgraded; verified hashes before the restore point are not kept. Layout and acceptance: [compact state note](../.agents/notes/rejected/architecture/2026-10-20-e2ee-compact-ledger-state.md).
- **Digest use.** `stateDigest` identifies a state for cross-party comparison (comparison notes) and for background audits. Restore checks it only when the caller supplies it, which costs one hash and no re-verification.
- **Background audit (deferred).** A full replay from genesis compared with the retained digest can catch bugs or storage corruption. It is optional, not part of this change, and may run outside the host's request runtime (for example a separate worker that reads the stored ledger and the retained digest). If added, a mismatch is an incident that stops writes for that ledger until resolved.
- **Format.** The retained encoding is current-format only and versioned: retained envelope version 6, snapshot body version 6 and the `snapshot-digest/v6` digest domain (version 1 was the pre-compact layout; version 6 retains 32-byte SHA-256 digests of encryption public keys in the 70-byte `DEVICE_ROW` for all historical devices to preserve `usedEncKeys` replay protection, while storing raw 1,216-byte X-Wing public keys only for active devices in `activeEncryptionKeys`). Any other version fails with `unknown-version`; the party then discards its retained state and rebuilds it by one full replay of v1 history. Changing the encoding bumps these versions. Under the 0.21 revision snapshot format v7 keys `DEVICE_ROW` by deviceId, keeps every admitted device's component-key digests and 97-byte device P-384 key, and stores the encryption (1,216 B), control (2,049 B) and transport (32 B) keys only for active devices; snapshots have no format size limit and travel in chunks of at most 2 MiB. The retained versions bump with it, and a party that joined from a checkpoint rebuilds by replaying from its join anchor instead of from genesis.
- **Reads.** A host serving history pages needs no verification on the read path; clients verify what they receive. Host verification belongs to write admission. Under the 0.21 revision that covers each appended record, each admission's possession evidence and each checkpoint's state digest, and the host builds and stores a checkpoint's snapshot from its own verified state before accepting the checkpoint ([proposal §8](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#8-checkpoints-joins-and-catch-up)). Clients read records by position across the cold archive and the hot segment.
- **Local stores.** If adopted, clients may restore their local retained state on open instead of revalidating all stored records, which supersedes the full revalidation described below.

## Local epoch protection boundary

A recipient must be able to reopen a durably retained installed epoch key without
requiring its original sender to remain active. Trusted host composition may
initialize one native protect/unprotect capability; ordinary consumers continue
using opaque keys. Native protection binds purpose, Org genesis, recipient, epoch
and commitment together with the key. A compromised host can copy plaintext;
this contract does not claim OS isolation or reversible erasure of those copies.

Installation reporting must follow durable save, actual reload/unprotect and
independent commitment verification. Failure must never claim reported installation.
Native settlement and temporary cleanup precede cancellation/Scope completion.
No plaintext fallback is allowed. This section itself approves no production composition;
the hosts now compose protection under the [client](e2ee/client-custody.md) and
[desktop](e2ee/desktop-custody.md) custody Specs, and recovery storage has its own
[Spec](e2ee/recovery-vault.md). Publisher availability uses
[stage-before-CAS](e2ee/publisher-key-recoverability.md). This Spec revision is approved as recorded above; boundary approval
and executed synthetic tests do not establish native custody acceptance.

[Host contract and validation boundary](../packages/e2ee-core/docs/workflows.md#installedepochkeys-and-installedepochhistory).

## Evidence

[Module and entrypoints](../packages/e2ee-core/README.md),
[fixed vectors and negative cases](../packages/e2ee-core/test/foundation.test.ts),
[source fingerprints](https://github.com/LodyAI/Lody/blob/5f97599e60700d6185834632df85922ea0d73ec6/packages/e2ee-core/provenance.json).
These evidence the earlier Ed25519 and content v0 formats. The 0.21 intent comes from
the [post-quantum proposal](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md)
and [whitepaper 0.21](e2ee/whitepaper.md); its formats are implemented, with
independent vectors in `packages/e2ee-core/test/`.

## Settled content v0 and snapshot continuation

Content v0 with docEpoch=0 was the selected format, replacing the proposed v2;
there is no v2 reader. All four document purposes share one document leaf to
support future per-document grants; distinct purpose-bound AAD/signatures stop
cross-purpose substitution. v0 update wire bytes are unchanged, with 143 bytes of overhead;
v0 snapshots insert a u16be length and the continuationOffset after the signer key, for
143 + 2 + offset bytes.

Under the 0.21 revision content v1 replaces content v0 the same way, with no v0 reader
([proposal §5](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#5-device-signatures)):
the header carries the signer's deviceId, the signature is a 96-byte ECDSA-P384 device
signature, and every content domain moves from `/v0` to `/v1`. docEpoch stays 0, the
document purposes still share one leaf (five since `roost-update` was added), and snapshot frames keep the length and
continuationOffset after the signer field, bound by signature and AEAD. The rest of this
section applies unchanged.

Snapshot provider header is exactly [4]; the offset lives in the encrypted-content
frame's authenticated clear header, never an unauthenticated provider extension.
The admission gateway checks that it is a real record boundary at or before the
actual head before forwarding to content-blind Streams. The reader compares the
exact SDK snapshot continuation after authenticating and decrypting. Tampering,
transplanting, a future offset or a mid-record position fails without advancing
the durable document/cursor pair. Opaque offsets are never numerically ordered
by clients. Native boundary lookup is a host capability, not snapshot authority.

Generic ASCII offsets use the u16 length bound; the released SDK's 4096-byte
sealing-overhead limit imposes a smaller adapter bound. A snapshot plus subsequent
updates bootstraps through actual Loro/Flock consumers. This revision
is approved as recorded above; approval does not enable product encryption.

## Local SQLite persistence

The client and operating system are trusted under the whitepaper threat model.
Current-store creation/open checks application/version and fixed genesis/recipient
bindings, and uses WAL/FULL and transactions. On open, a client restores its own retained
verified state and verifies the stored ledger records after it; without usable retained state
it verifies all stored records. SQL rows do not establish authority. Operations retain first-original
readback and genuine-ledger rollback-pin comparisons; unchanged head/count pins
produce no write. They do not scan old rows or audit schemas, triggers and local
write counters to detect an unrelated local process changing the database.

Snapshot publication keeps ciphertext bodies only for current and Pending.
Accepting a new current clears the old Accepted body's bytes in the same
transaction, retaining offset, signer, SHA-256 digest, original credential window
and phase. Archived identities remain idempotent, reject different bytes at the
same offset and can never become current again. Capacity budgets count retained
bodies rather than archived identities.

## Automatic current-workspace pairing (owner approved 2026-11-24)

**0.21 revision: approval by code only.** The
[proposal](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#11-pairing)
removes the automatic P-256 comparison exchange and with it the six-digit code, because
the comparison code and the pairing secret both derive from that exchange alone: a relay
able to solve P-256 within the ten-minute window could substitute device keys without
changing the code, and a post-quantum six-digit path would need a new KEM-based protocol.
Automatic requests remain. Approval requires scanning or pasting the existing 128-bit
pairing code, as a QR code or 28 characters with a checksum, in either approved direction
of the [account-wide protocol](#account-wide-personal-device-pairing-owner-approved-2026-11-01);
Instant QR stays removed. The paragraphs below record the approved six-digit and Instant
QR revisions that this supersedes. Code approval uses the account-wide confirmation, where every
workspace is deselectable. The automatic-request window still differs: it always includes the
request's own workspace and lets the person deselect only the others.

**Adding a phone from a computer (owner decision 2026-12-10).** An approved computer shows a
one-time code as a QR code, the phone scans it inside Lody, and the person allows the phone on
the computer. The owner was offered (A) one more click on the computer after the scan, or
(B) the scan alone admitting the phone, and answered "ok A". Scanning therefore only submits a
request: nothing is signed before that click, every workspace is deselectable, and closing the
computer's dialog drops the code. The system camera is not supported for now. This uses the
approved `approver-shows` direction without a protocol change. The
[owning note](../.agents/notes/implemented/architecture/2026-11-01-e2ee-account-personal-pairing.md#adding-a-phone-from-a-computer-2026-12-10)
records the flow and its limits.

The approved UI removes manual code transfer: a native device opening a workspace automatically requests access; on an existing personal device the person enters the six-digit code the new device shows and approves once; that device signs only when the entered code equals its own, and three wrong entries end the request (owner decision, 2026-11-11). Approval grants only that workspace. A committed ephemeral key exchange derives the secret for the existing authenticated pairing protocol; the relay receives public messages only. Both clients bind account, workspace, genesis and the original ten-minute expiry, and retain exact originals on retry. The comparison cannot be skipped: six decimal digits provide approximately 20 bits of substitution detection, rather than the manual protocol’s 128-bit out-of-band authentication. This protocol increment was approved by owner Zixuan Chen (zxch3n) on 2026-11-24 ([approval record](../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#ga-control-plane-outage-and-explicit-email-approval)) without an independent external cryptographic audit. The existing approved manual protocol remains unchanged. The [owning note](../.agents/notes/implemented/architecture/2026-11-01-e2ee-account-personal-pairing.md#automatic-current-workspace-verification-2026-11-10) records ordering, lifetime and validation limits.

**Instant QR join (owner approved 2026-11-24).** In the reverse direction an existing personal device shows a fresh one-time pairing code as a QR code. A computer shows it in the approval window as soon as a new device's request arrives, with no click; a phone shows it when the person asks, and the console's Add device action shows it at once. Scanning it is the approval: once a request submitted under that code verifies, the device that showed it signs every workspace it can approve, without the warning and workspace selection of the manual confirmation, and names the requested workspaces it cannot approve. Session recording stays paused while the code is visible. A new computer also shows its automatic comparison code as a QR code for a phone to scan; scanning only replaces typing, and the approver still compares the code and counts wrong entries. Residual risk, accepted by the owner over a click-to-reveal alternative: anyone who sees the shown code within its ten-minute lifetime, for example through screen sharing or a camera, can admit their own device to every listed workspace and its history, and with the account password they can make the code appear by sending a request. The new-device notice and revocation remain the remedy. Owner Zixuan Chen (zxch3n) approved this revision on 2026-11-24 ([approval record](../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#ga-control-plane-outage-and-explicit-email-approval)). The [owning note](../.agents/notes/implemented/architecture/2026-11-01-e2ee-account-personal-pairing.md#instant-qr-join-2026-11-12) records the decision and its limits.

**One six-digit path for automatic pairing (owner approved 2026-11-27).** Automatic pairing has one model on every platform. The new device always shows its six-digit code, and a computer may also show the same code as a QR code that a signed-in phone scans instead of typing. A signed-in device types the code (a phone may scan it) and approves. Automatic pairing no longer shows a bearer code: the approval window drops Instant QR, which supersedes its presentation there described above, and the new-device page no longer scans or opens another device's join code. The window lists every workspace the verified request names that this device can approve, the request's own workspace first. All are ticked, and the request's own workspace cannot be unticked. Signing still waits for the local code match, and the third wrong entry still ends the request. A new device requests every encrypted workspace the account can request, the one it opened included, so one approval admits all the workspaces the person leaves ticked; the owner accepted that one ~20-bit comparison now admits that whole set. Unticked workspaces are left out of the request's approval and keep no device waiting. Settings → Workspace → Add device no longer shows Instant QR either: it explains the six-digit flow and keeps the offline pairing-code entry for a device without automatic pairing. Owner Zixuan Chen (zxch3n) approved this revision on 2026-11-27, relayed from session `911f5684`. The [owning note](../.agents/notes/implemented/architecture/2026-11-01-e2ee-account-personal-pairing.md#one-six-digit-path-2026-11-27) records the change.

## Whitepaper technical appendix

The two sections below were moved verbatim from the [Security Whitepaper](e2ee/whitepaper.md) on 2026-11-11; the whitepaper body keeps only the properties. Their approval status follows the whitepaper's original approval records and does not change with the move. Whitepaper 0.21 cites them as describing and measuring the earlier v0 format: content frame v1, the transport-key EndpointId and their other 0.21 consequences are stated in the sections above, and the v1 layout and size estimates are in the [post-quantum proposal](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md).

### Content frame and API details

This record describes and measures the earlier v0 format. Under the 0.21 revision content frame v1 supersedes it ([proposal §5](../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#5-device-signatures)), and its measurements have not been re-run for v1.

Former whitepaper §4.2:

Updates use experimental v0 at batch granularity, without wrapping individual CRDT operations. A packet is `version(1B, value 0) | orgEpoch(u32be) | docEpoch(u16be, value 0) | signerPublicKey(32B) | nonce(24B) | sealed | signature(64B)`. `sealed` includes the single XChaCha20-Poly1305 16B tag, giving 143B fixed overhead before SDK wrapping. Document generation appears once per batch/snapshot; omitted API values normalize to 0 and nonzero/invalid values fail. API `epoch` retains its organization meaning. Genesis, resource, purpose and claimed authors are not repeated on wire.

Both parties supply independently trusted organization genesis, stable logical document ID and purpose; URLs route content only. Canonical document context is `D = genesis(raw32) || epoch(u32be) || docEpoch(u16be) || resourceLength(u16be) || resource(1..1024 printable non-whitespace ASCII bytes)`, with full authentication context `C = D || purposeCode(u8)`. Codes 1..9 distinguish Loro update/snapshot, Flock update/snapshot, blob, epoch-history, reserved encrypted presence and RPC request/response. Purpose 7 is unused by the MVP minimal-plaintext presence channel. Document HKDF-SHA-256 uses salt `lody-content-hkdf/v0\0`, info `lody-document-key/v0\0 || D`, and length 32B; other resources use info `lody-content-key/v0\0 || C`. AEAD AAD is `lody-content-aad/v0\0 || C || fixed packet prefix`, and signing input is `lody-content-signature/v0\0 || C || complete unsigned packet`. Integers are big-endian; domains include the trailing zero byte. Purpose substitution fails signatures; re-signing unchanged ciphertext cannot bypass AEAD binding.

`ContentCipher.deriveDocumentKey` returns an immutable scoped document key. `exportDocumentKey` / `importDocumentKey` copy leaf bytes; `sealDocument` / `openDocument` use the leaf directly without a second HKDF or organization root. The same policy and strict signature checks apply; key possession does not admit an unregistered external signer. Providers require exactly one local source, `readKey(epoch)` or `readDocumentKey(epoch, docEpoch)`, without hidden network fetches. Resolved leaf scope must match the fixed organization/resource and generations. The current Streams provider supplies epoch keys through `readKey`; a provider holding only document leaf keys (`readDocumentKey`) is not yet integrated.

Exact SDK AAD stays external to ciphertext. For nonempty `B = u16be(additionalData.length) || additionalData` (at most 1024B), AEAD uses `lody-content-aad-bound/v0\0 || C || B || fixed packet prefix`, and signing uses `lody-content-signature-bound/v0\0 || C || B || complete unsigned packet`. SDK outer version and its `loro-streams-crdt-payload-protection/v2\0` domain stay unchanged. The 51B AAD is reconstructed by hosts from the envelope. Provider headers remain 3/4, rejecting old 1/2. Snapshot continuationOffset stays authenticated and encrypted. An update POST body is the length-framed batch plus 158B, only 2B above optimized v2's 156B for the reserved generation; single/five-update samples measure 244→246B and 600→602B, excluding HTTP/TLS. The reader accepts only the current v0 format. Earlier experimental formats are unsupported; no old reader, fallback or migration is shipped.

### Realtime route and presence approval record

Former whitepaper §7:

The [M5 realtime review draft](#realtime-rpc-and-presence-m5-review-draft)
sets the concrete bytes and route order: iroh where the host supports it, then
encrypted Streams RPC, then encrypted history/Meta durable dispatch as the final
fallback. The owner deferred iroh from the MVP on 2026-10-28 and made it the
preferred route on 2026-11-10.
All routes share current authorization and one durable actual-start claim;
realtime retries retain the exact original ciphertext and ID. The merged ledger
binds machineId in admission and possession; old developer ledgers are recreated
current-only, without a compatibility path. `rotationRequired` only advises key
rotation and alone blocks neither sealing, sending nor execution. Machine-obtained
execution freshness is memory-only, at most 15 minutes from before its own
authenticated latest read (longer for the machine's own member during a
[backend outage](e2ee/execution-freshness-outage.md)), and requires online revalidation
after restart; the
journal's persistent workspace expiry floor is not that grant. Execution evidence
is not automatically collected. The send-to-actual-start target is ≤1 second,
with no measurement claimed here. The owner approved whole-frame 1 MiB RPC sizing
(including 143 bytes) and canonical unpadded-base64url machine resources on
2026-10-28. Iroh reuses the ledger device key; the reported domain-separation
review found no signing-protocol confusion, and the key signs only TLS and relay
handshakes. Native key lifetime and product acceptance remain separate work. The full Spec revision `e4351fda` was approved on
2026-10-28 through the owner-authorized coordinator review recorded in the [whitepaper revision history](e2ee/whitepaper.md#revision-history).

**0.21 revision.** Whole-frame RPC sizing stays and now includes content frame v1's
175-byte overhead. Iroh no longer reuses the ledger device key: EndpointId is the
device's Ed25519 transport key, registered in its admission record and never authority,
and that key still signs only TLS and relay handshakes. Admission binds machineId in the
record and in the off-ledger possession evidence whose digest the record stores.
Presence is unchanged and carries no ledger head.

**Presence option A — owner approved (2026-10-28):** encrypted workspaces use the
existing plaintext presence channel with its 90-second TTL. Publish only actual
machineId/instanceId/sessionId/userId, fixed kind/status enums and timestamps,
according to the [closed field allowlist](#mvp-presence-minimal-plaintext-owner-approved-2026-10-28).
Strip all free-text details and unknown nested fields before any publication,
including `status.detail`, names, paths, prompts and content snippets. The service
can infer these metadata from connections, traffic and accounts; encryption adds
little privacy but increases complexity and availability risk. Encrypted presence
is outside the MVP; #1990's merged purpose-7 presence body codec and its ≤60-second
TTL are reserved/unused, not the MVP's 90-second channel contract. This exception
does not change RPC encryption, bytes or authorization.
