# E2EE scoped cloud machines (capability 3)

Status: proposed
Translation: current

[中文](2026-12-04-e2ee-scoped-cloud-machines.zh.md)

## Abstract

Platform-hosted cloud machines run on infrastructure managed by the service operator without an OS keychain, so admitting them as ordinary `kind = 1` machines in an encrypted workspace would hand the workspace epoch key `K_e` and full history to the platform, allow compromised cloud machines to issue reverse execution intents against user devices, and tie team assets to a single member's lifecycle and device quota. This proposal first verifies that supporting restricted cloud machines does not block the E2EE v1 format freeze (whitepaper 0.21 and `formats-v1`, with the pre-freeze halt and higher-version rules clarified in #3806 and #3813), and then specifies a post-freeze `capability 3` design introducing an org-owned `kind = 3` (`scoped_machine`) device class with zero org epoch keys, hard one-way cross-machine control, explicit per-session subkey grants delivered via a `K_e`-independent sealed-grant mailbox, composite-signed write notices and close records so write access actually lapses, `tag 12` revoke-and-rotate plus ledger-derived channel `docEpoch` on rekey, strict 15-minute freshness, and device-bound org credentials with tightly scoped stream tokens. Per-session `docEpoch` revocation is deferred beyond capability 3 v1; none of the capability 3 formats or runtime paths are implemented yet, and encrypted workspaces must not attach platform-hosted cloud machines until capability 3 lands.

## Context

Lody is introducing platform-hosted cloud machines that run on operator-managed compute with persistent cloud volumes and no hardware-backed OS keychain. Reusing the v1 `kind = 1` (`machine`) model in E2EE workspaces breaks three core guarantees of [whitepaper 0.21](../../../../specs/e2ee/whitepaper.md) and [formats-v1](../../../../specs/e2ee/formats-v1.md):

1. **Org-key exposure.** Under v1, every active device receives `K_e` and `historyPacket`. Giving `K_e` to a platform-hosted machine enables the hosting infrastructure to decrypt every session and historical message across the workspace.
2. **Reverse control.** `authorizeMachineExecution` (`packages/e2ee-core/src/internal/machine-sharing.ts`) allows any active non-guest device — including a `kind = 1` machine — to request execution on another machine (and on same-member machines without a sharing policy). A compromised cloud machine could therefore control local user machines.
3. **Ownership and quota mismatch.** `kind = 1` machines bind to one `membershipId`. When the provisioning member leaves, a team cloud machine is revoked; other admins cannot take over its lifecycle or sharing policy; and reprovisioning burns the member's capability-2 `32 active / 128 lifetime` quota, potentially locking out their recovery device `R`.

Plaintext workspaces are unaffected by these E2EE constraints.

## Part 1: Pre-Freeze Check (v1 Freeze Readiness)

Verified against `specs/e2ee/whitepaper.md` (0.21), `specs/e2ee/formats-v1.md`, and `packages/e2ee-core`, **this requirement does not block the v1 format freeze**. No v1 byte layout needs to change; only two pre-freeze rule clarifications (zero byte changes, landed in #3806 and #3813, implemented in #3802) are needed before freezing v1.

### 1.1 Capability Gating and Persisted Halt Prevent `K_e` Leakage

- **Monotonic declaration and fail-closed replay.** In `packages/e2ee-core/src/internal/ledger/policy.ts` (`declareCapabilities`), only an active personal device of an Owner or Admin can append `[9, [3]]`. Any verifier whose `SUPPORTED_CAPABILITIES` lacks `3` fails immediately with `upgrade-required` instead of skipping the record or continuing replay.
- **Identical gate across replay, snapshot join, and retained restore.** `formats-v1` requires full replay, snapshot/checkpoint join (§7.1, §7.2), and retained-state restore (§8.2) to map any higher snapshot/manifest/retained version (`> 7`) and any unsupported capability to `upgrade-required` (never `unknown-version`) and enter the persisted §4.5 halt state before computing any derived state, `stateDigest`, or key-recipient set.
- **No accidental `K_e` delivery or stale-epoch sealing.** Recipient public keys come exclusively from the verified ledger, so a halted v1 client never even learns a `kind = 3` encryption key. Because backfill envelopes are not ledger CAS appends, the real guards are the persisted §4.5 authorization halt (which stops both incoming authorization/key delivery and outgoing content sealing, intent signing, RPC requests, `rpc-secret` envelopes, share deliveries, and in-flight turns — preventing a halted device from sealing indefinitely under a retired epoch after a post-declaration revocation + rotation) and the host's verified-ledger recipient check (`formats-v1` §4.5, §4.6).

### 1.2 Content Frame v1 and Subkey Derivation

- **Per-resource key derivation already exists.** In `formats-v1` §11.2 (`packages/e2ee-core/src/internal/foundation/content-format.ts`), canonical document context is:
  ```text
  D = genesis(32) || orgEpoch(u32be) || docEpoch(u16be) || u16be(len(resource)) || resource
  ```
  Document purposes (`1=doc-update`, `2=doc-snapshot`, `3=flock-update`, `4=flock-snapshot`, `10=roost-update`) derive a 32-byte `docKey` via HKDF-SHA-256 over `K_e` with `info = "lody-document-key/v1\0" || D`. Non-document purposes (`8=rpc-request`, `9=rpc-response`) derive separate 32-byte subkeys with `info = "lody-content-key/v1\0" || D || purposeCode`. HKDF is one-way, so sealing derived subkeys never exposes `K_e`.
- **Full set of session resources.** A single session spans more than `s:` and `sh:`:
  - `{workspaceId}:s:{sessionId}` (session state/history, purposes `1`/`2`);
  - `{workspaceId}:sh:{sessionId}` (Roost session history, purpose `10`);
  - `{workspaceId}:fi:{ownerSessionId}` and `{workspaceId}:fis:{ownerSessionId}` (Code Collab file-index Flocks, purposes `3`/`4`);
  - `{workspaceId}:pc:{sessionId}` (preview comments, purposes `1`/`2`).
  Because `resource` enters `D`, each resource derives its own 32-byte key; a session grant must cover the required subset explicitly. Attachments already use per-file random keys (`packages/shared/src/encrypted-attachment.ts`).
- **`docEpoch(u16be)` enables channel rotation on rekey.** `docEpoch` is already in `D` (HKDF) and `HeaderPrefix` (AEAD AAD and device signature), fixed to `0` in v1 (`unsupported-document-epoch`). Capability 3 uses `docEpoch` derived deterministically from the ledger to rotate `MachineFlock` and RPC channel keys on in-place rekey without a registry. Per-session `docEpoch` revocation is deferred until a dedicated append-only revocation registry is designed.

### 1.3 Ledger, Merkle State Digest, and Snapshot Evolution

- **Dedicated `kind = 3` leaf (no v1 reservation needed).** `formats-v1` §6.2 already branches `DeviceLeaf` by `kind`. Rather than overloading `DeviceLeafBase.membershipId(16)` with an all-zero sentinel (rejected; see Alternatives), capability 3 defines a dedicated `kind = 3` leaf encoding omitting `membershipId`, activated under `stateDigestVersion = 2` and `SnapshotV8` strictly after `[9, [3]]`. Nothing needs to be reserved in v1.
- **Bindings and structural invariants.** Under capability 3, `machineId` uniqueness spans all device kinds (`kind = 1` and `kind = 3`) across all history. `SnapshotV8` carries `kind = 3` rows and binding metadata (including `generationId`, `machineId`, and `replacementCount`) in dedicated tables, exempting `kind = 3` from member ownership while keeping `canGovern` restricted to `kind in {0, 2}`.

### 1.4 Quotas and the 4,096 Active-Device Cap

- **Capability 2's 32/128 per-member limit stays unchanged.** `kind = 3` is org-owned and never consumes any member's personal quota or blocks recovery device `R`.
- **Workspace 4,096 cap applies to org-key-holding active devices.** `packages/e2ee-core/src/host/staging.ts` caps `EpochStagedGroupDto.envelopes` at `4,096` because every org-key-holding active device needs an X-Wing envelope per rotation. Because `kind = 3` never receives `K_e` envelopes, it does not occupy staging slots and gets an independent workspace-wide quota under capability 3.

### 1.5 Pre-Capability-3 Product Rule

Until capability 3 is implemented, audited, and enabled, **E2EE workspaces MUST NOT attach platform-hosted cloud machines**, because admitting one as `kind = 1` hands `K_e` to the platform. Plaintext workspaces are unaffected.

---

## Part 2: Capability 3 Design

### 2.1 Ledger Model (`kind = 3`, `scoped_machine`)

**Guarantees:** Every member can cryptographically audit cloud machines from the verified ledger, confirm they hold no `K_e`, rely on Owner/Admin governance independent of any individual member, and genuinely evict a revoked or rekeyed cloud machine's read access.

- **Activation:** Declared monotonically via `[9, [3]]` by an active `personal` (`kind = 0`) device of an Owner or Admin; takes effect strictly after the declaration position.
- **Admission and in-place rekey (`tag 4`, `kind = 3`):**
  - Layout: `[4, 3, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(deviceId(32) | null)]`.
  - Signer MUST be an active `personal` (`kind = 0`) device of an `owner` or `admin`.
  - **Historical `machineId` uniqueness:** `machineId` MUST be unique across **all device kinds (`kind = 1` and `kind = 3`) and across all history** (not just active devices), preventing an operator from reusing a revoked `kind = 1` machine's `machineId` to receive channel keys for that old machine's `MachineFlock`. When `replaces != null`, the replaced device MUST be an active `kind = 3` device with the same `machineId`; atomic replacement preserves `generationId`, increments `replacementCount` (used to derive the next channel `docEpoch`), and preserves the active count.
  - Strict `KeyBundle` validation (`formats-v1` §3.1, including strict Ed25519 `transportPublicKey`) and global component-key uniqueness (§3.3) apply unchanged.
- **Revocation and eviction (`tag 12` and `tag 5`):**
  - Because derived subkeys (`docKey`, `MachineFlock`, `rpc-*`) contain no `deviceId` in `D`, a revoked or rekeyed cloud machine's keys remain cryptographically valid until `K_e` rotates or `docEpoch` advances.
  - **Default hard revoke (`tag 12`):** Capability 3 extends `tag 12` (`revokeDeviceAndPublishEpoch`) so any active `personal` (`kind = 0`) device of an `owner` or `admin` can revoke an active `kind = 3` target and atomically publish `K_{e+1}`, immediately evicting all outstanding session and channel keys.
  - **Soft revoke (`tag 5`):** Any active `personal` device of an `owner` or `admin` may revoke a `kind = 3` target via `[5, targetDeviceId]`. `tag 5` retains `epoch.rotationRequired = true` (matching v1) so clients know a rotation is still required to evict the machine's previously granted keys.
  - **In-place rekey channel rotation:** On atomic replacement (`tag 4`, `kind = 3`, `replaces != null`), the machine's channel `docEpoch` for `MachineFlock` and `rpc-request`/`rpc-response` is derived deterministically from the ledger as `channelDocEpoch = replacementCount` within its `generationId` (0 on initial admission, 1 on first rekey, etc.). Honest clients immediately switch to `(orgEpoch, channelDocEpoch)` without needing a registry, so a copied old VM volume cannot decrypt new tasks or injected Role/MCP payloads. Previously granted sessions are **not** migrated locally; they must be re-granted to the new `deviceId` (and if volume compromise is suspected, the admin rotates `K_e` to evict old session keys).
- **Zero org-key exclusion:** `kind = 3` devices are permanently excluded from epoch-rotation staging recipient lists (`tag 7 / 8 / 11 / 12`) and epoch-key backfill queues.
- **Possession evidence and VM join anchor:**
  - New domain `lody-e2ee/possess-scoped/v1\0` with `evidenceBody = [genesis, 3, keyBundle, machineId, provisioningId, expiresAt]`, dual-signed (`deviceSignature` + `controlSignature`). Binding `provisioningId` (platform provisioning record ID) and `expiresAt` replaces self-asserted custody labels; `kind = 3` itself cryptographically identifies the device as a platform-hosted cloud machine in the approving Owner/Admin UI.
  - Define the VM's join anchor (an Owner/Admin-signed admission-record hash + checkpoint anchor) as a sixth entry path alongside 0.21 Phase 5's five entry paths.
- **Checkpoints (`tag 13`):** Disallow `kind = 3` from signing `tag 13` so cloud machines have zero ledger write authority.
- **Digest and snapshot evolution:** At positions after `[9, [3]]`, checkpoints commit `stateDigestVersion = 2` (dedicated `kind = 3` leaves omitting `membershipId` and carrying `generationId`, `replacementCount`, `machineId`) and checkpoint snapshots use `SnapshotV8`. Higher snapshot/manifest/retained versions fail with `upgrade-required` on v1 clients (§1.1).

### 2.2 Execution, Fork Handling, and Write Authority

**Guarantees:** A compromised cloud machine cannot control any other machine, cannot be triggered by a Guest, cannot operate on stale ledger state, cannot forge writes after a grant closes, and cannot write outside its strict resource/purpose allowlist.

- **One-way cross-machine control (`authorizeMachineExecution`):**
  - **Cross-machine control hard-banned:** Reject `kind = 3` unconditionally as requester of any cross-machine `ExecutionIntent`, any Machine RPC request (`purpose = 8`), or any cross-machine scheduled task.
  - **Self-targeted `kind = 2` machine inputs & schedules:** Local CLI flows (`session-inbox-deliver`, `declared-workflow`, `session-edit-and-resend-service`, in-session automations) sign `ExecutionIntent` `kind = 2` (`machineInput`) targeting their own `machineId`. Capability 3 either (a) allows `kind = 3` to sign `kind = 2` intents **only** when `targetMachineId == own machineId` inside an active `read-write` granted session (never targeting any other machine), or (b) disables those flows on `kind = 3` in v1 (see Open Decisions). Workspace-wide **schedules** (`{workspaceId}:sr`, `ExecutionIntent` `kind = 3`) are **disabled on `kind = 3` in capability 3 v1**, because they depend on `{workspaceId}:sr`, fresh session grants per run, and unattended Role/MCP injection.
  - **Eligible callers:** Active `personal` (`kind = 0`) or local `machine` (`kind = 1`) devices of an active `owner`, `admin`, or `member`. `guest`, `recovery` (`kind = 2`), and other `kind = 3` devices are denied. Both the hosted wake path and `authorizeMachineExecution` reject `guest`.
- **Org-owned sharing policy:** Because `kind = 3` has no `ownerMembershipId` and cannot decrypt v4 `machine-access:…:<ownerMembershipIdHex>:…` frames, its sharing policy (`OrgMachineSharingPolicyV1`) carries a composite control signature by any active `personal` (`kind = 0`) device of an `owner` or `admin`, bound to `(workspaceId, genesis, machineId, generationId)`. It is stored where the machine can read it (either inside `MachineFlock` or in a dedicated `kind = 3` policy resource included in the machine's default channel key set; see Open Decisions). Concurrent edits by multiple Admins resolve via monotonic `revision` + `previousDigest` CAS (matching v4); a policy remains valid if its signing Admin is later demoted or revoked until a newer revision supersedes it.
- **Fork-claim conflicts:** For org-owned `kind = 3`, halt authority shifts from single-member `ownerMembershipId` to any `owner` or `admin` membership: a conflicting fork claim from an Owner or Admin device halts the cloud machine's workspace until resolved by an Owner/Admin personal device.
- **Strict 15-minute freshness:** Cloud machines receive **no** 4h/24h backend-outage grace window ([outage Spec](../../../../specs/e2ee/execution-freshness-outage.md)); execution fails closed whenever verified ledger freshness exceeds 15 minutes.
- **Strict resource + purpose write allowlist** (enforced at both gateway and client readers for any frame signed by `kind = 3`):
  - `{workspaceId}:mf:{machineId}`: purposes `3` (`flock-update`), `4` (`flock-snapshot`) only, at `(orgEpoch, channelDocEpoch)`.
  - `rpc:<unpadded-base64url(machineIdUtf8)>`: purpose `9` (`rpc-response`) only (never `8`), at `(orgEpoch, channelDocEpoch)`.
  - Granted `read-write` session resources (matching active notice + current `(orgEpoch, docEpoch)`):
    - `{workspaceId}:s:{sessionId}`: purposes `1` (`doc-update`), `2` (`doc-snapshot`) only;
    - `{workspaceId}:sh:{sessionId}`: purpose `10` (`roost-update`) only;
    - `{workspaceId}:fi:{ownerSessionId}` and `{workspaceId}:fis:{ownerSessionId}`: purposes `3` (`flock-update`), `4` (`flock-snapshot`) only;
    - `{workspaceId}:pc:{sessionId}`: purposes `1` (`doc-update`), `2` (`doc-snapshot`) only.
  - Clients MUST NOT re-sign `kind = 3`-originated content into resources `kind = 3` is forbidden to write (such as `{workspaceId}:meta` or `WorkspaceFlock`).

### 2.3 Explicit Key-Grant Protocol, Mailbox, Registry, and Write Cutoff

**Guarantees:** Renewal cannot deadlock after rotation; `read-only` grants cannot write; write authority cryptographically lapses on rotation, revocation, or close; and members can audit and renew active grants.

- **Grantor rule:** Only an active `personal` (`kind = 0`) device may issue or renew a grant (never `kind = 1` local machines, `guest`, `recovery`, or `kind = 3`).
- **Sealed key-grant envelope (`ScopedKeyGrantV1`):**
  - **Grant body** (canonical CBOR):
    ```text
    ScopedKeyGrantBodyV1 = [
      1,                // grantVersion = 1
      genesis,          // bstr(32)
      grantId,          // bstr(16)
      grantorDeviceId,  // bstr(32) (must be active kind = 0)
      granteeDeviceId,  // bstr(32) (must be active kind = 3)
      granteeMachineId, // bstr(1..256), strict UTF-8
      orgEpoch,         // uint (u32)
      access,           // uint (1 = read-only, 2 = read-write)
      expiresAt,        // uint (Unix UTC ms)
      ledgerPosition,   // uint (u64)
      ledgerHead,       // bstr(32)
      entries,          // array(1..N) of [resource(tstr), purposeScope(uint), docEpoch(u16), keyCheck(bstr(32))]
    ]
    ```
    where `entries` is strictly sorted by `(resource, purposeScope, docEpoch)`, enforces a hard entry allowlist (rejecting `{workspaceId}:meta`, `WorkspaceFlock`, `{workspaceId}:shortcut-index`, `{workspaceId}:sr`), carries per-entry `docEpoch`, and binds a 32-byte `keyCheck = SHA-256("lody-e2ee/scoped-subkey-check/v1\0" || genesis || resource || purposeScope || orgEpoch || docEpoch || subkey)` so the grantee verifies each unwrapped subkey against the signed metadata. The grantee verifies freshness and fork-claim rules on `(ledgerPosition, ledgerHead)`.
  - **Sealed payload:** `XWingSealedBox` (`formats-v1` §19.1) sealed to `granteeDeviceId`'s verified `encryptionPublicKey` (`info = "lody-e2ee/scoped-key-grant/v1\0"`, `aad = encodeCbor(ScopedKeyGrantBodyV1)`), carrying the concatenated 32-byte subkeys in `entries` order.
  - **Envelope signature:** ECDSA-P384 device signature (`96 B`, low-S) by `grantorDeviceId` over `"lody-e2ee/scoped-key-grant/v1\0" || encodeCbor(ScopedKeyGrantBodyV1) || sealedBox`.
- **`K_e`-independent sealed-grant mailbox and bootstrap:**
  - Grants are delivered through a dedicated backend mailbox keyed by `(genesis, granteeDeviceId)` that does **not** depend on `K_e` (each item is a `ScopedKeyGrantV1` sealed directly to the cloud machine's X-Wing key).
  - **Admission bootstrap:** Immediately upon admitting a `kind = 3` device (or committing a rekey), the admitting Owner/Admin personal device posts the initial channel grant (`MachineFlock`, `rpc-request`, `rpc-response` for `(orgEpoch, channelDocEpoch)`) to the mailbox.
  - **Post-rotation renewal:** When `K_e -> K_{e+1}` commits, honest clients post the new `e+1` channel grant (and any in-flight session renewals listed in the grant registry) to the mailbox, avoiding any deadlock where the machine cannot open `e+1` RPC frames. Unrenewed sessions naturally lose access to `e+1` frames.
- **Grant registry (member-readable, cloud-machine-unreadable):**
  - An append-only, composite-signature-verified registry stored where members can read it and `kind = 3` cannot (e.g., `WorkspaceFlock`), recording active grants so admins and members can audit what a cloud machine holds, renew active sessions across rotations, and emit close records on revocation/rotation.
- **Composite-signed write notices and close records (enforcing write lapse):**
  - **Write notice (`ScopedWriteGrantNoticeV1`):** For `read-write` grants (`access == 2`), the grantor signs `encodeCbor(ScopedKeyGrantBodyV1)` alone (no X-Wing ciphertext) with a **composite control signature** (`ML-DSA-65 + ECDSA-P384`) under its own domain `"lody-e2ee/scoped-write-notice/v1\0"` and appends it to an **append-only, signature-verified set** (ignoring CRDT deletes so a `read-write` cloud machine cannot erase notices or close records).
  - **Close record (`ScopedGrantCloseV1`):** When a grant closes (at org-epoch rotation, machine revocation/rekey, or explicit close), an authorized `kind = 0` personal device appends a **composite-signed** close record (`"lody-e2ee/scoped-grant-close/v1\0"`, covering `genesis`, `grantId`, `granteeDeviceId`, `orgEpoch`, `docEpoch`, `ledgerPosition`, `ledgerHead`, and a **cutoff** — e.g., the machine's Loro peer counter ceiling or accepted frame-digest list).
  - **Reader verification rule (P0-2 fix):** Readers accept a `kind = 3` frame ONLY when:
    1. Its `(orgEpoch, docEpoch)` matches a valid `ScopedWriteGrantNoticeV1` (`access == 2`) for an **active** `kind = 3` signer at the current granted epoch/docEpoch, **OR**
    2. For a closed grant, the frame falls within the cutoff pinned by a valid composite-signed `ScopedGrantCloseV1`.
    Frames from a `read-only` grant (`access == 1`, no write notice) or beyond a close-record cutoff are unconditionally rejected even under operator collusion.
- **Per-session `docEpoch` revocation (deferred):** Deferred past capability 3 v1 until an append-only, non-withholdable `docEpoch` registry and writer freshness rule are specified; capability 3 v1 uses org-epoch rotation (`tag 12` / `tag 7`) for session revocation and ledger-derived `channelDocEpoch` for rekey channel rotation.

### 2.4 Hosted Backend and Application Contract

**Guarantees:** Even metadata exposure is minimized, the VM cannot mint workspace-wide tokens, and cloud machines run with zero access to global workspace catalogs.

- **Device-bound org credential:** The VM authenticates to the hosted backend ONLY with a workspace-scoped credential bound to its `deviceId` (never a member's account session or legacy CLI token).
- **Backend-visible grant metadata for token scoping:** When a `kind = 0` personal device posts a `ScopedKeyGrantV1` to the mailbox, it accompanies it with grantor-signed public grant metadata so the token minter can verify eligibility and scope Loro Streams tokens to `read-only` vs `read-write` without decrypting session content.
- **Complete Loro Streams and transport scope for `kind = 3`:**
  - `{workspaceId}:ledger:{genesisHash}` (read-only, for 15-minute freshness and intent verification);
  - Its own sealed-grant mailbox (`granteeDeviceId`, read/ack);
  - `{workspaceId}:mf:{machineId}` (read/write);
  - Machine RPC transport channel & iroh dialing via its verified `transportPublicKey` (note: `rpc:<base64url(machineId)>` is a **key-derivation resource name**, not a Loro Streams `streamId`);
  - Presence publishing (scoped to the machine's own presence);
  - Explicitly granted session streams (`{workspaceId}:s:{sessionId}`, `{workspaceId}:sh:{sessionId}`, `{workspaceId}:fi:{ownerSessionId}`, `{workspaceId}:fis:{ownerSessionId}`, `{workspaceId}:pc:{sessionId}`) with read-only or read-write scope matching the grant;
  - Attachment relay scoped to granted sessions only.
- **Hard exclusions:** Never grant tokens or keys for `{workspaceId}:meta` (`doc-metadata`), `WorkspaceFlock`, `{workspaceId}:shortcut-index`, `{workspaceId}:sr`, or ungranted sessions.
- **Task intake and durable dispatch:** Cloud machines receive tasks exclusively via their own `MachineFlock` and RPC/iroh channel — never via `{workspaceId}:meta` durable dispatch fallback.
- **Per-turn Role and MCP injection:** Because cloud machines cannot read `WorkspaceFlock` or global Role/MCP catalogs, the invoking client resolves Role instructions and MCP definitions locally and injects them per turn inside the encrypted execution payload (and `rpc-secret` v2 for secret values).

---

## Alternatives Considered

1. **Reusing `kind = 1` with server-side stream filtering.** Rejected: `kind = 1` receives `K_e` and `historyPacket`, so the hosting operator still holds cryptographic access to the entire workspace history regardless of token filtering.
2. **All-zero `membershipId` sentinel (`0x00 * 16`) in `DeviceLeafBase` (former Option A).** Rejected: v1 does not reserve `0x00 * 16`; `machine-sharing.ts:627-628` (`requester.membershipId.equals(machine.membershipId)`) would treat any two `kind = 3` machines as owners of each other; and `policy.ts:247-252` capability-2 quota counters would pool all `kind = 3` devices into one 32/128 bucket. A dedicated `kind = 3` leaf under `stateDigestVersion = 2` / `SnapshotV8` avoids all of these with zero v1 reservation.
3. **Allowing `kind = 3` revocation/rekey without `K_e` rotation or channel `docEpoch` bump.** Rejected (P0-1): derived keys contain no `deviceId`, so a copied VM volume would continue decrypting `MachineFlock`, RPC payloads (including injected Role/MCP secrets), and granted sessions indefinitely.
4. **Mutable session-CRDT notices without close records.** Rejected (P0-2 / P1-3): a `read-write` cloud machine could delete notices in the CRDT, and readers could not distinguish pre-cutoff from post-revocation forged frames under operator collusion.
5. **Shipping per-session `docEpoch` revocation in capability 3 v1.** Deferred: requires a non-withholdable registry and writer freshness rule; org-epoch rotation (`tag 12`) plus ledger-derived `channelDocEpoch` gives the simplest sound v1 path.

---

## Open Decisions for Owner

1. **Revoke & rekey policy:** Confirm hard revoke via `tag 12` as default (with `tag 5` keeping `rotationRequired = true`) and ledger-derived `channelDocEpoch` on rekey, and confirm that rekey requires re-granting sessions rather than migrating keys locally (secure eviction vs seamless continuity).
2. **Grant registry location and `read-only` auditability:** Store the append-only grant registry in `WorkspaceFlock` (reuses existing member-only stream) vs a dedicated encrypted registry stream, and decide whether `read-only` grants are recorded in the registry for workspace-wide auditability.
3. **Grantor eligibility and lifecycle:** Confirm `kind = 0` personal devices only (already decided) and decide: (a) any non-guest member with access to the session vs Owner/Admin only; (b) whether the grantor must be the session's creator or a writer; (c) whether an active grant survives the grantor's removal, demotion to Guest, or device revocation (recommended: close on grantor removal/demotion).
4. **Org-owned sharing policy location:** Store `OrgMachineSharingPolicyV1` in `MachineFlock` (zero extra key resources) vs a dedicated default-keyed policy resource; confirm multi-Admin CAS resolution and historical-Admin validity.
5. **Self-targeted `kind = 2` machine inputs:** Allow `kind = 3` to sign `kind = 2` (`machineInput`) ONLY when `targetMachineId == own machineId` inside an active `read-write` session (preserves session inbox, workflows, edit-and-resend, in-session automations without enabling cross-machine control) vs disable all `kind = 3` intents in capability 3 v1 (simpler, disables those features on cloud machines). Schedules remain off in v1 either way.
6. **Workspace `kind = 3` quota and rekey accounting:** Suggested starting point: `<= 64` active and `<= 512` lifetime per workspace (separate from the 4,096 org-key-holding active cap); decide whether atomic rekeys consume lifetime slots given cloud rebuild and region-migration churn.
7. **Close-record cutoff format:** Loro peer counter ceiling (compact, ties directly to CRDT history) vs explicit accepted frame-digest list (works uniformly across non-CRDT streams like `sh:`).
8. **Channel subkey renewal trigger after `K_e -> K_{e+1}`:** Automatic renewal by the rotating admin's client immediately upon committing `K_{e+1}` (keeps unattended work alive; recommended) vs lazy renewal on next user interaction (leaves channels unreadable until someone interacts).
9. **Checkpoints (`tag 13`) by `kind = 3`:** Confirm disallowing `kind = 3` from signing `tag 13` (zero ledger write privilege, no liveness cost).
10. **Historical `machineId` uniqueness vs separate namespace, and VM org credential:** Confirm global historical `machineId` uniqueness across `kind = 1` and `kind = 3` (recommended over separate channel namespaces) and approve the device-bound org-credential contract.

---

## Phasing and Dependencies

Capability 3 lands **after** the 0.21 migration (Phases 1–7); it does not block v1 freeze or opening.

### Cheap Hooks in Current 0.21 Phases (Zero v1 Behavior Change)

- **0.21 Phase 3 / 3a-R (#3802):** Implement the outgoing `upgrade-required` halt rules (#3813).
- **0.21 Phase 4:** Switch `contentPermissions` (`replay.ts`) and `authorizeMachineExecution` (`machine-sharing.ts`) from device-kind deny-lists to explicit allowlists.
- **0.21 Phase 5:** Return `upgrade-required` on higher snapshot/manifest/retained versions (#3813), and keep fork-claim halt authority and entry-path anchors pluggable.

### Specs and Formats to Revise or Add

- **Spec revisions:** [whitepaper](../../../../specs/e2ee/whitepaper.md) (0.22+), [foundations](../../../../specs/e2ee-foundations.md), [machine sharing](../../../../specs/e2ee/machine-sharing.md), [execution freshness during a backend outage](../../../../specs/e2ee/execution-freshness-outage.md), [control-plane availability](../../../../specs/e2ee/control-plane-availability.md), [permission ledger](../../../../specs/e2ee/permission-ledger.zh.md).
- **New byte-layout Spec:** `kind = 3` admission/replacement/revocation (`tag 4 / 5 / 12`), `possess-scoped/v1`, `stateDigestVersion = 2`, `SnapshotV8`, `ScopedKeyGrantV1`, `ScopedWriteGrantNoticeV1`, `ScopedGrantCloseV1`, and `OrgMachineSharingPolicyV1`.

### Implementation Phases

| Capability-3 Phase | Scope | Depends on 0.21 Phase |
| --- | --- | --- |
| **C3-1: Spec & vectors** | Settle the 10 open decisions above; author byte-layout Spec and independent Python test vectors (`kind = 3` ledger, `SnapshotV8`, `channelDocEpoch`, `ScopedKeyGrantV1`, `ScopedWriteGrantNoticeV1`, `ScopedGrantCloseV1`). | 0.21 Phase 1 (done) & Phase 3 |
| **C3-2: Ledger, eviction & snapshot** | Implement `[9, [3]]`, `kind = 3` admission/replacement/revocation **together with** `tag 12` on `kind = 3`, `rotationRequired` on `tag 5`, ledger-derived `channelDocEpoch`, zero-`K_e` recipient exclusion, historical `machineId` uniqueness, `possess-scoped/v1`, VM join anchor, `stateDigestVersion = 2`, `SnapshotV8`, and independent `kind = 3` quota. | 0.21 Phase 3 & Phase 5 |
| **C3-3: Grant mailbox, registry, notices & close records** | Implement `ScopedKeyGrantV1` (`XWingSealedBox`), `K_e`-independent sealed-grant mailbox, admission channel bootstrap, post-rotation renewal, member-readable grant registry, composite-signed `ScopedWriteGrantNoticeV1` and `ScopedGrantCloseV1` in append-only sets, and `OrgMachineSharingPolicyV1`. | 0.21 Phase 4, Phase 6 & C3-2 |
| **C3-4: Execution, write allowlist & hosted isolation** | Enforce one-way control in `authorizeMachineExecution`, 15-minute freshness without outage grace, Owner/Admin fork-claim authority, gateway + reader write allowlist + close-record cutoff enforcement across `s:`/`sh:`/`fi:`/`fis:`/`pc:`/`mf:`/`rpc:`, device-bound VM org credentials, Loro Streams token scoping, and per-turn Role/MCP injection. | 0.21 Phase 4, Phase 5 & C3-3 |
| **C3-5: Verification, external audit & rollout** | Cross-implementation vector tests, negative tests (v1 client `upgrade-required` halt on `[9, [3]]` and `SnapshotV8`, zero `K_e` leakage, copied-volume rekey/revoke eviction, post-close write rejection, `read-only` write rejection, reverse-control & Guest wake refusal), extend external cryptographic audit to capability 3, then enable cloud machines in E2EE workspaces. | 0.21 Phase 7 & C3-4 |

## Evidence

- `packages/e2ee-core/src/internal/ledger/policy.ts`: `SUPPORTED_CAPABILITIES = new Set([1, 2])`, `declareCapabilities` (`upgrade-required`), capability-2 32/128 counters, `rotationRequired` on revoke/replace, `canGovern`.
- `packages/e2ee-core/src/internal/ledger/snapshot-codec.ts`: version check before capability check (addressed by #3813).
- `packages/e2ee-core/src/internal/foundation/content-format.ts`: `encodeDocumentContext` (`docEpoch` in `D`, rejected when `!= 0` in v1), `contentKeyInfo`.
- `packages/e2ee-core/src/internal/machine-sharing.ts`: `authorizeMachineExecution` (same-membership shortcut and `kind = 1` requester eligibility).
- `packages/e2ee-core/src/host/staging.ts`: `EpochStagedGroupDto` 4,096-envelope limit tied to org-key recipients.
- `packages/shared/src/encrypted-attachment.ts`: per-file random attachment keys.
- [Loro Streams UserSpace](../../../docs/loro-streams-user-space.md): `{workspaceId}:meta`, `{workspaceId}:s:{sessionId}`, `{workspaceId}:sh:{sessionId}`, `{workspaceId}:fi:{owner}`, `{workspaceId}:fis:{owner}`, `{workspaceId}:ledger:{genesisHash}`.
- [Whitepaper 0.21](../../../../specs/e2ee/whitepaper.md), [formats-v1](../../../../specs/e2ee/formats-v1.md) (with #3806 and #3813), and [0.21 proposal](2026-12-03-e2ee-pq-signatures-and-checkpoints.md).
- Verification status: proposal only; no capability 3 formats, vectors, or runtime paths are implemented or verified yet.
