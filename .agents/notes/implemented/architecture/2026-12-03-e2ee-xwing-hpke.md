# Post-quantum hybrid X-Wing HPKE for E2EE epoch envelopes

Date: 2026-12-03
Status: implemented
Translation: current
Supersedes: [2026-10-11-e2ee-hpke-primitive](../../archived/architecture/2026-10-11-e2ee-hpke-primitive.md)

[中文](2026-12-03-e2ee-xwing-hpke.zh.md)

## Abstract

Classical X25519 epoch-key envelopes are exposed to harvest-now-decrypt-later attacks because a single recovered epoch key unlocks all retained history through the ledger's history packages, and no production E2EE workspaces exist yet. Lody switches its fixed HPKE suite before production format freeze to hybrid post-quantum X-Wing (`0x647A`, ML-KEM-768 + X25519) using a compiled Rust WebAssembly module (`hpke 0.15` + RustCrypto `x-wing`/`ml-kem`/`x25519-dalek` with `XWingRejectNonContrib`) and a pure-JS `@noble/post-quantum` fallback when WebAssembly is unavailable, while keeping Ed25519 signatures unchanged. The same pre-freeze change records a fixed `suiteId = 1` in genesis, compacts Snapshot/retained state v6 to retain raw 1,216-byte X-Wing keys only for active devices, and decouples recovery device R's service access credential from its Ed25519 seed. Private hosted backend size limits live outside this public repository, WebKit browser verification did not run in this environment, and an external cryptographic audit must cover the new Rust X-Wing crate and JS fallback before production guarantees are claimed.

## Decision

Owner Zixuan Chen (zxch3n) approved switching Lody's fixed HPKE KEM from `DHKEM(X25519)` (`0x0020`) to X-Wing (`0x647A`, `ML-KEM-768` + `X25519`, draft-connolly-cfrg-xwing-kem / draft-ietf-hpke-pq) before production format freeze, keeping a single fixed suite per genesis and retaining Ed25519 signatures:

- **Fixed HPKE suite:** Base mode `(KEM 0x647A / HKDF-SHA256 0x0001 / ChaCha20Poly1305 0x0003)` with `info = lody-e2ee/hpke-epoch/v2\0` and outer Ed25519 signature domain `lody-e2ee/epoch-env/v2\0`. No runtime algorithm negotiation or classical fallback is allowed.
- **Rust→WASM primary engine:** `packages/e2ee-core/wasm/xwing-hpke` pins stable Rust `1.95.0` via `rust-toolchain.toml` and compiles `hpke 0.15.2`, `x-wing 0.1.1` (with `zeroize` enabled, transitively enabling `ml-kem/zeroize`, `module-lattice/zeroize`, and `x25519-dalek/zeroize`), `ml-kem 0.3.4`, `x25519-dalek 3.0.0`, `chacha20poly1305 0.11.0`, and `zeroize 1.9.2` to `wasm32-unknown-unknown` with zero glue code (`wasm-bindgen` omitted), path-remapped reproducible builds (`build.mjs --check`), and raw exports (`xwing_input`, `xwing_output_ptr`, `xwing_pk_ok`, `xwing_derive_pk`, `xwing_seal`, `xwing_open`, `xwing_wipe`). It uses `hpke::kem::XWingRejectNonContrib` so non-contributory X25519 components are rejected consistently across both backends.
- **Pure-JS fallback:** When `WebAssembly` is unavailable or instantiation is blocked (for example, restricted CSP), `@lody/e2ee-core` falls back to `@noble/post-quantum` (`ml_kem768_x25519`) paired with an RFC 9180 Base-mode HPKE implementation over `@noble/hashes` and `@noble/ciphers`, validating ML-KEM-768 public-key encodings (all 12-bit coefficients strictly `< 3329`), rejecting non-contributory X25519 public keys (`u25519` zero/low-order outputs), and passing the same known-answer checks as WASM. A [2026-12-03 proposal](../../proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md) would remove this fallback from clients, which would then fail closed with guidance when WebAssembly is unavailable.
- **Cloudflare Workers entry:** `@lody/e2ee-core/cloudflare` imports the precompiled `wasm/xwing-hpke/xwing_hpke.wasm` alongside `ed25519_strict.wasm` so `workerd` runs both modules without runtime Wasm compilation, and exports `xwingHpkeWasmActive`.
- **Dependency cleanup:** Removed `@hpke/core`, `@hpke/dhkem-x25519`, `@hpke/chacha20poly1305`, and `patches/@hpke__common@1.10.1.patch`; added `@noble/post-quantum` and the vendored Rust crate attributions under `packages/e2ee-core/wasm/xwing-hpke/licenses/`.

## Format and storage changes

Because no production E2EE workspaces exist, all formats remain current-only with no legacy X25519 readers or dual decoders:

- **Key and envelope sizes:** Encryption public keys are 1,216 bytes (`ML-KEM-768 ek` 1,184 B || `X25519 pk` 32 B); private custody material is a 32-byte X-Wing seed (replacing 48-byte PKCS#8 X25519 private keys in Node custody, browser/mobile custody, and recovery packages). HPKE `enc` is 1,120 bytes (`ML-KEM-768 ct` 1,088 B || `X25519 epk` 32 B), `ct` is 48 bytes, envelope overhead is `AAD || enc(1120) || ct(48) || signature(64)` (`1,232` bytes beyond AAD), max mailbox/staging envelope frame size is 2,048 bytes (previously 512 bytes), and canonical ledger CBOR `MAX_BSTR_BYTES` is 2,048 bytes (previously 256 bytes).
- **Genesis 7-tuple:** Genesis record body becomes `[version=1, suiteId=1, signer(32B), userId(32B), membershipId(16B), encryptionPublicKey(1216B), epochCommitment(32B)]`, authenticating the fixed suite at position 0.
- **Snapshot and retained state v6:** Bumped `STATE_VERSION` / `RETAINED_VERSION` / `snapshot-digest` from v5 to v6. To avoid 1,216-byte blowup across revoked historical devices, `DEVICE_ROW` stays 70 bytes by storing `SHA-256(encryptionPublicKey)` (32 bytes) for every historical device (preserving `usedEncKeys` replay prevention), while raw 1,216-byte X-Wing public keys are stored only for active devices in a 10th sorted table (`activeEncryptionKeys`).
- **Recovery device R credential decoupling:** `RecoveryPrivatePackage` carries `encryptionPublic` (1,216 B), `encryptionPrivate` (32 B X-Wing seed), and an independent random 32-byte `credentialSecret`. `deriveRecoveryAccessCredential` computes `HKDF-SHA256(ikm=credentialSecret, salt=genesis, info="lody-e2ee/recovery-credential/v2\0" || membershipId)`, decoupling R's service access credential from its Ed25519 signing seed so future signature algorithm evolution cannot disturb mailbox authentication.
- **Node custody sealed device body:** 80 bytes (`48B Ed25519 PKCS#8 || 32B X-Wing seed`, previously 96 bytes), verified on open with an actual X-Wing HPKE round-trip probe and wiped on close after awaiting active operations.

## Ownership and trust

The primitive retains the ownership boundaries established by the superseded note:

- No public suite, info, or entropy override, identity generator, private-key export, ledger authority, delivery workflow, or background fiber is exposed by the HPKE primitive.
- Returned cryptographic success carries no authorized-envelope brand; callers remain responsible for outer Ed25519 signature verification, current sender/recipient eligibility, epoch commitment checks, async rechecks, and durable installation.
- Device encryption handles stay opaque (`WeakMap`-backed handles in JS/Node/browser custody; shape-compatible objects are rejected), and temporary plaintext, seed, and WASM scratch buffers are wiped in `try/finally` outside `Result.gen` short-circuit regions.
- Finite native/WASM calls remain uninterruptible; scope closure refuses new admissions, waits for admitted operations to settle, then closes handles and wipes owned secrets. JS/WASM linear-memory copies cannot be guaranteed zeroized against a compromised runtime or OS.

## Alternatives considered

- **`@hpke/hybridkem-x-wing` on top of `@hpke/core`:** Upstream marks the X-Wing extension experimental and brings another JS crypto dependency tree rather than unifying on the RustCrypto + `@noble` stack already used in `@lody/e2ee-core`.
- **Pure-JS `@noble/post-quantum` only (no WASM):** Avoids a Rust build, but leaves hot-path KEM operations in JavaScript and diverges from the existing `wasm/ed25519-strict` Rust→WASM pattern. Keeping `@noble/post-quantum` solely as the no-WASM fallback preserves portability (including strict-CSP or non-WASM hosts) while giving primary runtimes a constant-time Rust implementation with explicit `zeroize`.
- **Deferring X-Wing behind crypto-agility placeholders only:** Reduces format breakage later but leaves early production X25519 envelopes permanently exposed to harvest-now-decrypt-later attacks.
- **Migrating signatures to ML-DSA simultaneously:** Rejected for v1 because quantum signature forgery is a real-time threat rather than a harvest-now risk, while ML-DSA keys and signatures (~2.4–3.3 KB each) would significantly enlarge every ledger record, content frame, and iroh/RPC message. Decoupling R's `credentialSecret` and recording `suiteId = 1` in genesis prepares for future signature migration without paying that overhead now. A [later proposal](../../proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md) revisits this: composite ML-DSA-65 + ECDSA-P384 signatures for trust-root objects such as ledger records, and ECDSA-P384 instead of Ed25519 for content frames and other device signatures.

## Verification and limits

- **Cross-implementation vectors and KATs:** `packages/e2ee-core/test/generate-hpke-vector.py` (independent Python `kyber-py` + `cryptography`), `packages/e2ee-core/test/hpke.test.ts`, and `packages/e2ee-core/test/xwing-hpke-wasm.test.ts` pin draft-connolly-cfrg-xwing-kem / draft-ietf-hpke-pq X-Wing KATs, bit-for-bit equality between Rust WASM (`hpke 0.15.2`) and JS fallback (`@noble/post-quantum`), invalid ML-KEM modulus rejection, non-contributory X25519 rejection, and embedded WASM SHA-256 integrity.
- **Regenerated pre-freeze protocol vectors:** `packages/e2ee-core/test/generate-ledger-v1-vector.py`, `generate-ledger-recovery-vector.py`, `generate-pairing-vector.py`, and `generate-recovery-vault-vector.py` regenerate all checked-in JSON fixtures for 7-tuple genesis, 1,216-byte keys, Snapshot v6, and recovery `credentialSecret` / `v2` credentials.
- **End-to-end monorepo coverage:** `@lody/e2ee-core` (including Chromium no-WASM fallback bundle test `test/browser-crypto.test.ts` and browser custody `test/custody.browser.test.ts`), `@lody/shared`, `@lody/e2ee-client`, `@lody/client-e2ee`, `@lody/e2ee-machine-sharing`, `@lody/e2ee-lab`, `@lody/loro-streams-rpc`, `@lody/components`, `@lody/mobile-capacitor`, `lody` (CLI), and `@lody/electron` tests exercise X-Wing key delivery, snapshot compaction/reopen, recovery vault restore, and custody close draining.
- **Remaining limits:**
  - **Private hosted backend:** Convex / gateway envelope size, join-request size, and 1,216-byte key validation limits live outside this public repository and must be updated to match the 2,048-byte envelope / 1,216-byte key bounds before deploying against hosted services.
  - **WebKit browser suite:** Playwright's WebKit binary was unavailable in this verification environment; Chromium browser crypto and custody suites ran, while WebKit requires a host with Playwright WebKit installed.
  - **External cryptographic audit:** The new `wasm/xwing-hpke` crate and pure-JS RFC 9180 + `@noble/post-quantum` fallback have undergone automated differential and KAT verification only; they require coverage in the planned third-party external audit.
  - **Six-digit automatic pairing ECDH:** Automatic pairing's short-lived P-256 ECDH handshake (`packages/e2ee-client/src/automatic-pairing-crypto.ts`) is unchanged in this change; it protects transient pairing authentication rather than long-lived epoch keys.
