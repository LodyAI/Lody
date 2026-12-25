# E2EE v1 Wire and Persisted Formats (Post-Quantum Revision)

Status: approved · Phase 1 byte-level format specification for whitepaper 0.21 ([proposal](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md), [whitepaper](whitepaper.md)) · [approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#implemented-state-as-of-2026-12-23)
Translation: current

[中文](formats-v1.zh.md)

This specification fixes the exact byte layouts, canonical encodings, domain-separation strings, and structural validation rules for the Lody E2EE v1 pre-freeze post-quantum revision. Implementation and independent test-vector generators follow this document. It does not change the security properties or threat model of [whitepaper 0.21](whitepaper.md) or [foundations](../e2ee-foundations.md).

**Scope.** Part A (sections 1–10) covers primitives, key bundles, ledger records (including the cloud-machine registry), checkpoints, the canonical authorization-state digest, snapshot v7, retained local state, recovery package v2, and custody formats. Part B (sections 11–19) covers content frames v1, RPC frames, epoch envelopes v3, execution intents v2, other device-signed objects, remote machine pairing commands and same-machine handoff, account pairing, member-invitation offers, machine-sharing policy frames, and the X-Wing sealed-box formats (`rpc-secret` v2 and session-share delivery v2).

---

## 1. General Conventions

### 1.1 Canonical CBOR Subsets

All CBOR encodings use deterministic CBOR (RFC 8949 §4.2 / DAG-CBOR). Decoders MUST reject non-minimal integer/length heads, indefinite-length items, trailing bytes, empty input, and unsupported major types. Where maps are permitted (DAG-CBOR), map keys MUST be sorted in unsigned lexicographic order of their **encoded CBOR key bytes** — for UTF-8 `tstr` keys, shorter UTF-8 byte length sorts first, and equal-length keys sort bytewise lexicographically (RFC 8949 §4.2.1); for example, `"a"` (`61 61`) < `"b"` (`61 62`) < `"aa"` (`62 61 61`), and `"trust"` (5 B, `65 ...`) sorts before `"genesis"` (7 B, `67 ...`).

| Profile | Allowed CBOR types | `MAX_BYTES` | `MAX_DEPTH` | `MAX_ARRAY_LENGTH` | `MAX_BSTR_BYTES` |
| --- | --- | --- | --- | --- | --- |
| **Ledger record** | `uint` (`0..2^53-1`), `bstr`, definite `array`, `false`, `true`, `null` (no maps, text, floats, tags, negative ints) | `8,192` | `8` | `32` | `4,096` |
| **Possession evidence** | Same as ledger record | `16,384` | `8` | `32` | `4,096` |
| **State digest input** | Same as ledger record | `8,192` | `8` | `32` | `4,096` |
| **Snapshot v7 / Retained v7** | Same as ledger record | No format cap; a caller budget applies (snapshot: download budget, §7.2; retained: local budget, §8.1); chunks ≤ `2,097,152` | `8` | `32` | Bounded only by total snapshot / retained budget |
| **Machine-sharing outer plaintext (§18.2)** | Same as ledger record | `269,312` (`256 KiB + 7,168 B`) | `8` | `32` | `262,144` |
| **Machine-sharing inner policy (§18.2)** | Same as ledger record | `262,144` (`256 KiB`) | `8` | `4,096` | `256` |
| **Recovery vault / Client custody AAD** | Full DAG-CBOR (adds UTF-8 `tstr` and canonically sorted `map`) | `262,144` (vault) / bounded by AAD fields (custody) | `8` (Rust vault decoder) | — | — |

### 1.2 Domain Strings, Integers, and Identifiers

- **Domain strings** are ASCII byte sequences terminated by a single NUL byte (`0x00`): `lody-e2ee/<name>/v<n>\0`. Content-layer domains use `lody-content-<name>/v1\0` and `lody-document-key/v1\0` (see Part B).
- **Fixed-width integers** outside CBOR are unsigned big-endian: `u8` (1 B), `u16be` (2 B), `u32be` (4 B), `u64be` (8 B, restricted to `0..2^53-1`).
- **Standard byte-string identifiers**:
  - `genesis`, `recordHash`, `stateDigest`, `possessionDigest`, `epochCommitment`, `userId`, `deviceId`, `cloudDeviceId`: `bstr(32)`.
  - `membershipId`, `requestId`, `deliveryId`: `bstr(16)`.
  - `epoch`: `uint` in `0..0xffff_ffff` (`u32`).
  - `machineId`: `bstr(1..256)` containing strict UTF-8 bytes with no normalization, preserving a leading BOM and rejecting malformed UTF-8 or lone UTF-16 surrogates.
- **Byte-order sorting** for Merkle trees and snapshot tables is unsigned lexicographic byte comparison (`0x00 < 0x01 < ... < 0xff`), shorter prefix first if lengths differ.
- **Hash and KDF primitives**: SHA-256, SHA-512, HKDF-SHA-256 (RFC 5869), and HKDF-SHA-512 (RFC 5869). Where salt is omitted, RFC 5869's all-zero default of length `HashLen` (64 zero bytes for HKDF-SHA-512) is used.
- **Positions**: ledger positions are zero-based (`0` is genesis). After the record at position `p`, `length = p + 1`.

### 1.3 Naming: "v1 Baseline" and Record Version Field

- **"Ledger v1 baseline"** names the first production-frozen protocol baseline (locked only when production first enables encrypted workspace creation). Because no v0/v1 ledger shipped to production, this pre-freeze revision redefines the v1 baseline.
- Inside the genesis record body, the record version field is `recordVersion = 2` (matching "Record v2", `lody-e2ee/sig/v2\0`, and `lody-e2ee/rec/v2\0`) and `suiteId = 1`. Any pre-revision development record carrying `recordVersion = 1` fails immediately with `unknown-version`.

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

**P-384 private-key PKCS#8 encoding (`185 B`, RFC 5915 / OpenSSL DER):**
When the WebAssembly module emits a derived P-384 private key for WebCrypto `importKey('pkcs8', ...)`, it uses the exact 185-byte DER `PrivateKeyInfo` matching OpenSSL:
- Outer `AlgorithmIdentifier` carries `id-ecPublicKey` (`1.2.840.10045.2.1`) and `secp384r1` (`1.3.132.0.34`).
- Inner RFC 5915 `ECPrivateKey` **omits** `[0] parameters` (already present in `AlgorithmIdentifier`) and **includes** `[1] publicKey` (the 97-byte SEC1 uncompressed point, required by WebKit):
  ```text
  P384Pkcs8 (185 B) =
    30 81 b6                                                 // PrivateKeyInfo SEQUENCE (182 B)
    02 01 00                                                 // version = 0
    30 10 06 07 2a 86 48 ce 3d 02 01 06 05 2b 81 04 00 22    // AlgorithmIdentifier (id-ecPublicKey, secp384r1)
    04 81 9e                                                 // privateKey OCTET STRING (158 B)
      30 81 9b                                               // ECPrivateKey SEQUENCE (155 B)
        02 01 01                                             // version = 1
        04 30 <scalar d, 48 B big-endian>                    // privateKey
        a1 64 03 62 00 <publicKey, 97 B SEC1 uncompressed>   // [1] publicKey BIT STRING
  ```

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
- `ctx` = object's Lody domain string (including trailing `\0`), with `0 <= len(ctx) <= 255`. Per RFC 10073, `len(ctx)` is encoded as a single byte (`u8`); both signers and verifiers MUST reject `len(ctx) > 255` and MUST NEVER truncate `ctx`.
- `M` = bare canonical encoding of the signed object (without prepending `ctx`).
- Message representative:
  ```text
  M' = Prefix(32) || Label(33) || u8(len(ctx)) || ctx || SHA-512(M)(64)
  ```
- **Component 1 (ML-DSA-65)**: FIPS 204 pure ML-DSA-65 signing/verifying `M'` with ML-DSA context string `Label` (33 bytes). Output: `mldsaSignature` (`3,309 B`).
- **Component 2 (ECDSA-P384)**: ECDSA-P384 with SHA-384 signing/verifying `M'`, normalized to low-S, encoded as fixed `r(48 B) || s(48 B)`. Output: `ecdsaSignature` (`96 B`).
- **Determinism**: in production, signers MAY use ML-DSA hedged (randomized) mode and randomized ECDSA, requiring only that the ECDSA component is low-S; verifiers MUST accept any valid low-S composite signature. Independent test vectors fix deterministic signing (ML-DSA deterministic mode + RFC 6979 deterministic ECDSA) for reproducibility.
- **Wire encoding (`3,405 B`)**:
  ```text
  controlSignature = mldsaSignature(3,309 B) || ecdsaSignature(96 B)
  ```
- **Verification**: check exact lengths (`controlPublicKey` = 2,049 B, `controlSignature` = 3,405 B) and `len(ctx) <= 255`, run strict P-384 public-key and low-S signature preflight, then verify both ML-DSA-65 and ECDSA-P384 over `M'`. Verification succeeds if and only if both succeed.
- *(Note: RFC 10073 encodes the ECDSA component in ASN.1 DER; Lody uses fixed 96-byte `r||s`. Standard RFC 10073 test vectors are checked after DER ↔ `r||s` conversion.)*

### 2.4 Device Signature (`96 B`)

- Algorithm: ECDSA-P384 with SHA-384.
- Signed input: `domain || encoding` (where `domain` includes its trailing `\0`).
- Wire encoding: fixed 96-byte `r(48 B big-endian) || s(48 B big-endian)`, normalized to low-S.
- Determinism: in production, randomized ECDSA (e.g. WebCrypto) is permitted provided the output is normalized to low-S; verifiers MUST accept any valid low-S signature. Independent test vectors use RFC 6979 deterministic ECDSA for reproducibility.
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
5. `transportPublicKey` passes strict Ed25519 public-key validation: exactly 32 bytes, a canonical encoding that decodes to a point, not of small order and torsion-free (in the prime-order subgroup). The ledger applies the same check that envelopes and iroh require, so an admitted transport key is always usable there.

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

For every admitted device and every admitted cloud machine (§4.8), compute five 32-byte component digests using bare SHA-256 (matching existing `encryptionKeyDigest`):

| Component | Digest formula |
| --- | --- |
| ML-DSA-65 | `mlDsaKeyDigest = SHA-256(controlPublicKey[0..1952])` |
| Control P-384 | `controlP384KeyDigest = SHA-256(controlPublicKey[1952..2049])` |
| Device P-384 | `signingP384KeyDigest = SHA-256(signingPublicKey)` |
| X-Wing encryption | `encryptionKeyDigest = SHA-256(encryptionPublicKey)` |
| Ed25519 transport | `transportKeyDigest = SHA-256(transportPublicKey)` |

A cloud machine generates a standard `KeyBundle` (§3.1) and its `cloudDeviceId` is derived from that bundle exactly as `deviceId` (§3.2). Uniqueness below spans **`devices ∪ cloudMachines`**, active or retired, as one identity and key space.

**Uniqueness rules at admission (genesis, tag 1, tag 4, tag 14):**
- The new `deviceId` or `cloudDeviceId` MUST NOT already exist in `deviceHistory` or in `cloudMachines` (active or retired).
- Each of the five component digests MUST NOT match any previously admitted device's or cloud machine's digest for that component.
- Furthermore, `controlP384KeyDigest` and `signingP384KeyDigest` MUST be distinct from each other and from every P-384 key (control or device) of every previously admitted device or cloud machine.
- Among active devices and cloud machines, each `transportKeyDigest` belongs to at most one of them (implied by historical uniqueness).
- A violation fails with `replay`. The one exception: a bundle whose own `controlP384PublicKey` equals its `signingPublicKey` already fails §3.1 rule 3 with `invalid-key`.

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

- The genesis signer's `deviceId` is derived from `creatorKeyBundle` (§3.2), and `controlSignature` is verified against `creatorKeyBundle[0]`.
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

`signerDeviceId` is resolved only among active `devices`. Cloud machines (§4.8) are not devices and can never sign any ledger record, including tag 13; a record whose `signerDeviceId` is not an active device fails with `unauthorized`.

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
| `14` | `admitCloudMachine` | `[14, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(cloudDeviceId(32) \| null)]` | Base |
| `15` | `revokeCloudMachine` | `[15, targetCloudDeviceId(32)]` | Base |
| `16` | `revokeCloudMachineAndPublishEpoch` | `[16, targetCloudDeviceId(32), epoch(u32 >= 1), commitment(32), historyPacket(72)]` | Base |

Tag 14's `machineId` uses the same strict UTF-8 `bstr(1..256)` rules as tag 4 (§1.2). Tags 14–16 are specified in §4.8. Tag 4 with `kind = 1` and `replaces == null` additionally fails with `invalid-operation` when `machineId` is currently active in `cloudMachines`, so an active `machineId` is unique across active `kind = 1` devices and active cloud machines in both directions.

**Epoch commitment and history packet (tags 7, 8, 11, 12, 16).** For epoch `e >= 1` with key `K_e`:

```text
commitment = SHA-256("lody-e2ee/epoch-key/v1\0" || genesis(32) || u32be(e) || K_e(32))
packet(72) = nonce(24) || XChaCha20-Poly1305(key = K_e, nonce, aad, plaintext = K_prev(32))   // ciphertext(32) || tag(16)
```

- `historyPacket`: `K_prev = K_{e-1}`, `aad = "lody-e2ee/epoch-history/v1\0" || genesis(32) || u32be(e)`.
- `baseKeyPacket` (tag 11): `K_prev = K_{baseEpoch}`, `aad = "lody-e2ee/epoch-abandon-history/v1\0" || genesis(32) || u32be(e) || u32be(baseEpoch)`.
- Epoch `0` uses the shorter commitment of §4.2 and has no packet.
- Ledger replay checks only the packet length and that `commitment` was never used before (`replay`); only a holder of `K_e` can check the commitment and open the packet.

Tag 11 additionally fails with `invalid-operation` when `baseEpoch` was itself abandoned by an earlier tag 11.

### 4.5 Capability Declarations and Device Limits

- **Mandatory position-1 capability declaration (v2 ledger verifier rule)**:
  - Position `1` of any v2 ledger MUST be `tag 9` (`declareCapabilities`) whose declared capability set includes both `1` and `2` (e.g., `[9, [1, 2]]`); any position-`1` record that is not `tag 9` or omits `1` or `2` MUST be rejected with `invalid-operation`.
  - **Enforced everywhere**: full replay, snapshot and checkpoint join (any snapshot/checkpoint at `position >= 1` MUST include both `1` and `2` in `capabilities`, and any tail starting at `position == 1` MUST satisfy the position-`1` rule; otherwise reject with `invalid-operation`), and the hosted backend MUST all enforce this rule.
  - **Writer behavior**: any writer appending to a v2 ledger at `position == 1` automatically emits `[9, [1, 2]]` at position `1` first before signing subsequent operations (such as member admission at position `2+`).
- **Capability 2 rules (amended for 0.21)**:
  - Enables tag 11 (`abandonEpoch`).
  - Per-membership limits: at most **32 active devices** and **128 lifetime device admissions** (including the founding/joining device and all device kinds). An atomic machine replacement (`tag 4`, `kind = 1`, `replaces != null`) consumes 1 lifetime slot and 0 additional active slots, and sets `rotationRequired = true`. Over-limit admissions fail with `device-quota-exceeded`.
  - **Guest amendment**: under capability 2, a `guest` membership may admit `personal` (`0`) and `recovery` (`2`) devices, NEVER `machine` (`1`) devices.
- **Workspace-wide active-device cap (v1 base rule)**: after applying any operation, the total number of active devices across the workspace MUST be `<= 4,096`. An atomic machine replacement preserves the active count and therefore succeeds at 4,096; any other admission at 4,096 fails with `device-quota-exceeded`.
- **Workspace-wide cloud-machine caps (v1 base rule)**: after applying any operation, `cloudMachines` MUST hold `<= 64` active rows and `<= 512` rows in total (active or retired, i.e. lifetime admissions). An in-place rekey (tag 14, `replaces != null`) consumes `0` active slots and `1` lifetime slot, so it succeeds at 64 active. Over-limit tag 14 admissions fail with `device-quota-exceeded`. These caps are independent of the 4,096 active-device cap and of the capability-2 per-membership `32` / `128` caps: cloud machines belong to no membership and count toward none of those.
- **Org-key recipient set**: recipients for epoch-key staging and backfill are all **org-key-holding active devices**. Under v1 (base + capabilities `1` and `2`), all defined device kinds (`0 = personal`, `1 = machine`, `2 = recovery`) hold org keys; semantics are unchanged. Cloud machines are not devices: they never receive the org key `K_e` or any `historyPacket`, and are excluded from every staging recipient set (§15) and backfill queue.
- **Pre-GA cutover for the cloud-machine registry**: tags 14–16, `cloudMachines`, `cloudMachinesRoot` (§6.3), and the 23-element `SnapshotV7` (§7.1) enter the v1 base with unchanged version numbers (`recordVersion = 2`, `stateDigestVersion = 1`, `snapshotVersion = 7`, no new capability). Pre-cutover builds (shipped v5 builds including `v0.119.0` and `nightly.3`, and dev builds with the 18-element `SnapshotV7` up to `8fe41cf1a`) compute different digests and snapshots under the same numbers, and cutover does not rely on them persisting a local halt. Instead, the cutover relies on two operational steps outside this repository: (1) recreating every pre-cutover E2EE workspace with a new `genesis`, so that old clients hold cached state only for retired workspaces that never advance, and (2) a minimum client version at the hosted service that rejects every online request from pre-cutover builds. This repository does not prove that either step has been carried out.
- **Post-freeze extension and fail-closed rules**:
  - **Fail-closed**: any unknown device `kind` (`>= 3`), unknown operation tag, or unknown capability code MUST fail immediately and stop. An unknown capability MUST return `upgrade-required` and halt **before** computing any derived state, authorization-state digest, or key-recipient set at or after the declaration's position. Verifiers MUST NOT skip unknown records and MUST NOT treat an unknown device `kind` as any known `kind`.
    - *Error codes differ by implementation (both reject the input).* TypeScript reports `unknown-operation` for an unknown tag, `invalid-operation` for an unknown `kind` in a record, and `canonical` for one in a snapshot. Rust reports `upgrade-required` for all three. Both report `unknown-operation` for the retired tag 2.
  - **Authorization halt after `upgrade-required`**: once a personal-device or machine host has seen `upgrade-required` for a workspace, it MUST persist that state across restarts until an upgraded client re-verifies the ledger. While in that state it MUST NOT:
    - authorize execution intents or schedules (§14), serve machine RPC (§12), accept new content frames (§11), or deliver any key, including epoch-key envelopes (§13);
    - seal or publish new content frames or snapshots (§11; keep drafts local only), sign or send execution intents (§14), send RPC requests (§12), `rpc-secret` envelopes (§19.2), or session-share deliveries (§19.3);
    - continue turns already in flight (stop in-flight turns).
    It MAY keep displaying content it already verified and stored, and SHOULD prompt for an update. Rationale: the stale view stops before the unsupported declaration and cannot see a revocation followed by a rotation after that declaration, so continuing to seal or authorize would expose new content to a revoked device.
  - **Position-scoped capability extensions**: future declared capabilities take effect only at positions strictly after the declaration record; verifiers select rules according to the capabilities active at each position. A future capability may introduce:
    - new device `kind`s with their own Merkle leaf encoding and binding-table entries;
    - new state tables or a new `stateDigestVersion`;
    - new snapshot versions;
    - device kinds that do not hold org epoch keys, which are excluded from both epoch-rotation staging recipient sets and epoch-key backfill queues.

### 4.6 Tag 12 (`revokeDeviceAndPublishEpoch`)

```text
[12, targetDeviceId(32), epoch(u32 >= 1), commitment(32), historyPacket(72)]
```

- Valid if and only if tag 5 (`[5, targetDeviceId]`) followed by tag 7 (`[7, epoch, commitment, historyPacket]`) would both be valid in that order at this position:
  - Signer MUST be an active `personal` device of an `owner` or `admin`.
  - `targetDeviceId` MUST be another active device of the signer's own membership (`targetDeviceId != signerDeviceId`).
  - `epoch == currentEpoch + 1` (no `u32` overflow), `commitment` unused, `historyPacket` is exact 72 bytes.
- State transition: revokes `targetDeviceId` (and removes its active `machineDevices` entry if it was a machine), advances `epoch` to `epoch`, records `(commitment, historyPacket)`, and sets `rotationRequired = false`.
- Staging recipients for the new epoch are the org-key-holding active devices *after* `targetDeviceId` is revoked (under v1, all active device kinds hold org keys).

### 4.7 Tag 13 (`checkpoint`)

```text
[13, parentPosition(uint), stateDigest(32)]
```

- **Fixed positions**: valid ONLY at zero-based positions `pos = 129 * k` for integer `k >= 1` (`129, 258, 387, ...`). Every verifier MUST reject tag 13 at any other position and reject any other tag at `129 * k` (`k >= 1`) with `invalid-operation`.
- `parentPosition` MUST equal `pos - 1`.
- `stateDigest` MUST equal the canonical authorization-state digest (§6) computed over the authorization state immediately after the record at `parentPosition`.
- **Authority**: any currently active device (any role including `guest`, any kind including `machine` and `recovery`) may sign tag 13. Cloud machines are not devices and never sign tag 13 (§4.3).
- **State transition**: leaves all authorization state unchanged and appends the checkpoint's `recordHash` to the hash chain.

### 4.8 Tags 14–16 (Cloud-Machine Registry)

Platform-hosted cloud machines are recorded in a dedicated `cloudMachines` table, separate from `devices`. Each row ever admitted keeps `cloudDeviceId`, `active`, `generationId`, `machineId`, the five component digests (§3.3), and the 97-byte `signingPublicKey`; the full `KeyBundle` is kept only while the row is active (§6.2 `CloudMachineLeaf`, §7.1 `[18..22]`). Rows are never deleted. Cloud machines hold no role and belong to no membership; they never sign ledger records (§4.3), never receive `K_e` (§4.5), and are not counted against device caps.

- **Authority (tags 14, 15, 16)**: the signer MUST be an active `personal` (`kind = 0`) device of an `owner` or `admin` membership; otherwise the record fails with `unauthorized`.
- **Tag 14 (`admitCloudMachine`)** `[14, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(cloudDeviceId(32) | null)]`:
  - `keyBundle` is validated as in §3.1 and `cloudDeviceId` is derived from it per §3.2. Identity and key uniqueness follow §3.3 across `devices ∪ cloudMachines` (`replay` on reuse). `possessionDigest` binds the §5.4 evidence.
  - **Initial admission (`replaces == null`)**: `machineId` MUST NOT be active among `kind = 1` devices nor among active cloud machines (`invalid-operation`); the admission MUST satisfy `activeCloudMachines + 1 <= 64` and `lifetimeCloudMachines + 1 <= 512` (`device-quota-exceeded`). It inserts an active row with `generationId = cloudDeviceId`.
  - **In-place rekey (`replaces == oldCloudDeviceId`)**: `oldCloudDeviceId` MUST be an existing, active row of `cloudMachines` whose `machineId` equals the record's `machineId` (`invalid-operation` otherwise), and `lifetimeCloudMachines + 1 <= 512` MUST hold (`device-quota-exceeded`). The record atomically marks `oldCloudDeviceId` inactive and inserts `cloudDeviceId` as active with `generationId = old.generationId`; it consumes `0` active slots and `1` lifetime slot. Tag 14 leaves `epoch` and `rotationRequired` unchanged.
  - `lifetimeCloudMachines` is the number of rows in `cloudMachines` (active or retired); `activeCloudMachines` is the number of active rows.
- **Tag 15 (`revokeCloudMachine`)** `[15, targetCloudDeviceId(32)]`: `targetCloudDeviceId` MUST be an existing, active row of `cloudMachines`; a nonexistent or already-inactive target fails with `invalid-operation`. The record marks the row inactive and sets `rotationRequired = true` (mirroring tag 5).
- **Tag 16 (`revokeCloudMachineAndPublishEpoch`)** `[16, targetCloudDeviceId(32), epoch(u32 >= 1), commitment(32), historyPacket(72)]`: valid if and only if tag 15 (`[15, targetCloudDeviceId]`) followed by tag 7 (`[7, epoch, commitment, historyPacket]`) would both be valid in that order at this position. It therefore fails with `invalid-operation` for a nonexistent or already-inactive target, and otherwise as tag 7 would (`epoch == currentEpoch + 1` without `u32` overflow, `commitment` unused, exact 72-byte `historyPacket`). State transition: atomically marks `targetCloudDeviceId` inactive, advances `epoch` to `epoch`, records `(commitment, historyPacket)`, and sets `rotationRequired = false`. Staging recipients for the new epoch are the active org-key-holding devices; cloud machines are never recipients.

---

## 5. Off-Ledger Possession Evidence

Admission records (tag 1, tag 4, and tag 14) carry only `possessionDigest(32)`. The approving device and the hosted backend verify the full possession evidence bytes before admission, and the backend retains the exact bytes immutably for the workspace's lifetime.

### 5.1 Evidence Envelope and Digest

All three evidence types use the same 3-element canonical CBOR envelope (≤ `16,384 B`, ledger CBOR subset):

```text
Evidence = [evidenceBody, deviceSignature(96), controlSignature(3405)]
```

Let `bodyBytes = encodeCbor(evidenceBody)` and `domain` be the evidence type's domain string:
- `deviceSignature` (`bstr(96)`): ECDSA-P384 device signature (§2.4) over `domain || bodyBytes`, verified against `keyBundle[1]` (`signingPublicKey`).
- `controlSignature` (`bstr(3405)`): composite control signature (§2.3) with `ctx = domain` and `M = bodyBytes`, verified against `keyBundle[0]` (`controlPublicKey`).
- **Evidence digest (`32 B`)** stored in tag 1, tag 4, and tag 14:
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
- Verifier checks exact field-by-field equality with the tag 1 record (`genesis`, `requestId`, `userId`, `keyBundle`, `expiresAt`) and `possessionDigest`.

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
- Verifier checks exact field-by-field equality with the tag 4 record (`genesis`, signer's `membershipId == targetMembershipId`, `kind`, `keyBundle`, `machineId` when `kind == 1`) and `possessionDigest`.

### 5.4 Cloud-Machine Admission Evidence (for Tag 14)

- Domain: `lody-e2ee/possess-cloud/v1\0`
- `evidenceBody` (3 elements):
  ```text
  [
    genesis,    // bstr(32)
    keyBundle,  // KeyBundle (§3.1) of the cloud machine
    machineId,  // bstr(1..256), strict UTF-8
  ]
  ```
- The cloud machine produces both signatures of the §5.1 envelope with its own keys (`deviceSignature` verified against `keyBundle[1]`, `controlSignature` against `keyBundle[0]`), and `possessionDigest` is computed as in §5.1.
- Both the approving `owner` / `admin` `personal` device and the hosted backend verify both signatures and byte-for-byte equality of `genesis` with the workspace genesis, of `keyBundle` and `machineId` with the tag 14 record, and of the computed `possessionDigest` with tag 14's `possessionDigest`. The hosted backend retains the exact evidence bytes immutably for the workspace's lifetime.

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
   - Ordinary epoch `e >= 1` from tag 7, 8, 12, or 16 (`108 B`): `u32be(e) || commitment(32) || historyPacket(72)`
   - Abandonment epoch `e >= 1` from tag 11 (`112 B`): `u32be(e) || commitment(32) || baseKeyPacket(72) || u32be(baseEpoch)`

5. **`cloudMachinesRoot`** — one leaf per cloud machine ever admitted (tag 14, active or retired), sorted strictly ascending by `cloudDeviceId` (`32 B`, unsigned lexicographic):
   ```text
   CloudMachineLeaf (227 + len B) =
     cloudDeviceId(32)
     || active(1)                  // 0 = retired/revoked, 1 = active
     || generationId(32)           // initial admission's cloudDeviceId for this in-place rekey chain
     || u16be(len(machineId))      // 1..256
     || machineId(1..256)          // exact UTF-8 bytes
     || mlDsaKeyDigest(32)
     || controlP384KeyDigest(32)
     || signingP384KeyDigest(32)
     || encryptionKeyDigest(32)
     || transportKeyDigest(32)
   ```
   - `generationId` rule: on initial admission (`replaces == null`), `generationId = cloudDeviceId`; on in-place rekey (`replaces == oldCloudDeviceId`), `generationId = old.generationId`. Revocation followed by readmission (`replaces == null`) starts a new `generationId`.
   - An empty table yields `MTH = SHA-256("")` (§6.1).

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
  cloudMachinesRoot, // bstr(32): MTH over CloudMachineLeaf
])

stateDigest = SHA-256("lody-e2ee/state-digest/v1\0" || stateDigestInput)
```

`stateDigestInput` is a 12-element array; `cloudMachinesRoot` is element `[11]`, and `stateDigestVersion` stays `1` (§4.5 pre-GA cutover).

---

## 7. Snapshot Format v7 and Chunking

Snapshot format v7 is the first transport encoding for checkpoint snapshots. It has no format size cap and reproduces the canonical `stateDigest` (§6).

### 7.1 Logical Snapshot Encoding (`SnapshotV7`)

23-element canonical CBOR array (ledger CBOR subset, table byte strings bounded only by total snapshot / download budget):

```text
SnapshotV7 = [
  7,                    // [0]  uint: snapshotVersion = 7
  genesis,              // [1]  bstr(32)
  1,                    // [2]  uint: suiteId = 1
  position,             // [3]  uint: zero-based parent position (length = position + 1)
  head,                 // [4]  bstr(32): recordHash at `position`
  rotationRequired,     // [5]  bool
  capabilities,         // [6]  array of strictly ascending nonzero u32
  membershipsTable,     // [7]  bstr: N_m * 49 B (MembershipLeaf rows, sorted strictly ascending by membershipId)
  devicesTable,         // [8]  bstr: N_d * 210 B (DeviceLeafBase rows, sorted strictly ascending by deviceId)
  machineBindingsTable, // [9]  bstr: concatenated (u32be deviceIndex || generationId(32) || u16be len || machineId),
                        //      exactly one row for EVERY historical machine device (kind == 1, active or retired)
                        //      and zero rows for non-machines, sorted strictly ascending by deviceIndex
  deviceSigningKeys,    // [10] bstr: N_d * 97 B (device P-384 signingPublicKey for EVERY admitted device,
                        //      positionally aligned with devicesTable; key bytes themselves are not sorted)
  activeControlKeys,    // [11] bstr: N_a * 2049 B (controlPublicKey for ACTIVE devices only,
                        //      positionally aligned with active rows of devicesTable; not sorted by key value)
  activeEncryptionKeys, // [12] bstr: N_a * 1216 B (encryptionPublicKey for ACTIVE devices only,
                        //      positionally aligned with active rows of devicesTable; not sorted by key value)
  activeTransportKeys,  // [13] bstr: N_a * 32 B (transportPublicKey for ACTIVE devices only,
                        //      positionally aligned with active rows of devicesTable; not sorted by key value)
  closedJoinsTable,     // [14] bstr: N_j * 48 B (ClosedJoinLeaf rows, sorted strictly ascending by deviceId || requestId)
  epochCommitments,     // [15] bstr: (E + 1) * 32 B (positionally indexed by epoch 0..E; values are not sorted)
  epochHistoryPackets,  // [16] bstr: E * 72 B (positionally indexed by epoch 1..E at slot e - 1; includes tag 11
                        //      baseKeyPacket at slot e - 1, combined with [17] to reconstruct §6.2 EpochLeaf)
  abandonmentLinks,     // [17] bstr: N_ab * 8 B (u32be epoch || u32be baseEpoch, sorted strictly ascending by epoch)
  cloudMachinesTable,   // [18] bstr: concatenated CloudMachineLeaf rows (§6.2, 227 + len B each) for EVERY cloud machine
                        //      ever admitted (active or retired), sorted strictly ascending by cloudDeviceId
  cloudMachineSigningKeys,   // [19] bstr: N_c * 97 B (P-384 signingPublicKey for EVERY row of [18],
                             //      positionally aligned with cloudMachinesTable)
  activeCloudControlKeys,    // [20] bstr: N_ca * 2049 B (controlPublicKey for ACTIVE cloud machines only,
                             //      positionally aligned with active rows of cloudMachinesTable)
  activeCloudEncryptionKeys, // [21] bstr: N_ca * 1216 B (encryptionPublicKey for ACTIVE cloud machines only,
                             //      positionally aligned with active rows of cloudMachinesTable)
  activeCloudTransportKeys,  // [22] bstr: N_ca * 32 B (transportPublicKey for ACTIVE cloud machines only,
                             //      positionally aligned with active rows of cloudMachinesTable)
]
```

**Verification rules on decode:**
1. **Version and capabilities check (identical to full replay)**: if `snapshotVersion > 7`, fail immediately with `upgrade-required` (NOT `unknown-version`) and enter the §4.5 authorization halt; `snapshotVersion < 7` fails with `unknown-version`. For `snapshotVersion == 7`, validate `capabilities` is strictly ascending nonzero `u32` (at most 16); if any declared capability code is unsupported by this client, fail immediately with `upgrade-required` and enter the §4.5 authorization halt. Then `suiteId != 1` fails with `unknown-version`, and `position >= 1` without both capabilities `1` and `2` fails with `invalid-operation` (§4.5).
2. **Table ordering and alignment**:
   - Key-sorted tables (`[7] membershipsTable` by `membershipId`, `[8] devicesTable` by `deviceId`, `[9] machineBindingsTable` by `deviceIndex`, `[14] closedJoinsTable` by `deviceId || requestId`, `[17] abandonmentLinks` by `epoch`, `[18] cloudMachinesTable` by `cloudDeviceId`) MUST be strictly ascending with no duplicates.
   - Positionally aligned columns (`[10]`–`[13]`, `[15]`, `[16]`, `[19]`–`[22]`) are **never** required to have ascending values; verify exact row counts (`N_d`, `N_a`, `E + 1`, `E`, `N_c`, `N_ca`, where `N_c` is the number of rows of `[18]` and `N_ca` the number of its active rows), alignment, and digests below. When `N_c == 0`, `[18]`–`[22]` are all empty `bstr`. *(Required test vector: two devices whose `deviceId`s are ascending while their raw public key bytes are descending.)*
   - `[9] machineBindingsTable` MUST have an entry for every row in `devicesTable` with `kind == 1` (active or retired) and no entry for `kind != 1`.
   - `[16] epochHistoryPackets` slot `e - 1` holds the 72-byte packet for epoch `e` (whether from tag 7, 8, 11, 12, or 16); when `[17] abandonmentLinks` has an entry `(e, baseEpoch)`, the §6.2 `EpochLeaf` for epoch `e` is the 112-byte form `u32be(e) || commitment || packet || u32be(baseEpoch)`.
3. **Structural invariants**: `N_a <= 4,096`, `N_ca <= 64`, `N_c <= 512`, `N_m >= 1`, unique `owner` with ≥ 1 active personal/recovery device, unique active `userId`s, unique active `machineId`s across active `kind = 1` devices and active rows of `[18]` together, unique `epochCommitments`, valid `abandonmentLinks` (requiring capability 2 when non-empty; each `baseEpoch < epoch - 1` and not itself abandoned by an earlier link), and `N_j == N_m - 1`. Every device's `membershipId` MUST be in `[7]`, no active device may belong to a `removed` membership, and every closed join's `deviceId` MUST be in `[8]`. *(Invariant basis for `N_j == N_m - 1`: genesis creates exactly one membership without a tag 1 join, every subsequent membership is created by tag 1 recording one closed join, and neither memberships nor closed joins are ever deleted.)*
4. For every device `i` (`0 <= i < N_d`): validate `deviceSigningKeys[i]` with strict P-384 preflight (§2.2) and verify `SHA-256(deviceSigningKeys[i]) == signingP384KeyDigest`. Likewise for every cloud machine `i` (`0 <= i < N_c`): validate `cloudMachineSigningKeys[i]` with strict P-384 preflight and verify `SHA-256(cloudMachineSigningKeys[i]) == signingP384KeyDigest` of row `i` of `[18]`.
5. For every active device `a` (`0 <= a < N_a`): validate `activeControlKeys[a]`, `activeEncryptionKeys[a]`, and `activeTransportKeys[a]` as in §3.1 (including `controlP384 != signingP384`), verify all four remaining component digests match `devicesTable`, and verify `deviceId` (§3.2) matches `devicesTable`. Likewise for every active cloud machine `a` (`0 <= a < N_ca`): validate the full `KeyBundle` from `[19]`–`[22]` as in §3.1, verify the four remaining component digests match its `[18]` row, and verify the recomputed `cloudDeviceId` (§3.2) matches that row.
6. Verify global identity and component-key uniqueness (§3.3) across all `N_d` rows of `devicesTable` and all `N_c` rows of `cloudMachinesTable` together.
7. Recompute `stateDigest` (§6, including `cloudMachinesRoot`) from the decoded tables and verify it equals the expected checkpoint `stateDigest`.

Failure codes: except for the codes named in rule 1, rules 2–3 fail with `canonical`, rules 4–5 with `invalid-key`, rule 6 with `replay`, and rule 7 with `state-digest-mismatch`. `SnapshotManifestV7` (§7.2) and `RetainedStateV7` (§8.1, which embeds the 23-element `SnapshotV7`) keep their schemas.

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
- **Download budget enforcement (covering transport receive, manifest, and chunks)**:
  1. Let `B` be the client's local download budget:
     - At an **authenticated checkpoint position `p`** — uniformly defined across all entry paths as `p = parentPosition + 1 = checkpointPosition` (for machine pairing, link invitation, and email anchor recovery, `p = checkpointPosition`; for account pairing, the client verifies the admission record against the MAC-pinned `admissionRecordHash`, walks `previousHash` strictly backward to the nearest `tag 13` checkpoint or genesis, and takes `p = parentPosition + 1 = checkpointPosition`): `B = (p + 1) * 4,096 B`.
     - On **unauthenticated email-invitation first use** (which runs **after** `tag 1` commits, without an out-of-band checkpoint anchor): `B = EMAIL_FIRST_USE_SNAPSHOT_BUDGET_BYTES = 33,554,432` (**32 MiB**, `maxChunks = 16`, manifest cap `64 + 16 * 32 = 576 B`), and the unauthenticated suffix download after the latest checkpoint is capped at **`<= 128` records and `<= 8 MiB`** (one hot segment). If a newer checkpoint appears before the client catches up, it MAY restart from that checkpoint at most twice, with fresh budgets. If a server-advertised snapshot exceeds `B`, fail closed with `snapshot-budget-exceeded` (never raise `B` from server headers). Because `tag 1` has already been committed (so a new link invitation would fail as `replay`), recovery attaches an Admin-provided **out-of-band checkpoint anchor** `(genesisHash, checkpointPosition, checkpointHash)` pointing to the **nearest checkpoint before the original `tag 1` admission** (or genesis `0`): the client keeps its existing key material, request, device, and membership, unlocks `B = (p + 1) * 4,096 B`, replays from that checkpoint to verify its original `tag 1` admission (request, membership, and own device public keys), and catches up to the head without submitting a new `tag 1`.
     - *Budget trade-off (email first use):* **16 MiB** (`8` chunks) matches the planning budget but rejects legitimate maximal 4,096-device workspaces (~14 MiB active) after ~4 years of device rotation; **64 MiB** (`32` chunks) doubles unauthenticated mobile DoS memory pressure (~2–3× wire size during CBOR decode). **32 MiB (Recommended)** covers a maximal 4,096-device workspace plus >10 years of retired-device and epoch history (~18 MiB headroom) while keeping unauthenticated first-use downloads bounded on mobile devices.
     - Derive `maxChunks = ceil(B / 2,097,152)` and cap the **manifest response itself** separately at `64 + maxChunks * 32` raw bytes (`<= 576 B` under the 32 MiB email budget) before reading and while streaming (manifest bytes are not charged against chunk budget `B`). See [checkpoint joins](snapshot-join.md#snapshot-read-interface-cloud-api) for the streamed HTTP snapshot routes (`manifest` / `chunks`) and `history` (`fromIndex`) contract.
  2. After decoding the manifest, if `snapshotVersion > 7`, fail immediately with `upgrade-required` (NOT `unknown-version`) and enter the §4.5 authorization halt (`snapshotVersion < 7` fails with `unknown-version`). Otherwise require `0 < totalBytes <= B`, `chunkSize == 2,097,152`, `totalChunks = ceil(totalBytes / 2,097,152)`, and `chunkDigests.length == totalChunks * 32`.
  3. Budget `B` limits the **snapshot size** (`totalBytes <= B`); retained chunk bytes never exceed `totalBytes`. As each chunk `i` streams from the HTTP chunk route, abort as soon as it exceeds its expected length, require exact byte length (`2,097,152` for `i < totalChunks - 1`; `totalBytes - (totalChunks - 1) * 2,097,152` for `i == totalChunks - 1`), and verify `chunkDigest[i]` before retaining the chunk.
     - **Transfer cap (separate from `B`)**: the shared client downloader (`packages/e2ee-client`) caps the chunk bytes received over the network in one download, retries included (manifest bytes are not counted), at `min(3 * B, max(3 * totalBytes, 4 MiB))`; beyond it the download fails with `oversize`. It charges every received byte as it arrives, without refund for rejected or aborted chunks, and does not request a chunk the remaining cap cannot cover. It tries each chunk at most 3 times and keeps verified chunks for a later download, which starts with a fresh cap.
     - **Response headers**: before reading a manifest or chunk body, the shared client downloader rejects a non-`identity` `Content-Encoding` and a missing, malformed, or over-limit `Content-Length`.
     - *Scope*: the transfer-cap and response-header rules above describe the shared client downloader only. They make no statement about other snapshot readers.
     - *Rust clients*: the hosts in `apps/cli-rs` (including the mobile library) do not download snapshots yet. They replay the ledger from genesis, so steps 1–4 do not run there.
  4. After all `totalChunks` chunks arrive (retained bytes `== totalBytes`), reassemble `snapshotBytes`, decode `SnapshotV7`, and atomically replace stored snapshot and anchor only after `stateDigest` matches.

---

## 8. Retained Local State v7

Retained state is local-only (never exchanged across parties).

### 8.1 Encoding (`RetainedStateV7`)

7-element canonical CBOR array (same ledger CBOR subset, no format size cap). The caller may set a local byte budget; the default on decode is `max(64 MiB, (position + 2) * 4,096 B + 16 MiB)`, and on encode `max(64 MiB, (position + 2) * 4,096 B + 32 * K + len(epochPublications) + 4,096 B)`:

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

- **Decision**: `exportVerifiedState(view, budget?)` returns `{ bytes, genesis, head, length, stateDigest }` with the canonical `stateDigest` (§6), and `restoreVerifiedState({ bytes, genesis, head, length, stateDigest?, budget? })` (`position = length - 1`) fails immediately with `upgrade-required` (NOT `unknown-version`) and enters the §4.5 authorization halt on any higher `retainedVersion > 7` or embedded `snapshotVersion > 7`, runs the same capability check as full replay (`upgrade-required` on any unsupported capability), and recomputes that same canonical `stateDigest` from the decoded `snapshotV7` tables when `stateDigest` is supplied, failing with `state-digest-mismatch` on difference. Because these are the device's own bytes, restore applies the §7.1 structure, digest, and uniqueness rules but does not repeat the strict curve-point, X-Wing, and Ed25519 key validation (§2.2, §3.1) that ran when the state was first verified.
- **Rationale & historical `hashes` integrity**: Keeps a single `stateDigest` definition across checkpoints, safety codes, and retained-state restore; avoids a parallel hash-over-wrapper convention; and the startup cost of rehashing the Merkle leaves is linear in the number of rows (about 35–80 ms for 4,096 device rows with the TypeScript SHA-256 in one Node.js measurement). Because `stateDigest` covers `head` at `position` but not historical `hashes[i]` (`i < position`), a machine MUST NOT halt on a fork claim against a historical `hashes[i]` from restored state without either (a) reconstructing `hashes` from its pinned join anchor (or genesis) and persisted suffix records, or (b) re-verifying the `previousHash` chain backward from `head` to `i` over persisted records before triggering a halt. Local-only fields (`verificationSource`, `joinAnchor`, `hashes`, `epochPublications`) also remain structurally validated on decode (`hashes.at(-1) == head`, `hashesOffset + K - 1 == position`, `epochPublications` hashes present in `hashes`).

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
| `transportPublic` | `bstr` | Exact `32 B` | R's Ed25519 **transport** public key (renamed from v1 `signingPublic`) |
| `transportPrivate` | `bstr` | Exact `48 B` | Exact RFC 8410 PKCS#8 v1 Ed25519 private key (`30 2e 02 01 00 30 05 06 03 2b 65 70 04 22 04 20 \|\| transportSeed(32)`), R's **transport** key (renamed from v1 `signingPrivate`) |
| `encryptionPublic` | `bstr` | Exact `1,216 B` | R's X-Wing public key |
| `encryptionPrivate` | `bstr` | Exact `32 B` | R's X-Wing seed |
| `credentialSecret` | `bstr` | Exact `32 B` | Independent secret for `lody-e2ee/recovery-credential/v2\0` |
| `generation` | `uint` | `>= 0` | Recovery device generation counter |
| `trust` | `map` | `{ source: tstr(1..2048), genesisRecord: bstr(<= 8192), head: tstr(64 hex), length: uint(>= 1) }` | Authenticated ledger trust anchor (`genesisRecord` is a v2 genesis record). The `source` limit counts UTF-8 bytes in Rust and UTF-16 code units in TypeScript |

**Import verification**: derive `controlPublicKey` and `signingPublicKey` from `signatureSeed`, derive Ed25519 public key from `transportPrivate` and require equality with `transportPublic`, derive X-Wing public key from `encryptionPrivate` and require equality with `encryptionPublic`, and recompute `deviceId` (§3.2) and require equality with `deviceId`. Wipe `signatureSeed`, `transportPrivate`, `encryptionPrivate`, and `credentialSecret` after use.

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

This is the wrapping format of the Web client and of the Capacitor mobile plugins named below. The native iOS and Android apps protect their local keys in their own formats, which this section does not define ([client custody](client-custody.md) says which runtime uses which; labels in §20).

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
| `installed-epoch-key` | Epoch key | `161 B` bound payload (see below) |
| `rotation-candidate` | Rotation | `271 + len(record)` B bound payload (see below) |

**Bound inner plaintext layouts for epoch purposes** (same layout used by both client custody and Node custody; `device` becomes `deviceId(32)`):
- **`installed-epoch-key` (`161 B` fixed; the stored protected blob is at most `MAX_PROTECTED_EPOCH_BYTES = 8,192`)**:
  ```text
  InstalledEpochKeyBody (161 B) =
    "lody-e2ee/local-epoch-key/v1\0" (29 B)
    || genesis(32)
    || deviceId(32)
    || epoch(u32be)
    || commitment(32)
    || epochKey(32)
  ```
  On unwrap, core verifies exact length, purpose prefix, `genesis`, `deviceId`, `epoch`, and `commitment` against the verified ledger, AND recomputes `commitEpochKey(genesis, epoch, epochKey)` from the trailing `epochKey` (`epoch == 0`: `SHA-256("lody-e2ee/epoch-key/v1\0" || epochKey(32))` per §4.2; `epoch > 0`: `SHA-256("lody-e2ee/epoch-key/v1\0" || genesis(32) || epoch(u32be) || epochKey(32))`, matching `packages/e2ee-core/src/internal/keys/history.ts`) requiring exact equality with `commitment` before returning `epochKey`.
- **`rotation-candidate` (`271 + len(record)` B; the stored protected blob is at most `MAX_BLOB = 24,576`)**:
  ```text
  RotationCandidateBody (271 + len(record) B) =
    "lody-e2ee/local-epoch-candidate/v1\0" (35 B)
    || genesis(32)
    || deviceId(32)
    || parentHash(32)
    || commitment(32)
    || recordHash(32)
    || SHA-256(envelopesCbor)(32)
    || parentCount(u32be)
    || epoch(u32be)
    || recordLen(u32be)
    || record(recordLen B, tag 7, 8, 11, 12, or 16)
    || epochKey(32)
  ```
  where `envelopesCbor` is the canonical CBOR encoding (`packages/e2ee-core/src/internal/keys/publisher.ts` `encodeCandidateEnvelopesCbor`, `MAX_BYTES = 8 MiB`, `MAX_ARRAY_LENGTH = 4,096`) of `[[recipientDeviceId(32), frameBytes], ...]` sorted strictly ascending by raw `recipientDeviceId` (raw 32-byte `bstr` and raw envelope `bstr` — NOT the hex strings of §15 staging requests). On unwrap, core verifies exact length, bytewise equality of the entire `239 + recordLen` B header/record prefix against the persisted candidate row, AND recomputes `commitEpochKey(genesis, epoch, epochKey)` from the trailing `epochKey` requiring exact equality with `commitment` before returning/using `epochKey`.

### 10.1.1 Device-local binding slots

Every device-local binding names the device by `deviceId(32)` (§3.2), never by the Ed25519 transport public key or any other public key. This covers the `ClientCustodyAad` device slot, the device slot of `InstalledEpochKeyBody` and `RotationCandidateBody`, and the device column of each Node SQLite store that is bound to one workspace and device (`installed_key_meta.recipient`, `epoch_rotation_meta.publisher`, and the distribution, receive and repair journals' `sender` / `recipient`), stored as lowercase hex. The clients and CLIs do not migrate or read local data written under an earlier binding (the shared Rust library has a conversion function for it, `import_legacy_custody`, which no Lody host calls): a store whose workspace matches but whose device slot differs fails as incompatible local key data, never as a ledger verdict. The shared bytes are pinned by `device-local-binding-vector.json`, whose `deviceId` differs from the transport public key of the same KeyBundle so that a swap changes the bytes.

### 10.2 Node Custody (Desktop and CLI)

- **Sealed blob** (shared by every Node custody blob, at most `32,768 B` in total):
  ```text
  NodeCustodyBlob = Header || XChaCha20-Poly1305(KEK, nonce, AAD = Header).ciphertext || tag(16)
  Header          = "lody-e2ee/desktop-custody/v1\0" || u16be(len(context)) || context || nonce(24)
  ```
  `context` is `NodeDeviceAad` below for the device body; the body without its trailing 32-byte key for the two epoch bodies of §10.1; and `"lody-e2ee/local-device-credential/v1\0" || genesis(32) || deviceId(32)` for the `32 B` device access credential. The Rust clients and the Rust CLI use the same framing.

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
  The TypeScript Node custody accepts kind `personal` only with `os-keystore` protection of the KEK; kind `machine` also accepts `file` protection.

---

## 11. Content Frames v1

Content frame v1 replaces content frame v0 with no v0 reader in Lody clients and CLIs. The shared Rust library still contains the v0 codec for other protocol profiles; the Lody profile selects v1.

### 11.1 Wire Layout

- **Non-snapshot purposes (`1, 3, 5, 6, 7, 8, 9, 10, 11`)**:
  ```text
  HeaderPrefix (39 B) =
    version(u8 = 1)
    || orgEpoch(u32be)
    || docEpoch(u16be = 0)
    || signerDeviceId(32)

  ContentFrameV1 =
    HeaderPrefix(39)
    || nonce(24)
    || ciphertext
    || tag(16)
    || deviceSignature(96)
  ```
  Fixed overhead: `39 + 24 + 16 + 96 = 175 B` (up from `143 B`). The format sets no plaintext size limit; transports and the hosted service apply their own.

- **Snapshot purposes (`2 = doc-snapshot`, `4 = flock-snapshot`)**:
  ```text
  SnapshotHeaderPrefix (39 + 2 + len B) =
    version(u8 = 1)
    || orgEpoch(u32be)
    || docEpoch(u16be = 0)
    || signerDeviceId(32)
    || u16be(len(continuationOffset))
    || continuationOffset(1..65535 bytes in 0x21..0x7e, excluding "now" and "-1")
  ```
  Overhead: `175 + 2 + len(continuationOffset)` bytes. Under the SDK's 4,096-byte sealing-overhead limit, the maximum `continuationOffset` length is `3,918 B` (down from `3,950 B`): `4,096 - 175 - 2 - 1`, where the last byte is the Streams binding's own header marker.

### 11.2 Contexts, Key Derivation, AAD, and Signature (`/v1` Domains)

- Canonical document context:
  ```text
  D = genesis(32) || orgEpoch(u32be) || docEpoch(u16be = 0) || u16be(len(resource)) || resource(1..1024 bytes in 0x21..0x7e)
  ```
- Full authentication context:
  ```text
  C = D || purposeCode(u8)
  ```
  Purpose codes: `1=doc-update`, `2=doc-snapshot`, `3=flock-update`, `4=flock-snapshot`, `5=blob`, `6=epoch-history`, `7=presence` *(reserved, unused in MVP)*, `8=rpc-request`, `9=rpc-response`, `10=roost-update`, `11=notification`.
- **Key derivation** (HKDF-SHA-256, 32-byte XChaCha20-Poly1305 key):
  - Salt: `lody-content-hkdf/v1\0`
  - Document purposes (`1, 2, 3, 4, 10`): `info = "lody-document-key/v1\0" || D`
  - Other purposes (`5, 6, 7, 8, 9, 11`): `info = "lody-content-key/v1\0" || C`
- **AEAD AAD** (`additionalData` is optional external binding, `0..1024 B`):
  - Empty/absent `additionalData`: `lody-content-aad/v1\0 || C || headerPrefix`
  - Non-empty `additionalData`: `lody-content-aad-bound/v1\0 || C || u16be(len(additionalData)) || additionalData || headerPrefix`
- **Device signature (`96 B`, ECDSA-P384/SHA-384 low-S, §2.4)**:
  Let `unsignedFrame = headerPrefix || nonce(24) || ciphertext || tag(16)`.
  - Empty/absent `additionalData`: signs `lody-content-signature/v1\0 || C || unsignedFrame`
  - Non-empty `additionalData`: signs `lody-content-signature-bound/v1\0 || C || u16be(len(additionalData)) || additionalData || unsignedFrame`
- Readers resolve `signerDeviceId` in verified ledger `deviceHistory` to obtain the device's registered 97-byte `signingPublicKey`, run strict P-384 preflight (§2.2) and verify the signature before AEAD decryption. The only exception is a notification receiver that holds just the subkey (§12.1).

---

## 12. Realtime RPC Frames

- Transport envelope: Content Frame v1 (§11) with `docEpoch = 0`, no `additionalData`, purpose `8` (`rpc-request`) or `9` (`rpc-response`), and resource `rpc:<unpadded-base64url(machineIdUtf8)>` (`2..342` ASCII chars after `rpc:`, max `346` ASCII bytes).
- Whole-frame limit: `<= 1,048,576 B` (1 MiB, unchanged).
- Maximum plaintext RPC body: `1,048,576 - 175 = 1,048,401 B` (down from `1,048,433 B`).
- **Plaintext body layouts** (unchanged; unsigned big-endian, `u64 <= 2^53-1`):
  - **Request (purpose `8`)**: `version(u8 = 0) || requestId(16) || expiresAt(u64be) || u16be(len(method)) || method(1..128 in 0x21..0x7e) || u32be(len(params)) || params` (size `31 + len(method) + len(params) <= 1,048,401`).
  - **Response (purpose `9`)**: `version(u8 = 0) || requestId(16) || requestDigest(32) || kind(u8: 0=progress, 1=success, 2=error) || sequence(u32be) || u32be(len(payload)) || payload` (size `58 + len(payload) <= 1,048,401`), where `requestDigest = SHA-256(complete signed ContentFrameV1 request)`.
  - **Error payload (`kind == 2`)**: `u16be(len(code)) || code(1..64 in [A-Za-z0-9_-]) || u32be(len(detail)) || detail` (size `6 + len(code) + len(detail) <= 1,048,343`).

---

### 12.1 Notification Frame (purpose `11`)

A push notification for an encrypted workspace carries a Content Frame v1 so the push relay and the platform push services see only ciphertext plus generic fallback text. The frame is device-signed like other realtime purposes, but a receiver that holds only the notification subkey (below) may open it by AEAD alone.

- Scope: `docEpoch = 0`, resource `notification`, purpose `11`, `genesis` and `epoch` of the workspace epoch whose key sealed it. Key: the ordinary non-document leaf, `info = "lody-content-key/v1\0" || C`. That 32-byte leaf is the **notification subkey**; a client may store only it (for example in a notification extension) instead of the epoch key. It cannot open any other purpose or epoch.
- `additionalData` (binding, mandatory): `"lody-notification/v1\0" || u16be(len) || recipientUserId || u16be(len) || eventId`, UTF-8, each id `1..256 B`. `eventId` is the same value the relay delivers beside the frame.
- Plaintext: UTF-8 JSON `{"v":1,"title":string,"body":string}`; `title <= 240 B`, `body <= 600 B` (UTF-8). The fixed JSON is `28 B`, so text without JSON escapes gives a frame of at most `175 + 28 + 240 + 600 = 1,043 B`, or 1,391 base64url characters, which leaves room in a 4,096 B APNs or FCM payload. *Known gap:* the limits apply to the unescaped text, and the encoder does not bound the escaped JSON. Text full of control characters (6 bytes each when escaped) can produce a frame of about 5.2 KB, which does not fit such a payload. Receivers reject other versions or oversized text.
- Trust: AEAD alone shows that a holder of the epoch (or subkey) produced the text, not which device; verify the signature against the ledger signer where the host can. Notification text is display-only and grants nothing.
- Implementation state: the codec and the iOS and Android receivers exist, but no host in this repository seals notification frames yet.
- Reference vector: `packages/e2ee-core/test/notification-v1-vector.json`, generated by an independent Python implementation.

## 13. Epoch-Key Envelopes (`epoch-env/v3`)

- **Canonical CBOR AAD** (ledger CBOR subset, 4-element array):
  ```text
  EpochEnvAad = encodeCbor([
    genesis,           // bstr(32)
    epoch,             // uint (u32)
    senderDeviceId,    // bstr(32)
    recipientDeviceId, // bstr(32)
  ])
  ```
- **HPKE Base mode** (unchanged): X-Wing (`0x647A`) / HKDF-SHA-256 / ChaCha20Poly1305, `info = "lody-e2ee/hpke-epoch/v2\0"`, `aad = EpochEnvAad`, sealing the 32-byte epoch key under the recipient's 1,216-byte `encryptionPublicKey` into `enc(1,120 B)` and `ct(48 B)`.
- **Wire frame** (`<= 2,048 B`):
  ```text
  EpochEnvelopeV3 = EpochEnvAad || enc(1120) || ct(48) || deviceSignature(96)
  ```
  - Overhead after `EpochEnvAad`: `1,120 + 48 + 96 = 1,264 B` (up from `1,232 B`).
  - `deviceSignature` (`96 B`, ECDSA-P384/SHA-384 low-S, §2.4): signs `"lody-e2ee/epoch-env/v3\0" || EpochEnvAad || enc(1120) || ct(48)` using the sender's `signingPublicKey`.

---

## 14. Execution Intents v2 and Schedule Declarations

Execution intents cover member inputs (`kind = 1`), machine inputs (`kind = 2`), schedule declarations (`kind = 3`), and encrypted Roost permission responses (`kind = 4`). Every v2 intent carries a 40-byte ledger claim (`ledgerPosition(8) || ledgerHead(32)`). Schedule declarations carry the claim made when signed.

### 14.1 Signing Input

```text
ExecutionIntentV2SigningBytes =
  "lody-e2ee/execution-intent/v2\0"
  || kind(u8: 1 | 2 | 3 | 4)
  || genesis(32)
  || u16be(len(workspaceId))     || workspaceId(utf8, 0..1024)
  || u16be(len(targetMachineId)) || targetMachineId(utf8, 0..1024)
  || u16be(len(scope))           || scope(utf8, 0..1024)
  || u16be(len(messageId))       || messageId(utf8, 0..1024)
  || contentDigest(32)           // SHA-256 of canonical content
  || ledgerPosition(u64be)       // zero-based verified ledger position (0..2^53-1)
  || ledgerHead(32)              // verified recordHash at ledgerPosition
```

Signed with the device's `signingPublicKey` (ECDSA-P384/SHA-384 low-S, `96 B`, §2.4).

**Scope boundary (cryptographic layer vs product-layer normalization):**
This specification defines only the **cryptographic layer**: how a **pre-normalized** intent object is serialized to canonical JSON, hashed to `contentDigest`, and bound into `ExecutionIntentV2SigningBytes`. Product-layer normalization (input projection, legacy config conversion, signing-eligibility checks, and schedule definition parsing/validation) is non-cryptographic versioned product logic owned by `packages/shared` (`turnExecutionContent` / `isMemberSignableInput` in `packages/shared/src/e2ee-execution-intent.ts`, `queuedInputEvidence` in `packages/shared/src/session-input.ts`, and `scheduleDeclarationSubject` / `scheduleDefinitionFingerprint` in `packages/shared/src/schedule-registry.ts`) and verified by TypeScript unit tests. The Rust CLI carries a port of the input normalization (`apps/cli-rs/crates/lody-core/src/e2ee/execution_intent_normalize.rs`), tested against fixtures generated from the TypeScript code.

**Canonical JSON & Number Serialization:**
Given a pre-normalized JSON object, canonical JSON (`canonicalIntentJson` / `canonicalScheduleJson`) recursively omits `undefined` object properties and turns non-finite numbers into `null` (the first by a JSON round-trip, the second directly, with the same result for plain JSON data), rebuilds every plain object with sorted keys via `Object.fromEntries`, serializes via compact UTF-8 `JSON.stringify` (no extra whitespace), and computes `contentDigest = SHA-256(utf8(canonicalJson(obj)))`:
1. **Key order (ECMAScript `OrdinaryOwnPropertyKeys`):**
   - Canonical array-index keys — canonical base-10 integer strings `"0"` through `"4294967294"` (`0` to `2^32 - 2`, no leading zeros except `"0"`) — first, in **numeric ascending** order;
   - All remaining keys in **UTF-16 code-unit ascending** order (`a < b`).
2. **Number serialization (ECMAScript `Number::toString` / IEEE-754 binary64):** Every JSON number is represented as IEEE-754 binary64 (`Number`) and formatted per ECMAScript `Number::toString` (RFC 8785 / ES `JSON.stringify`). In particular, integers above `2^53 - 1` round to the nearest IEEE-754 binary64 value before formatting — for example, `1000000000000000128` MUST serialize as **`1000000000000000100`** — and `-0` serializes as `0`.

**Subject fields and `contentDigest` (`32 B`) input shape by intent kind:**
- **`kind = 1` (`memberInput`) and `kind = 2` (`machineInput`):**
  - **Subject fields:** `targetMachineId` = target machine's `machineId` (non-empty); `scope` = `sessionId`; `messageId` = turn ID.
  - **`contentDigest`:** `SHA-256(utf8(canonicalJson({ v: 1, input: <normalized turn input>, derivedFrom?: <present when defined>, scheduleRun?: <present when defined> })))`.
- **`kind = 1` on a signed RPC request (used only between the Rust clients and the Rust CLI):**
  - **Subject fields:** `scope` = the request's session ID, local project ID or, for a machine-wide method, the machine ID; `messageId` = the request ID.
  - **`contentDigest`:** `SHA-256(utf8(canonicalJson({ v: 1, method, params })))`, where `params` omits `e2eeIntent`. The Rust CLI requires it for `sorbet/*` methods and for write methods outside the encrypted feature set. A turn dispatch uses the turn shape above.
- **`kind = 3` (`scheduleDeclaration`):**
  - **Subject fields:** `targetMachineId = definition.machineId`; `scope = definition.scheduleId`; `messageId = manualRunKey ? "manual:" + manualRunKey : "definition"`.
  - **`contentDigest`:** `SHA-256(utf8(canonicalJson({ definition: <normalized execution definition>, prompt: <string>, message?: <present when set> })))`.
- **`kind = 4` (`permissionResponse`):**
  - **Subject fields:** `targetMachineId` = target machine's `machineId` (non-empty), `scope` = `sessionId`, `messageId` = pending permission request ID.
  - **`contentDigest`:** `SHA-256(utf8(canonicalJson({ v: 1, outcome, prompt })))`. The product normalization in `permissionResponseContent` binds the offered options and tool prompt and removes the nested signature from the outcome.

*(Required test vectors: independent cross-implementation vectors start from **pre-normalized** intent objects and verify canonical JSON serialization, `contentDigest`, and the ECDSA-P384 signature, covering key-order boundaries `"2"` before `"10"`, `"01"` after array indices, `"4294967294"` vs `"4294967295"`, and ECMAScript number rounding `1000000000000000128` → `1000000000000000100`.)*

### 14.2 Stored Intent Record (`170 B` / 227 Base64url Chars)

```text
ExecutionIntentRecordV2 (170 B) =
  version(u8 = 2)
  || kind(u8: 1 | 2 | 3 | 4)
  || signerDeviceId(32)
  || ledgerPosition(u64be)
  || ledgerHead(32)
  || deviceSignature(96)
```

Stored in documents as canonical unpadded RFC 4648 §5 base64url: exact `227` characters (`^[A-Za-z0-9_-]{227}$`), verified by decode/re-encode equality.

---

## 15. Other Device-Signed Objects

All objects below use ECDSA-P384/SHA-384 low-S (`96 B`, `192` lowercase hex chars when hex-encoded, §2.4), identify devices by `deviceId(32)`, and bump their domain versions:

| Object | Domain (`ASCII + \0`) | Exact signed encoding after domain | Notes |
| --- | --- | --- | --- |
| **Epoch staging request** | `lody-e2ee/epoch-staging-request/v2\0` | UTF-8 `JSON.stringify(tuple)` where `tuple` is `["stage", workspaceId, genesisHex, epoch, commitmentHex, recordHashHex, recordHex, [[recipientDeviceIdHex, frameHex], ...]]` (1..4,096 rows sorted ascending by `recipientDeviceIdHex`; `recordHex` accepts tags 7, 8, 11, 12, or **16**; recipient rows are active `devices` only, never cloud machines) or `["delete", workspaceId, genesisHex, epoch, commitmentHex, recordHashHex, occupiedEpoch, occupiedCommitmentHex]` | Replaces `v1` |
| **Installation report** | `lody-e2ee/key-installed/v2\0` | `bodyBytes = encodeCbor([2, genesis(32), epoch(u32), recipientDeviceId(32), commitment(32), source, revision(uint)])`, where `source` is `[0, senderDeviceId(32), frameDigest(32)]` or `[1, recordHash(32)]`. Envelope is `encodeCbor([bodyBytes, deviceSignature(96)])` | Replaces `v1`; body version `1 -> 2`; outer envelope wraps `bodyBytes` as a CBOR `bstr` (unlike ledger records in §4.1 where `body` is an inline CBOR `array`) |
| **Device credential binding** | `lody-e2ee/device-credential-binding/v2\0` | `genesis(32) || pairingSessionId(16) || deviceId(32) || credentialHash(32)` (`112 B` fixed) | Replaces `v1`; for member-join key packages (§18.1), `pairingSessionId` is `join-evidence/v1`'s `requestId` |
| **Machine offer** | `lody-e2ee/machine-offer/v2\0` | UTF-8 `JSON.stringify([accountId, workspaceId, genesisHash, membershipId, approverDeviceId, approverSigningPublicKey, checkpointPosition, checkpointHash, pairingSessionId, deploymentUrl, ingressUrl, expiresAt, token])` | See §16.1; prepends raw domain bytes ending in literal `0x00` before `JSON.stringify(...)` |
| **Machine bootstrap record** | `lody-e2ee/machine-bootstrap/v2\0` | UTF-8 `JSON.stringify([accountId, workspaceId, genesisHash, deviceId, machineId, deploymentUrl, ...(ingressUrl !== undefined ? [ingressUrl] : [])])` | Replaces `lody-e2ee-machine-bootstrap-v1`; signed by the **machine's own P-384 device key** (`deviceId`); prepends raw domain bytes ending in literal `0x00` before `JSON.stringify(...)` |
| **Fork-claim resolution** | `lody-e2ee/fork-resolution/v1\0` | `bodyBytes = encodeCbor([1, workspaceIdUtf8(bstr 1..128), genesis(32), targetMachineDeviceId(32), resolverDeviceId(32), conflictSignerDeviceId(32), conflictPosition(uint), localHead(32), claimedHead(32), requestId(16)])`. Envelope is `encodeCbor([bodyBytes, deviceSignature(96)])` | See §15.1; signed by an active `kind = 0` personal device of the machine owner's membership; outer envelope wraps `bodyBytes` as a CBOR `bstr` |

*Unsigned items (not in the table above)*: `browser-custody/writer.ts`'s `lody-e2ee/client-writer/v1` is a Web Locks lock name only (never signed), and `lody-e2ee/machine-summary/v2\0` (§16.1) is a display-only SHA-256 confirmation fingerprint (never signed), matching the proposal revision (`1cb0fe609`).

### 15.1 Fork-Claim Resolution

Per [proposal §9](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#9-fork-detection), a conflicting ledger claim from a device of the machine owner's own membership halts the machine from starting new inputs for that workspace until the owner resolves the conflict.

- **Authentication and delivery:** After confirming the machine's chain (e.g., via safety codes), an active `personal` (`kind = 0`) device of the machine owner's membership signs a `ForkClaimResolutionV1` (`lody-e2ee/fork-resolution/v1\0`, §15 table) with its **ECDSA-P384 device signature** (`96 B`, §2.4) and delivers it as the encrypted machine RPC `machine/resolve-fork-claim`, over Streams or iroh. The owner lists pending conflicts with `machine/list-fork-conflicts`. *Rationale:* fork-claim resolution is a leaf-level operational device message, consistent with the settled rule "composite signatures for control-plane authority, P-384 for leaf messages"; lifting a local machine halt is a live real-time action with no harvest-now-forge-later risk, works for both remote/headless and local machines, and cannot be forged by the hosted backend.
- **Machine verification, conflict matching, and persistence (anti-replay):** While halted for normal inputs, the machine still accepts this single owner-authenticated control message, verifying ledger freshness, checking that `workspaceId`, `genesis`, and `targetMachineDeviceId` match its own workspace/device, checking that `resolverDeviceId` is an active `kind = 0` personal device of its own `ownerMembershipId` on its verified ledger, and verifying the ECDSA-P384 signature. The machine MUST match `(workspaceId, genesis, conflictSignerDeviceId, conflictPosition, localHead, claimedHead)` against its **currently pending** owner-membership conflicts and clear **only** that exact matching conflict:
  - If the conflict was already resolved previously, re-delivering the signed resolution is idempotent (returns the prior resolution outcome) and MUST NOT clear any other pending conflict or resume execution.
  - The machine resumes normal inputs **only when zero pending owner-membership conflicts remain** for that workspace.
  - Each resolved conflict is persisted keyed by `(workspaceId, genesis, conflictSignerDeviceId, conflictPosition, localHead, claimedHead)` so that exact conflict never halts the machine again (even when a schedule declaration re-verifies it on its next run), while inputs carrying that conflicting claim remain permanently refused. (If safety-code comparison shows the *machine* itself is on the wrong fork, the owner resets/re-pairs the machine instead of issuing a resolution.)
- **Coverage:** the TypeScript CLI implements this section. It does not describe the optional Rust daemon yet.

---

## 16. Remote Machine Pairing Commands and Same-Machine Handoff

### 16.1 Remote Machine Pairing Command (`RemoteMachineOffer`, `version: 2`)

Drops `genesisRecordHex` (v2 genesis is ~6.9 KB); carries the genesis hash, the approving personal device's `deviceId` and 97-byte P-384 `signingPublicKey` (so the machine verifies the command before any network step), and the latest checkpoint the approving device verified:

| Field | Type / Format | Meaning |
| --- | --- | --- |
| `version` | Literal `2` | Offer schema version |
| `accountId` | `tstr` (`^[A-Za-z0-9_-]{1,128}$`) | Account routing ID |
| `workspaceId` | `tstr` (`^[A-Za-z0-9_-]{1,128}$`) | Workspace routing ID |
| `genesisHash` | 64 lowercase hex (`32 B`) | Pinned workspace genesis hash |
| `membershipId` | 32 lowercase hex (`16 B`) | Approving user's membership instance |
| `approverDeviceId` | 64 lowercase hex (`32 B`) | Approving personal device's `deviceId` |
| `approverSigningPublicKey` | 194 lowercase hex (`97 B`) | Approving personal device's SEC1 uncompressed P-384 key |
| `checkpointPosition` | `uint` (`0` or `129 * k`, `k >= 1`) | Latest verified checkpoint position |
| `checkpointHash` | 64 lowercase hex (`32 B`) | `recordHash` at `checkpointPosition` (`genesisHash` when `0`) |
| `pairingSessionId` | 32 lowercase hex (`16 B`) | One-time pairing session ID |
| `deploymentUrl` | Canonical HTTPS origin | Service deployment URL |
| `ingressUrl` | Canonical HTTPS origin | Streams ingress URL |
| `expiresAt` | `uint` (`> 0`, safe int) | Command expiry (Unix UTC ms) |
| `token` | 64 lowercase hex (`32 B`) | One-time pairing auth token |
| `signature` | 192 lowercase hex (`96 B`) | ECDSA-P384 device signature under `lody-e2ee/machine-offer/v2\0` (§15) |

**Machine confirmation summary (`v2`)** (SHA-256 fingerprint displayed as 8 groups of 8 lowercase hex chars, not signed; both sides independently compute `possessionDigestHex = hex(SHA-256("lody-e2ee/possess-evidence/v1\0" || fromHex(material.possessionEvidenceHex)))` per §5.1):
```text
SHA-256(utf8(JSON.stringify([
  "lody-e2ee/machine-summary/v2\0",
  offer.accountId,
  offer.workspaceId,
  offer.genesisHash,
  offer.membershipId,
  offer.approverDeviceId,
  offer.pairingSessionId,
  material.machineId,
  material.deviceId,
  hex(SHA-256("lody-e2ee/possess-evidence/v1\0" || fromHex(material.possessionEvidenceHex))),
  material.credentialHash,
  material.bindingSignature,
  material.protection,
])))
```
- **NUL-byte serialization distinction:** Because `"lody-e2ee/machine-summary/v2\0"` is element `0` **inside** `JSON.stringify([...])`, `JSON.stringify` serializes `\0` as the 6-character ASCII JSON escape `\u0000` (`5c 75 30 30 30 30`), NOT a raw `0x00` byte. By contrast, `machine-offer/v2` and `machine-bootstrap/v2` (§15) prepend the raw domain string ending in a literal `0x00` byte **before** `utf8(JSON.stringify([...]))`. Both existing byte layouts are normative and MUST be preserved verbatim.

- **Pasted command and claim MAC:** the pasted command is the unpadded base64url of the offer's JSON object. The object also carries `claimSecret` (64 lowercase hex, `32 B` random), which is outside the signature and is never sent to the relay. The machine returns `claimMac` with its material:
  ```text
  materialDigestHex = hex(SHA-256(utf8(JSON.stringify([
    material.version, material.pairingSessionId, material.machineId, material.deviceId,
    material.possessionEvidenceHex, material.credentialHash, material.bindingSignature, material.protection,
  ]))))
  claimMac = hex(HMAC-SHA256(claimSecret,
    "lody-e2ee/remote-machine-claim-mac/v1\0" || pairingSessionId || 0x00 || genesisHash || 0x00 || materialDigestHex))
  ```
  All values are UTF-8 text except the raw `claimSecret` key. The approving device shows the summary and signs the first admission only after this MAC verifies; otherwise it fails with `pairing_mac_invalid`. An admission request it already signed may be resumed without the MAC.

### 16.2 Same-Machine Handoff (`/e2ee/pairing` Local Socket, `version: 2`)

Carried over the same-user local control socket (never through the server):
- **`prepare` request**: `{ version: 2, type: "prepare", machineId, accountId, workspaceId, genesisHash(64 hex), approverDeviceId(64 hex), approverSigningPublicKey(194 hex), checkpointPosition(uint), checkpointHash(64 hex), membershipId(32 hex), pairingSessionId(32 hex) }`. Drops `genesisRecordHex`.
- **`prepare` response** (also used as `material` in `RemoteMachineStatus`): `{ ok: true, version: 2, type: "prepare", machineId, pairingSessionId(32 hex), deviceId(64 hex), possessionEvidenceHex(<= 32768 hex chars), credentialHash(64 hex), bindingSignature(192 hex), protection: "os-keystore" | "file" }`. The approving device extracts `KeyBundle` from `possessionEvidenceHex`, verifies both evidence signatures and `deviceId`, and computes `possessionDigest`.
- **Other replies**: `prepare` may return `{ ok: true, type: "prepare-superseded", machineId, pairingSessionId(32 hex) }`; `activate` returns `{ ok: true, type: "activate" }`; a failure is `{ ok: false, error }`.
- **`activate` request**: `{ version: 2, type: "activate", machineId, accountId, workspaceId, genesisHash(64 hex), approverDeviceId(64 hex), approverSigningPublicKey(194 hex), checkpointPosition(uint), checkpointHash(64 hex), pairingSessionId(32 hex), machineDeviceId(64 hex) }`.
- **Anchor rule for `activate`'s checkpoint fields and relationship to remote machine pairing (§16.1):**
  - *Distinct transport paths:* Same-machine pairing (§16.2) uses the local socket (`prepare` → `activate`); remote machine pairing (§16.1) uses pasted `RemoteMachineOffer` commands and never sends a local `activate` request.
  - *Trade-off for `activate`'s `(checkpointPosition, checkpointHash)`:* **(1) Echo `prepare`'s anchor and verify equality (Recommended)** vs **(2) Carry the desktop's latest checkpoint as an advisory hint that the CLI ignores**. Option (2) invites an implementation bug where a CLI jumps past its own `tag 4` admission record if a checkpoint landed between `prepare` and `activate`.
  - *Normative rule:* `prepare` pins the CLI's join anchor `(checkpointPosition, checkpointHash)` for `pairingSessionId` (guaranteed at or before `tag 4` admission). `activate` MUST echo that exact `(checkpointPosition, checkpointHash)` (consistent with its other echoed binding fields `genesisHash`, `approverDeviceId`, `approverSigningPublicKey`, and `pairingSessionId`). The CLI MUST verify `activate.checkpointPosition == prepared.checkpointPosition` and `activate.checkpointHash == prepared.checkpointHash` (rejecting mismatches) and replay from that pinned `prepare` anchor to its own `tag 4` admission.
  - *Unified invariant with §16.1:* Across both same-machine (§16.2) and remote (§16.1) pairing, the machine ALWAYS retains the anchor from the pairing's initial step (`prepare` for same-machine; the first `RemoteMachineOffer` command for remote, even when another personal device of the same member finishes an interrupted pairing with a newer command) and never advances its join anchor past its `tag 4` admission before verifying it.

---

## 17. Account Pairing (Request Rows and Approval MAC)

The 16-byte pairing secret `S`, 28-character Crockford base32 pairing string (`lody-e2ee/pair-check/v1\0`), and HKDF-SHA-256 key derivation (`salt = "lody-e2ee/pair/v1\0"`, labels `"lookup"` 16 B, `"request-mac"` 32 B, `"approval-mac"` 32 B) are unchanged. The automatic P-256 comparison exchange (`lody-e2ee/automatic-pairing/v1`) is retired.

### 17.1 Request (`lody-e2ee/pair-request/v2`)

Canonical DAG-CBOR 7-tuple (max encoded bytes raised from `1 MiB` to `2 MiB` = `2,097,152 B` to cover up to `64` workspaces × up to `16 KiB` evidence):

```text
PairingRequestV2 = [
  "lody-e2ee/pair-request/v2",
  account,    // tstr (1..256; see the length note below)
  lookupId,   // bstr(16)
  direction,  // tstr ("requester-shows" | "approver-shows")
  deviceName, // tstr (1..128)
  expiresAt,  // uint (Unix UTC ms)
  rows,       // array(1..64), sorted strictly ascending by genesis(32)
]

PairingRequestRowV2 = [
  genesis,            // bstr(32)
  possessionEvidence, // bstr(1..16384): canonical CBOR Evidence (§5.3, possess/v3)
  credentialHash,     // bstr(32)
]
```

- Rows drop `signingPublicKey` and `encryptionPublicKey` because `possessionEvidence` already carries `KeyBundle` and `targetMembershipId` (treated as unconfirmed until admission verifies).
- **Length unit of `account` and `deviceName`:** the TypeScript codec counts UTF-16 code units; the Rust codec counts UTF-8 bytes. *Known gap:* a non-ASCII `deviceName` of more than 128 UTF-8 bytes can pass the first and fail the second.
- `requestTag` (`32 B`) = `HMAC-SHA256(requestKey, encodeDagCbor(PairingRequestV2))`.
- `requestDigest` (`32 B`) = `SHA-256(encodeDagCbor(PairingRequestV2))`.

### 17.2 Approval (`lody-e2ee/pair-approval/v2`)

Canonical DAG-CBOR 4-tuple (drops `invitationDigest`; snapshot invitations are retired):

```text
PairingApprovalV2 = [
  "lody-e2ee/pair-approval/v2",
  requestDigest,    // bstr(32)
  approverDeviceId, // bstr(32)
  rows,             // array(1..64), sorted strictly ascending by genesis(32)
]

PairingApprovalRowV2 = [
  genesis,             // bstr(32)
  admissionRecordHash, // bstr(32): recordHash of the tag 4 admission record A appended
]
```

- **Multi-workspace `approverDeviceId` rule**: because an approving physical device holds an independent key set (and therefore a distinct `deviceId`) per workspace, `approverDeviceId` in `PairingApprovalV2` is the approving device's `deviceId` for the **first row after sorting `rows` strictly ascending by `genesis(32)`** (matching existing multi-workspace pairing behavior). Each individual workspace's actual approving device is bound by that row's `admissionRecordHash` in that workspace's verified ledger. *(Required test vector: a 2-workspace approval where workspace 1 and workspace 2 have distinct `approverDeviceId`s.)*
- **Anchor derivation from `admissionRecordHash`:** Because `PairingApprovalV2` authenticates `(genesis, admissionRecordHash)` without a checkpoint field, the joining device uses any server-provided locator hint only as an untrusted index, fetches the admission record and preceding records back to the nearest `tag 13` checkpoint (or genesis at `0`), verifies `recordHash == admissionRecordHash`, walks `previousHash` strictly backward to that `tag 13` (or genesis), adopts its `stateDigest` (or replays from genesis when `p == 0`), and computes the §7.2 snapshot download budget using the unified position `p = parentPosition + 1 = checkpointPosition` as `B = (p + 1) * 4,096 B`.
- `approvalTag` (`32 B`) = `HMAC-SHA256(approvalKey, encodeDagCbor(PairingApprovalV2))`.

---

## 18. Member-Invitation Offers and Machine-Sharing Policy Frames

### 18.1 Member-Invitation Offer (`version: 2`) and Join Key Package (`version: 2`)

- **Offer body** (canonical CBOR ledger subset, 8 elements):
  ```text
  MemberOfferBodyV2 = [
    genesisHash,        // bstr(32)
    workspaceIdUtf8,    // bstr(1..128)
    endorserDeviceId,   // bstr(32)
    token,              // bstr(32)
    mode,               // uint (1 = email, 2 = link)
    expiresAt,          // uint (Unix UTC ms)
    checkpointPosition, // uint (0 or 129 * k)
    checkpointHash,     // bstr(32) (genesisHash when checkpointPosition == 0)
  ]
  ```
- **Composite signature**: `controlSignature` (`3,405 B`, `6,810` hex chars, §2.3) with `ctx = "lody-e2ee/member-offer/v2\0"` and `M = encodeCbor(MemberOfferBodyV2)`.
- **Link transport**: shared links carry the offer fields *without* `signature` and without `genesisRecordHex` (keeping links compact). The signed offer with its composite signature is retained off-link for approving-device checks (automatic admission remains deferred post-GA).
- **Member-join key package (`version: 2`)** — drops the outer hex layer (single UTF-8 JSON object, `<= 40,960 B`):
  ```json
  {
    "version": 2,
    "evidenceHex": "<lowercase hex of canonical CBOR join-evidence/v1 Evidence, <= 32768 chars>",
    "credentialHash": "<64 lowercase hex chars>",
    "bindingSignature": "<192 lowercase hex chars (96 B ECDSA-P384)>"
  }
  ```
  - **`bindingSignature` input:** Computed under `lody-e2ee/device-credential-binding/v2\0` (§15) using the joining device's P-384 device key, with `pairingSessionId(16)` set to the `16`-byte `requestId` from `join-evidence/v1` (§5.2) (`genesis(32) || requestId(16) || deviceId(32) || credentialHash(32)`).

### 18.2 Machine-Sharing Policy Frame (`v4`)

- **Outer frame**: Content Frame v1 (§11) with `purpose = 'doc-update'`, `docEpoch = 0`, `additionalData = "lody-e2ee/machine-sharing/v4\0"`, and resource:
  ```text
  machine-access:<unpadded-base64url(machineIdUtf8)>:<ownerMembershipIdHex>:<generationDeviceIdHex>
  ```
  - Outer device signature (`96 B` ECDSA-P384) is checked by the hosted backend without decrypting.
  - Maximum complete frame size: `269,487 B` (`256 KiB` policy + `7,168 B` bundle/signature/CBOR headroom + `175 B` content v1 overhead).
- **Sealed plaintext** (separate outer CBOR profile in §1.1: `MAX_BYTES = 269,312`, `MAX_DEPTH = 8`, `MAX_ARRAY_LENGTH = 32`, `MAX_BSTR_BYTES = 262,144` — never widens the ledger CBOR profile):
  ```text
  MachineSharingPlaintextV4 = [
    policyBytes,        // bstr(<= 262,144): canonical CBOR encoded MachineSharingPolicyV4
    signerKeyBundle,    // KeyBundle (4-element array, §3.1)
    compositeSignature, // bstr(3405): composite control signature (§2.3)
  ]
  ```
  - `compositeSignature` signs `M = policyBytes` with `ctx = "lody-e2ee/machine-sharing/v4\0"` using `signerKeyBundle[0]`.
  - `policyBytes` uses the separate inner machine-sharing CBOR profile (§1.1: `MAX_BYTES = 262,144`, `MAX_DEPTH = 8`, `MAX_ARRAY_LENGTH = 4,096`, `MAX_BSTR_BYTES = 256`) and keeps the exact 15-element v3 CBOR tuple with `policyVersion = 4`, `signer` = `signerDeviceId(32)`, and `generation` = `generationDeviceId(32)`:
    ```text
    MachineSharingPolicyV4 = [
      4,                  // [0]  policyVersion = 4
      1,                  // [1]  policyPurpose = 1
      workspaceIdUtf8,    // [2]  bstr(1..256)
      genesis,            // [3]  bstr(32)
      machineIdUtf8,      // [4]  bstr(1..256)
      ownerMembershipId,  // [5]  bstr(16)
      revision,           // [6]  uint (>= 1)
      previousDigest,     // [7]  null (revision == 1) | bstr(32) (SHA-256 of previous complete frame)
      sharedWithTeam,     // [8]  bool
      projects,           // [9]  array(0..4096) of bstr(1..256), strictly sorted bytewise
      signerDeviceId,     // [10] bstr(32)
      issuedAt,           // [11] uint (Unix UTC ms, descriptive)
      requestId,          // [12] bstr(16)
      generationDeviceId, // [13] bstr(32)
      sessions,           // [14] array(0..4096) of [sessionIdUtf8, audience, 1]
    ]
    ```
    - **`projects` (`[9]`) sorting and deduplication**: each element is a `bstr(1..256)` UTF-8 project ID, sorted **strictly ascending by raw unsigned bytewise lexicographic order** with no duplicates.
    - **`sessions` (`[14]`) sorting and deduplication** (`packages/e2ee-core/src/internal/machine-sharing.ts` `sessionSet`): each element is `[sessionIdUtf8(bstr 1..256), audience, 1]`, where `audience` is `0` (`team`) or `userIdUtf8` (`bstr 1..256`). Compute each row's full composite ASCII hex sort key `hex(sessionIdUtf8) + ":" + (audience === 0 ? "0" : "1" + hex(userIdUtf8))` and compare keys by ASCII code-unit order (`a < b`). Rows MUST be strictly ascending under this composite key with no duplicates. For example, under `team` (`0`), session ID `"aa"` (`"6161:0"`) sorts **before** `"a"` (`"61:0"`) because `'6' (0x36) < ':' (0x3a)`. *(Unlike `projects`, `sessions` uses this composite ASCII hex sort key rather than raw bytewise order.)*
- **Receiver verification order** (all binding, signer-equality, and version checks MUST run **before** composite signature verification, preserving `readPolicyFrame` / `openMachineSharingPolicy` invariants so an old generation's policy can never authorize a re-paired generation):
  1. Verify `machineGeneration` against the current verified ledger (`requireMachineSharingGeneration`: active machine binding matches `binding.machineId`, `binding.ownerMembershipId`, and `binding.generation`).
  2. Compute `digest = SHA-256(frame)` and require `digest == expectedHead.digest`.
  3. Open Content Frame v1 under `machineSharingContentScope(binding, epoch)` and `additionalData = "lody-e2ee/machine-sharing/v4\0"` (authenticating outer device signature and AEAD tag).
  4. Decode outer `MachineSharingPlaintextV4` and inner `MachineSharingPolicyV4`.
  5. **Binding, signer, and version checks**:
     - `sameBinding(policy, binding)`: `workspaceId`, `genesisHash`, `machineId`, `ownerMembershipId`, and `generation` in `policy` MUST equal the receiver's verified ledger/binding values.
     - `policy.signerDeviceId == opened.header.signerDeviceId` (inner signer MUST equal outer frame signer) AND `opened.author.memberInstance == policy.ownerMembershipId`.
     - `policy.revision == expectedHead.revision`; if a local `previous` high-water pin exists, require `policy.revision >= previous.revision` and `(policy.revision == previous.revision) => (digest == previous.digest)`.
  6. **Composite trust-root check**: validate `signerKeyBundle` (§3.1), recompute `signerDeviceId = deviceId(signerKeyBundle)` (§3.2), require `signerDeviceId == policy.signerDeviceId`, verify `signerDeviceId` exists in verified `deviceHistory` as a `personal` device of `ownerMembershipId` (valid even after revocation), verify `owner` is active and not `guest`, and verify `compositeSignature` over `policyBytes` with `ctx = "lody-e2ee/machine-sharing/v4\0"`.
- **Coverage:** the TypeScript code follows this verification order. The order does not describe the optional Rust daemon yet.

---

## 19. X-Wing Sealed Box, `rpc-secret` v2, and Session-Share Delivery v2 (S1)

These formats (implemented in LodyAI/Lody#3795) move `rpc-secret` and session-share delivery from P-256 ECDH / RSA-2048 OAEP to post-quantum hybrid X-Wing HPKE. The `rpc-secret` P-256 v1 format is removed; the wire labels keep `v2`.

### 19.1 X-Wing Sealed Box (`@lody/e2ee-core/protocol`)

Single-shot, anonymous-sender sealed box for arbitrary-length plaintext. X-Wing HPKE wrapping/unwrapping of the one-time 32-byte content key `K` runs in WebAssembly, while the payload ChaCha20-Poly1305 runs in JavaScript (`@noble/ciphers/chacha.js`); when working WebAssembly is unavailable, the entire v2 sealed box fails closed as `unavailable` (no pure-JavaScript fallback for X-Wing). This describes the TypeScript package; the Rust clients and the Rust CLI run both layers natively.
- Recipient key: random `32 B` `seed` → `1,216 B` X-Wing `publicKey` (ML-KEM-768 `1,184 B` || X25519 `32 B`).
- Wire layout (`1,184 B` fixed overhead):
  ```text
  XWingSealedBox =
    enc(1120)          // RFC 9180 HPKE Base encapsulated key (X-Wing 0x647A)
    || wrappedKey(48)  // HPKE-sealed fresh 32-byte random CEK K (32 B + 16 B tag)
    || ciphertext      // ChaCha20-Poly1305(K, nonce=0x00*12, aad, plaintext) (len + 16 B tag)
  ```
- Both the HPKE wrap (X-Wing `0x647A` / HKDF-SHA-256 / ChaCha20Poly1305 under `info` and `aad`) and the payload AEAD (ChaCha20-Poly1305 under single-use `K`, 12 zero-byte nonce, and the same `aad`) bind `aad`.

### 19.2 `rpc-secret` v2

JSON objects with unpadded base64url strings (`^[A-Za-z0-9_-]+$`):
- **Public key**:
  ```json
  {
    "type": "rpc-secret-public-key-v2",
    "algorithm": "XWING-HPKE-CHACHA20POLY1305",
    "keyId": "<1..128 base64url chars>",
    "publicKey": "<1622 base64url chars (1216 B X-Wing public key)>"
  }
  ```
- **Envelope**:
  ```json
  {
    "type": "rpc-secret-envelope-v2",
    "algorithm": "XWING-HPKE-CHACHA20POLY1305",
    "keyId": "<1..128 base64url chars>",
    "sealed": "<base64url(XWingSealedBox over UTF-8 secret), see limits below>"
  }
  ```
- **`sealed` length limits** (`LodyAI/Lody#3795` at `818b51849`; v2 `sealed` is NOT constrained by the shared 16,384-char base64url validator):
  - **Default (`packages/shared/src/rpc-secret.ts`)**: `1,579..17,984` base64url chars (`16,384 + 1,600`).
  - **Automation encrypted responses (`packages/shared/src/automations/control.ts`)**: dedicated override raising the maximum to `67,136` base64url chars (`65,536 + 1,600`).
  - **Sorbet control results (`packages/shared/src/local-machine-rpc.ts`)**: at most `525,888` (`524,288 + 1,600`).
  - **Git host control (`packages/shared/src/git-host.ts`)**: requests at most `132,672` (`131,072 + 1,600`), results at most `4,195,904` (`4,194,304 + 1,600`).
  - **Agent configuration control (`packages/shared/src/agent-config-control.ts`)**: at most `8,388,608` (8 MiB, with no added overhead).
- **HPKE `info`**: `lody-machine-rpc-secret/v2\0` (UTF-8).
- **AAD** (HPKE and payload AEAD): UTF-8 `rpc-secret-envelope-v2\0<keyId>\0<context>`, binding the version label, `keyId`, and the call site's context string.
- **Negotiation and direction rules** (proposal §12):
  - Machines advertise `rpcSecretV2: 1`. A client uses `rpc-secret` only toward a machine that advertises it and only with a working X-Wing implementation. Without that advertisement it fails with `rpc_secret_peer_unsupported` ("Update Lody on that machine"); a TypeScript client without WebAssembly fails with `e2ee_wasm_unavailable`. It sends nothing in either case. `machine/acp-authenticate/start` and `machine/sorbet-control/prepare` MUST send `rpcSecretVersion: 2`; a machine refuses either without it with `rpc_secret_peer_unsupported`.
  - Requests encrypt to the machine's issued public key; responses encrypt to the caller's `responseKey`; a business request is never retried under the other version.
  - Encrypted workspaces (`machine/acp-interaction`, `e2eeAcpInteraction: 2`) use the same format on both sides.

### 19.3 Session-Share Delivery v2

- **Public key**: `2,432` lowercase hex chars (`1,216 B` X-Wing public key), the only delivery key a TypeScript CLI's share request carries. Version 1 (RSA-2048 OAEP) is retired: approvers refuse a request without the X-Wing key or without WebAssembly instead of falling back, and the TypeScript CLI never opens a v1 envelope, so the server cannot downgrade delivery to it. Approvers never seal v1. This paragraph does not describe the optional Rust daemon yet. The hosted-issued automation and preview `responseKey` is an X-Wing key.
- **Envelope** (JSON):
  ```json
  {
    "version": 2,
    "origin": "<URL, <= 2048 chars>",
    "sealed": "<2496 lowercase hex chars (1248 B XWingSealedBox)>"
  }
  ```
  sealing the 64-character lowercase hex reader secret (`1,184 B` overhead + `64 B` UTF-8 secret = `1,248 B`).
- **HPKE `info`**: `lody-share-delivery/v2\0` (UTF-8).
- **AAD** (HPKE and payload AEAD): UTF-8 `JSON.stringify(["lody-share-delivery-v2", shareRequestId, origin])`, where `shareRequestId` is the server confirmation record ID (named `requestId` on the confirmation UI object; CLI passes `outcome.shareRequestId` on decrypt) — distinct from the caller's retry idempotency key `requestId`. *(Required test vector: use distinct values for `shareRequestId` and the caller retry `requestId`.)*

---

## 20. Complete Domain-String Registry (Parts A & B)

| Domain string (ASCII + `\0` unless noted) | Part | Purpose |
| --- | --- | --- |
| `lody-e2ee/key/control-ml-dsa-65/v1\0` | A | HKDF-SHA-512 info for ML-DSA-65 seed $\xi$ (32 B) |
| `lody-e2ee/key/control-p384/v1\0` | A | HKDF-SHA-512 info for control P-384 scalar bytes (56 B) |
| `lody-e2ee/key/device-p384/v1\0` | A | HKDF-SHA-512 info for device P-384 scalar bytes (56 B) |
| `lody-e2ee/device-id/v1\0` | A | SHA-256 prefix for `deviceId` |
| `lody-e2ee/sig/v2\0` | A | Composite signature `ctx` for ledger record body |
| `lody-e2ee/rec/v2\0` | A | SHA-256 prefix for ledger record hash (body only) |
| `lody-e2ee/join-evidence/v1\0` | A | Dual-signature domain for tag 1 member admission evidence |
| `lody-e2ee/possess/v3\0` | A | Dual-signature domain for tag 4 device admission evidence |
| `lody-e2ee/possess-cloud/v1\0` | A | Dual-signature domain for tag 14 cloud-machine admission evidence |
| `lody-e2ee/possess-evidence/v1\0` | A | SHA-256 prefix for `possessionDigest` |
| `lody-e2ee/state-digest/v1\0` | A | SHA-256 prefix for canonical authorization-state digest |
| `lody-e2ee/snapshot-chunk/v1\0` | A | SHA-256 prefix for snapshot v7 chunk digest |
| `lody-e2ee/client-custody/v1\0` | A | Client custody AAD domain (6-purpose set) |
| `lody-e2ee/local-device/v2\0` | A | Node custody local-device AAD domain (112 B body) |
| `lody-e2ee/epoch-key/v1\0` | A | Epoch key commitment (unchanged) |
| `lody-e2ee/epoch-history/v1\0` | A | Epoch history packet AAD (unchanged) |
| `lody-e2ee/epoch-abandon-history/v1\0` | A | Tag 11 abandonment history packet AAD (unchanged) |
| `lody-e2ee/recovery-credential/v2\0` | A | Recovery R credential HKDF info (unchanged) |
| `lody-content-hkdf/v1\0` | B | Content frame v1 HKDF-SHA-256 salt |
| `lody-document-key/v1\0` | B | Document purpose (`1, 2, 3, 4, 10`) HKDF info prefix |
| `lody-content-key/v1\0` | B | Non-document purpose (`5, 6, 7, 8, 9, 11`) HKDF info prefix |
| `lody-content-aad/v1\0` | B | Unbound content frame v1 AEAD AAD prefix |
| `lody-content-aad-bound/v1\0` | B | Bound content frame v1 AEAD AAD prefix |
| `lody-content-signature/v1\0` | B | Unbound content frame v1 signature prefix |
| `lody-content-signature-bound/v1\0` | B | Bound content frame v1 signature prefix |
| `lody-e2ee/hpke-epoch/v2\0` | B | Epoch-key HPKE info (unchanged) |
| `lody-e2ee/epoch-env/v3\0` | B | Epoch-key envelope outer device signature prefix |
| `lody-e2ee/execution-intent/v2\0` | B | Execution intent v2 & schedule declaration signature prefix |
| `lody-e2ee/epoch-staging-request/v2\0` | B | Epoch staging request signature prefix |
| `lody-e2ee/key-installed/v2\0` | B | Installation report signature prefix |
| `lody-e2ee/device-credential-binding/v2\0` | B | Device credential binding signature prefix |
| `lody-e2ee/machine-offer/v2\0` | B | Remote machine pairing offer signature prefix |
| `lody-e2ee/machine-summary/v2\0` | B | Machine pairing confirmation summary SHA-256 tag |
| `lody-e2ee/machine-bootstrap/v2\0` | B | Machine bootstrap record signature prefix |
| `lody-e2ee/fork-resolution/v1\0` | B | Fork-claim resolution device signature prefix |
| `lody-e2ee/pair-check/v1\0` | B | Pairing string checksum SHA-256 prefix (unchanged) |
| `lody-e2ee/pair/v1\0` | B | Account pairing HKDF-SHA-256 salt (unchanged) |
| `lody-e2ee/pair-request/v2` *(CBOR `tstr`, no NUL)* | B | Account pairing request v2 tuple tag |
| `lody-e2ee/pair-approval/v2` *(CBOR `tstr`, no NUL)* | B | Account pairing approval v2 tuple tag |
| `lody-e2ee/member-offer/v2\0` | B | Member-invitation offer composite signature `ctx` |
| `lody-e2ee/machine-sharing/v4\0` | B | Machine-sharing policy frame `additionalData` & composite signature `ctx` |
| `lody-e2ee/local-epoch-key/v1\0` | A | Bound inner plaintext prefix for `installed-epoch-key` custody payload |
| `lody-e2ee/local-epoch-candidate/v1\0` | A | Bound inner plaintext prefix for `rotation-candidate` custody payload |
| `lody-machine-rpc-secret/v2\0` | B | `rpc-secret` v2 X-Wing sealed-box HPKE `info` |
| `lody-share-delivery/v2\0` | B | Session-share delivery v2 X-Wing sealed-box HPKE `info` |
| `lody-notification/v1\0` | B | Notification frame `additionalData` prefix (§12.1) |
| `lody-e2ee/remote-machine-claim-mac/v1\0` | B | Remote machine pairing claim MAC message prefix (§16.1) |
| `lody-e2ee/member-join-request-mac/v1\0` | B | HMAC-SHA-256 message prefix binding a member key package to an invitation link's `#fragment` secret |
| `lody-e2ee/member-join-request/v1\0` | B | SHA-256 prefix deriving a link invitation's `requestId` |
| `lody-e2ee/member-join-request/email/v1\0` | B | SHA-256 prefix deriving an email invitation's `requestId` |
| `lody-e2ee/safety-number/v1\0` | B | SHA-256 prefix of the displayed safety number |
| `lody-e2ee/desktop-custody/v1\0` | A | Node custody sealed-blob header (§10.2) |
| `lody-e2ee/local-device-credential/v1\0` | A | Node custody device-credential context (§10.2) |
| `lody-e2ee/vault-v1/<purpose>\0` | A | Recovery vault key-derivation label ([recovery vault](recovery-vault.md)) |
| `lody-e2ee/vault-v1/prf-input\0` | A | Recovery vault passkey PRF input |
| `loro-streams-crdt-payload-protection/v2\0` | B | Streams SDK payload-protection binding (defined by the SDK, checked by the content codec) |

The table lists the domains of exchanged and persisted formats. These labels also exist in the code:

- **Identifier derivation** (SHA-256 prefixes, computed and compared only by the deriving side): `lody-e2ee/local-epoch-delivery/v0`, `lody-e2ee/local-distribution-task/v0:`, `lody-e2ee/account-pairing-session/v1\0`, `lody-e2ee/member-submit-receipt/v1\0`, `lody-e2ee/creation-installation/v1\0`, `lody-e2ee/recovery-personal-join/v1\0`, and, in the Rust client, `lody-e2ee/member-mailbox-id/v1\0` and `lody-e2ee/machine-mailbox-id/v1\0`.
- **Platform key wrapping and self-checks:** `lody-e2ee/client-custody/key-probe/v1`, `lody-e2ee/client-custody/probe/v1\0`, `lody-e2ee/keystore-probe/v1\0`, `lody-e2ee/mobile-kek/v1\0`, `lody-mobile-custody/v1\0`, `lody-kek-scope/v1`, `lody/desktop-host/kek/v1`, `lody/desktop-host/daemon-cli-key/v1`, `lody-client/host-kek-wrap/v1\0`, `lody-e2ee/machine-subkek/v1\0`, `lody-e2ee/machine-kek-wrap/v1\0`, `lody-e2ee/custody-state/<name>/v1` and `lody/namespace-at-rest-key/v1\0`.
- **JSON context labels** (first element of an AAD, context or hash-input array): `lody-encrypted-attachment-v1`, `lody-share-delivery-v2`, `lody-e2ee-acp-input-v1`, `lody-e2ee-acp-response-v1`, `lody-e2ee-agent-config-operation-v1`, `lody-e2ee-agent-config-outcome-v1`, `lody-e2ee-sorbet-secret-v2` (Rust CLI only), `lody-e2ee/client-credential-pin/v1\0`, and `lody-e2ee-recovery-file/v2` and `lody-e2ee-recovery-bundle-v1` for the password-encrypted recovery files of the iOS app and the Rust client; and the hash prefix `lody-session-share-access-v1:` of a session-share reader secret.
- **Retired:** the v0 content domains remain only in the shared Rust library (§11), and `lody-e2ee-machine-offer-v1` only in the schema that reads old remote-pairing rows. This list does not name every retired label.

The native iOS and Android apps also seal local caches and notification subkeys under their own local labels, which this registry does not list.

---

## 21. Settled Format Decisions (Parts A & B)

All 14 layout choices below are settled under owner delegation for the v1 pre-freeze format baseline (alongside the three vector clarifications in §2.1, §2.3, and §2.4: 185-byte RFC 5915 P-384 PKCS#8, `len(ctx) <= 255` accepted and `len(ctx) > 255` rejected without truncation, and production hedged/randomized low-S signing vs deterministic test vectors):

1. **Genesis `recordVersion = 2` (§1.3, §4.2)**: `recordVersion = 2` matches Record v2, `sig/v2`, and `rec/v2`, failing old dev records with `unknown-version` rather than `canonical`. The frozen baseline remains named "ledger v1 baseline".
2. **`transportPublicKey` validation in `KeyBundle` (§3.1)**: Strict Ed25519 validation (exact 32 bytes, canonical decodable point, not small order, torsion-free), the same check envelopes and iroh apply, so an admitted transport key is never unusable on those paths.
3. **Component key digests (§3.3)**: Bare `SHA-256(componentBytes)` for all five component keys (matching existing `encryptionKeyDigest`), with `controlP384` and `signingP384` sharing one P-384 uniqueness set.
4. **Genesis 6-tuple omitting redundant `deviceId` (§4.2)**: `[2, 1, creatorKeyBundle, userId, membershipId, epochCommitment]`, deriving `deviceId` from `creatorKeyBundle`.
5. **Possession evidence field order (§5.2, §5.3, §5.4)**: `join-evidence/v1` = `[genesis, requestId, userId, keyBundle, expiresAt]`; `possess/v3` = `[genesis, targetMembershipId, kind, keyBundle]` (+ `machineId` at index 4 for machines); `possess-cloud/v1` = `[genesis, keyBundle, machineId]`.
6. **Snapshot v7 chunk manifest (§7.2)**: `SnapshotManifestV7` with per-chunk digests under `lody-e2ee/snapshot-chunk/v1\0`.
7. **Retained local state v7 integrity check (§8.2)**: Reuses canonical `stateDigest` (§6) for restore integrity checking.
8. **Recovery package `formatVersion: 2` field names (§9)**: Renamed `signingPublic` / `signingPrivate` to `transportPublic` (32 B) / `transportPrivate` (48 B RFC 8410 PKCS#8) for consistency with `transport-private-key`, alongside `signatureSeed` (32 B) and `deviceId` (64 hex chars) cross-checked on import.
9. **Custody purposes and Node custody AAD (§10)**: Renamed client custody `signing-private-key` → `transport-private-key` (alongside new `signature-seed`); bumped Node custody local-device AAD to `lody-e2ee/local-device/v2\0` for the 112-byte body and `deviceId` binding.
10. **Execution intent v2 signing-input placement of ledger claim (§14.1)**: `ledgerPosition(u64be) || ledgerHead(32)` appended immediately after `contentDigest(32)`.
11. **Machine offer/summary/bootstrap domain normalization (§15, §16.1)**: Normalized `lody-e2ee-machine-{offer,summary,bootstrap}-v1` to `lody-e2ee/machine-{offer,summary,bootstrap}/v2\0`.
12. **Account pairing v2 max request bytes (§17.1)**: Raised `MAX_ENCODED_BYTES` from `1 MiB` to `2 MiB` for 64 workspaces × up to 16 KiB evidence.
13. **Member-invitation offer v2 checkpoint fields (§18.1)**: Fixed 8-element `MemberOfferBodyV2` including `checkpointPosition` and `checkpointHash` (`0` / `genesisHash` when unpinned) for both `email` and `link` modes.
14. **Machine-sharing policy frame v4 headroom (§18.2)**: Maximum complete frame size `269,487 B`, `policyVersion = 4`, domain `lody-e2ee/machine-sharing/v4\0`.

---

## Evidence

- Proposal: [post-quantum signatures and checkpointed ledger](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md)
- Cloud-machine registry (§4.8, Track 1 of the scoped cloud-machines proposal): PR #3807
- Whitepaper and companion Specs: [whitepaper 0.21](whitepaper.md), [foundations](../e2ee-foundations.md), [control-plane availability](control-plane-availability.md), [recovery vault](recovery-vault.md), [client custody](client-custody.md), [checkpoint joins](snapshot-join.md), [machine sharing](machine-sharing.md), [Roost stream format](../roost-streams-format.md)
- Inspected v0/pre-0.21 implementation: `packages/e2ee-core/src/internal/foundation/{cbor,bytes,content-format,execution-intent,device-credential-binding}.ts`, `packages/e2ee-core/src/internal/ledger/{records,policy,replay,snapshot-codec,machine-id}.ts`, `packages/e2ee-core/src/internal/keys/{envelope,staging,reports}.ts`, `packages/e2ee-core/src/internal/crypto/hpke.ts`, `packages/e2ee-core/src/internal/pairing/index.ts`, `packages/e2ee-core/src/internal/machine-sharing.ts`, `packages/e2ee-core/src/internal/recovery/{identity,vault,crypto}.ts`, `packages/e2ee-core/src/host/staging.ts`, `packages/e2ee-core/src/services/client-custody.ts`, `packages/e2ee-core/src/adapters/node-custody/index.ts`, `packages/e2ee-client/src/member.ts`, `packages/loro-streams-rpc/src/e2ee-wire.ts`, `packages/shared/src/{e2ee-execution-intent,e2ee-remote-pairing,e2ee-local-pairing}.ts`, `apps/cli/src/lib/e2ee/workspace-legacy.ts`
- Validation status: draft specification; implemented in `packages/e2ee-core` and checked against the independent vectors in `packages/e2ee-core/test/`.
