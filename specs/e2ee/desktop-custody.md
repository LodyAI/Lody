# Desktop E2EE key custody

Status: approved · whitepaper 0.21 post-quantum signature revision: stored signature seed and deviceId binding ([proposal](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md)) · [approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#post-quantum-signatures-and-checkpointed-ledger-whitepaper-021)
Previously approved revision: [approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md)
Translation: current

[中文](desktop-custody.zh.md)

## Main-process owner

Electron main explicitly creates the core protection capabilities during composition. A random 256-bit KEK is encrypted by real asynchronous safeStorage and stored as a private file. Existing authentication cookie string storage is not reused. This module itself registers no startup hook, IPC route or product switch; the desktop account runtime opens it when an encrypted workspace first needs it. Web and mobile have their own [client custody](client-custody.md). A CLI machine keeps its KEK in a file only its user can read, not in an OS keychain.

Reject when safeStorage encryption is unavailable. On Linux reject basic_text and unknown/unavailable keyring backends. Never fall back to a plaintext key file. The owner encrypts each device's private key material, installed epoch payloads and local rotation-candidate payloads with XChaCha20-Poly1305 and fresh secure 24-byte nonces. A device's private key material is its 32-byte signature seed, from which its control key (ML-DSA-65 plus ECDSA-P384) and its ECDSA-P384 device signing key are derived, its X-Wing seed and its Ed25519 transport key; the protected device body grows from 80 to 112 bytes ([proposal §2](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#2-device-keys)). As on every client, key derivation and ML-DSA-65 run in core's WebAssembly module, and JavaScript never performs arithmetic on secret scalars. P-384 signing uses non-extractable WebCrypto keys, except that the [native engine](../native-engine-cloud-e2ee.md) signs content frames with the device P-384 key core derives for it; the engine never receives the signature seed, so it cannot derive the control key. AAD authenticates each purpose and complete existing Org/recipient/epoch/commitment context; candidate protection additionally binds the original signed candidate. Device protection binds its Org, its public keys through their deviceId fingerprint, and its personal/machine kind. R secrets never use the persistent device path.

A local switch, off by default, can hand desktop E2EE custody to the Rust app-server. Main then holds a separate 256-bit master key, protected by safeStorage with the same Linux backend rule, and uses it to wrap the app-server's keys with AES-256-GCM. The file, rewrap and journal rules below describe the default Main custody, not that path.

## Persistence and cleanup

Publish complete encrypted files atomically and preserve the first original. Corrupt or incompatible retained files fail without replacement. Reopen decrypts KEK through safeStorage and checks that the protected seeds reproduce the bound public keys and deviceId. When safeStorage reports `shouldReEncrypt`, rewrap the same KEK, validate the replacement, atomically publish it, then read back and decrypt it again. A SQLite OS mutex covers initialization until native work and recovery settle; a competing initialization fails explicitly. The lock file remains, but the OS releases its lock when the process dies. Before replacing the wrapper, persist a recovery journal containing the exact encrypted old/new wrappers and a one-way digest of the same random KEK. Keep this journal until final verification; a failed rewrap returns `rewrap-failed` and attempts rollback. After process termination or a failed rollback, the next initialization automatically verifies the journal and retained wrapper: keep an already valid replacement; otherwise validate and restore the original. If the old OS wrapping key has retired, validate the journaled replacement against the same KEK digest before publishing and reading it back. A malformed journal or unavailable native decryption fails without generating another KEK or deleting recovery material. No PID, clock, or file-age guess authorizes takeover. This covers process termination, not a guarantee against storage hardware or power-loss failures. Files are private; no plaintext keys are persisted or logged. Scope close rejects new work, waits actual native operations, then clears owned KEK bytes. Native handles and JavaScript strings cannot be promised deterministic zeroization.

## Acceptance boundary

Owning tests use real native crypto/files/OS-child reopen and a synthetic authenticated safeStorage boundary. They verify backend rejection, tamper/AAD rejection, absence of generated secret bytes on disk and actual close waiting. This is not a claim that an OS keychain was exercised. Before product activation, real-device acceptance must verify packaged Electron against actual system keychains on macOS and Windows, and actual safeStorage on each supported desktop OS.

## Confirmed membership removal

An authenticated whole-member removal result is an explicit exception to ordinary key retention. Before erasing anything, match the originating account, workspace, genesis, deviceId and device credential against the installed local incarnation, persist a terminal receipt and stop new workspace admission. Drain that workspace’s native stores, synchronization and execution owners, then automatically remove its managed content, device credential, private keys and epoch stores. Preserve shared account custody and other workspaces. Interrupted cleanup retries before reopening; a later invitation must install a new membership/device identity, which a late old-credential response cannot erase. Public trust pins and a small cleanup receipt may remain. This protects honest local clients, not copied data or malicious endpoints.

A credential-confirmed revocation of this device is the same exception, scoped to this device's identity: the same match, receipt, drain and removal apply to this device's workspace content, credential, private keys and epoch stores, while the membership and the member's other devices stay valid. The receipt records the revocation reason, and the user can pair the device again, which installs a new device identity. Only the exact typed revocation result qualifies; a generic unauthorized response, an unclassified message, a network failure or an account problem never authorizes deletion.

## Account-wide personal pairing (owner approved 2026-11-01)

**Increment status: approved** on 2026-11-01 ([approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#account-wide-personal-device-pairing)). The protocol is the
[foundations increment](../e2ee-foundations.md#account-wide-personal-device-pairing-owner-approved-2026-11-01).

**As the new device.** Opening an encrypted workspace that has no local identity starts
the request automatically. Main creates the protected identities and credentials
through the same custody owner before any network step, keeps them across restarts,
and never reuses a residual key. Main alone generates and holds the pairing secret,
the request and the journal of signed admissions. The renderer shows the QR code and
pairing string, the device list and per-workspace progress.

**As an approving desktop.** The pending event raises an in-app prompt and an OS
notification without content. A scanned or pasted string is handed to main, which
validates it, fetches and verifies the request. The renderer receives only the
verified details and the user's confirm, deselect or decline decisions. Before signing, the
renderer shows the required warning and the named target-device scope; signing happens
inside main. Main persists known terminal request states and used secrets, so a restart
never revives or extends a request. An unfinished batch resumes after restart from its
journal.

Logout, cleanup and confirmed removal keep their existing rules.
