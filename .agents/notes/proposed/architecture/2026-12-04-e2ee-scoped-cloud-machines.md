# E2EE scoped cloud machines (capability 3)

Status: proposed
Translation: current

[中文](2026-12-04-e2ee-scoped-cloud-machines.zh.md)

## Abstract

Platform-hosted cloud machines run on infrastructure managed by the service operator without an OS keychain, so admitting them as ordinary `kind = 1` machines in an encrypted workspace would hand the workspace epoch key `K_e` and full history to the platform, allow compromised cloud machines to issue reverse execution intents against user devices, and tie team assets to a single member's lifecycle and device quota. This proposal first verifies that supporting restricted cloud machines does not block the E2EE v1 format freeze (whitepaper 0.21 and `formats-v1`), and then outlines a post-freeze `capability 3` design introducing an org-owned `kind = 3` (`scoped_machine`) device class with zero org epoch keys, hard one-way execution control, explicit per-session subkey grants sealed with X-Wing, strict 15-minute freshness, and tightly scoped stream tokens. None of the capability 3 formats or runtime paths are implemented yet; several encoding and governance choices remain open for owner decision, and encrypted workspaces must not attach platform-hosted cloud machines until capability 3 lands.

## Context

Lody is introducing platform-hosted cloud machines that run on operator-managed compute with persistent cloud volumes and no hardware-backed OS keychain. Reusing the v1 `kind = 1` (`machine`) model in E2EE workspaces breaks three core guarantees of [whitepaper 0.21](../../../../specs/e2ee/whitepaper.md) and [formats-v1](../../../../specs/e2ee/formats-v1.md):

1. **Org-key exposure.** Under v1, every active device receives `K_e` and `historyPacket`. Giving `K_e` to a platform-hosted machine enables the hosting infrastructure to decrypt every session and historical message across the workspace.
2. **Reverse control.** `authorizeMachineExecution` (`packages/e2ee-core/src/internal/machine-sharing.ts`) allows any active non-guest device — including a `kind = 1` machine — to request execution on another machine (and on same-member machines without a sharing policy). A compromised cloud machine could therefore control local user machines.
3. **Ownership and quota mismatch.** `kind = 1` machines bind to one `membershipId`. When the provisioning member leaves, a team cloud machine is revoked; other admins cannot take over its lifecycle or sharing policy; and reprovisioning burns the member's capability-2 `32 active / 128 lifetime` quota, potentially locking out their recovery device `R`.

Plaintext workspaces are unaffected by these E2EE constraints.

## Part 1: Pre-Freeze Check (v1 Freeze Readiness)

Verified against `specs/e2ee/whitepaper.md` (0.21), `specs/e2ee/formats-v1.md`, and the current `packages/e2ee-core` implementation, **this requirement does not block the v1 format freeze**. Every extension needed for `scoped_machine` can land incrementally under `capability 3` after v1 freezes.

### 1.1 Capability Gating Prevents Old Clients from Leaking `K_e`

- **Monotonic declaration and fail-closed replay.** In `packages/e2ee-core/src/internal/ledger/policy.ts` (`declareCapabilities`), any active personal device of an Owner or Admin can append `[9, [3]]` at any position. Any verifier whose `SUPPORTED_CAPABILITIES` does not contain `3` immediately fails with `upgrade-required` instead of skipping the record or continuing replay.
- **Identical gate across all entry paths.** `specs/e2ee/formats-v1.md` requires full replay, checkpoint/snapshot join (§7.1 step 1), and retained-state restore (§8.2) to validate `capabilities` first and halt with `upgrade-required` before computing any derived state, `stateDigest`, or key-recipient set.
- **No accidental `K_e` delivery.** All epoch-key staging and backfill paths derive recipients exclusively from a verified `LedgerView`, and backend compare-and-swap (CAS) rejects appends from clients halted at an older position. Therefore, a v1-only client can never observe a post-`[9, [3]]` ledger state and can never seal `K_e` to a `kind = 3` device.
- **Pre-freeze documentation clarification (no byte changes).** `formats-v1` §4.5 and §4.6 explicitly record fail-closed behavior for unknown `kind >= 3`, unknown operation tags, and unknown capabilities, define position-scoped capability extensions (new device kinds, leaf encodings, binding tables, state tables / `stateDigestVersion`, snapshot versions, and non-key-holding device kinds), and phrase org-key recipients as "all org-key-holding active devices" (under v1, all three kinds hold org keys).

### 1.2 Content Frame v1 and Subkey Derivation

- **Per-session key derivation already exists.** In `specs/e2ee/formats-v1.md` §11.2 (and `packages/e2ee-core/src/internal/foundation/content-format.ts`), canonical document context is:
  ```text
  D = genesis(32) || orgEpoch(u32be) || docEpoch(u16be) || u16be(len(resource)) || resource
  ```
  Document purposes (`1=doc-update`, `2=doc-snapshot`, `3=flock-update`, `4=flock-snapshot`, `10=roost-update`) derive a 32-byte `docKey` via HKDF-SHA-256 over `K_e` with `info = "lody-document-key/v1\0" || D`. Granting access to a session therefore requires sealing only the derived 32-byte key(s), never `K_e`.
- **Two distinct session resources.** Per [Loro Streams UserSpace](../../../docs/loro-streams-user-space.md), a session uses two stream resources: `{workspaceId}:s:{sessionId}` (session state/history) and `{workspaceId}:sh:{sessionId}` (Roost session history). Because `resource` is part of `D`, they derive two distinct 32-byte `docKey`s; a session grant must carry both derived keys (or explicitly scope which resource(s) it covers). Attachments already use per-attachment random keys inside the session document.
- **`docEpoch` single-session revocation.** `docEpoch(u16be)` is already in both `D` (HKDF) and `HeaderPrefix` (AEAD AAD and device signature), fixed to `0` in v1 (`unsupported-document-epoch` in `content-format.ts`). Capability 3 can relax `docEpoch > 0` to revoke a single session without rotating `K_e`, paired with a signed session-level `docEpoch` registry so readers reject `kind = 3` frames written under an obsolete `docEpoch`.
- **Machine-private channels.** `MachineFlock` (`{workspaceId}:mf:{machineId}`, purposes `3`/`4`) derives one 32-byte `docKey` per `orgEpoch`; `rpc:<unpadded-base64url(machineIdUtf8)>` uses non-document purposes `8` (`rpc-request`) and `9` (`rpc-response`) with `info = "lody-content-key/v1\0" || D || purposeCode`, deriving two separate 32-byte subkeys per `orgEpoch`. All three can be granted independently and must be renewed after each org-epoch rotation (`K_e -> K_{e+1}`).

### 1.3 Ledger, Merkle State Digest, and Snapshot Evolution

- **Per-kind leaf encoding already exists.** `formats-v1.md` §6.2 already branches `DeviceLeaf` by `kind` (`210 B` `DeviceLeafBase` for `kind = 0, 2`; `244 + len(machineId)` B appending `generationId(32)` and `machineId` for `kind = 1`).
- **Encoding org-owned `membershipId` (trade-off).** `DeviceLeafBase` currently contains a fixed 16-byte `membershipId`. Two options exist for `kind = 3`:
  - **Option A — All-zero sentinel (`0x00 * 16`) in `DeviceLeafBase`.** Preserves the fixed 210-byte row stride in `devicesTable`, minimizing snapshot decoder churn. Downside: every consumer iterating `devicesTable` must remember that `0x00 * 16` is not a member in `membershipsTable`, creating a permanent footgun if a check forgets to exclude the sentinel (and requires forbidding `0x00 * 16` as a real `membershipId`).
  - **Option B — Dedicated `kind = 3` leaf encoding (omitting `membershipId`) or separate `scopedMachinesTable` under `stateDigestVersion = 2` + `SnapshotV8`.** Makes org-ownership explicit in the wire and state model so member-scoped loops cannot accidentally treat a cloud machine as member-owned. Downside: bumps `stateDigestVersion` to `2` and snapshot transport to `SnapshotV8` once capability 3 is active.
  - **Recommendation:** Option B (explicit org-owned leaf without `membershipId`, activated only at positions after `[9, [3]]`).
- **Bindings and structural invariants.** `machineBindingsTable` (`formats-v1.md` §7.1) currently holds rows only for `kind == 1`. Under capability 3, unique active `machineId` must span both `kind = 1` and `kind = 3` (either by allowing `kind in {1, 3}` in `machineBindingsTable` or checking disjointness against a dedicated `scopedMachineBindingsTable`). Structural invariants in §7.1 rule 3 must also exempt `kind = 3` from member ownership while keeping `owner` governance checks (`canGovern` in `policy.ts`) restricted to `kind in {0, 2}`.

### 1.4 Quotas and the 4,096 Active-Device Cap

- **Capability 2's 32/128 limit stays unchanged.** Because `kind = 3` is org-owned, it does not belong to any `membershipId` and never consumes personal quotas or blocks recovery device `R`.
- **Workspace 4,096 active-device cap.** `packages/e2ee-core/src/host/staging.ts` caps `EpochStagedGroupDto.envelopes` at `4,096` specifically because each org-key-holding active device needs one X-Wing envelope per rotation. Because `kind = 3` never receives `K_e` envelopes, it does not occupy staging slots. Under capability 3, the 4,096 cap should govern **org-key-holding active devices** (`kind in {0, 1, 2}`), while `kind = 3` gets an independent workspace-wide quota (e.g., active cap and lifetime cap) so cloud-machine churn cannot starve ordinary devices or staging.

### 1.5 Pre-Capability-3 Product Rule

Until capability 3 is implemented and enabled, **E2EE workspaces MUST NOT attach platform-hosted cloud machines**, because admitting one as `kind = 1` would hand `K_e` to the platform. Plaintext workspaces are unaffected.

---

## Part 2: Capability 3 Design

### 2.1 Ledger Model (`kind = 3`, `scoped_machine`)

**Guarantees:** Every member can cryptographically audit which cloud machines exist in the workspace, confirm they hold no `K_e`, and rely on Owner/Admin governance independent of any individual member's tenure.

- **Activation:** Declared monotonically via `[9, [3]]` by an active `personal` device of an Owner or Admin. Takes effect strictly after the declaration position.
- **Admission and atomic replacement (`tag 4`, `kind = 3`):**
  - Layout: `[4, 3, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(deviceId(32) | null)]`.
  - Signer MUST be an active `personal` (`kind = 0`) device of an `owner` or `admin`. Ordinary `member`, `guest`, `recovery`, `machine`, and `scoped_machine` devices are rejected (`unauthorized`).
  - `machineId` MUST be unique across all active `kind = 1` and `kind = 3` bindings. When `replaces != null`, the replaced device MUST be an active `kind = 3` device with the same `machineId` (atomic key replacement preserves `generationId` and active count).
  - Global component-key uniqueness (`formats-v1.md` §3.3) and strict `KeyBundle` validation (§3.1, including strict Ed25519 `transportPublicKey`) apply unchanged.
- **Revocation (`tag 5`):**
  - Any active `personal` device of an `owner` or `admin` may revoke any active `kind = 3` device via `[5, targetDeviceId]`.
  - **No `K_e` rotation required:** Because `kind = 3` never holds `K_e`, revoking or replacing a `kind = 3` device MUST NOT set `epoch.rotationRequired = true`, and `tag 12` (`revokeDeviceAndPublishEpoch`) is neither required nor appropriate for `kind = 3` (though rotating `K_e` separately remains allowed if an admin wants to invalidate all outstanding subkeys at once).
- **Zero org-key exclusion:** `kind = 3` devices are permanently excluded from epoch-rotation staging recipient lists (`tag 7 / 8 / 11 / 12`) and epoch-key backfill queues.
- **Possession evidence:** New domain `lody-e2ee/possess-scoped/v1\0` (or `possess/v4`) with `evidenceBody = [genesis, 3, keyBundle, machineId, custodyTag]` (where `custodyTag = "cloud-hosted-file"`), dual-signed by the joining cloud machine (`deviceSignature` + `controlSignature`). Binding `custodyTag` into the signed evidence ensures the approving Owner/Admin UI displays a cryptographically bound "platform-hosted, file custody" confirmation rather than a server-supplied label.
- **Checkpoints (`tag 13`):** Recommend **disallowing** `kind = 3` from signing `tag 13` so cloud machines have zero ledger write authority of any kind (see Open Decisions).
- **Digest and snapshot evolution:** At positions where capability 3 is active, checkpoints commit `stateDigestVersion = 2` (incorporating `kind = 3` leaves / `scopedMachinesTable` without `membershipId`) and checkpoint snapshots use `SnapshotV8` (extending `SnapshotV7` with `kind = 3` metadata and updated structural invariants). Positions before `[9, [3]]` retain `stateDigestVersion = 1` and `SnapshotV7`.

### 2.2 Execution and Write Authority

**Guarantees:** A compromised cloud machine cannot control any other device, cannot be triggered by a Guest, cannot operate on stale ledger state, and cannot pollute arbitrary workspace streams.

- **Hard one-way control (`authorizeMachineExecution`):**
  - **Never an initiator:** Reject `kind = 3` unconditionally as the signer/requester of any `ExecutionIntent` (`kind = 1, 2, 3`), any Machine RPC request (`purpose = 8`), or any cross-machine scheduled task.
  - **Eligible callers:** Active `personal` (`kind = 0`) or local `machine` (`kind = 1`) devices belonging to an active `owner`, `admin`, or `member`. `guest`, `recovery` (`kind = 2`), and other `kind = 3` devices are unconditionally denied.
  - **Org-owned sharing policy:** Because `kind = 3` has no `ownerMembershipId`, its sharing policy (if project/session-scoped beyond "all non-guest members") is signed by any active `personal` device of an `owner` or `admin`, bound to `(workspaceId, genesis, machineId, generationId)` without a single member owner.
  - **No Guest wake/trigger:** Both the hosted backend wake path and `authorizeMachineExecution` reject `guest` callers.
- **Strict 15-minute freshness:** Cloud machines do **not** receive the 4h/24h backend-outage grace windows of [execution freshness during a backend outage](../../../../specs/e2ee/execution-freshness-outage.md). Execution fails closed if verified ledger freshness exceeds 15 minutes or the ledger cannot be reached.
- **Signed-frame write allowlist:** Both the hosted gateway and client readers enforce that any Content Frame v1 signed by a `kind = 3` device MUST match one of three targets:
  1. Its own `MachineFlock`: resource `{workspaceId}:mf:{machineId}`, purpose `3` (`flock-update`) or `4` (`flock-snapshot`).
  2. Its own RPC responses: resource `rpc:<unpadded-base64url(machineIdUtf8)>`, purpose `9` (`rpc-response`) only (never `8`).
  3. An explicitly `read-write`-granted session: resource `{workspaceId}:s:{sessionId}` or `{workspaceId}:sh:{sessionId}`, purpose `1` (`doc-update`), `2` (`doc-snapshot`), or `10` (`roost-update`), verified against an active `read-write` grant notice and current `docEpoch`.
  All other frames signed by `kind = 3` (including `{workspaceId}:meta`, `WorkspaceFlock`, other machines' channels, or `read-only` sessions) are rejected.

### 2.3 Explicit Per-Session Key-Grant Protocol

**Guarantees:** A cloud machine only decrypts explicitly approved sessions and its own channels; `read-only` grants cannot be escalated to writes; org-epoch rotation naturally expires unrenewed sessions; and `docEpoch` enables instant single-session revocation.

- **Key-grant envelope (`ScopedKeyGrantV1`):**
  - **Grant body** (canonical CBOR):
    ```text
    ScopedKeyGrantBodyV1 = [
      1,                // grantVersion = 1
      genesis,          // bstr(32)
      grantId,          // bstr(16)
      grantorDeviceId,  // bstr(32)
      granteeDeviceId,  // bstr(32) (must be active kind = 3)
      granteeMachineId, // bstr(1..256), strict UTF-8
      orgEpoch,         // uint (u32)
      docEpoch,         // uint (u16)
      access,           // uint (1 = read-only, 2 = read-write)
      expiresAt,        // uint (Unix UTC ms)
      ledgerPosition,   // uint (u64)
      ledgerHead,       // bstr(32)
      entries,          // array(1..N) of [resource(tstr), purposeScope(uint)]
    ]
    ```
    where `purposeScope` identifies whether the sealed 32-byte key is a document key (`docKey`) or a specific non-document key (`rpc-request` / `rpc-response`), and `entries` is strictly sorted by `(resource, purposeScope)`.
  - **Sealed payload:** `XWingSealedBox` (`formats-v1.md` §19.1) sealed to `granteeDeviceId`'s verified `encryptionPublicKey` (`info = "lody-e2ee/scoped-key-grant/v1\0"`, `aad = encodeCbor(ScopedKeyGrantBodyV1)`), containing the concatenated 32-byte derived subkeys matching `entries` in order.
  - **Grantor signature:** ECDSA-P384 device signature (`96 B`, low-S) by `grantorDeviceId` over `"lody-e2ee/scoped-key-grant/v1\0" || encodeCbor(ScopedKeyGrantBodyV1) || sealedBox`.
  - **Historical epochs on existing sessions:** When a user explicitly grants an existing session spanning multiple `orgEpoch`s, the grantor issues one `ScopedKeyGrantV1` per selected `orgEpoch` (e.g., current `orgEpoch` only, or selected historical `orgEpoch`s as well).
- **Renewal after org-epoch rotation (`K_e -> K_{e+1}`):**
  - **Own channels (`MachineFlock`, `rpc-request`, `rpc-response`):** Any online Owner/Admin (or authorized member) device re-grants the three `e+1` channel subkeys upon observing `K_{e+1}` (or on next wake/RPC dispatch).
  - **Sessions:** Not bulk-renewed. Unrenewed sessions naturally lose access to `e+1` frames; a session is renewed only when an authorized user sends a new turn or explicitly re-grants it on the cloud machine.
- **Reader verification of `read-write` authority (`ScopedWriteGrantNotice`):**
  - When issuing a `read-write` session grant, the grantor also writes the public signed grant notice (`[ScopedKeyGrantBodyV1, grantorSignature]` without the X-Wing ciphertext, or signed over `ScopedKeyGrantBodyV1` alone so readers do not need the ciphertext) into the session document (e.g., a dedicated `scopedGrants` map inside the session CRDT).
  - Before accepting any content frame signed by `kind = 3` in that session, every reader verifies:
    1. A matching `ScopedWriteGrantNotice` exists with `access == 2` (`read-write`), matching `genesis`, `granteeDeviceId`, `resource`, `orgEpoch`, and `docEpoch`.
    2. `grantorDeviceId` was an active non-guest, non-`kind=3`, non-recovery device at the grant's verified ledger state (and is still valid under the session's authorization rules).
    3. `frame.docEpoch` equals the session's current `docEpoch` (not revoked).
- **Enforcing `read-only` grants:**
  - A `read-only` grant (`access == 1`) is never published as a `read-write` notice, and the hosted backend issues only a read-only Loro Streams token for that session. Even if a compromised cloud machine or malicious gateway attempts to inject a frame signed by `kind = 3`, every client reader rejects it for lacking a valid `read-write` notice.
- **`docEpoch` single-session revocation:**
  - To revoke a cloud machine's access to one session without rotating `K_e`, any authorized member publishes a signed `SessionDocEpochRecord` (`[genesis, sessionId, orgEpoch, newDocEpoch, ledgerPosition, ledgerHead]` signed with P-384) inside the session document (and in a lightweight signed revocation pointer readable before opening new frames).
  - All ordinary clients switch to encrypting new frames under `newDocEpoch` (deriving a fresh `docKey` the cloud machine does not have) and reject any frame signed by `kind = 3` with `frame.docEpoch < newDocEpoch` (after the revocation cutover). Historical frames already written before the cutover remain readable by ordinary clients.

### 2.4 Hosted Backend and Application Contract

**Guarantees:** Even metadata exposure is minimized, and the cloud machine runs with zero access to workspace-wide catalogs.

- **Loro Streams token scoping:** Tokens minted for a `kind = 3` device MUST restrict `streamId` claims strictly to:
  - `{workspaceId}:mf:{machineId}` (read/write);
  - `rpc:<base64url(machineId)>` (read requests, write responses);
  - Explicitly granted `{workspaceId}:s:{sessionId}` and `{workspaceId}:sh:{sessionId}` (read-only or read-write matching the grant).
- **Hard exclusions:** Never issue tokens or keys for `{workspaceId}:meta` (`doc-metadata`), `WorkspaceFlock`, `{workspaceId}:shortcut-index`, or any ungranted session.
- **Task intake:** Cloud machines receive work exclusively via their own `MachineFlock` and `rpc:<machineId>` channels; they never enumerate or subscribe to workspace-wide session lists.
- **Per-turn Role and MCP injection:** Because cloud machines cannot read `WorkspaceFlock` or workspace Role/MCP definitions, the invoking client resolves the active Role prompt and MCP configuration locally and injects them per turn inside the encrypted execution payload (and `rpc-secret` v2 for secret values).

---

## Open Decisions for Owner

1. **Org-owned device encoding in ledger/snapshot:** Option B (explicit `kind = 3` leaf without `membershipId` under `stateDigestVersion = 2` + `SnapshotV8`, recommended) vs Option A (`0x00 * 16` sentinel in `DeviceLeafBase`).
2. **Workspace-wide `kind = 3` quota numbers:** Suggested starting point: `<= 64` active and `<= 512` lifetime per workspace (separate from the 4,096 org-key-holding active device cap).
3. **Checkpoint (`tag 13`) signing by `kind = 3`:** Recommend disallowing `kind = 3` from signing `tag 13` so cloud machines have zero ledger write privileges, versus keeping v1's "any active device" rule.
4. **Who may issue session grants (`ScopedKeyGrantV1`):** Any non-guest member with access to the session (recommended for smooth UX), or restricted to Owner/Admin? And should `read-write` grant notices use P-384 device signatures (compact, matches execution intents) or composite control signatures (post-quantum durable in long-lived session history)?
5. **Channel subkey renewal trigger after org-epoch rotation:** Automatic renewal by the rotating admin's client immediately after committing `K_{e+1}` (for active `kind = 3` machines), or lazy renewal on next user interaction?
6. **Grant expiry enforcement on historical playback:** Confirm that `expiresAt` is enforced at write/gateway acceptance time (and soft-checked on live receipt), while readers opening archived history still verify historical frames that were valid when written (analogous to revoked devices' historical frames).

---

## Phasing and Dependencies

Capability 3 is scheduled **after** the current 0.21 migration Phases 1–5 (and does not block v1 freeze or opening).

### Specs and Formats to Revise or Add

- **Spec revisions:** [whitepaper](../../../../specs/e2ee/whitepaper.md) (0.22+), [foundations](../../../../specs/e2ee-foundations.md), [machine sharing](../../../../specs/e2ee/machine-sharing.md), [execution freshness during a backend outage](../../../../specs/e2ee/execution-freshness-outage.md), [control-plane availability](../../../../specs/e2ee/control-plane-availability.md), [permission ledger](../../../../specs/e2ee/permission-ledger.zh.md).
- **New byte-layout Spec (or `formats-v1` capability-3 companion):** `kind = 3` admission/revocation/evidence (`possess-scoped/v1`), `stateDigestVersion = 2` and `SnapshotV8`, `ScopedKeyGrantV1` + `ScopedWriteGrantNotice`, `SessionDocEpochRecord`, and org-owned machine-sharing policy framing.

### Implementation Phases

| Capability-3 Phase | Scope | Depends on 0.21 Phase |
| --- | --- | --- |
| **C3-1: Spec & vectors** | Settle the 6 open decisions above; author byte-layout Spec and independent Python test vectors (`kind = 3` ledger, `SnapshotV8`, `ScopedKeyGrantV1`, `docEpoch > 0`). | 0.21 Phase 1 (done) & Phase 3 |
| **C3-2: Ledger & snapshot** | Implement `[9, [3]]`, `kind = 3` admission/replacement/revocation, zero-`K_e` recipient exclusion, `possess-scoped/v1`, `stateDigestVersion = 2`, `SnapshotV8`, and independent `kind = 3` quota. | 0.21 Phase 3 & Phase 5 |
| **C3-3: Execution, write allowlist & `docEpoch`** | Enforce one-way control in `authorizeMachineExecution`, 15-minute freshness without outage grace, gateway + reader write allowlist, and `docEpoch > 0` support + `SessionDocEpochRecord`. | 0.21 Phase 4 & C3-2 |
| **C3-4: Key-grant protocol & hosted scoping** | Implement `ScopedKeyGrantV1` (using `XWingSealedBox`), `ScopedWriteGrantNotice` in session docs, channel subkey renewal, Loro Streams token scoping, and per-turn Role/MCP injection. | 0.21 Phase 4, Phase 6 & C3-3 |
| **C3-5: Verification & rollout** | Cross-implementation vector tests, negative tests (old client `upgrade-required`, zero `K_e` leakage, reverse-control refusal, `read-only` write rejection, `docEpoch` revocation, Guest wake refusal), then enable cloud machines in E2EE workspaces. | 0.21 Phase 7 & C3-4 |

## Evidence

- `packages/e2ee-core/src/internal/ledger/policy.ts`: `SUPPORTED_CAPABILITIES = new Set([1, 2])`, `declareCapabilities` (`upgrade-required` on unknown capability), `admitDevice` capability-2 32/128 quota, `canGovern`.
- `packages/e2ee-core/src/internal/foundation/content-format.ts`: `encodeDocumentContext` (`docEpoch` already in `D`, rejected when `!= 0` in v1), `contentKeyInfo` (document vs non-document HKDF `info`).
- `packages/e2ee-core/src/internal/machine-sharing.ts`: `authorizeMachineExecution` (currently permits active `kind = 1` devices as requesters and relies on single-member `ownerMembershipId`).
- `packages/e2ee-core/src/host/staging.ts`: `EpochStagedGroupDto` 4,096-envelope cap tied to org-key recipients.
- [Loro Streams UserSpace](../../../docs/loro-streams-user-space.md): `{workspaceId}:meta`, `{workspaceId}:s:{sessionId}`, `{workspaceId}:sh:{sessionId}` stream separation.
- [Whitepaper 0.21](../../../../specs/e2ee/whitepaper.md), [formats-v1](../../../../specs/e2ee/formats-v1.md), and [0.21 proposal](2026-12-03-e2ee-pq-signatures-and-checkpoints.md).
- Verification status: proposal only; no capability 3 formats, vectors, or runtime paths are implemented or verified yet.
