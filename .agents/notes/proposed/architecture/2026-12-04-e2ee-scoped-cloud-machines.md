# E2EE scoped cloud machines (capability 3)

Status: proposed
Translation: current

[中文](2026-12-04-e2ee-scoped-cloud-machines.zh.md)

## Abstract

Platform-hosted cloud machines run on infrastructure managed by the service operator without an OS keychain, so admitting them as ordinary `kind = 1` machines in an encrypted workspace would hand the workspace epoch key `K_e` and full history to the platform, allow compromised cloud machines to issue reverse execution intents against user devices, and tie team assets to a single member's lifecycle and device quota. This proposal first verifies that supporting restricted cloud machines requires no v1 byte-layout changes (the pre-freeze halt and higher-version spec rules are on `main` via #3806 and #3813, with implementation tracked as a pending pre-freeze acceptance item in #3802), and then specifies a post-freeze `capability 3` design introducing an org-owned `kind = 3` (`scoped_machine`) device class with zero org epoch keys, hard one-way cross-machine control, explicit per-session subkey grants delivered via a `K_e`-independent sealed-grant mailbox, exact stream-to-HKDF resource mapping, `grantId`-bound `kind = 3` write frames via existing `ContentFrameV1` `additionalData`, `tag 12` revoke-and-rotate plus ledger-derived channel `docEpoch` on rekey, strict 15-minute freshness, and device-bound org credentials. Capability 3 v1 adopts the simplest provable guarantees — verified ledger rotation/revocation as the hard write cutoff (with frame-digest close records for pre-close history) and deferred per-session `docEpoch` revocation — while presenting stronger options and trade-offs for owner decision. None of the capability 3 formats or runtime paths are implemented yet, and encrypted workspaces must not attach platform-hosted cloud machines until capability 3 lands.

## Context

Lody is introducing platform-hosted cloud machines that run on operator-managed compute with persistent cloud volumes and no hardware-backed OS keychain. Reusing the v1 `kind = 1` (`machine`) model in E2EE workspaces breaks three core guarantees of [whitepaper 0.21](../../../../specs/e2ee/whitepaper.md) and [formats-v1](../../../../specs/e2ee/formats-v1.md):

1. **Org-key exposure.** Under v1, every active device receives `K_e` and `historyPacket`. Giving `K_e` to a platform-hosted machine enables the hosting infrastructure to decrypt every session and historical message across the workspace.
2. **Reverse control.** `authorizeMachineExecution` (`packages/e2ee-core/src/internal/machine-sharing.ts`) allows any active non-guest device — including a `kind = 1` machine — to request execution on another machine (and on same-member machines without a sharing policy). A compromised cloud machine could therefore control local user machines.
3. **Ownership and quota mismatch.** `kind = 1` machines bind to one `membershipId`. When the provisioning member leaves, a team cloud machine is revoked; other admins cannot take over its lifecycle or sharing policy; and reprovisioning burns the member's capability-2 `32 active / 128 lifetime` quota, potentially locking out their recovery device `R`.

Plaintext workspaces are unaffected by these E2EE constraints.

## Part 1: Pre-Freeze Check (v1 Freeze Readiness)

Verified against `specs/e2ee/whitepaper.md` (0.21), `specs/e2ee/formats-v1.md`, and `packages/e2ee-core`, **no v1 byte layout needs to change**. The pre-freeze rule clarifications landed in `formats-v1` via #3806 and #3813; their runtime implementation (higher snapshot/manifest/retained version `-> upgrade-required`, persisted host halt, and post-restart halt behavior) is in progress in #3802 (3a-R) and remains a **pending pre-freeze acceptance item**, not a completed gate.

### 1.1 Capability Gating and Persisted Halt Prevent `K_e` Leakage

- **Monotonic declaration and fail-closed replay.** In `packages/e2ee-core/src/internal/ledger/policy.ts` (`declareCapabilities`), only an active personal device of an Owner or Admin can append `[9, [3]]`. Any verifier whose `SUPPORTED_CAPABILITIES` lacks `3` fails immediately with `upgrade-required` instead of skipping the record or continuing replay.
- **Identical gate across replay, snapshot join, and retained restore.** `formats-v1` requires full replay, snapshot/checkpoint join (§7.1, §7.2), and retained-state restore (§8.2) to map any higher snapshot/manifest/retained version (`> 7`) and any unsupported capability to `upgrade-required` (never `unknown-version`) and enter the persisted §4.5 halt state before computing any derived state, `stateDigest`, or key-recipient set.
- **No accidental `K_e` delivery or stale-epoch sealing.** Recipient public keys come exclusively from the verified ledger, so a halted v1 client never even learns a `kind = 3` encryption key. Because backfill envelopes are not ledger CAS appends, the real guards are the persisted §4.5 authorization halt (stopping both incoming authorization/key delivery and outgoing content sealing, intent signing, RPC requests, `rpc-secret` envelopes, share deliveries, and in-flight turns — preventing a halted device from sealing indefinitely under a retired epoch after a post-declaration revocation + rotation) and the host's verified-ledger recipient check (`formats-v1` §4.5, §4.6).

### 1.2 Content Frame v1, Exact Resource Mapping, and `additionalData`

- **Per-resource key derivation already exists.** In `formats-v1` §11.2 (`packages/e2ee-core/src/internal/foundation/content-format.ts`), canonical document context is:
  ```text
  D = genesis(32) || orgEpoch(u32be) || docEpoch(u16be) || u16be(len(resource)) || resource
  ```
  Document purposes (`1=doc-update`, `2=doc-snapshot`, `3=flock-update`, `4=flock-snapshot`, `10=roost-update`) derive a 32-byte `docKey` via HKDF-SHA-256 over `K_e` with `info = "lody-document-key/v1\0" || D`. Non-document purposes (`8=rpc-request`, `9=rpc-response`) derive separate 32-byte subkeys with `info = "lody-content-key/v1\0" || D || purposeCode`. HKDF is one-way, so sealing derived subkeys never exposes `K_e`.
- **Stream ID vs HKDF encryption resource.** Existing code (`packages/shared/src/workspace-streams-content.ts`, `packages/shared/src/loro-streams-routing.ts`, `packages/shared/src/preview-comment-types.ts`, `packages/loro-streams-rpc/src/e2ee-resource.ts`) maps each logical room to an HKDF `resource` that differs from its Loro Streams `streamId` (e.g. session doc `{w}:s:{s}` encrypts under `doc:session-{s}`, preview comments `{w}:pc:{s}` under `doc:preview-comment-{s}`, Roost `{w}:sh:{s}` under `roost:{w}:sh:{s}`, Flocks under `flock:{flockDocId}`, and RPC responses write to a per-requester stream `{w}:e2ee-rpc:res:<requesterDeviceIdHex>`). Grants MUST bind the exact HKDF `resource` (§2.3 table) so unwrapped keys match real clients. Attachments already use per-file random keys (`packages/shared/src/encrypted-attachment.ts`).
- **Binding `grantId` without changing `ContentFrameV1` wire layout or overwriting SDK `additionalData`.** `formats-v1` §11.2 already supports optional `additionalData` (`0..1024 B`) authenticated in both AEAD AAD (`lody-content-aad-bound/v1\0`) and the device signature (`lody-content-signature-bound/v1\0`). Because transports like Roost already pass a 51-byte `lsce::envelope_aad` in `additionalData`, capability 3 defines a composite encoding committing **both** `grantId(16)` and the original SDK `baseAdditionalData` (§2.3), with the outer stream envelope carrying `scopedGrantId` so readers can reconstruct it before verifying — zero change to the inner `ContentFrameV1` wire layout.
- **`docEpoch(u16be)` enables channel rotation on rekey.** `docEpoch` is already in `D` (HKDF) and `HeaderPrefix` (AEAD AAD and device signature), fixed to `0` in v1 (`unsupported-document-epoch`). Capability 3 uses `docEpoch` derived deterministically from the ledger to rotate `MachineFlock` and RPC channel keys on in-place rekey without a registry. Per-session `docEpoch` revocation is deferred beyond capability 3 v1.

### 1.3 Ledger, Merkle State Digest, and Snapshot Evolution

- **Dedicated `kind = 3` leaf (no v1 reservation needed).** `formats-v1` §6.2 already branches `DeviceLeaf` by `kind`. Capability 3 defines a dedicated `kind = 3` leaf encoding omitting `membershipId`, activated under `stateDigestVersion = 2` and `SnapshotV8` strictly after `[9, [3]]`. Nothing needs to be reserved in v1.
- **Compatibility with pre-capability-3 history.** v1 legally allows revoking a `kind = 1` machine and readmitting it under the same `machineId` (`formats-v1` §6.2). Capability 3 preserves all valid pre-`[9, [3]]` history so existing workspaces can upgrade cleanly, and enforces cross-kind `machineId` uniqueness only for new bindings created after `[9, [3]]` (see §2.1 and Open Decisions).

### 1.4 Quotas and the 4,096 Active-Device Cap

- **Capability 2's 32/128 per-member limit stays unchanged.** `kind = 3` is org-owned and never consumes any member's personal quota or blocks recovery device `R`.
- **Workspace 4,096 cap applies to org-key-holding active devices.** `packages/e2ee-core/src/host/staging.ts` caps `EpochStagedGroupDto.envelopes` at `4,096` because every org-key-holding active device needs an X-Wing envelope per rotation. Because `kind = 3` never receives `K_e` envelopes, it does not occupy staging slots and gets an independent workspace-wide quota under capability 3.

### 1.5 Pre-Capability-3 Product Rule

Until capability 3 is implemented, audited, and enabled, **E2EE workspaces MUST NOT attach platform-hosted cloud machines**, because admitting one as `kind = 1` hands `K_e` to the platform. Plaintext workspaces are unaffected.

---

## Part 2: Capability 3 Design

### 2.1 Ledger Model (`kind = 3`, `scoped_machine`)

**Guarantees:** Every member can cryptographically audit cloud machines from the verified ledger, confirm they hold no `K_e`, rely on Owner/Admin governance independent of any individual member, and evict a revoked or rekeyed cloud machine's access under explicit, honest cutoff semantics.

- **Activation:** Declared monotonically via `[9, [3]]` by an active `personal` (`kind = 0`) device of an Owner or Admin; takes effect strictly after the declaration position.
- **Admission and in-place rekey (`tag 4`, `kind = 3`):**
  - Layout: `[4, 3, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(deviceId(32) | null)]`.
  - Signer MUST be an active `personal` (`kind = 0`) device of an `owner` or `admin`.
  - **Post-activation bidirectional cross-kind `machineId` uniqueness (preserving v1 history):** Pre-`[9, [3]]` pure-`kind = 1` history (which may legally contain revoked-and-readmitted `kind = 1` entries with the same `machineId`) is preserved as-is. After `[9, [3]]`, uniqueness is enforced in **both directions**:
    - Any new `kind = 3` admission (`replaces == null`) MUST reject any `machineId` ever used (active or historical) by any `kind = 1` or `kind = 3` device.
    - Any new `kind = 1` admission (`replaces == null`) MUST ALSO reject any `machineId` ever used (active or historical) by any `kind = 3` device (closing the reverse attack where a `tag 5`-revoked `kind = 3` machine could decrypt a newly admitted `kind = 1` machine's `MachineFlock` and RPC under the same `(orgEpoch, 0)` before rotation).
    *(Alternative: a dedicated `kind = 3` channel resource namespace; see Open Decision 9.)*
  - **Atomic rekey and 16-bit `channelDocEpoch` bound:** When `replaces != null`, the replaced device MUST be an active `kind = 3` device with the same `machineId`. Atomic replacement preserves `generationId`, increments `replacementCount`, and preserves the active count. Because `docEpoch` is `u16be` (`0..65,535`), `replacementCount` MUST NOT wrap: at `replacementCount == 65,535`, further in-place atomic rekey is rejected (`invalid-operation` / `device-quota-exceeded`) and the admin must revoke and admit a new `machineId` identity.
  - Strict `KeyBundle` validation (`formats-v1` §3.1, including strict Ed25519 `transportPublicKey`) and global component-key uniqueness (§3.3) apply unchanged.
- **Revocation, eviction, and honest post-revocation read semantics (`tag 12` and `tag 5`):**
  - Because derived subkeys contain no `deviceId` in `D`, a revoked or rekeyed cloud machine's keys remain cryptographically valid until `K_e` rotates or `docEpoch` advances.
  - **Default hard revoke (`tag 12`):** Capability 3 extends `tag 12` (`revokeDeviceAndPublishEpoch`) so any active `personal` (`kind = 0`) device of an `owner` or `admin` can revoke an active `kind = 3` target and atomically publish `K_{e+1}`.
  - **Soft revoke (`tag 5`):** Any active `personal` device of an `owner` or `admin` may revoke a `kind = 3` target via `[5, targetDeviceId]`. `tag 5` retains `epoch.rotationRequired = true` (matching v1).
  - **Post-revocation read cutoff (explicit owner choice, Open Decision 1):** Under [whitepaper 0.21](../../../../specs/e2ee/whitepaper.md) (lines 138–140), personal devices that have verified a newer epoch before installing `K_{e+1}` may still seal under the previous epoch for up to 15 minutes from first observing the rotation. Therefore:
    - **Option 1 (simplest v1, preserves whitepaper 15-minute grace):** Narrow the revocation guarantee honestly to *"the revoked cloud machine cannot decrypt any content sealed under the new epoch `K_{e+1}`"*; content sealed during a writer's 15-minute old-epoch grace window remains decryptable by a copied VM volume.
    - **Option 2 (stricter isolation):** Require writers to stop sealing under the old epoch immediately upon verifying a `kind = 3` revocation (keeping drafts local until `K_{e+1}` is installed), trading offline/weak-network availability for immediate cutoff on synced devices (while still subject to the freshness window of devices that have not yet synced the revocation).
  - **In-place rekey channel vs session keys:** On atomic replacement (`replaces != null`), `MachineFlock` and `rpc:*` switch deterministically to `channelDocEpoch = replacementCount` within `generationId` (0 on initial admission, 1 on first rekey, etc.), so a copied old VM volume cannot decrypt new channel tasks or injected Role/MCP payloads. Previously delivered session keys remain cryptographically valid under `(orgEpoch, 0)` until `K_e` rotates; rekey does **not** migrate session keys locally (sessions must be re-granted to the new `deviceId`, and suspected volume compromise must be paired with a `K_e` rotation; see Open Decision 1).
- **Zero org-key exclusion:** `kind = 3` devices are permanently excluded from epoch-rotation staging recipient lists (`tag 7 / 8 / 11 / 12`) and epoch-key backfill queues.
- **Possession evidence and VM join anchor:**
  - New domain `lody-e2ee/possess-scoped/v1\0` with `evidenceBody = [genesis, 3, keyBundle, machineId, provisioningId, expiresAt]`, dual-signed (`deviceSignature` + `controlSignature`). `kind = 3` itself cryptographically identifies the device as platform-hosted in the approving Owner/Admin UI; `provisioningId` and `expiresAt` bind the evidence to a concrete provisioning attempt.
  - Define the VM's join anchor (Owner/Admin-signed admission-record hash + checkpoint anchor) as a sixth entry path alongside 0.21 Phase 5's five entry paths.
- **Checkpoints (`tag 13`):** Disallow `kind = 3` from signing `tag 13` so cloud machines have zero ledger write authority.
- **Digest and snapshot evolution:** At positions after `[9, [3]]`, checkpoints commit `stateDigestVersion = 2` (dedicated `kind = 3` leaves omitting `membershipId` and carrying `generationId`, `replacementCount`, `machineId`) and checkpoint snapshots use `SnapshotV8`.

### 2.2 Execution, Fork Handling, and Write Authority

**Guarantees:** A compromised cloud machine cannot control any other machine, cannot be triggered by a Guest, cannot operate on stale ledger state, cannot forge writes after a ledger-verified rotation or revocation, and cannot write outside its strict resource/purpose allowlist.

- **One-way cross-machine control (`authorizeMachineExecution`):**
  - **Cross-machine control hard-banned:** Reject `kind = 3` unconditionally as requester of any cross-machine `ExecutionIntent`, any Machine RPC request (`purpose = 8`), or any cross-machine scheduled task.
  - **Self-targeted `kind = 2` machine inputs & schedules:** Local CLI flows (`session-inbox-deliver`, `declared-workflow`, `session-edit-and-resend-service`, in-session automations) sign `ExecutionIntent` `kind = 2` (`machineInput`) targeting their own `machineId`. Capability 3 presents an explicit owner choice (Open Decision 5): allow `kind = 2` ONLY when `targetMachineId == own machineId` inside an active `read-write` granted session, OR disable all `kind = 3` intents in v1. Workspace-wide **schedules** (`{workspaceId}:sr`, `ExecutionIntent` `kind = 3`) are **disabled on `kind = 3` in capability 3 v1**.
  - **Eligible callers:** Active `personal` (`kind = 0`) or local `machine` (`kind = 1`) devices of an active `owner`, `admin`, or `member`. `guest`, `recovery` (`kind = 2`), and other `kind = 3` devices are denied. Both the hosted wake path and `authorizeMachineExecution` reject `guest`.
- **Sender-side check before dispatching tasks or secrets (P1-5):**
  - Because `kind = 3` receives its machine-channel keys at admission, any invoking client MUST verify an active matching `(sessionId, granteeDeviceId, grantId, access)` **before** sealing and sending any session task payload, Role prompt, or MCP config over `MachineFlock` or RPC.
  - **Credential scoping:** `rpc-secret` decrypts to plaintext on the VM. Long-lived bearer credentials capable of controlling other devices or workspace management (`packages/shared/src/mcp-authentication.ts`) MUST NOT be injected into a `kind = 3` machine; injected MCP credentials MUST be scoped/delegated to the task or explicitly excluded.
- **Org-owned sharing policy and historical-Admin trust assumption (P1-6):**
  - `OrgMachineSharingPolicyV1` carries a composite control signature by an active `personal` (`kind = 0`) device of an `owner` or `admin`, bound to `(workspaceId, genesis, machineId, generationId)`, stored either inside `MachineFlock` or in a dedicated default-keyed policy resource (Open Decision 4). Concurrent updates by multiple Admins resolve via monotonic `revision` + `previousDigest` CAS.
  - **Explicit trust assumption for demoted Admins:** Because a demoted Admin retains its private key, `revision + previousDigest` alone cannot prove to a newly joined device that a policy was signed before demotion. Consistent with [machine sharing](../../../../specs/e2ee/machine-sharing.md) (lines 43–58), capability 3 v1 explicitly relies on the hosted backend checking signer eligibility at CAS time and serving the latest committed policy (an optional stronger design anchors policy digests in a verifiable ledger/checkpoint reference; see Open Decision 4).
- **Fork-claim conflicts:** For org-owned `kind = 3`, halt authority shifts from single-member `ownerMembershipId` to any `owner` or `admin` membership, resolved by an Owner/Admin personal device.
- **Strict 15-minute freshness:** Cloud machines receive **no** 4h/24h backend-outage grace window ([outage Spec](../../../../specs/e2ee/execution-freshness-outage.md)); execution fails closed whenever verified ledger freshness exceeds 15 minutes.
- **No client re-signing bypass:** Clients MUST NOT re-sign `kind = 3`-originated content into resources `kind = 3` is forbidden to write (such as `{workspaceId}:meta` or `WorkspaceFlock`).

### 2.3 Resource Mapping, Key-Grant Protocol, Mailbox, Registry, and Write Cutoff

**Guarantees:** Derived keys match real client encryption resources; sub-session grants never silently leak parent file indexes; renewal cannot deadlock; `read-only` grants cannot write; and write authority lapses on ledger-verified rotation or revocation with cryptographic proof of pre-close frames.

#### Exact Resource, Stream, Purpose, and Token-Scope Table (P1-1, P1-2)

Let `w = workspaceId`, `s = sessionId`, `m = machineId`, `m_b64 = unpadded-base64url(utf8(m))`:

| Logical room | Loro Streams `streamId` | HKDF `resource` (`formats-v1` §11.2) | Allowed `kind = 3` purposes | `kind = 3` token scope |
| --- | --- | --- | --- | --- |
| MachineFlock | `{w}:mf:{m}` | `flock:{w}:mf:{m}` | `3` (`flock-update`), `4` (`flock-snapshot`) at `(orgEpoch, channelDocEpoch)` | Read/write (own machine only) |
| Machine RPC request | `{w}:e2ee-rpc:req:{m_b64}` | `rpc:{m_b64}` | *(read only; `8` forbidden for write)* | Read-only (own request stream) |
| Machine RPC response | `{w}:e2ee-rpc:res:{requesterDeviceIdHex}` | `rpc:{m_b64}` | `9` (`rpc-response`) at `(orgEpoch, channelDocEpoch)` | Write **bound to authorized pending request** (never wildcard `res:*`) |
| Session doc | `{w}:s:{s}` | `doc:session-{s}` | `1` (`doc-update`), `2` (`doc-snapshot`) | Read-only or read-write per grant |
| Roost session history | `{w}:sh:{s}` | `roost:{w}:sh:{s}` | `10` (`roost-update`) only (no snapshots) | Read-only or read-write per grant |
| Preview comments | `{w}:pc:{s}` | `doc:preview-comment-{s}` | `1` (`doc-update`), `2` (`doc-snapshot`) | Read-only or read-write per grant |
| Code Collab file index *(separate shared resource)* | `{w}:fi:{ownerSessionId}`, `{w}:fis:{ownerSessionId}` | `flock:{w}:fi:{ownerSessionId}`, `flock:{w}:fis:{ownerSessionId}` | `3` (`flock-update`), `4` (`flock-snapshot`) | **Omitted by default for sub-sessions**; granted only if explicitly approved |

- **Parent-session file index rule (P1-2):** For sub-sessions, `ownerSessionId` resolves to `parentSessionId` (`apps/cli/src/lib/message-handler.ts`), so `fi:`/`fis:` expose shared file trees and allow writes to a shared index. Granting a sub-session MUST omit `fi:`/`fis:` by default unless the user explicitly approves the shared parent index (or a sub-session-isolated index is used). Every signed grant explicitly enumerates the approved session and any separately approved shared resources.
- **Forbidden global resources** (never granted keys or tokens): `{w}:meta` (`resource: "meta"`), `WorkspaceFlock` (`{w}:wf` / `flock:{w}:wf`), `{w}:shortcut-index` (`flock:{w}:shortcut-index`), `{w}:sr` (`flock:{w}:sr`), and ungranted sessions.

#### Sealed Key-Grant Envelope (`ScopedKeyGrantV1`), Mailbox, and Registry Ordering (P1-3, P1-4)

- **Grantor rule:** Only an active `personal` (`kind = 0`) device may issue, renew, or close a grant (never `kind = 1` local machines, `guest`, `recovery`, or `kind = 3`). Any active Owner/Admin `kind = 0` device or the original grantor's `kind = 0` device may close a grant.
- **Grant body** (canonical CBOR, separating machine-channel grants from session grants so `sessionId` is explicitly signed):
  ```text
  ScopedChannelGrantBodyV1 = [
    1,                // grantVersion = 1
    1,                // grantKind = 1 (machine channel)
    genesis,          // bstr(32)
    grantId,          // bstr(16)
    grantorDeviceId,  // bstr(32) (must be active kind = 0)
    granteeDeviceId,  // bstr(32) (must be active kind = 3)
    granteeMachineId, // bstr(1..256), strict UTF-8
    orgEpoch,         // uint (u32)
    expiresAt,        // uint (Unix UTC ms)
    ledgerPosition,   // uint (u64)
    ledgerHead,       // bstr(32)
    entries,          // array(1..N) of [hkdfResource(tstr), purposeScope(uint), docEpoch(u16), keyCheck(bstr(32))]
  ]

  ScopedSessionGrantBodyV1 = [
    1,                // grantVersion = 1
    2,                // grantKind = 2 (session)
    genesis,          // bstr(32)
    grantId,          // bstr(16)
    grantorDeviceId,  // bstr(32) (must be active kind = 0)
    granteeDeviceId,  // bstr(32) (must be active kind = 3)
    granteeMachineId, // bstr(1..256), strict UTF-8
    sessionId,        // tstr: explicitly bound approved session ID
    orgEpoch,         // uint (u32)
    access,           // uint (0 = summary-only, 1 = read-only, 2 = read-write)
    expiresAt,        // uint (Unix UTC ms)
    ledgerPosition,   // uint (u64)
    ledgerHead,       // bstr(32)
    entries,          // array(0..N) of [hkdfResource(tstr), purposeScope(uint), docEpoch(u16), keyCheck(bstr(32))]
                      // (empty when access == 0; >= 1 session resource when access in {1, 2}:
                      //  doc:session-{s}, roost:{w}:sh:{s}, doc:preview-comment-{s})
    sharedEntries,    // array(0..M) of [hkdfResource(tstr), purposeScope(uint), docEpoch(u16), keyCheck(bstr(32))]
                      // (empty when access == 0; separately approved shared resources, e.g. parent fi:/fis:)
  ]
  ```
  where `entries` and `sharedEntries` are strictly sorted by `(hkdfResource, purposeScope, docEpoch)`, enforce the hard resource allowlist above, carry exact HKDF `resource` strings (not raw stream IDs), and bind `keyCheck = SHA-256("lody-e2ee/scoped-subkey-check/v1\0" || genesis || hkdfResource || purposeScope || orgEpoch || docEpoch || subkey)`. When `access == 0` (`summary-only`), both `entries` and `sharedEntries` MUST be empty, no subkeys are sealed, and the grant **cannot** be exchanged for any read or write Loro Streams token on the original session (`s:`, `sh:`, `pc:`, `fi:`, `fis:`) — it solely authorizes the invoking client's pre-dispatch check (§2.2) to send a handoff summary payload over the machine channel. The grantee verifies freshness and fork-claim rules on `(ledgerPosition, ledgerHead)`.
- **Sealed payload & envelope signature:** When `entries` or `sharedEntries` is non-empty, `XWingSealedBox` (`formats-v1` §19.1, `info = "lody-e2ee/scoped-key-grant/v1\0"`, `aad = encodeCbor(grantBody)`) seals the concatenated 32-byte subkeys in `entries` followed by `sharedEntries` order (omitted / empty bytes when `access == 0`), signed by `grantorDeviceId` with ECDSA-P384 (`96 B`, low-S) over `"lody-e2ee/scoped-key-grant/v1\0" || encodeCbor(grantBody) || sealedBox`.
- **Existing-session historical visibility (P1-4, Open Decision 2):** When granting an existing session spanning earlier `orgEpoch`s (where Roost forbids snapshots) or earlier frames in the current `orgEpoch`, owner chooses among: (a) explicit historical-epoch selection (issuing one `ScopedKeyGrantV1` per selected `orgEpoch`, acknowledging that granting the current `orgEpoch` also exposes pre-grant frames in that epoch), (b) **summary-only handoff** (issuing a `ScopedSessionGrantBodyV1` with `access = 0`, zero key entries, and zero original-session stream tokens, then sending a handoff summary payload over the machine channel), or (c) **continuous read-write with an isolated post-handoff key** (advancing to an independent post-handoff key boundary or new session stream, explicitly defining what history the first post-handoff snapshot includes so raw pre-handoff ciphertext stays unreadable).
- **Write-ahead ordering between registry and mailbox (P1-3):**
  - Grants are delivered via a `K_e`-independent backend mailbox keyed by `(genesis, granteeDeviceId)` (eliminating post-rotation renewal deadlock; initial channel grants are posted immediately at admission/rekey).
  - **Strict ordering (idempotent by `grantId`):** The `kind = 0` grantor MUST persist the verifiable grant entry in the member-readable, cloud-machine-unreadable grant registry (e.g., `WorkspaceFlock`) and submit the signed public grant metadata **before** the mailbox permits pickup of the sealed `ScopedKeyGrantV1` envelope. Audit records distinguish `"granted"` from `"picked-up"`.
  - Renewal MUST re-check current eligibility of the session, grantor, and grantee `kind = 3` device. If owner chooses not to register `read-only` grants in the registry, audit and auto-renewal guarantees are explicitly scoped to `read-write` grants only.

#### `grantId` Frame Binding, Provisional vs Committed Acceptance, and Cutoff Roots (P0-2, P0-3)

- **Composite `additionalData` binding `grantId` + SDK AAD (preserving Roost, inner `ContentFrameV1`, and keyless gateway):** Every `kind = 3` content frame written to a granted session MUST pass the following composite `additionalData` into `ContentFrameV1` (§11.2, zero inner wire-layout change):
  ```text
  ScopedFrameAdditionalData =
    "lody-e2ee/scoped-grant-aad/v1\0" (30 B)
    || grantId(16)
    || u16be(len(baseAdditionalData))
    || baseAdditionalData
  ```
  where `baseAdditionalData` is the room's existing SDK authentication data (e.g., Roost's 51-byte `lsce::envelope_aad`, or empty when the room has none; total `48 + len(baseAdditionalData) <= 1,024 B`). The outer stream envelope carries `scopedGrantId` (`16 B` / 32 hex chars) alongside the `ContentFrameV1` bytes. **Division of labor:**
  - **Keyless hosted gateway** (preserving [whitepaper](../../../../specs/e2ee/whitepaper.md) line 283; holds no content keys): reconstructs `ScopedFrameAdditionalData` from `scopedGrantId` + `baseAdditionalData`, verifies the `ContentFrameV1` ECDSA-P384 device signature, and checks backend-visible write-grant metadata and the resource/purpose allowlist.
  - **Key-holding client readers**: reconstruct `ScopedFrameAdditionalData`, verify the `ContentFrameV1` device signature and grant/commitment rules below, and verify the **AEAD tag** and decrypt using the session subkey.
  Any tampering with `scopedGrantId` breaks both signature and AEAD verification, and frames from an earlier closed grant cannot be replayed under a later re-grant in the same `(orgEpoch, docEpoch)`.
- **Write notice (`ScopedWriteGrantNoticeV1`):** For `read-write` session grants (`access == 2`), the grantor signs `encodeCbor(ScopedSessionGrantBodyV1)` alone with a **composite control signature** (`ML-DSA-65 + ECDSA-P384`) under dedicated domain `"lody-e2ee/scoped-write-notice/v1\0"` and appends it to an append-only, signature-verified set (ignoring CRDT deletes).
- **Provisional vs committed acceptance (deterministic cutoff set):**
  - **Provisional (`暂收`):** A `kind = 3` frame received live that passes the live checks below is held only in **provisional** state (not merged into durable session state or folded into a user-signed snapshot) until it enters a signed commitment.
  - **Durable acceptance receipt (`ScopedAcceptedFramesReceiptV1`):** A `kind = 0` personal device periodically (e.g., on turn completion, before `expiresAt`, or at explicit close) commits an RFC 9162 Merkle root `acceptedFramesRoot(32)` over a deterministic set of verified `kind = 3` frame leaves `(genesis, hkdfResource, granteeDeviceId, grantId, orgEpoch, docEpoch, SHA-256(completeFrame))` with a composite control signature (`"lody-e2ee/scoped-accepted-receipt/v1\0"`), enforcing the same signer identity, per-entry `(hkdfResource, purpose, docEpoch)`, `orgEpoch`, and `expiresAt` checks for every included frame. Clients merge a provisional `kind = 3` frame into durable session state only once it is covered by a valid `ScopedAcceptedFramesReceiptV1` (or a ledger `closedFramesRoot`), and discard provisional frames excluded by a ledger cutoff unless later explicitly adopted via `ScopedPostHocApprovalV1`.
- **Verifiable explicit close record (`ScopedGrantCloseV1`) and natural expiry:**
  - Closing a grant mid-epoch emits a composite-signed `ScopedGrantCloseV1` (`"lody-e2ee/scoped-grant-close/v1\0"`) binding `(genesis, grantId, granteeDeviceId, orgEpoch, ledgerPosition, ledgerHead, closedFramesRoot(32))` referencing the deterministic committed set up to close.
  - **Honest trust boundary:** Only a **verified ledger epoch rotation or `kind = 3` revocation/rekey** is a cryptographically enforced write cutoff against operator + VM collusion; mid-epoch explicit close still relies on honest hosted-backend delivery of `ScopedGrantCloseV1` until the next ledger rotation/revocation.
  - **Ordinary replay after natural `expiresAt` or mid-epoch close:** Because accepted pre-expiry / pre-close frames are already backed by `ScopedAcceptedFramesReceiptV1` (or `ScopedGrantCloseV1`), newly joined readers replay legitimate history without requiring per-frame user post-hoc approval.
- **State-transition rules for ledger `closedFramesRoot`:**
  - Every ledger record that terminates write authority for a `kind = 3` device or an `orgEpoch` MUST commit `closedFramesRoot(32)` (referencing the deterministic union of committed `ScopedAcceptedFramesReceiptV1` roots up to that cutoff):
    - **`tag 4` (`kind = 3`, `replaces != null`):** terminates the replaced `kind = 3` device -> commits `closedFramesRoot` for the replaced device.
    - **`tag 5` (`revokeDevice` on `kind = 3`):** terminates that `kind = 3` device -> commits `closedFramesRoot` for that device.
    - **`tag 7` (`publishEpoch`), `tag 8` (`removeMemberAndPublishEpoch`), `tag 12` (`revokeDeviceAndPublishEpoch`):** advance `orgEpoch` (terminating all `kind = 3` grants in the retired `orgEpoch`, plus the revoked device in `tag 12`) -> commit `closedFramesRoot` covering all active `kind = 3` grants in the retired `orgEpoch`.
    - **`tag 11` (`abandonEpoch`):** also advances `orgEpoch`, while preserving Owner recovery when the Owner lacks the abandoned epoch's key ([control-plane availability](../../../../specs/e2ee/control-plane-availability.md)): `tag 11` commits the latest **previously verified** commitment root (or an empty root if none was ever committed for the abandoned epoch), never requiring the Owner to fetch or decrypt frames from an unusable epoch.
  - **Reader cutoff lookup:** For any closed/historical `kind = 3` frame `(granteeDeviceId, orgEpoch)`, readers locate the **earliest ledger record** that terminated either `granteeDeviceId`'s active status (`tag 4` replace / `tag 5` / `tag 12`) or `orgEpoch`'s active status (`tag 7 / 8 / 11 / 12`), and verify the Merkle inclusion proof against that record's `closedFramesRoot`.
  - **Delayed pre-close frames vs post-revocation approvals:** Delayed frames may be backfilled as pre-close history **only** with a valid Merkle inclusion proof under that committed `closedFramesRoot`. Any content accepted by a `kind = 0` personal device **outside** `closedFramesRoot` MUST be recorded as a distinct **new post-hoc user approval** (`ScopedPostHocApprovalV1`, composite-signed by that `kind = 0` device over the specific frame digest(s)), never disguised as pre-revocation history. *(Loro peer counter ceilings remain rejected.)*
- **Reader verification rule (P0-2 fix):** Readers accept a `kind = 3` session frame ONLY under one of three branches:
  1. **Live (provisional until receipted):**
     - Outer `scopedGrantId` reconstructs `ScopedFrameAdditionalData`, `ContentFrameV1` signature and AEAD verify;
     - Valid composite-signed `ScopedWriteGrantNoticeV1` (`access == 2`) exists for `grantId`;
     - **`frame.signerDeviceId == notice.granteeDeviceId`**;
     - `(hkdfResource, purpose, docEpoch)` matches a specific entry in `notice.entries` or `notice.sharedEntries`, and `frame.orgEpoch == notice.orgEpoch`;
     - `frame.signerDeviceId` is **currently active** on the verified ledger, `frame.orgEpoch` is the **current** verified org epoch, `notice.expiresAt` is not expired, and no `ScopedGrantCloseV1` has been observed for `grantId`.
     - Frame is held as **provisional** until covered by a `ScopedAcceptedFramesReceiptV1` or ledger `closedFramesRoot`, at which point it merges into durable session state.
  2. **Historical / closed (durable replay):**
     - If a ledger record has terminated `frame.signerDeviceId` or `frame.orgEpoch`: exact leaf `(genesis, hkdfResource, frame.signerDeviceId, grantId, orgEpoch, docEpoch, SHA-256(completeFrame))` verifies via a Merkle inclusion proof against the `closedFramesRoot` of the **earliest** terminating ledger record (`tag 4` replace / `5` / `7` / `8` / `11` / `12`), with `frame.signerDeviceId == notice.granteeDeviceId`.
     - Otherwise (natural `expiresAt` expiry or mid-epoch `ScopedGrantCloseV1` before any ledger rotation/revocation): exact leaf verifies via a Merkle inclusion proof against a valid composite-signed `ScopedAcceptedFramesReceiptV1` (predating `expiresAt`) or `ScopedGrantCloseV1`, with `frame.signerDeviceId == notice.granteeDeviceId`.
  3. **Explicit post-hoc user approval:**
     - Carries a distinct composite-signed `ScopedPostHocApprovalV1` by an authorized `kind = 0` personal device.
- **Per-session `docEpoch` revocation (deferred):** Deferred past capability 3 v1; v1 uses ledger rotation (`tag 12` / `tag 7`) for session revocation and ledger-derived `channelDocEpoch` for rekey channel rotation.

### 2.4 Hosted Backend and Application Contract

- **Device-bound org credential:** The VM authenticates to the hosted backend ONLY with a workspace-scoped credential bound to its `deviceId` (never a member's account session or legacy CLI token).
- **Backend-visible grant metadata:** Posted alongside `ScopedKeyGrantV1` (after registry persistence) so the token minter verifies eligibility and mints exact `read-only` / `read-write` tokens without seeing decrypted content.
- **Complete Loro Streams & transport scope for `kind = 3`:**
  - `{workspaceId}:ledger:{genesisHash}` (read-only, for 15-minute freshness and intent verification);
  - Its own sealed-grant mailbox (`granteeDeviceId`, read/ack);
  - Its own `MachineFlock` (`{workspaceId}:mf:{machineId}`, read/write);
  - Its own RPC request stream (`{workspaceId}:e2ee-rpc:req:{m_b64}`, read-only), per-request-authorized RPC response writes (`{workspaceId}:e2ee-rpc:res:{requesterDeviceIdHex}`, never wildcard `res:*`), and iroh dialing via verified `transportPublicKey`;
  - Presence publishing scoped to its own presence;
  - Explicitly granted session streams per the §2.3 table (`s:`, `sh:`, `pc:`, and `fi:`/`fis:` only when explicitly approved as a shared resource);
  - Attachment relay scoped to granted sessions only.
- **Task intake & durable dispatch:** Exclusively via own `MachineFlock` and RPC/iroh channel — never via `{workspaceId}:meta`.
- **Per-turn Role and MCP injection:** Invoking client verifies active session grant first (§2.2), resolves Role instructions and scoped MCP configuration locally, and injects them per turn inside the encrypted execution payload (and `rpc-secret` v2 for scoped secrets).

---

## Alternatives Considered

1. **Reusing `kind = 1` with server-side stream filtering.** Rejected: `kind = 1` receives `K_e` and `historyPacket`, giving the operator cryptographic access to the entire workspace history.
2. **All-zero `membershipId` sentinel (`0x00 * 16`) in `DeviceLeafBase`.** Rejected: v1 does not reserve `0x00 * 16`; `machine-sharing.ts:627-628` would treat any two `kind = 3` machines as owners of each other; and `policy.ts:247-252` would pool all `kind = 3` devices into one 32/128 bucket. Dedicated `kind = 3` leaves under `stateDigestVersion = 2` / `SnapshotV8` require zero v1 reservation.
3. **Revoking/rekeying `kind = 3` without `K_e` rotation or channel `docEpoch` bump.** Rejected: derived keys contain no `deviceId`, so a copied VM volume would keep decrypting channels and granted sessions indefinitely.
4. **Loro peer counter ceiling as write cutoff.** Rejected (P0-3): signing only a counter ceiling does not bind specific frame content (allowing forged replacements for the same counter range), snapshots do not prove per-update authorship, and Roost has no Loro peer counter.
5. **Shipping per-session `docEpoch` revocation or mid-epoch collusion-proof close logs in capability 3 v1.** Deferred: adds registry/continuity complexity; ledger rotation/revocation + `grantId`-bound frames + frame-digest close records give the simplest provable v1 baseline.

---

## Open Decisions for Owner

Each item lists options and trade-offs:

1. **Post-revocation read cutoff & rekey session handling (P0-1):**
   - *Option 1 (simplest v1):* Keep whitepaper 0.21's 15-minute old-epoch write grace for personal devices and narrow the revocation guarantee to "revoked cloud machine cannot decrypt content sealed under `K_{e+1}`". *Trade-off:* preserves offline/weak-network UX; a copied VM volume can read messages sealed during the 15-minute grace window.
   - *Option 2 (stricter isolation):* Writers immediately stop sealing under the old epoch upon verifying a `kind = 3` revocation (keeping drafts local until `K_{e+1}` installs). *Trade-off:* stronger cutoff on synced devices, reduced availability when `K_{e+1}` delivery is delayed (still bounded by unsynced devices' freshness).
   - *Rekey session keys:* Confirm rekey rotates channels automatically (`channelDocEpoch`) and requires re-granting sessions (never migrating keys locally), with suspected volume compromise paired with a `K_e` rotation.
2. **Existing-session historical visibility on first grant (P1-4):**
   - *Option A (Explicit historical epochs):* User selects at grant time whether to include historical `orgEpoch`s (issuing one grant per epoch, knowing current-epoch pre-grant frames are also readable). *Trade-off:* full session context on Roost/Loro without new crypto boundaries; exposes pre-grant history in granted epochs.
   - *Option B1 (Summary-only handoff):* Issue a `ScopedSessionGrantBodyV1` with `access = 0` (`summary-only`, empty `entries`/`sharedEntries`, zero keys, cannot mint original-session stream tokens) and send a handoff summary payload over the machine channel. *Trade-off:* zero original-session exposure with a clean signed authorization for the sender's pre-dispatch check, but the cloud machine cannot directly read or write the original session stream.
   - *Option B2 (Continuous read-write with isolated post-handoff key):* Enable an independent post-handoff key boundary (or new post-handoff session stream) for continuous read-write, explicitly defining what user-selected state the first post-handoff snapshot contains. *Trade-off:* zero exposure of raw pre-handoff frames while keeping continuous read-write, at the cost of a new key boundary/stream handoff mechanism.
3. **Parent-session file indexes (`fi:` / `fis:`) for sub-sessions (P1-2):**
   - *Option A (recommended):* Omit `fi:`/`fis:` by default when granting a sub-session; require explicit separate approval for shared parent indexes. *Trade-off:* prevents silent cross-session file-tree exposure; Code Collab index features on sub-sessions need an extra approval or sub-session-isolated index.
4. **Grant registry location and `read-only` auditability (P1-3):**
   - Store the write-ahead grant registry in `WorkspaceFlock` vs a dedicated member-only encrypted stream; decide whether `read-only` grants are also registered (full auditability + renewal vs lighter `read-only` grants with audit/renewal explicitly narrowed to `read-write` only).
5. **Grantor eligibility and lifecycle:**
   - Beyond `kind = 0` personal devices (fixed): (a) any non-guest member with access to the session vs Owner/Admin only; (b) must the grantor be the session creator or a writer; (c) whether active grants close when the grantor is removed, demoted to Guest, or revoked.
6. **Org-owned sharing policy placement & demoted-Admin proof (P1-6):**
   - Store `OrgMachineSharingPolicyV1` in `MachineFlock` vs a dedicated default-keyed policy resource; confirm relying on hosted CAS eligibility checks for demoted Admins (matching `machine-sharing.md`) vs anchoring policy digests in the ledger/checkpoints.
7. **Self-targeted `kind = 2` machine inputs:**
   - Allow `kind = 3` to sign `kind = 2` (`machineInput`) ONLY for `targetMachineId == own machineId` inside an active `read-write` session (keeps session inbox, workflows, edit-and-resend, in-session automations working) vs disable all `kind = 3` intents in v1. Schedules remain off in v1 either way.
8. **Workspace `kind = 3` quota & rekey accounting (P1-7):**
   - Suggested starting point: `<= 64` active and `<= 512` lifetime per workspace (separate from 4,096 org-key-holding active cap); decide whether atomic rekeys consume lifetime slots (noting `channelDocEpoch` hard-caps at `65,535` replacements regardless).
9. **Post-activation bidirectional `machineId` uniqueness vs separate `kind = 3` channel namespace (P1-7):**
   - *Recommended:* Enforce bidirectional cross-kind historical uniqueness for new bindings after `[9, [3]]` (preserving pre-activation pure-`kind = 1` history, rejecting both `kind = 3` reusing any `kind = 1/3` ID and `kind = 1` reusing any `kind = 3` ID). *Trade-off:* keeps uniform `flock:{w}:mf:{m}` and `rpc:{m_b64}` names; requires checking historical `kind = 3` IDs during `kind = 1` admission.
   - *Alternative:* Namespace `kind = 3` channel resources separately (`flock:{w}:smf:{m}`, `srpc:{m_b64}`). *Trade-off:* eliminates cross-kind key collision structurally without bidirectional ID checks, at the cost of a second channel naming convention.
10. **Channel subkey renewal trigger after `K_e -> K_{e+1}` & `tag 13` disallow:**
    - Automatic channel subkey renewal by the rotating admin's client upon committing `K_{e+1}` (keeps unattended work alive; recommended) vs lazy renewal; confirm disallowing `kind = 3` from signing `tag 13`.

---

## Phasing and Dependencies

Capability 3 lands **after** the 0.21 migration (Phases 1–7); it does not block v1 freeze or opening.

### Pending Pre-Freeze Acceptance & Low-Cost Hooks in Current 0.21 Phases

- **0.21 Phase 3 / 3a-R (#3802, pending acceptance):** Implement #3806 and #3813 rules — higher snapshot/manifest/retained version `-> upgrade-required`, persisted host halt, and post-restart incoming/outgoing halt behavior.
- **0.21 Phase 4:** Switch `contentPermissions` (`replay.ts`) and `authorizeMachineExecution` (`machine-sharing.ts`) from device-kind deny-lists to explicit allowlists.
- **0.21 Phase 5:** Keep fork-claim halt authority and entry-path anchors pluggable.

### Specs and Formats to Revise or Add

- **Spec revisions:** [whitepaper](../../../../specs/e2ee/whitepaper.md) (0.22+), [foundations](../../../../specs/e2ee-foundations.md), [machine sharing](../../../../specs/e2ee/machine-sharing.md), [execution freshness during a backend outage](../../../../specs/e2ee/execution-freshness-outage.md), [control-plane availability](../../../../specs/e2ee/control-plane-availability.md), [permission ledger](../../../../specs/e2ee/permission-ledger.zh.md).
- **New byte-layout Spec:** `kind = 3` admission/replacement/revocation (`tag 4` replace / `5` / `7` / `8` / `11` / `12` with `closedFramesRoot`), `possess-scoped/v1`, `stateDigestVersion = 2`, `SnapshotV8`, `ScopedChannelGrantBodyV1` / `ScopedSessionGrantBodyV1` (including `access = 0` summary-only), `ScopedWriteGrantNoticeV1`, `ScopedAcceptedFramesReceiptV1`, `ScopedGrantCloseV1`, `ScopedPostHocApprovalV1`, composite `ScopedFrameAdditionalData` (`grantId` + `baseAdditionalData`) + outer `scopedGrantId`, and `OrgMachineSharingPolicyV1`.

### Implementation Phases

| Capability-3 Phase | Scope | Depends on 0.21 Phase |
| --- | --- | --- |
| **C3-1: Spec & vectors** | Settle the 10 open decisions above; author byte-layout Spec and independent Python test vectors (`kind = 3` ledger, `SnapshotV8`, `channelDocEpoch` + `65,535` cap, `ScopedChannelGrantBodyV1` / `ScopedSessionGrantBodyV1`, `ScopedWriteGrantNoticeV1`, `closedFramesRoot` inclusion proofs, `ScopedFrameAdditionalData`). | 0.21 Phase 1 (done) & Phase 3 |
| **C3-2: Ledger, eviction & snapshot** | Implement `[9, [3]]`, `kind = 3` admission/replacement/revocation **together with** `tag 12` on `kind = 3`, `rotationRequired` on `tag 5`, `closedFramesRoot` commitment, ledger-derived `channelDocEpoch` (hard cap `65,535`), zero-`K_e` recipient exclusion, post-activation bidirectional cross-kind `machineId` uniqueness (preserving v1 history), `possess-scoped/v1`, VM join anchor, `stateDigestVersion = 2`, `SnapshotV8`, and independent `kind = 3` quota. | 0.21 Phase 3 & Phase 5 |
| **C3-3: Grant mailbox, registry, notices & close proofs** | Implement `ScopedKeyGrantV1` (`XWingSealedBox` with exact HKDF resource table), write-ahead grant registry + `K_e`-independent sealed-grant mailbox, admission channel bootstrap, post-rotation renewal, composite-signed `ScopedWriteGrantNoticeV1`, `closedFramesRoot` Merkle inclusion proofs + `ScopedPostHocApprovalV1`, and `OrgMachineSharingPolicyV1`. | 0.21 Phase 4, Phase 6 & C3-2 |
| **C3-4: Execution, write allowlist & hosted isolation** | Enforce one-way control in `authorizeMachineExecution`, sender-side grant check & scoped MCP credentials, 15-minute freshness without outage grace, Owner/Admin fork-claim authority, gateway + reader `grantId`-bound write allowlist + close-record cutoff enforcement, device-bound VM org credentials, exact Loro Streams + per-request RPC response token scoping, and per-turn Role/MCP injection. | 0.21 Phase 4, Phase 5 & C3-3 |
| **C3-5: Verification, external audit & rollout** | Cross-implementation vector tests, negative tests (v1 client `upgrade-required` halt on `[9, [3]]` and `SnapshotV8`, zero `K_e` leakage, copied-volume rekey/revoke eviction, post-close & re-grant replay rejection, `read-only` write rejection, parent `fi:`/`fis:` isolation, reverse-control & Guest wake refusal), extend external cryptographic audit to capability 3, then enable cloud machines in E2EE workspaces. | 0.21 Phase 7 & C3-4 |

## Evidence

- `packages/e2ee-core/src/internal/ledger/policy.ts`: `SUPPORTED_CAPABILITIES = new Set([1, 2])`, `declareCapabilities` (`upgrade-required`), capability-2 32/128 counters, `rotationRequired` on revoke/replace, `canGovern`.
- `packages/e2ee-core/src/internal/foundation/content-format.ts`: `encodeDocumentContext` (`docEpoch` in `D`, rejected when `!= 0` in v1), `contentKeyInfo`, optional `additionalData` binding.
- `packages/shared/src/workspace-streams-content.ts`: exact room-to-HKDF-resource mappings (`meta`, `doc:{docId}`, `flock:{flockDocId}`, `roost:{w}:sh:{s}`).
- `packages/loro-streams-rpc/src/e2ee-resource.ts`: `e2eeRpcResource`, `e2eeRpcRequestStream`, `e2eeRpcResponseStream` (per-requester response stream).
- `apps/cli/src/lib/message-handler.ts` & `apps/cli/src/lib/code-collab/AGENTS.md`: parent-session `ownerSessionId` resolution for `fi:`/`fis:`.
- `packages/shared/src/mcp-authentication.ts`: MCP credential fields requiring scoping/exclusion on `kind = 3`.
- `packages/e2ee-core/src/internal/machine-sharing.ts` & [machine sharing Spec](../../../../specs/e2ee/machine-sharing.md): `authorizeMachineExecution` and hosted CAS freshness assumption.
- `packages/e2ee-core/src/host/staging.ts`: `EpochStagedGroupDto` 4,096-envelope limit tied to org-key recipients.
- `packages/shared/src/encrypted-attachment.ts`: per-file random attachment keys.
- [Roost stream format](../../../../specs/roost-streams-format.md): Roost resource binding and no-snapshot rule.
- [Whitepaper 0.21](../../../../specs/e2ee/whitepaper.md), [formats-v1](../../../../specs/e2ee/formats-v1.md) (with #3806 and #3813), and [0.21 proposal](2026-12-03-e2ee-pq-signatures-and-checkpoints.md).
- Verification status: proposal only; no capability 3 formats, vectors, or runtime paths are implemented or verified yet; pre-freeze halt/version-mapping implementation in #3802 remains pending acceptance.
