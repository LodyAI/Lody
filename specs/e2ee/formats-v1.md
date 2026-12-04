# E2EE v1 Wire and Persisted Formats (Post-Quantum Revision)

Status: draft · Phase 1 byte-level format specification for whitepaper 0.21 ([proposal](../../.agents/notes/proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md), [whitepaper](whitepaper.md))
Translation: current

[中文](formats-v1.zh.md)

This specification fixes the exact byte layouts, canonical encodings, domain-separation strings, and structural validation rules for the Lody E2EE v1 pre-freeze post-quantum revision. Implementation and independent test-vector generators follow this document. It does not change the security properties or threat model of [whitepaper 0.21](whitepaper.md) or [foundations](../e2ee-foundations.md).

**Scope.** Part A (sections 1–12) covers primitives, key bundles, ledger records, checkpoints, the canonical authorization-state digest, snapshot v7, retained local state, recovery package v2, and custody formats. Part B (to be added in the second commit of this PR) covers content frames v1, RPC frames, epoch envelopes v3, execution intents v2, other device-signed objects, pairing commands/handoffs/MACs, member-invitation offers, and machine-sharing policy frames. `rpc-secret` v2 and session-share delivery v2 are specified separately (work package S1).

---

## 1. General Conventions

### 1.1 Canonical CBOR Subsets

All CBOR encodings use deterministic CBOR (RFC 8949 §4.2 / DAG-CBOR). Decoders MUST reject non-minimal integer/length heads, indefinite-length items, trailing bytes, empty input, and unsupported major types.

| Profile | Allowed CBOR types | `MAX_BYTES` | `MAX_DEPTH` | `MAX_ARRAY_LENGTH` | `MAX_BSTR_BYTES` |
| --- | --- | --- | --- | --- | --- |
| **Ledger record** | `uint` (`0..2^53-1`), `bstr`, definite `array`, `false`, `true`, `null` (no maps, text, floats, tags, negative ints) | `8,192` | `8` | `32` | `4,096` |
| **Possession evidence** | Same as ledger record | `16,384` | `8` | `32` | `4,096` |
| **State digest input** | Same as ledger record | `8,192` | `8` | `32` | `4,096` |
| **Snapshot v7 / Retained v7** | Same as ledger record | Unbounded (client download budget applies; chunks ≤ `2,097,152`) | `8` | `32` | Bounded only by total snapshot / retained budget |
| **Recovery vault / Client custody AAD** | Full DAG-CBOR (adds UTF-8 `tstr` and canonically sorted `map`) | `262,144` (vault) / bounded by AAD fields (custody) | `8` | — | — |

### 1.2 Domain Strings, Integers, and Identifiers

- **Domain strings** are ASCII byte sequences terminated by a single NUL byte (`0x00`): `lody-e2ee/<name>/v<n>\0`. Content-layer domains use `lody-content-<name>/v1\0` and `lody-document-key/v1\0` (see Part B).
- **Fixed-width integers** outside CBOR are unsigned big-endian: `u8` (1 B), `u16be` (2 B), `u32be` (4 B), `u64be` (8 B, restricted to `0..2^53-1`).
- **Standard byte-string identifiers**:
  - `genesis`, `recordHash`, `stateDigest`, `possessionDigest`, `epochCommitment`, `userId`, `deviceId`: `bstr(32)`.
  - `membershipId`, `requestId`, `deliveryId`: `bstr(16)`.
  - `epoch`: `uint` in `0..0xffff_ffff` (`u32`).
  - `machineId`: `bstr(1..256)` containing strict UTF-8 bytes with no normalization, preserving a leading BOM and rejecting malformed UTF-8 or lone UTF-16 surrogates.
- **Byte-order sorting** for Merkle trees and snapshot tables is unsigned lexicographic byte comparison (`0x00 < 0x01 < ... < 0xff`), shorter prefix first if lengths differ.
- **Hash and KDF primitives**: SHA-256, SHA-512, HKDF-SHA-256 (RFC 5869), and HKDF-SHA-512 (RFC 5869). Where salt is omitted, RFC 5869's all-zero default of length `HashLen` (64 zero bytes for HKDF-SHA-512) is used.
- **Positions**: ledger positions are zero-based (`0` is genesis). After the record at position `p`, `length = p + 1`.

### 1.3 Naming: "v1 Baseline" and Record Version Field

- **"Ledger v1 baseline"** names the first production-frozen protocol baseline (locked only when production first enables encrypted workspace creation). Because no v0/v1 ledger shipped to production, this pre-freeze revision redefines the v1 baseline.
- Inside the genesis record body, the record version field is `recordVersion = 2` (matching "Record v2", `lody-e2ee/sig/v2\0`, and `lody-e2ee/rec/v2\0`) and `suiteId = 1`. Any pre-revision development record carrying `recordVersion = 1` fails immediately with `unknown-version`. *(Pending owner confirmation: §13 item 1.)*

---

## 2. Key Derivation and Signatures

### 2.1 Device Key Derivation from Seeds

Each device holds three independent random 32-byte seeds per workspace:
1. `signatureSeed` (`32 B`): derives the control key pair and the device signing key pair.
2. `encryptionSeed` (`32 B`): X-Wing (`0x647A`, ML-KEM-768 + X25519) seed per draft-connolly-cfrg-xwing-kem, expanding via `SHAKE256(encryptionSeed, 96)` to `encryptionPublicKey` (`1,216 B` = ML-KEM-768 `1,184 B` || X25519 `32 B`).
3. `transportSeed` (`32 B`): Ed25519 seed (RFC 8032) producing `transportPublicKey` (`32 B`), used solely as the device's iroh EndpointId.

From `signatureSeed`, derive the three signing private keys using HKDF-SHA-512 with empty salt (`""`, i.e. 64 zero bytes):

| Derived secret | HKDF-SHA-512 `info` (ASCII + NUL) | Output length | Key generation | Public key |
| --- | --- | --- | --- | --- |
| `controlMlDsaSeed` ($\xi$) | `lody-e2ee/key/control-ml-dsa-65/v1\0` | 32 B | FIPS 204 ML-DSA-65 `KeyGen_internal(ξ)` | `mlDsa65PublicKey` (`1,952 B`) |
| `controlP384Raw` ($c$) | `lody-e2ee/key/control-p384/v1\0` | 56 B | Big-endian $c \mapsto d = (c \bmod (n - 1)) + 1$ (FIPS 186-5) | `controlP384PublicKey` (`97 B`, SEC1 uncompressed) |
| `deviceP384Raw` ($c$) | `lody-e2ee/key/device-p384/v1\0` | 56 B | Big-endian $c \mapsto d = (c \bmod (n - 1)) + 1$ (FIPS 186-5) | `signingPublicKey` (`97 B`, SEC1 uncompressed) |

### 2.2 NIST P-384 Parameters and Strict Preflight

Verifiers MUST run strict input checks before invoking any cryptographic library, ensuring identical acceptance across WebCrypto, WebAssembly, and JavaScript:

- Field prime $p$: `0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffff`
- Curve coefficient $a = p - 3$; coefficient $b$: `0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aef`
- Group order $n$: `0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973`
- Half order $(n - 1) / 2$: `0x7fffffffffffffffffffffffffffffffffffffffffffffffe3b1a6c0fa1b96efac0d06d9245853bd76760cb5666294b9`

**Strict P-384 public key check (`97 B`):**
1. Length is exactly 97 bytes; byte 0 is `0x04` (SEC1 uncompressed).
2. Let $x$ = big-endian integer of bytes `1..48`, $y$ = big-endian integer of bytes `49..96`.
3. Require $0 \le x < p$, $0 \le y < p$, and $y^2 \equiv x^3 - 3x + b \pmod p$.

**Strict P-384 signature check (`96 B`):**
1. Length is exactly 96 bytes: `r` = bytes `0..47` (big-endian), `s` = bytes `48..95` (big-endian).
2. Require $1 \le r < n$ and $1 \le s \le (n - 1) / 2$ (low-S).

**Low-S normalization on signing:** if the raw ECDSA output has $s > (n - 1) / 2$, replace $s$ with $n - s$ before encoding as 48-byte big-endian.

### 2.3 Composite Control Signature (`3,405 B`)

Constructed per RFC 10073 `id-MLDSA65-ECDSA-P384-SHA512`:

- `Prefix` = `"CompositeAlgorithmSignatures2025"` (32 ASCII bytes, no NUL).
- `Label` = `"COMPSIG-MLDSA65-ECDSA-P384-SHA512"` (33 ASCII bytes, no NUL).
- `ctx` = object's Lody domain string (including trailing `\0`), with `0 <= len(ctx) <= 255`.
- `M` = bare canonical encoding of the signed object (without prepending `ctx`).
- Message representative:
  ```text
  M' = Prefix(32) || Label(33) || u8(len(ctx)) || ctx || SHA-512(M)(64)
  ```
- **Component 1 (ML-DSA-65)**: FIPS 204 pure ML-DSA-65 signing/verifying `M'` with ML-DSA context string `Label` (33 bytes). Output: `mldsaSignature` (`3,309 B`).
- **Component 2 (ECDSA-P384)**: ECDSA-P384 with SHA-384 signing/verifying `M'`, normalized to low-S, encoded as fixed `r(48 B) || s(48 B)`. Output: `ecdsaSignature` (`96 B`).
- **Wire encoding (`3,405 B`)**:
  ```text
  controlSignature = mldsaSignature(3,309 B) || ecdsaSignature(96 B)
  ```
- **Verification**: check exact lengths (`controlPublicKey` = 2,049 B, `controlSignature` = 3,405 B), run strict P-384 public-key and low-S signature preflight, then verify both ML-DSA-65 and ECDSA-P384 over `M'`. Verification succeeds if and only if both succeed.
- *(Note: RFC 10073 encodes the ECDSA component in ASN.1 DER; Lody uses fixed 96-byte `r||s`. Standard RFC 10073 test vectors are checked after DER ↔ `r||s` conversion.)*

### 2.4 Device Signature (`96 B`)

- Algorithm: ECDSA-P384 with SHA-384.
- Signed input: `domain || encoding` (where `domain` includes its trailing `\0`).
- Wire encoding: fixed 96-byte `r(48 B big-endian) || s(48 B big-endian)`, normalized to low-S.
- Verification: run strict P-384 public-key and low-S signature preflight, then verify ECDSA-P384-SHA384 over `domain || encoding`.

---

## 3. Key Bundle, `deviceId`, and Key Uniqueness

### 3.1 Key Bundle (`KeyBundle`)

Canonical CBOR 4-element array:

```text
KeyBundle = [
  controlPublicKey,     // bstr(2049) = mlDsa65PublicKey(1952) || controlP384PublicKey(97)
  signingPublicKey,     // bstr(97)   = deviceP384PublicKey (SEC1 uncompressed)
  encryptionPublicKey,  // bstr(1216) = mlKem768PublicKey(1184) || x25519PublicKey(32)
  transportPublicKey,   // bstr(32)   = ed25519PublicKey
]
```

Total raw key bytes: `2,049 + 97 + 1,216 + 32 = 3,394 B`.

**Validation rules for `KeyBundle`:**
1. Exact lengths for all four byte strings (`2049`, `97`, `1216`, `32`).
2. `controlP384PublicKey` (`controlPublicKey[1952..2049]`) and `signingPublicKey` both pass strict P-384 public-key validation (§2.2).
3. **Key separation**: `controlP384PublicKey != signingPublicKey` (RFC 10073 forbids reusing a composite component key standalone).
4. `encryptionPublicKey` passes canonical X-Wing validation: all 768 ML-KEM-768 12-bit coefficients in bytes `0..1151` are strictly less than `3329`, and the 32-byte little-endian X25519 coordinate in bytes `1184..1215` is strictly less than $2^{255} - 19$ and not one of the five canonical low-order points (`00..00`, `0100..00`, `e0eb7a7c...800`, `5f9c95bc...157`, `ecff..ff7f`).
5. `transportPublicKey` is validated for exact 32-byte length only (no Ed25519 curve-point check in ledger verification, so `ed25519-strict` can be retired from E2EE paths). *(Pending owner confirmation: §13 item 2.)*

### 3.2 `deviceId` (`32 B`)

```text
deviceId = SHA-256(
  "lody-e2ee/device-id/v1\0"
  || controlPublicKey(2049)
  || signingPublicKey(97)
  || encryptionPublicKey(1216)
  || transportPublicKey(32)
)
```

Inputs are raw byte concatenations without CBOR framing.

### 3.3 Component Key Digests and Uniqueness

For every admitted device, compute five 32-byte component digests using bare SHA-256 (matching existing `encryptionKeyDigest`):

| Component | Digest formula |
| --- | --- |
| ML-DSA-65 | `mlDsaKeyDigest = SHA-256(controlPublicKey[0..1952])` |
| Control P-384 | `controlP384KeyDigest = SHA-256(controlPublicKey[1952..2049])` |
| Device P-384 | `signingP384KeyDigest = SHA-256(signingPublicKey)` |
| X-Wing encryption | `encryptionKeyDigest = SHA-256(encryptionPublicKey)` |
| Ed25519 transport | `transportKeyDigest = SHA-256(transportPublicKey)` |

*(Pending owner confirmation on bare SHA-256 vs domain-separated component digests: §13 item 3.)*

**Uniqueness rules at admission (genesis, tag 1, tag 4):**
- `deviceId` MUST NOT already exist in `deviceHistory`.
- Each of the five component digests MUST NOT match any previously admitted device's digest for that component.
- Furthermore, `controlP384KeyDigest` and `signingP384KeyDigest` MUST be distinct from each other and from every P-384 key (control or device) of every previously admitted device.
- Among active devices, each `transportKeyDigest` belongs to at most one device (implied by historical uniqueness).

---

## 4. Ledger Records v2

### 4.1 Record Envelope, Signing, and Hash

Every ledger record is a 2-element canonical CBOR array (≤ `8,192 B`):

```text
Record = [body, controlSignature]
```

- `bodyBytes = encodeCbor(body)`
- `controlSignature` (`bstr(3405)`): composite control signature (§2.3) with `ctx = "lody-e2ee/sig/v2\0"` and `M = bodyBytes`.
- **Record hash (`32 B`)** covers `bodyBytes` only (never `controlSignature`):
  ```text
  recordHash = SHA-256("lody-e2ee/rec/v2\0" || bodyBytes)
  ```
- `previousHash` in ordinary records links `recordHash` of the preceding record.

### 4.2 Genesis Body (Position `0`)

6-element canonical CBOR array:

```text
GenesisBody = [
  2,                // uint: recordVersion = 2
  1,                // uint: suiteId = 1
  creatorKeyBundle, // KeyBundle (4-element array, §3.1)
  userId,           // bstr(32)
  membershipId,     // bstr(16)
  epochCommitment,  // bstr(32): SHA-256("lody-e2ee/epoch-key/v1\0" || K_0)
]
```

- The genesis signer's `deviceId` is derived from `creatorKeyBundle` (§3.2), and `controlSignature` is verified against `creatorKeyBundle[0]`. *(Pending owner confirmation on omitting redundant `deviceId` from genesis: §13 item 4.)*
- Genesis initializes `capabilities = []`, `epoch = 0`, `rotationRequired = false`, and the creator as the sole active `owner` with one active `personal` device.
- `genesis` (workspace anchor) = `recordHash` of position 0.

### 4.3 Ordinary Record Body (Position `>= 1`)

3-element canonical CBOR array:

```text
OrdinaryBody = [
  previousHash,   // bstr(32): recordHash of position p - 1
  signerDeviceId, // bstr(32): deviceId of the signing active device
  operation,      // Operation array (tag-prefixed, §4.4)
]
```

Genesis and ordinary bodies are unambiguously distinguished by length (`6` vs `3`) and element 0 type (`uint` vs `bstr(32)`).

### 4.4 Operation Table (v1 Base Set and Capability-Gated Tags)

| Tag | Name | Exact CBOR array layout | Gate |
| --- | --- | --- | --- |
| `1` | `admitMember` | `[1, membershipId(16), [requestId(16), userId(32), keyBundle, expiresAt(uint \| null), possessionDigest(32)]]` | Base |
| `2` | *(retired)* | Rejected (`unknown-operation`) | — |
| `3` | `setRole` | `[3, membershipId(16), role(1\|2\|3)]` (`1=admin`, `2=member`, `3=guest`) | Base |
| `4` | `admitDevice` (personal / recovery) | `[4, kind(0\|2), keyBundle, possessionDigest(32)]` (`0=personal`, `2=recovery`) | Base |
| `4` | `admitDevice` (machine) | `[4, 1, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(deviceId(32) \| null)]` | Base |
| `5` | `revokeDevice` | `[5, targetDeviceId(32)]` | Base |
| `6` | `transferOwner` | `[6, successorMembershipId(16)]` | Base |
| `7` | `publishEpoch` | `[7, epoch(u32 >= 1), commitment(32), historyPacket(72)]` | Base |
| `8` | `removeMemberAndPublishEpoch` | `[8, membershipId(16), epoch(u32 >= 1), commitment(32), historyPacket(72)]` | Base |
| `9` | `declareCapabilities` | `[9, [cap_1, ..., cap_m]]` (`1 <= m <= 16`, strictly ascending nonzero `u32`) | Base |
| `10` | `removeMember` | `[10, membershipId(16)]` | Cap 1 |
| `11` | `abandonEpoch` | `[11, nextEpoch(u32 >= 1), commitment(32), baseEpoch(u32 < currentEpoch), baseKeyPacket(72)]` | Cap 2 |
| `12` | `revokeDeviceAndPublishEpoch` | `[12, targetDeviceId(32), epoch(u32 >= 1), commitment(32), historyPacket(72)]` | Base |
| `13` | `checkpoint` | `[13, parentPosition(uint), stateDigest(32)]` | Base |

### 4.5 Capability Declarations and Device Limits

- **New workspace creation**: immediately after genesis (position `0`), the creator appends `[9, [1, 2]]` at position `1` so capabilities `1` and `2` are active from the start.
- **Capability 2 rules (amended for 0.21)**:
  - Enables tag 11 (`abandonEpoch`).
  - Per-membership limits: at most **32 active devices** and **128 lifetime device admissions** (including the founding/joining device and all device kinds). An atomic machine replacement (`tag 4`, `kind = 1`, `replaces != null`) consumes 1 lifetime slot and 0 additional active slots. Over-limit admissions fail with `device-quota-exceeded`.
  - **Guest amendment**: under capability 2, a `guest` membership may admit `personal` (`0`) and `recovery` (`2`) devices, NEVER `machine` (`1`) devices.
- **Workspace-wide active-device cap (v1 base rule)**: after applying any operation, the total number of active devices across the workspace MUST be `<= 4,096`. An atomic machine replacement preserves the active count and therefore succeeds at 4,096; any other admission at 4,096 fails with `device-quota-exceeded`.

### 4.6 Tag 12 (`revokeDeviceAndPublishEpoch`)

```text
[12, targetDeviceId(32), epoch(u32 >= 1), commitment(32), historyPacket(72)]
```

- Valid if and only if tag 5 (`[5, targetDeviceId]`) followed by tag 7 (`[7, epoch, commitment, historyPacket]`) would both be valid in that order at this position:
  - Signer MUST be an active `personal` device of an `owner` or `admin`.
  - `targetDeviceId` MUST be another active device of the signer's own membership (`targetDeviceId != signerDeviceId`).
  - `epoch == currentEpoch + 1` (no `u32` overflow), `commitment` unused, `historyPacket` is exact 72 bytes.
- State transition: revokes `targetDeviceId` (and removes its active `machineDevices` entry if it was a machine), advances `epoch` to `epoch`, records `(commitment, historyPacket)`, and sets `rotationRequired = false`.
- Staging recipients for the new epoch are the active devices *after* `targetDeviceId` is revoked.

### 4.7 Tag 13 (`checkpoint`)

```text
[13, parentPosition(uint), stateDigest(32)]
```

- **Fixed positions**: valid ONLY at zero-based positions `pos = 129 * k` for integer `k >= 1` (`129, 258, 387, ...`). Every verifier MUST reject tag 13 at any other position and reject any other tag at `129 * k` (`k >= 1`) with `invalid-operation`.
- `parentPosition` MUST equal `pos - 1`.
- `stateDigest` MUST equal the canonical authorization-state digest (§6) computed over the authorization state immediately after the record at `parentPosition`.
- **Authority**: any currently active device (any role including `guest`, any kind including `machine` and `recovery`) may sign tag 13.
- **State transition**: leaves all authorization state unchanged and appends the checkpoint's `recordHash` to the hash chain.

---

## 5. Off-Ledger Possession Evidence

Admission records (tag 1 and tag 4) carry only `possessionDigest(32)`. The approving device and the hosted backend verify the full possession evidence bytes before admission, and the backend retains the exact bytes immutably for the workspace's lifetime.

### 5.1 Evidence Envelope and Digest

Both evidence types use the same 3-element canonical CBOR envelope (≤ `16,384 B`, ledger CBOR subset):

```text
Evidence = [evidenceBody, deviceSignature(96), controlSignature(3405)]
```

Let `bodyBytes = encodeCbor(evidenceBody)` and `domain` be the evidence type's domain string:
- `deviceSignature` (`bstr(96)`): ECDSA-P384 device signature (§2.4) over `domain || bodyBytes`, verified against `keyBundle[1]` (`signingPublicKey`).
- `controlSignature` (`bstr(3405)`): composite control signature (§2.3) with `ctx = domain` and `M = bodyBytes`, verified against `keyBundle[0]` (`controlPublicKey`).
- **Evidence digest (`32 B`)** stored in tag 1 and tag 4:
  ```text
  possessionDigest = SHA-256("lody-e2ee/possess-evidence/v1\0" || encodeCbor(Evidence))
  ```

### 5.2 Member Admission Evidence (for Tag 1)

- Domain: `lody-e2ee/join-evidence/v1\0`
- `evidenceBody` (5 elements):
  ```text
  [
    genesis,    // bstr(32)
    requestId,  // bstr(16)
    userId,     // bstr(32)
    keyBundle,  // KeyBundle (§3.1)
    expiresAt,  // uint (Unix UTC ms) | null
  ]
  ```
- Verifier checks exact field-by-field equality with the tag 1 record (`genesis`, `requestId`, `userId`, `keyBundle`, `expiresAt`) and `possessionDigest`. *(Pending owner confirmation on field order: §13 item 5.)*

### 5.3 Device Admission Evidence (for Tag 4)

- Domain: `lody-e2ee/possess/v3\0`
- `evidenceBody`:
  - For `kind = 0` (`personal`) or `kind = 2` (`recovery`) (4 elements):
    ```text
    [
      genesis,            // bstr(32)
      targetMembershipId, // bstr(16)
      kind,               // uint (0 | 2)
      keyBundle,          // KeyBundle (§3.1)
    ]
    ```
  - For `kind = 1` (`machine`) (5 elements):
    ```text
    [
      genesis,            // bstr(32)
      targetMembershipId, // bstr(16)
      1,                  // uint (1 = machine)
      keyBundle,          // KeyBundle (§3.1)
      machineId,          // bstr(1..256), strict UTF-8
    ]
    ```
- Verifier checks exact field-by-field equality with the tag 4 record (`genesis`, signer's `membershipId == targetMembershipId`, `kind`, `keyBundle`, `machineId` when `kind == 1`) and `possessionDigest`. *(Pending owner confirmation on field order: §13 item 5.)*

---

## 6. Canonical Authorization-State Digest

The authorization-state digest is committed in tag 13 checkpoints and bound into safety codes. It is versioned independently of snapshot transport formats (`stateDigestVersion = 1`) and freezes with the ledger v1 baseline.

### 6.1 RFC 9162 Merkle Tree Hash (`MTH`)

For an ordered list of byte-string entries $D[n] = [d_0, d_1, \dots, d_{n-1}]$, `MTH(D[n])` (32 bytes) follows RFC 9162 §2.1 with SHA-256:

- $n = 0$: `SHA-256("")` (`e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`)
- $n = 1$: `SHA-256(0x00 || d_0)`
- $n > 1$: let $k$ be the largest power of 2 strictly less than $n$ ($k < n \le 2k$):
  ```text
  MTH(D[0:n]) = SHA-256(0x01 || MTH(D[0:k]) || MTH(D[k:n]))
  ```

### 6.2 Table Leaf Encodings and Sort Keys

Every leaf entry is self-contained (no positional cross-table indices), enabling future Merkle-table snapshot transports without changing checkpoints.

1. **`membershipsRoot`** — one leaf per membership ever admitted, sorted by `membershipId` (`16 B`, unsigned lexicographic):
   ```text
   MembershipLeaf (49 B) =
     membershipId(16) || userId(32) || roleByte(1)
   ```
   `roleByte`: `0 = removed`, `1 = owner`, `2 = admin`, `3 = member`, `4 = guest`.

2. **`devicesRoot`** — one leaf per device ever admitted, sorted by `deviceId` (`32 B`, unsigned lexicographic):
   ```text
   DeviceLeafBase (210 B) =
     deviceId(32)
     || membershipId(16)
     || kind(1)                    // 0 = personal, 1 = machine, 2 = recovery
     || active(1)                  // 0 = retired/revoked, 1 = active
     || mlDsaKeyDigest(32)
     || controlP384KeyDigest(32)
     || signingP384KeyDigest(32)
     || encryptionKeyDigest(32)
     || transportKeyDigest(32)
   ```
   - For `kind = 0` or `2`: `DeviceLeaf = DeviceLeafBase` (`210 B`).
   - For `kind = 1` (`machine`):
     ```text
     DeviceLeaf (244 + len B) =
       DeviceLeafBase(210)
       || generationId(32)         // initial machine admission's deviceId for this atomic-replacement chain
       || u16be(len(machineId))    // 1..256
       || machineId(1..256)        // exact UTF-8 bytes
     ```
   - `generationId` rule: on initial machine admission (`replaces == null`), `generationId = deviceId`; on atomic replacement (`replaces == oldDeviceId`), `generationId = oldDevice.generationId`. Revocation/removal followed by readmission (`replaces == null`) starts a new `generationId = newDeviceId`.

3. **`closedJoinsRoot`** — one leaf per closed member join (tag 1), sorted by `deviceId(32) || requestId(16)` (`48 B`, unsigned lexicographic):
   ```text
   ClosedJoinLeaf (48 B) =
     deviceId(32) || requestId(16)
   ```

4. **`epochsRoot`** — one leaf per epoch `0..currentEpoch`, sorted by `epoch` ascending (`0, 1, ..., currentEpoch`):
   - Epoch `0` (`36 B`): `u32be(0) || commitment(32)`
   - Ordinary epoch `e >= 1` from tag 7, 8, or 12 (`108 B`): `u32be(e) || commitment(32) || historyPacket(72)`
   - Abandonment epoch `e >= 1` from tag 11 (`112 B`): `u32be(e) || commitment(32) || baseKeyPacket(72) || u32be(baseEpoch)`

### 6.3 Top-Level Digest

```text
stateDigestInput = encodeCbor([
  1,                 // uint: stateDigestVersion = 1
  genesis,           // bstr(32)
  1,                 // uint: suiteId = 1
  position,          // uint: zero-based position this state is after (0 for genesis; 129k-1 for checkpoint 129k)
  head,              // bstr(32): recordHash at `position`
  rotationRequired,  // bool
  capabilities,      // array of strictly ascending nonzero u32
  membershipsRoot,   // bstr(32): MTH over MembershipLeaf
  devicesRoot,       // bstr(32): MTH over DeviceLeaf
  closedJoinsRoot,   // bstr(32): MTH over ClosedJoinLeaf
  epochsRoot,        // bstr(32): MTH over EpochLeaf
])

stateDigest = SHA-256("lody-e2ee/state-digest/v1\0" || stateDigestInput)
```

---

## 7. Snapshot Format v7 and Chunking

Snapshot format v7 is the first transport encoding for checkpoint snapshots. It has no format size cap and reproduces the canonical `stateDigest` (§6).

### 7.1 Logical Snapshot Encoding (`SnapshotV7`)

18-element canonical CBOR array (ledger CBOR subset, table byte strings bounded only by total snapshot / download budget):

```text
SnapshotV7 = [
  7,                    // [0]  uint: snapshotVersion = 7
  genesis,              // [1]  bstr(32)
  1,                    // [2]  uint: suiteId = 1
  position,             // [3]  uint: zero-based parent position (length = position + 1)
  head,                 // [4]  bstr(32): recordHash at `position`
  rotationRequired,     // [5]  bool
  capabilities,         // [6]  array of strictly ascending nonzero u32
  membershipsTable,     // [7]  bstr: N_m * 49 B (MembershipLeaf rows, sorted by membershipId)
  devicesTable,         // [8]  bstr: N_d * 210 B (DeviceLeafBase rows, sorted by deviceId)
  machineBindingsTable, // [9]  bstr: concatenated (u32be deviceIndex || generationId(32) || u16be len || machineId), sorted by deviceIndex ascending
  deviceSigningKeys,    // [10] bstr: N_d * 97 B (device P-384 signingPublicKey for EVERY admitted device, in devicesTable order)
  activeControlKeys,    // [11] bstr: N_a * 2049 B (controlPublicKey for ACTIVE devices only, in devicesTable order)
  activeEncryptionKeys, // [12] bstr: N_a * 1216 B (encryptionPublicKey for ACTIVE devices only, in devicesTable order)
  activeTransportKeys,  // [13] bstr: N_a * 32 B (transportPublicKey for ACTIVE devices only, in devicesTable order)
  closedJoinsTable,     // [14] bstr: N_j * 48 B (ClosedJoinLeaf rows, sorted by deviceId || requestId)
  epochCommitments,     // [15] bstr: (E + 1) * 32 B (commitments for epochs 0..E)
  epochHistoryPackets,  // [16] bstr: E * 72 B (history packets for epochs 1..E)
  abandonmentLinks,     // [17] bstr: N_ab * 8 B (u32be epoch || u32be baseEpoch, sorted by epoch ascending)
]
```

**Verification rules on decode:**
1. Validate canonical CBOR, exact row widths, strict ascending sort order on every table, `N_a <= 4,096`, `N_m >= 1`, unique `owner` with ≥ 1 active personal/recovery device, unique active `userId`s, unique active `machineId`s, unique `epochCommitments`, valid `abandonmentLinks` (requiring capability 2 when non-empty), and `N_j == N_m - 1`.
2. For every device `i` (`0 <= i < N_d`): validate `deviceSigningKeys[i]` with strict P-384 preflight (§2.2) and verify `SHA-256(deviceSigningKeys[i]) == signingP384KeyDigest`.
3. For every active device `a` (`0 <= a < N_a`): validate `activeControlKeys[a]` and `activeEncryptionKeys[a]` as in §3.1 (including `controlP384 != signingP384`), verify all four remaining component digests match `devicesTable`, and verify `deviceId` (§3.2) matches `devicesTable`.
4. Verify global component-key uniqueness (§3.3) across all `N_d` rows in `devicesTable`.
5. Recompute `stateDigest` (§6) from the decoded tables and verify it equals the expected checkpoint `stateDigest`.

### 7.2 Chunking (`<= 2 MiB`)

- `MAX_SNAPSHOT_CHUNK_BYTES = 2,097,152` (2 MiB).
- `snapshotBytes = encodeCbor(SnapshotV7)` is split into `totalChunks = ceil(snapshotBytes.length / 2,097,152)` contiguous slices: chunks `0 .. totalChunks - 2` are exactly `2,097,152` bytes; the final chunk is `1 .. 2,097,152` bytes.
- **Chunk manifest** (canonical CBOR, fetched before chunks so clients enforce their download budget before streaming):
  ```text
  SnapshotManifestV7 = [
    7,            // uint: snapshotVersion = 7
    stateDigest,  // bstr(32)
    totalBytes,   // uint (> 0)
    chunkSize,    // uint (== 2,097,152)
    chunkDigests, // bstr: totalChunks * 32 B
  ]
  ```
  where each 32-byte entry at index `i` (`0 <= i < totalChunks`) is:
  ```text
  chunkDigest[i] = SHA-256("lody-e2ee/snapshot-chunk/v1\0" || u32be(i) || chunkBytes[i])
  ```
- Clients check `totalBytes` against their download budget (at an authenticated position `p`: `(p + 1) * 4,096 B` upper bound, or local budget on unauthenticated email first-use), verify each chunk against `chunkDigest[i]` as it arrives, reassemble `snapshotBytes`, decode `SnapshotV7`, and atomically replace stored snapshot and anchor only after `stateDigest` matches. *(Pending owner confirmation on manifest encoding: §13 item 6.)*

---

## 8. Retained Local State v7

Retained state is local-only (never exchanged across parties).

### 8.1 Encoding (`RetainedStateV7`)

7-element canonical CBOR array (same unbounded ledger CBOR subset):

```text
RetainedStateV7 = [
  7,                  // [0] uint: retainedVersion = 7
  snapshotV7,         // [1] SnapshotV7 array (§7.1)
  verificationSource, // [2] uint: 0 = full-history, 1 = checkpoint-join
  joinAnchor,         // [3] null (when verificationSource == 0)
                      //     or [anchorPosition(uint), anchorHead(32), anchorStateDigest(32)] (when 1)
  hashesOffset,       // [4] uint: zero-based position of hashes[0]
  hashes,             // [5] bstr: K * 32 B verified consecutive record hashes (K >= 1, hashesOffset + K - 1 == position)
  epochPublications,  // [6] bstr: concatenated (u32be epoch || u16be recordLen || recordBytes), ascending epoch
]
```

### 8.2 Integrity Check Decision: Reuse Canonical `stateDigest`

- **Decision**: `exportVerifiedState(view)` returns the canonical `stateDigest` (§6), and `restoreVerifiedState({ bytes, genesis, position, head, stateDigest? })` recomputes that same canonical `stateDigest` from the decoded `snapshotV7` tables when `stateDigest` is supplied, failing with `state-digest-mismatch` on difference.
- **Rationale**: Keeps a single `stateDigest` definition across checkpoints, safety codes, and retained-state restore; avoids a parallel hash-over-wrapper convention; and hashing the Merkle leaves at startup costs under ~2 ms even at the 4,096-device cap. Local-only fields (`verificationSource`, `joinAnchor`, `hashes`, `epochPublications`) remain structurally validated on decode (`hashes.at(-1) == head`, `hashesOffset + K - 1 == position`, `epochPublications` hashes present in `hashes`). *(Pending owner confirmation: §13 item 7.)*

---

## 9. Recovery Package Format Version 2

Recovery vault outer file (`["vault-v1", 1, vaultId, serviceLocator, U]`), entry/index encryption, and `lody-e2ee/recovery-credential/v2\0` HKDF are unchanged. Only the decrypted workspace recovery package plaintext (canonical DAG-CBOR map, ≤ `262,144 B`) advances to `formatVersion: 2`. Core accepts only `formatVersion: 2` (no v1 reader).

| Map key | CBOR type | Length / constraint | Meaning |
| --- | --- | --- | --- |
| `formatVersion` | `uint` | Literal `2` | Package schema version |
| `genesis` | `tstr` | 64 lowercase hex chars | Workspace genesis hash (`32 B`) |
| `membershipId` | `tstr` | 32 lowercase hex chars | User's membership instance (`16 B`) |
| `deviceId` | `tstr` | 64 lowercase hex chars | R's `deviceId` (`32 B`), cross-checked on import |
| `signatureSeed` | `bstr` | Exact `32 B` | R's random signature seed (§2.1) |
| `signingPublic` | `bstr` | Exact `32 B` | R's Ed25519 **transport** public key (kept name from v1) |
| `signingPrivate` | `bstr` | Exact `48 B` | Exact RFC 8410 PKCS#8 v1 Ed25519 private key (`30 2e 02 01 00 30 05 06 03 2b 65 70 04 22 04 20 \|\| transportSeed(32)`), now R's **transport** key |
| `encryptionPublic` | `bstr` | Exact `1,216 B` | R's X-Wing public key |
| `encryptionPrivate` | `bstr` | Exact `32 B` | R's X-Wing seed |
| `credentialSecret` | `bstr` | Exact `32 B` | Independent secret for `lody-e2ee/recovery-credential/v2\0` |
| `generation` | `uint` | `>= 0` | Recovery device generation counter |
| `trust` | `map` | `{ source: tstr(1..2048), genesisRecord: bstr(<= 8192), head: tstr(64 hex), length: uint(>= 1) }` | Authenticated ledger trust anchor (`genesisRecord` is a v2 genesis record) |

**Import verification**: derive `controlPublicKey` and `signingPublicKey` from `signatureSeed`, derive Ed25519 public key from `signingPrivate` and require equality with `signingPublic`, derive X-Wing public key from `encryptionPrivate` and require equality with `encryptionPublic`, and recompute `deviceId` (§3.2) and require equality with `deviceId`. Wipe `signatureSeed`, `signingPrivate`, `encryptionPrivate`, and `credentialSecret` after use. *(Pending owner confirmation on keeping `signingPublic`/`signingPrivate` names vs renaming to `transport*` and including `deviceId`: §13 item 8.)*

---

## 10. Custody Purposes and Node Custody Body

### 10.1 Client Custody (Web, iOS, Android)

Local wrapping v1 wire format (`0x01 || nonce[12] || ciphertext || tag[16]`) and AAD tuple are unchanged, except `device` is now `deviceId(32)`:

```text
ClientCustodyAad = encodeDagCbor([
  "lody-e2ee/client-custody/v1\0",
  1,
  accountId,      // tstr
  workspaceId,    // tstr
  genesis,        // bstr(32)
  deviceId,       // bstr(32)
  installationId, // tstr (64 lowercase hex chars)
  purpose,        // tstr (one of the 6 closed purposes below)
])
```

**Decision on `signing-private-key` rename**: **Rename `signing-private-key` to `transport-private-key`** and add `signature-seed`.

**Rationale**:
1. No production E2EE workspace exists yet, and adding `signature-seed` already requires updating `CLIENT_KEY_PURPOSES`, the shared vector (`client-custody-vector.json`), and both native keychain plugins (`LodyKekCustody.swift`, `LodyKekCustody.java`).
2. Keeping the string `signing-private-key` for an Ed25519 transport seed that MUST NEVER sign E2EE objects would create a permanent security-audit and maintenance hazard alongside `signature-seed`.

**Closed 6-purpose set:**

| Purpose string | Category | Wrapped payload |
| --- | --- | --- |
| `signature-seed` | Identity original | `32 B` random signature seed (§2.1) |
| `transport-private-key` | Identity original | `32 B` Ed25519 transport seed (replaces `signing-private-key`) |
| `encryption-private-key` | Identity original | `32 B` X-Wing seed |
| `device-credential` | Identity original | Device access credential bytes |
| `installed-epoch-key` | Epoch key | `32 B` epoch key |
| `rotation-candidate` | Rotation | Candidate rotation material |

*(Pending owner confirmation: §13 item 9.)*

### 10.2 Node Custody (Desktop and CLI)

- **Device body (`112 B`, up from `80 B`)**:
  ```text
  NodeDeviceBody (112 B) =
    transportEd25519Pkcs8(48)   // RFC 8410 PKCS#8 v1 Ed25519 private key (prefix 16 B || transportSeed 32 B)
    || encryptionXWingSeed(32)  // X-Wing 32-byte seed
    || signatureSeed(32)        // Signature 32-byte seed
  ```
- **Device AAD context** (bumped to `v2` because the device identifier changes from Ed25519 pk to `deviceId` and body grows from 80 to 112 B):
  ```text
  NodeDeviceAad =
    "lody-e2ee/local-device/v2\0"
    || genesis(32)
    || deviceId(32)
    || encryptionPublicKey(1216)
    || kindByte(1)              // 0 = personal, 1 = machine
  ```
*(Pending owner confirmation on `local-device/v2\0`: §13 item 9.)*

---

## 11. Part A Domain-String Registry

| Domain string (ASCII + `\0`) | Purpose |
| --- | --- |
| `lody-e2ee/key/control-ml-dsa-65/v1\0` | HKDF-SHA-512 info for ML-DSA-65 seed $\xi$ (32 B) |
| `lody-e2ee/key/control-p384/v1\0` | HKDF-SHA-512 info for control P-384 scalar bytes (56 B) |
| `lody-e2ee/key/device-p384/v1\0` | HKDF-SHA-512 info for device P-384 scalar bytes (56 B) |
| `lody-e2ee/device-id/v1\0` | SHA-256 prefix for `deviceId` over raw 4-key concatenation |
| `lody-e2ee/sig/v2\0` | Composite signature `ctx` for ledger record body |
| `lody-e2ee/rec/v2\0` | SHA-256 prefix for ledger record hash (body only) |
| `lody-e2ee/join-evidence/v1\0` | Dual-signature domain (`ctx` & prefix) for tag 1 member admission evidence |
| `lody-e2ee/possess/v3\0` | Dual-signature domain (`ctx` & prefix) for tag 4 device admission evidence |
| `lody-e2ee/possess-evidence/v1\0` | SHA-256 prefix for `possessionDigest` over encoded evidence |
| `lody-e2ee/state-digest/v1\0` | SHA-256 prefix for canonical authorization-state digest |
| `lody-e2ee/snapshot-chunk/v1\0` | SHA-256 prefix for snapshot v7 chunk digest |
| `lody-e2ee/client-custody/v1\0` | Client custody AAD domain (unchanged; 6-purpose set updated) |
| `lody-e2ee/local-device/v2\0` | Node custody local-device AAD domain (112 B body) |
| `lody-e2ee/epoch-key/v1\0` | Epoch key commitment (unchanged) |
| `lody-e2ee/epoch-history/v1\0` | Epoch history packet AAD (unchanged) |
| `lody-e2ee/epoch-abandon-history/v1\0` | Tag 11 abandonment history packet AAD (unchanged) |
| `lody-e2ee/recovery-credential/v2\0` | Recovery R credential HKDF info (unchanged) |

---

## 12. Part B (Pending Second Commit)

Part B will be added in the next commit of this draft PR and will specify exact byte layouts for:
- Content frames v1 and `/v1` content domains;
- RPC frames;
- Epoch-key envelopes (`lody-e2ee/epoch-env/v3\0`);
- Execution intents v2 and schedule declarations (40 B ledger claim);
- Other device-signed objects (staging requests, installation reports, credential bindings, machine offers/summaries/bootstrap records, client writer records);
- Remote machine pairing commands and same-machine handoff;
- Account-pairing request rows and approval MAC;
- Member-invitation offers;
- Machine-sharing policy frames (`[policy, signerKeyBundle, compositeSignature]`).

---

## 13. Pending Owner Confirmation (Part A)

Where the proposal or whitepaper 0.21 left a layout detail open, this specification selects the simplest option consistent with existing conventions:

1. **Genesis `recordVersion = 2` vs `1` (§1.3, §4.2)**: Selected `recordVersion = 2` to match Record v2, `sig/v2`, and `rec/v2`, and to fail old dev records with `unknown-version` rather than `canonical`. The frozen baseline remains named "ledger v1 baseline".
2. **`transportPublicKey` validation in `KeyBundle` (§3.1)**: Selected exact 32-byte length check only (no Ed25519 curve decompression in ledger verification), allowing `ed25519-strict` to be retired from E2EE paths as proposed in §13 of the proposal.
3. **Component key digests (§3.3)**: Selected bare `SHA-256(componentBytes)` for all five component keys (matching existing `encryptionKeyDigest` in `policy.ts`) rather than introducing five new domain strings; `controlP384` and `signingP384` share one P-384 uniqueness set.
4. **Genesis 6-tuple omitting redundant `deviceId` (§4.2)**: Selected `[2, 1, creatorKeyBundle, userId, membershipId, epochCommitment]` because `deviceId` is deterministically derived from `creatorKeyBundle`.
5. **Possession evidence field order (§5.2, §5.3)**: Selected `[genesis, requestId, userId, keyBundle, expiresAt]` for `join-evidence/v1` (matching tag 1 and old `join/v1`) and `[genesis, targetMembershipId, kind, keyBundle]` (+ `machineId` at index 4 for machines) for `possess/v3` so non-machine and machine share indices 0..3.
6. **Snapshot v7 chunk manifest (§7.2)**: Defined `SnapshotManifestV7` with per-chunk digests under `lody-e2ee/snapshot-chunk/v1\0` so clients verify total size before streaming and authenticate each ≤ 2 MiB chunk incrementally.
7. **Retained local state v7 integrity check (§8.2)**: Selected reusing the canonical `stateDigest` (§6) rather than a separate SHA-256 over the retained wrapper bytes, keeping one digest across checkpoints, safety codes, and restore.
8. **Recovery package `formatVersion: 2` field names (§9)**: Kept `signingPublic` (32 B) and `signingPrivate` (48 B RFC 8410 PKCS#8) names for R's transport key as stated in `recovery-vault.md`, added `signatureSeed` (32 B), and added `deviceId` (64 hex chars) as an explicit import cross-check.
9. **Custody purposes and Node custody AAD (§10)**: Renamed client custody `signing-private-key` → `transport-private-key` (alongside new `signature-seed`) to avoid permanent naming confusion when editing both native plugins and vectors anyway; bumped Node custody local-device AAD to `lody-e2ee/local-device/v2\0` for the 112-byte body and `deviceId` binding.

---

## Evidence

- Proposal: [post-quantum signatures and checkpointed ledger](../../.agents/notes/proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md)
- Whitepaper and companion Specs: [whitepaper 0.21](whitepaper.md), [foundations](../e2ee-foundations.md), [control-plane availability](control-plane-availability.md), [recovery vault](recovery-vault.md), [client custody](client-custody.md), [checkpoint joins](snapshot-join.md)
- Inspected v0/pre-0.21 implementation: `packages/e2ee-core/src/internal/foundation/{cbor,bytes}.ts`, `packages/e2ee-core/src/internal/ledger/{records,policy,replay,snapshot-codec,machine-id}.ts`, `packages/e2ee-core/src/internal/recovery/{identity,vault,crypto}.ts`, `packages/e2ee-core/src/services/client-custody.ts`, `packages/e2ee-core/src/adapters/node-custody/index.ts`, `packages/e2ee-core/test/{generate-ledger-v1-vector.py,generate-client-custody-vector.mjs}`
- Validation status: draft specification only; not yet implemented or checked against independent vectors.
