# E2EE scoped cloud machines (v1 base ledger registry + delegated grants)

Status: proposed
Translation: current

[中文](2026-12-04-e2ee-scoped-cloud-machines.zh.md)

## Abstract

Platform-hosted cloud machines run on operator-managed infrastructure without an OS keychain, so admitting them as ordinary `kind = 1` machines in an encrypted workspace would hand the workspace epoch key `K_e` and full history to the platform, allow compromised cloud machines to issue reverse execution intents against user devices, and tie team assets to a single member's lifecycle and device quota. On 2026-12-05, the owner finalized the architecture: **(i)-refined shipped as part of the pre-GA v1 base format** — adding a dedicated `cloudMachines` registry table directly to the v1 permission ledger (**no `capability 3`**, **no `SnapshotV8`**, **no `stateDigestVersion = 2`**). Because the 18-element `SnapshotV7` only existed in pre-release dev builds (shipped `v0.119.0` and `nightly.3` are v5), version numbers remain unchanged; clients and the hosted backend cut over to the updated v1 format together, pre-release workspaces with old checkpoints are recreated per Phase 7, and pre-cutover builds encountering the new format halt per §4.5 (persisted across restarts). Cloud machines are **not `devices`**, hold **default zero permissions**, never receive `K_e`, never sign checkpoints (`tag 13`), and never initiate cross-machine execution; all session access comes strictly from delegated X-Wing subkey grants issued by eligible `kind = 0` session writers. Meanwhile, the main ledger guarantees safety-code-bound inventory auditability, single-record atomic revoke + epoch rotation (`tag 16`), cryptographic workspace quotas (`<= 64` active / `<= 512` lifetime, independent of the `4,096` active device cap and capability-2 `32/128` member caps), and bidirectional active `machineId` uniqueness across `devices` (`kind = 1`) and `cloudMachines`. This document specifies the complete design, the exact v1 changes to [`formats-v1`](../../../../specs/e2ee/formats-v1.md), the rework required on already-merged Phase 3 / backend `#4596` / `e2ee-lab` code, and the new Phase 4x/5x implementation split. External audit of the v1 base format is a prerequisite for opening E2EE; the cloud-machine runtime can be feature-flagged and enabled independently after its runtime audit completes.

## Context and Finalized Owner Decisions

Lody is introducing platform-hosted cloud machines that run on operator-managed compute with persistent cloud volumes and no hardware-backed OS keychain. Reusing the v1 `kind = 1` (`machine`) model in E2EE workspaces breaks three core guarantees of [whitepaper 0.21](../../../../specs/e2ee/whitepaper.md) and [formats-v1](../../../../specs/e2ee/formats-v1.md):

1. **Org-key exposure.** Every active device in `devices` receives `K_e` and `historyPacket`, which would allow hosting infrastructure to decrypt every session and historical message in the workspace.
2. **Reverse control.** `authorizeMachineExecution` (`packages/e2ee-core/src/internal/machine-sharing.ts`) allows any active non-guest device — including a `kind = 1` machine — to request execution on another machine.
3. **Ownership and quota mismatch.** `kind = 1` machines bind to one `membershipId`: member departure revokes team cloud machines, other Admins cannot take over lifecycle or sharing policy, and reprovisioning burns personal `32 active / 128 lifetime` quotas.

Plaintext workspaces are unaffected by these E2EE constraints.

### Why `(i)-Refined` in v1 Base Was Chosen

We previously evaluated three placements: **(i) main ledger**, **(ii) separate cloud-machine ledger**, and **(iii) completely off-ledger with a per-epoch roster**. Off-ledger **(iii)** still gave up safety-code-bound inventory auditability (identical safety codes could correspond to different cloud-machine rosters) and required a dedicated roster/continuity-gap/reprovisioning state machine that narrowed the complexity gap with **(i)**. Because E2EE is pre-GA with no production data (the 18-element `SnapshotV7` only existed in pre-release dev builds; shipped `v0.119.0` and `nightly.3` are v5), placing a dedicated `cloudMachines` table directly in the **v1 base format** achieves the strongest guarantees (safety-code-bound roster, atomic revoke+rotate, ledger-enforced quotas, bidirectional `machineId` uniqueness, zero `tag 13` authority) **without** `capability 3`, `SnapshotV8`, or `stateDigestVersion = 2`. Clients and the hosted backend cut over together, and pre-release/dev workspaces with old checkpoints are recreated per Phase 7.

### Settled Decisions (All 12 Items Closed)

1. **Post-revocation read cutoff & rekey:** Retain whitepaper 0.21's 15-minute old-epoch write grace (narrowing the revocation guarantee to *"revoked cloud machine cannot decrypt content sealed under `K_{e+1}`"*). In-place rekey rotates channel keys and requires re-granting sessions; suspected volume compromise pairs with an org-key (`K_e`) rotation (`tag 16` or `tag 7`).
2. **Least-privilege historical visibility:** Default **Option A** (single-session grant, current `orgEpoch` only by default; historical `orgEpoch`s require explicit opt-in) + **B1 summary-only** (`access = 0`, zero original-session keys, zero original-session stream tokens); **B2** (isolated post-handoff key boundary for continuous read-write) is deferred.
3. **Parent-session file indexes (`fi:` / `fis:`):** Omitted by default when granting a sub-session; require separate explicit approval.
4. **Grant registry:** Stored in `WorkspaceFlock`; `read-only` grants MUST also be registered for full auditability.
5. **Grantor eligibility & lifecycle:** Any non-guest member with write permission who is a **writer of that session** may grant (from a `kind = 0` personal device); when the grantor loses eligibility (removed, demoted to Guest, or device revoked), grants they issued close for live writes.
6. **Sharing policy:** Org-owned and managed by Admins.
7. **Self-targeted machine inputs & schedules:** Disabled in v1 (schedules also off in v1). Future self-targeted work will use a user-approved `"propose"` flow (`kind = 0` approval required before execution).
8. **Quotas (ledger-enforced):** At most **64 active cloud machines** and **512 lifetime cloud-machine admissions** per workspace (recommended lifetime cap: 8× the active cap, allowing ~8 full fleet turnovers/rekeys while keeping historical table size bounded to ~150 KB; atomic in-place rekey consumes `1` lifetime slot and `0` active slots). Completely independent of the `4,096` active org-key device cap and capability-2's `32 active / 128 lifetime` per-member caps.
9. **`machineId` uniqueness:** Bidirectional active `machineId` uniqueness enforced in main-ledger replay across both `devices` (`kind = 1`) and `cloudMachines`; channel keys are additionally namespaced by `cloudDeviceId` (`cmf:{d}`, `crpc:{d}`) so rekeys automatically rotate at `docEpoch = 0` with no `u16` wrap limit.
10. **Write-history consistency:** **Option (a)** — follow whitepaper 0.21's existing concession (live writes rejected after cutoff; historical frames under a valid original grant remain replayable; old frames cannot masquerade under a new `grantId`; explicit residual risk documented in §1.3).
11. **Channel renewal on org-epoch rotation:** Rotating Owner/Admin reads active `cloudMachines` directly from the verified **main ledger** and posts `e+1` channel grants to the `K_e`-independent sealed-grant mailbox.
12. **Checkpoints (`tag 13`):** Cloud machines MUST NOT sign checkpoints (enforced by construction because `cloudMachines` are not in `devices`).

---

## Part 1: Detailed Design under `(i)-Refined` (v1 Base)

### 1.1 Main-Ledger Cloud-Machine Registry, Lifecycle, and Quotas

**Guarantees:** Identical main-ledger safety codes guarantee identical cloud-machine rosters; cloud machines are not `devices` (zero `K_e` delivery and zero `tag 13` authority by construction); hard revocation + `K_{e+1}` rotation is atomic (`tag 16`); quotas and bidirectional `machineId` uniqueness are cryptographically enforced by ledger replay; Admin governance is independent of any individual member's tenure.

- **Key bundle & `cloudDeviceId`:** Each cloud machine generates a standard v1 `KeyBundle` (`formats-v1` §3.1: strict P-384, canonical X-Wing, strict Ed25519 `transportPublicKey`) and derives `cloudDeviceId(32)` per §3.2. `cloudDeviceId` and all five component keys MUST be globally unique across **both** `devices` and `cloudMachines` (active or retired).
- **Provisioning evidence (`possess-cloud/v1`) — byte-for-byte verification:** Before `tag 14` admission, the VM generates dual-signed (`deviceSignature` + `controlSignature`) canonical CBOR evidence over `[genesis(32), keyBundle, machineId(bstr 1..256)]` under domain `"lody-e2ee/possess-cloud/v1\0"`. Both the approving Owner/Admin `kind = 0` device and the hosted backend MUST verify both signatures AND check **byte-for-byte** equality of: the workspace's `genesis(32)`, the exact `keyBundle` in `tag 14`, the exact `machineId` in `tag 14`, and `possessionDigest == SHA-256("lody-e2ee/possess-evidence/v1\0" || evidence)`. The hosted backend stores the exact evidence bytes immutably for the workspace's life.
- **Admission & atomic in-place rekey (`tag 14` — `admitCloudMachine`):**
  - Signed by an active `owner` or `admin` `kind = 0` personal device (composite control signature, §2.3).
  - **Initial admission (`replaces == null`):** Requires `machineId` not active in `devices` (`kind = 1`) OR `cloudMachines`; requires `activeCloudMachines + 1 <= 64` and `lifetimeCloudMachines + 1 <= 512`; sets `generationId = cloudDeviceId`.
  - **Atomic in-place rekey (`replaces == oldCloudDeviceId`):** Requires `oldCloudDeviceId` active in `cloudMachines` with `old.machineId == machineId`; atomically marks `oldCloudDeviceId` inactive and inserts `cloudDeviceId` active with `generationId = old.generationId`; consumes `0` active slots (succeeds at `64` active) and `1` lifetime slot (`lifetimeCloudMachines + 1 <= 512`). Because channel resources are keyed by `cloudDeviceId`, `MachineFlock` and RPC channel keys automatically rotate at `docEpoch = 0`. Previously granted sessions are **not** migrated locally and must be re-granted to the new `cloudDeviceId` (suspected volume compromise pairs with `K_e` rotation per Decision #1).
- **Revocation (`tag 15` — `revokeCloudMachine`, and atomic `tag 16` — `revokeCloudMachineAndPublishEpoch`):**
  - Signed by an active `owner` or `admin` `kind = 0` personal device. Both `tag 15` and `tag 16` MUST **reject** (`invalid-operation`) if `targetCloudDeviceId` does not exist in `cloudMachines` OR is already inactive (`active == false`).
  - **`tag 15`:** Marks `targetCloudDeviceId` inactive in `cloudMachines` and sets `rotationRequired = true` (mirroring `tag 5`).
  - **`tag 16` (atomic hard eviction):** Valid iff `tag 15` followed by `tag 7` would both be valid in order at this position; atomically marks `targetCloudDeviceId` inactive, advances `currentEpoch` to `epoch`, clears `rotationRequired = false`, and records `(commitment, historyPacket)`. Per Decision #1, whitepaper 0.21's 15-minute old-epoch write grace is retained, so the revocation guarantee is honestly scoped to *"the revoked cloud machine cannot decrypt content sealed under `K_{e+1}`"*.
- **Authenticated VM first-boot anchor (`CloudMachineBootstrapAnchorV1`):** To prevent the VM from trusting a server-supplied "this key is an Admin" claim on first boot, the approving Owner/Admin `kind = 0` device signs a provisioning handoff object (canonical CBOR ledger subset, ECDSA-P384 `96 B` device signature under `"lody-e2ee/cloud-machine-anchor/v1\0"`, analogous to `RemoteMachineOffer` §16.1):
  ```text
  CloudMachineBootstrapAnchorBodyV1 = [
    1,                        // version = 1
    workspaceIdUtf8,          // bstr(1..128)
    genesis,                  // bstr(32)
    approverDeviceId,         // bstr(32)
    approverSigningPublicKey, // bstr(97): SEC1 uncompressed P-384
    targetCloudDeviceId,      // bstr(32)
    provisioningId,           // bstr(16)
    checkpointPosition,       // uint (0 or 129 * k)
    checkpointHash,           // bstr(32) (genesis when checkpointPosition == 0)
    expiresAt,                // uint (Unix UTC ms)
  ]
  ```
  Before trusting any network response, the VM checks `targetCloudDeviceId` equals its own generated `cloudDeviceId` and `provisioningId` equals its own provisioning session, verifies the ECDSA-P384 signature against `approverSigningPublicKey`, fetches from `(checkpointPosition, checkpointHash)`, confirms `approverDeviceId` is an active Owner/Admin `kind = 0` device on that verified chain, and verifies its own `tag 14` admission. It never receives `K_e` or `historyPacket`.

### 1.2 Execution, Fork Handling, and Write Authority

**Guarantees:** A compromised cloud machine cannot control any other device, cannot trigger itself in v1, cannot be woken by a Guest, cannot operate on stale ledger state, cannot execute tasks lacking a verified target/policy/grant match, cannot have new live writes accepted after cutoff, and cannot write outside its strict resource/purpose/`grantId` allowlist.

- **Hard one-way control (`authorizeCloudMachineExecution`) & per-task VM verification:**
  - **Zero initiator authority:** Cloud machines are not in `devices`, so any main-ledger `ExecutionIntent` (`kind = 1, 2, 3`), Machine RPC request (`purpose = 8`), or cross-machine scheduled task signed by `cloudDeviceId` is automatically rejected.
  - **Self-targeted inputs & schedules (Decision #7):** Disabled in v1 (schedules also off in v1). Future self-targeted workflows will use a `"propose"` flow where the cloud machine proposes and a user's `kind = 0` personal device approves before execution.
  - **Eligible callers:** Active `personal` (`kind = 0`) or local `machine` (`kind = 1`) devices of an active `owner`, `admin`, or `member` in `devices`. `guest`, `recovery` (`kind = 2`), and other cloud machines are denied. Both the hosted wake path and `authorizeCloudMachineExecution` reject `guest`.
  - **Mandatory per-task VM checklist:** Before executing ANY task, the VM MUST verify all five conditions: (1) caller is an eligible active `kind = 0/1` non-guest device on the verified main ledger (`<= 15 min` freshness); (2) current verified `OrgMachineSharingPolicyV1` authorizes the caller for this `(machineId, generationId)` and project/session; (3) the signed intent's target binds the VM's **exact current active `cloudDeviceId`** (and `grantId` for session turns) — so an atomic `tag 14` in-place rekey immediately invalidates any prior intent targeting the old `cloudDeviceId`; (4) the referenced session has an active, non-expired matching `ScopedKeyGrantV1` (`grantId`, `sessionId`, `orgEpoch == currentOrgEpoch`, `access`); and (5) the task's deduplication ID (`requestId` / `intentId`) has not already been executed.
  - **Gateway-verifiable RPC response binding:** Because `requestId` and `requestDigest` reside inside the encrypted RPC payload, the outer authenticated (unencrypted) RPC request stream envelope carries `(rpcRequestId(16), requesterDeviceId(32), targetCloudDeviceId(32))` — also bound via `additionalData` into the inner `ContentFrameV1` AEAD & device signature so the gateway cannot tamper with them. The cloud machine's `purpose = 9` (`rpc-response`) outer envelope echoes `rpcRequestId` (likewise bound into `additionalData`), allowing the keyless gateway to verify an authorized pending request before permitting a single write to `{w}:e2ee-rpc:res:{requesterDeviceIdHex}`.
- **Sender-side check before dispatching tasks or secrets:** Any invoking client MUST verify an active matching `(sessionId, granteeDeviceId, grantId, access)` **before** sealing and sending any session task payload, Role prompt, or MCP config over the cloud machine's channel. Long-lived bearer credentials capable of controlling other devices or workspace management (`packages/shared/src/mcp-authentication.ts`) MUST NOT be injected via `rpc-secret`; injected MCP credentials MUST be scoped/delegated to the task or excluded.
- **Org-owned sharing policy (Decision #6):** `OrgMachineSharingPolicyV1` is composite-signed (`"lody-e2ee/org-machine-sharing/v1\0"`) by an active `owner`/`admin` `kind = 0` device, bound to `(workspaceId, genesis, machineId, generationId)`, stored in the cloud machine's `MachineFlock` (so the cloud machine can read it directly without extra key resources) with monotonic `revision` + `previousDigest` CAS for concurrent Admin edits. Consistent with [machine sharing](../../../../specs/e2ee/machine-sharing.md) (lines 43–58), hosted backend CAS enforces signer eligibility at commit time for demoted Admins.
- **Fork-claim conflicts:** Conflicting fork claims from any `owner` or `admin` membership on the main ledger halt the cloud machine's workspace until resolved by an Owner/Admin `kind = 0` personal device (`lody-e2ee/fork-resolution/v1\0`).
- **Strict 15-minute freshness:** Cloud machines receive **no** 4h/24h backend-outage grace window ([outage Spec](../../../../specs/e2ee/execution-freshness-outage.md)); execution fails closed whenever verified main-ledger freshness exceeds 15 minutes.
- **No client re-signing bypass:** Clients MUST NOT re-sign cloud-machine output into resources the cloud machine cannot write (such as `{workspaceId}:meta` or `WorkspaceFlock`).

### 1.3 Resource Mapping, Delegated Grants, Mailbox, Registry, and Write History

**Guarantees:** Granted resource names match real client encryption resources; sub-sessions omit parent `fi`/`fis` by default; all grants (including `read-only`) are auditable in `WorkspaceFlock`; post-rotation channel renewal reads active `cloudMachines` directly from the main ledger without deadlock; `read-only` and `access = 0` cannot write; live writes end at cutoff while historical replay follows Option (a).

#### Logical Room, Stream ID, HKDF Encryption Resource, Purpose, and Token Scope Table

Let `w = workspaceId`, `s = sessionId`, `d = cloudDeviceIdHex` (64 lowercase hex chars):

| Logical room | Loro Streams `streamId` | HKDF encryption `resource` (`formats-v1` §11.2) | Allowed cloud-machine write purposes | Cloud-machine token scope |
| --- | --- | --- | --- | --- |
| Cloud `MachineFlock` | `{w}:cmf:{d}` | `flock:{w}:cmf:{d}` | `3` (`flock-update`), `4` (`flock-snapshot`) | Read/write (own channel only) |
| Cloud RPC request | `{w}:e2ee-crpc:req:{d}` | `crpc:{d}` | *(read-only; purpose `8` forbidden)* | Read-only (own request stream) |
| Cloud RPC response | `{w}:e2ee-rpc:res:{requesterDeviceIdHex}` | `crpc:{d}` | `9` (`rpc-response`) | **Per-authorized-pending-request write** (never wildcard `res:*`) |
| Session document | `{w}:s:{s}` | `doc:session-{s}` | `1` (`doc-update`), `2` (`doc-snapshot`) | Read-only or read-write per grant |
| Roost session history | `{w}:sh:{s}` | `roost:{w}:sh:{s}` | `10` (`roost-update`) only (no snapshot) | Read-only or read-write per grant |
| Preview comments | `{w}:pc:{s}` | `doc:preview-comment-{s}` | `1` (`doc-update`), `2` (`doc-snapshot`) | Read-only or read-write per grant |
| Code Collab file index *(separate shared resource, Decision #3)* | `{w}:fi:{ownerSessionId}`, `{w}:fis:{ownerSessionId}` | `flock:{w}:fi:{ownerSessionId}`, `flock:{w}:fis:{ownerSessionId}` | `3` (`flock-update`), `4` (`flock-snapshot`) | **Omitted by default** on sub-sessions; granted only on separate explicit approval |

- **Hard-excluded global resources** (never granted, never tokenized): `{w}:meta` (`resource: "meta"`), `WorkspaceFlock` (`{w}:wf` / `flock:{w}:wf`), `{w}:shortcut-index` (`flock:{w}:shortcut-index`), `{w}:sr` (`flock:{w}:sr`), any `kind = 1` local-machine channel (`mf:`/`rpc:`), and any ungranted session.

#### Sealed Key Grants (`ScopedKeyGrantV1`), Write-Ahead Registry, and Least-Privilege Visibility

- **Grantor eligibility & verifiable session-writer source (Decision #5):**
  - Any non-guest member with write permission who is a **writer of that session** may issue or renew a session grant from an active `kind = 0` personal device (channel grants are issued/renewed by an active Owner/Admin `kind = 0` device on `tag 14` admission/rekey or epoch rotation, or idempotently by any eligible online member device observing `K_{e+1}` and the verified main ledger).
  - **Verifiable writer source:** Readers verify `grantorDeviceId` is an active `kind = 0` personal device of an active non-guest membership (`owner`, `admin`, or `member`) on the **main ledger**, AND verify the grantor's `membershipId` is an authorized writer of `sessionId` from the session's verified authorization metadata (workspace-visible sessions authorize all active non-guest workspace memberships; restricted/private sessions record the authorized writer `membershipId`s signed by the session creator's `kind = 0` device).
  - **Activation, close, and revocation ordering:** A grant takes effect once its `ScopedWriteGrantNoticeV1` and write-ahead `WorkspaceFlock` registry entry are persisted; explicit closure is proven by `ScopedGrantCloseV1` (`"lody-e2ee/scoped-grant-close/v1\0"`), and grantor eligibility loss is proven by the main ledger (`tag 3` demotion to Guest, `tag 5`/`tag 12` device revocation, `tag 8`/`tag 10` membership removal).
  - **`grantId` equivocation rejection:** If two `ScopedWriteGrantNoticeV1` (or `ScopedKeyGrantV1` / registry) entries share the **same `grantId` with different canonical `grantBody` bytes**, every verifier MUST **reject both** (fail closed).
- **Grant bodies** (strict **ledger CBOR subset** — no `tstr`; `sessionIdUtf8` and `hkdfResourceUtf8` are strict UTF-8 `bstr(1..256)`, matching `machineId` in `tag 4`/`tag 14` and `MachineSharingPolicyV4` §18.2 so no new CBOR decoder profile is needed):
  ```text
  ScopedChannelGrantBodyV1 = [
    1,                // grantVersion = 1
    1,                // grantKind = 1 (cloud-machine channel)
    genesis,          // bstr(32)
    grantId,          // bstr(16)
    grantorDeviceId,  // bstr(32) (active kind = 0 in main-ledger devices)
    granteeDeviceId,  // bstr(32) (active cloudDeviceId in main-ledger cloudMachines)
    granteeMachineId, // bstr(1..256), strict UTF-8
    orgEpoch,         // uint (u32)
    expiresAt,        // uint (Unix UTC ms)
    ledgerPosition,   // uint (u64)
    ledgerHead,       // bstr(32)
    entries,          // array(1..N) of [hkdfResourceUtf8(bstr 1..256), purposeScope(u16 bitmask), docEpoch(u16 = 0), keyCheck(bstr(32))]
  ]

  ScopedSessionGrantBodyV1 = [
    1,                // grantVersion = 1
    2,                // grantKind = 2 (session)
    genesis,          // bstr(32)
    grantId,          // bstr(16)
    grantorDeviceId,  // bstr(32) (active kind = 0 in main-ledger devices & verified writer of sessionId)
    granteeDeviceId,  // bstr(32) (active cloudDeviceId in main-ledger cloudMachines)
    granteeMachineId, // bstr(1..256), strict UTF-8
    sessionIdUtf8,    // bstr(1..256), strict UTF-8: explicitly bound approved session ID
    orgEpoch,         // uint (u32)
    access,           // uint (0 = summary-only, 1 = read-only, 2 = read-write)
    expiresAt,        // uint (Unix UTC ms)
    ledgerPosition,   // uint (u64)
    ledgerHead,       // bstr(32)
    entries,          // array(0..N) of [hkdfResourceUtf8(bstr 1..256), purposeScope(u16 bitmask), docEpoch(u16 = 0), keyCheck(bstr(32))]
                      // (empty when access == 0; >= 1 session resource when access in {1, 2})
    sharedEntries,    // array(0..M) of [hkdfResourceUtf8(bstr 1..256), purposeScope(u16 bitmask), docEpoch(u16 = 0), keyCheck(bstr(32))]
                      // (empty when access == 0; separately approved shared resources, e.g. parent fi:/fis:)
  ]
  ```
  - **`purposeScope` (`u16` bitmask, `1..1023`):** Bit `p - 1` (`1 << (p - 1)`) corresponds to `ContentFrameV1` purpose `p in {1..10}` (`0x0003` for `{1, 2}` doc, `0x000C` for `{3, 4}` flock, `0x0200` for `{10}` roost, `0x0100` for `{9}` RPC response; bits `10..15` MUST be `0`, and `purposeScope == 0` is rejected). Each entry MUST match the exact allowlisted mask for its `hkdfResourceUtf8` in the table above.
  - `entries` and `sharedEntries` are strictly sorted by `(hkdfResourceUtf8 bytewise, purposeScope, docEpoch)` with no duplicates, and bind `keyCheck = SHA-256("lody-e2ee/scoped-subkey-check/v1\0" || genesis || hkdfResourceUtf8 || u16be(purposeScope) || u32be(orgEpoch) || u16be(docEpoch) || subkey)`.
- **Sealed payload & envelope signature (B1 omits `sealedBox`):**
  - When `access in {1, 2}` (or `grantKind == 1`): `XWingSealedBox` (`formats-v1` §19.1, `info = "lody-e2ee/scoped-key-grant/v1\0"`, `aad = encodeCbor(grantBody)`) seals the concatenated 32-byte subkeys in `entries` followed by `sharedEntries` order; envelope is `encodeCbor([encodeCbor(grantBody), sealedBox, deviceSignature(96)])` where `deviceSignature` signs `"lody-e2ee/scoped-key-grant/v1\0" || encodeCbor(grantBody) || sealedBox`.
  - When `access == 0` (**B1 summary-only**): `entries` and `sharedEntries` MUST be empty and `sealedBox` MUST be **`null`** (omitted — NEVER sealing an empty plaintext into a 1,184-byte `XWingSealedBox`); envelope is `encodeCbor([encodeCbor(grantBody), null, deviceSignature(96)])` where `deviceSignature` signs `"lody-e2ee/scoped-key-grant/v1\0" || encodeCbor(grantBody)`.
  - *Required cross-implementation test vectors:* Independent Python vectors MUST cover **both** (1) a normal `read-write`/`read-only` grant with `XWingSealedBox` and `entries`/`sharedEntries`, and (2) a B1 `access = 0` grant with `sealedBox = null`.
- **Least-privilege visibility (Decision #2):**
  - **Default Option A (`access = 1` or `2`):** Single-session grant covering **only** that authorized session (HKDF binds `resource` one-way, so no other session key can be derived) for the current `orgEpoch` by default; historical `orgEpoch`s require explicit user opt-in.
  - **B1 summary-only (`access = 0`):** Empty `entries`/`sharedEntries`, zero original-session keys sealed, cannot be exchanged for any original-session Loro Streams token; client sends a handoff summary over the cloud-machine channel.
  - **B2** (continuous read-write with an isolated post-handoff key boundary) is deferred.
- **Write-ahead `WorkspaceFlock` registry & `K_e`-independent mailbox (Decision #4):**
  - Grants travel through a `K_e`-independent backend mailbox keyed by `(genesis, granteeDeviceId)`. Initial channel grants are posted after `tag 14` commits; `e+1` channel grants are posted after any epoch rotation (`tag 7/8/11/12/16`) using the active `cloudMachines` set from the verified main ledger.
  - **Strict write-ahead ordering (idempotent by `grantId`):** The `kind = 0` grantor MUST verify `granteeDeviceId` is active in the verified main ledger's `cloudMachines`, persist the verifiable grant record (including `read-only` grants, Decision #4) in `WorkspaceFlock`, and submit the signed public grant metadata **before** the mailbox permits pickup of `ScopedKeyGrantV1`.

#### `grantId` Frame Binding, Keyless Gateway, and Write History (Option (a))

- **Composite `additionalData` (zero inner `ContentFrameV1` change):**
  ```text
  ScopedFrameAdditionalData =
    "lody-e2ee/scoped-grant-aad/v1\0" (30 B)
    || grantId(16)
    || u16be(len(baseAdditionalData))
    || baseAdditionalData
  ```
  (`baseAdditionalData` = existing SDK AAD such as Roost's 51-byte `lsce::envelope_aad`, or empty; total `<= 1,024 B`). The outer stream envelope carries `scopedGrantId` (`16 B`).
  - **Keyless hosted gateway:** Reconstructs `ScopedFrameAdditionalData`, resolves `signingPublicKey` directly from the verified main ledger's `cloudMachines`, verifies the `ContentFrameV1` ECDSA-P384 device signature, and checks backend-visible write-grant metadata and allowlist.
  - **Key-holding client readers:** Reconstruct `ScopedFrameAdditionalData`, verify `ScopedWriteGrantNoticeV1` (anchored to main-ledger `kind = 0` grantor) and `cloudMachines[frame.signerDeviceId]` (from the main ledger), verify the `ContentFrameV1` signature, and verify the **AEAD tag** and decrypt using the session subkey. *(Offline readers need only the main ledger + that session document.)*
- **Write notice (`ScopedWriteGrantNoticeV1`):** For `read-write` session grants (`access == 2`), the grantor composite-signs (`"lody-e2ee/scoped-write-notice/v1\0"`) `encodeCbor(ScopedSessionGrantBodyV1)` and appends it to an append-only, signature-verified set in the session document (ignoring CRDT deletes).
- **Write-history model — Option (a) (Decision #10):**
  - **Live acceptance:** Readers accept a cloud-machine session frame live iff `scopedGrantId` reconstructs `ScopedFrameAdditionalData`, signature + AEAD verify against `cloudMachines[frame.signerDeviceId].signingPublicKey`, `frame.signerDeviceId` is currently **active** in `cloudMachines`, valid `ScopedWriteGrantNoticeV1` (`access == 2`) exists for `grantId`, **`frame.signerDeviceId == notice.granteeDeviceId`**, `(hkdfResource, purpose, docEpoch)` matches `notice.entries` or `notice.sharedEntries`, `frame.orgEpoch == notice.orgEpoch == currentOrgEpoch`, grantor is still eligible in main-ledger `devices`, `notice.expiresAt` is not expired, and no `ScopedGrantCloseV1` has been observed for `grantId`.
  - **Historical / post-cutoff replay:** Readers accept a historical cloud-machine frame ONLY IF `frame.signerDeviceId == notice.granteeDeviceId`, `frame.signerDeviceId` exists in main-ledger `cloudMachines` (active or retired), no conflicting `grantBody` exists for `grantId`, and a valid composite-signed `ScopedWriteGrantNoticeV1` (`access == 2`, matching `grantId`, `(hkdfResourceUtf8, purpose, docEpoch)`, `orgEpoch`) was **registered before the grantor lost eligibility** (i.e., persisted in the write-ahead `WorkspaceFlock` registry / session notice set prior to grantor revocation, with `notice.ledgerPosition` strictly before any main-ledger record that revoked/removed/demoted the grantor — a revoked grantor cannot retroactively forge a new grant by citing a stale `ledgerHead` after revocation). This matches whitepaper 0.21 line 138's rule for revoked `kind = 0/1` devices. Post-cutoff late frames may be badged `"late"` locally while still merging so causally dependent member edits replay cleanly.
  - **Explicit residual risk:** A colluding operator can back-fill forged cloud-machine-signed frames into resources, purposes, and epochs where that cloud machine previously held a `read-write` grant — including the current epoch when explicit grant close, `tag 15`, or `tag 14` rekey does not advance `orgEpoch`. It still **cannot** write to ungranted sessions, `read-only`/`access = 0` sessions, or new epochs (`K_{e+1}`), cannot reuse old frames under a new `grantId`, cannot forge member (`kind = 0/1`) signatures, and has zero impact on `K_e` confidentiality or one-way control.

### 1.4 Hosted Backend and Application Contract

- **Device-bound org credential:** The VM authenticates to the hosted backend ONLY with a workspace-scoped credential bound to its `cloudDeviceId` (never a member account session or legacy CLI token).
- **Loro Streams & transport scope:** `{workspaceId}:ledger:{genesisHash}` (read-only for 15-min freshness & intent verification); own sealed-grant mailbox (`cloudDeviceId`, read/ack); own `MachineFlock` (`{workspaceId}:cmf:{d}`, read/write); own RPC request stream (`{workspaceId}:e2ee-crpc:req:{d}`, read-only), per-request-authorized RPC response writes (`{workspaceId}:e2ee-rpc:res:{requesterDeviceIdHex}`, never `res:*`), and iroh dialing via verified `transportPublicKey`; own presence only; explicitly granted session streams per §1.3 (`s:`, `sh:`, `pc:`, and `fi:`/`fis:` only when explicitly approved); attachment relay scoped to granted sessions only.
- **Task intake & Role/MCP injection:** Exclusively via own `MachineFlock` (`cmf:`) and RPC/iroh channel (never `{workspaceId}:meta`); invoking client verifies active grant first (§1.2) and injects resolved Role instructions and scoped MCP config/secrets (`rpc-secret` v2) per turn.

---

## Part 2: Concrete Change List for `formats-v1` (Direct into v1 Base — No Version Bumps)

All changes below go **directly into `specs/e2ee/formats-v1.{md,zh.md}`** as part of the pre-GA v1 baseline (keeping `recordVersion = 2`, `stateDigestVersion = 1`, `snapshotVersion = 7`, and **no `capability 3`**):

| `formats-v1` section | Exact change |
| --- | --- |
| **§3.3 Key uniqueness** | Extend global component-key uniqueness (`controlMlDsa`, shared `p384` for `controlP384` + `signingP384`, `encryption`, `transport`) and `deviceId` uniqueness across **`devices ∪ cloudMachines`** (active or retired). |
| **§4.3 / §4.4 New base tags `14`, `15`, `16`** | Add 3 base operation tags (no capability gate):<br>• `14` `admitCloudMachine`: `[14, keyBundle, possessionDigest(32), machineId(bstr 1..256), replaces(cloudDeviceId(32) \| null)]` — Owner/Admin `kind = 0` composite-signed; `replaces == null` checks bidirectional active `machineId` uniqueness across `devices` (`kind = 1`) and `cloudMachines`, sets `generationId = cloudDeviceId`, enforces `activeCloudMachines + 1 <= 64` and `lifetimeCloudMachines + 1 <= 512`; `replaces != null` atomically retires `oldCloudDeviceId` (`old.machineId == machineId`), inherits `generationId = old.generationId`, consumes `0` active and `1` lifetime slot (`<= 512`).<br>• `15` `revokeCloudMachine`: `[15, targetCloudDeviceId(32)]` — Owner/Admin `kind = 0`; rejects (`invalid-operation`) if `targetCloudDeviceId` is nonexistent or already inactive; marks `targetCloudDeviceId` inactive and sets `rotationRequired = true`.<br>• `16` `revokeCloudMachineAndPublishEpoch`: `[16, targetCloudDeviceId(32), epoch(u32 >= 1), commitment(32), historyPacket(72)]` — Owner/Admin `kind = 0`; atomic `tag 15` + `tag 7` (parallel to `tag 12`; rejects nonexistent or already-inactive target).<br>• Update `tag 4` (`admitDevice`, `kind = 1`, `replaces == null`): reject if `machineId` is currently active in `cloudMachines` (**bidirectional uniqueness**).<br>• Confirm `tag 13` (`checkpoint`): signer lookup stays strictly in active `devices` (`kind in {0, 1, 2}`), rejecting `cloudMachines` by construction. |
| **§4.5 Limits, cutover & halt rules** | Document workspace-wide cloud-machine caps (`<= 64` active, `<= 512` lifetime, independent of `4,096` active devices and capability-2 `32/128` member caps). Confirm org-key recipient set stays strictly active `devices` (excluding `cloudMachines`). **Pre-GA cutover & §4.5 halt behavior:** Version numbers stay unchanged (18-element `SnapshotV7` only existed in pre-release dev builds; shipped `v0.119.0` and `nightly.3` are v5). Clients and backend cut over to the updated v1 format together, and pre-release/dev workspaces with old checkpoints are recreated per Phase 7 (adding `cloudMachinesRoot` changes `stateDigest` even when empty, e.g., position 128 digest prefix `e565f7a8…` → `e9b72c7e…`). Pre-cutover builds encountering the new format halt per §4.5 (persisted across restarts, stopping execution, key delivery, and frame publishing); §4.5 fail-closed halt remains intact for unknown `kind >= 3`, unknown tags `>= 17`, and unknown capability codes `>= 3`. |
| **§5.4 New possession evidence (`possess-cloud/v1`)** | Canonical CBOR `[genesis(32), keyBundle, machineId(bstr 1..256)]`, dual-signed (`deviceSignature` + `controlSignature`) under `"lody-e2ee/possess-cloud/v1\0"`; `possessionDigest = SHA-256("lody-e2ee/possess-evidence/v1\0" || evidence)`; both approving Admin and hosted backend verify byte-for-byte against workspace `genesis`, `tag 14`'s `keyBundle`, `machineId`, and `possessionDigest`, and backend retains bytes immutably for workspace life. |
| **§6.2 / §6.3 State digest (`stateDigestVersion = 1`)** | Add 5th RFC 9162 §2.1 Merkle root **`cloudMachinesRoot`** over `CloudMachineLeaf (227 + len B) = cloudDeviceId(32) \|\| active(u8) \|\| generationId(32) \|\| u16be(len) \|\| machineId \|\| controlMlDsaDigest(32) \|\| controlP384Digest(32) \|\| signingP384Digest(32) \|\| encryptionKeyDigest(32) \|\| transportKeyDigest(32)` sorted strictly ascending by `cloudDeviceId`. Append `cloudMachinesRoot` as element `[11]` of `stateDigestInput` (12-element array, `stateDigestVersion = 1` unchanged). |
| **§7.1 Snapshot v7 (`snapshotVersion = 7`)** | Extend `SnapshotV7` from 18 to **23 elements** (`[18..22]`): `[18] cloudMachinesTable`, `[19] cloudMachineSigningKeys` (`N_c * 97 B`, aligned with `[18]`), `[20] activeCloudControlKeys` (`N_ca * 2049 B`), `[21] activeCloudEncryptionKeys` (`N_ca * 1216 B`), `[22] activeCloudTransportKeys` (`N_ca * 32 B`, `[20..22]` aligned with active rows of `[18]`), all empty `bstr` when `N_c == 0`. Add decode checks: `N_ca <= 64`, `N_c <= 512`, per-row strict P-384 preflight & `SHA-256(cloudMachineSigningKeys[i]) == signingP384Digest`, per-active-row key validation (§3.1) + remaining 4 digest checks + **`cloudDeviceId` recomputation (§3.2)** matching `[18]`, bidirectional active `machineId` uniqueness, global key uniqueness across `devices ∪ cloudMachines`, and `cloudMachinesRoot` recomputation. `SnapshotManifestV7` (§7.2) and `RetainedStateV7` (§8.1) require **zero schema changes**. |
| **§15 Epoch staging** | Update `epoch-staging-request/v2` `recordHex` allowed tags from `{7, 8, 11, 12}` to **`{7, 8, 11, 12, 16}`** (recipient rows remain strictly active `devices`). |
| **§20 Domain-string registry** | **Part A:** `lody-e2ee/possess-cloud/v1\0`. **Part B:** `lody-e2ee/cloud-machine-anchor/v1\0`, `lody-e2ee/scoped-subkey-check/v1\0`, `lody-e2ee/scoped-key-grant/v1\0`, `lody-e2ee/scoped-write-notice/v1\0`, `lody-e2ee/scoped-grant-close/v1\0`, `lody-e2ee/scoped-grant-aad/v1\0`, `lody-e2ee/org-machine-sharing/v1\0`. |

---

## Part 3: Rework on Merged Code and Phase 4x/5x Implementation Split

### 3.1 Rework Required on Already-Merged Implementations

| ID | Surface & files | Exact rework required | Depends on | Size |
| --- | --- | --- | --- | --- |
| **3R-1** | **Spec + Python test vectors** (`specs/e2ee/formats-v1.{md,zh.md}`, `packages/e2ee-core/test/generate-ledger-v2-vector.py`, `ledger-v2-vector.json`) | Land Part 2 changes directly into `formats-v1`; regenerate `ledger-v2-vector.json` with 12-element `stateDigestInput`, 23-element `SnapshotV7`, and positive/negative vectors for `tags 14/15/16` (incl. nonexistent/already-revoked target rejection), `possess-cloud/v1`, 64/512 quotas, bidirectional `machineId` collision, `tag 13` refusal for cloud machines, and both normal + B1 (`access = 0`, `sealedBox = null`) grant vectors. | #3807 approval | **S** (~1–2 d) |
| **3R-2** | **Phase 3 `e2ee-core` ledger, snapshot & digest** (`packages/e2ee-core/src/internal/ledger/{records,policy,replay,snapshot-codec,admission,verified-ledger}.ts`, `packages/e2ee-core/src/host/staging.ts`) | Add `tags 14/15/16` (rejecting nonexistent/already-revoked targets on `15`/`16`) & `possess-cloud/v1` byte-for-byte verifiers; add `cloudMachines` state table, `64 active / 512 lifetime` quotas, bidirectional `machineId` check (including `tag 4` `kind = 1` path), global key uniqueness across `devices ∪ cloudMachines`; full **`tag 16` rotation-recovery support** (rotation classification, `epochsRoot` leaf, local durable rotation originals, retained-state validation recognizing `tag 16` as a rotation original, staging envelope read-back, exact CAS recovery, and `"commit-then-restart"` acceptance test); compute `cloudMachinesRoot` (`227 + len B` leaf) in `stateDigest`; extend `SnapshotV7` codec (`[18..22]`) with per-row key/digest/`cloudDeviceId` binding checks. | `3R-1` | **M** (~3–4 d) |
| **3R-3** | **Hosted backend `#4596`** (ledger CAS, snapshot builder, evidence store, staging) | Accept `tags 14/15/16` in ledger append CAS; byte-for-byte verify & immutably store `possess-cloud/v1` evidence on `tag 14`; enforce 64/512 quotas & bidirectional `machineId` checks via updated `e2ee-core`; include `cloudMachines` tables (`[18..22]`) in checkpoint `SnapshotV7` builder; full **`tag 16` staging, read-back, and CAS recovery**; keep `cloudMachines` excluded from `K_e` staging recipients and `tag 13` checkpoint signers. | `3R-2` | **M** (~2–3 d) |
| **3R-4** | **`packages/e2ee-lab`** | Update lab snapshot/digest fixtures and golden tests to the 12-element `stateDigestInput` and 23-element `SnapshotV7`; add end-to-end `tag 14` (admit & rekey), `tag 15`, and `tag 16` (atomic revoke+rotate + `"commit-then-restart"` recovery) scenarios. | `3R-2` | **S** (~1–2 d) |

### 3.2 New Implementation Items (Phase 4x / 5x Split)

| ID | Scope | Key deliverables | Depends on | Size |
| --- | --- | --- | --- | --- |
| **4C-1** | **Delegated grant & policy crypto (`packages/e2ee-core`)** | Codecs & verifiers for `CloudMachineBootstrapAnchorV1`, `ScopedChannelGrantBodyV1` / `ScopedSessionGrantBodyV1` (ledger CBOR subset with `bstr` UTF-8, `u16` `purposeScope` bitmask, B1 `access = 0` omitting `sealedBox`), `ScopedKeyGrantV1`, `ScopedWriteGrantNoticeV1`, `ScopedGrantCloseV1`, `ScopedFrameAdditionalData`, `OrgMachineSharingPolicyV1`; `authorizeCloudMachineExecution` (hard one-way control, per-task checklist, `cloudDeviceId`/`grantId`-bound intents, Guest refused); `grantId` equivocation rejection; live-write + Option (a) pre-revocation-registered historical-replay verifier. | `3R-2`, Phase 4 device-signature primitives | **M** (~4–5 d) |
| **4C-2** | **Hosted cloud-machine isolation, mailbox & scoped tokens (Hosted backend)** | Device-bound VM org credentials; `K_e`-independent sealed-grant mailbox keyed by `(genesis, cloudDeviceId)` with write-ahead `WorkspaceFlock` metadata gate; keyless gateway `grantId`-bound frame signature & allowlist verifier; outer `(rpcRequestId, requesterDeviceId, targetCloudDeviceId)` gateway-verifiable RPC response binding; exact Loro Streams (`cmf:{d}`, `e2ee-crpc:req:{d}`, per-request `res:{requester}`) & session token scoping (omitting `fi:`/`fis:` unless explicitly granted; zero tokens for `access = 0`); Guest wake refusal. | `3R-3`, `4C-1` | **M–L** (~5–7 d) |
| **5C-1** | **Client grant registry, channel renewal & session handoff (`e2ee-client`, `apps/cli`, desktop/web)** | Write-ahead `WorkspaceFlock` grant registry (including `read-only`); `CloudMachineBootstrapAnchorV1` signing on `tag 14`; `cmf:{d}`/`crpc:{d}` channel bootstrap after `tag 14` admission/rekey and `e+1` renewal on `tag 7/8/11/12/16` (reading active `cloudMachines` from verified main ledger); session grant UI/flow (Option A default current `orgEpoch` + optional historical `orgEpoch`s, B1 `access = 0` summary-only, explicit opt-in for parent `fi:`/`fis:`); sender-side active-grant check & per-turn Role/scoped-MCP injection via `rpc-secret` v2; Admin UI for `OrgMachineSharingPolicyV1`. | `4C-1`, `4C-2`, Phase 5 checkpoint joins, **Phase 6 (`rpc-secret` v2)** | **L** (~6–8 d) |
| **5C-2** | **Cloud VM runtime (`apps/cli` cloud-machine mode)** | `possess-cloud/v1` generation; `CloudMachineBootstrapAnchorV1` first-boot verification & checkpoint-anchor main-ledger join (zero `K_e` receipt); strict 15-minute main-ledger freshness without outage grace; per-task VM checklist (caller, policy, `cloudDeviceId`, grant, dedup ID); Owner/Admin fork-claim halt & `lody-e2ee/fork-resolution/v1\0` resolution; mailbox pickup & subkey installation; `ScopedFrameAdditionalData` + `scopedGrantId` framing & `rpcRequestId`-bound RPC responses; `cmf:`/RPC/iroh task intake. | `4C-2`, `5C-1`, Phase 5 checkpoint joins | **M** (~4–5 d) |
| **7C** | **Verification, negative tests & audit gating** | **Gate 1 (required before first E2EE opening):** external cryptographic audit of the v1 base format (including `tags 14–16`, `cloudMachinesRoot`, 23-element `SnapshotV7`, and `tag 16` `"commit-then-restart"` recovery). **Gate 2 (independent feature flag for cloud-machine runtime):** cross-implementation vectors (incl. normal + B1 `sealedBox = null`) and negative/replay tests (zero `K_e` delivery, `tag 13` refusal, 64/512 quotas, bidirectional `machineId` collision, copied-volume `tag 16` eviction on `K_{e+1}` & `cmf:`/`crpc:`, rekey invalidating old `cloudDeviceId` intents, `grantId` equivocation rejection, post-revocation back-dated grant rejection, live-write rejection after cutoff, historical replay under pre-revocation grant, old-frame rejection under new `grantId`, `read-only` / `access = 0` rejection, parent `fi:`/`fis:` isolation, grantor-eligibility-loss closure, reverse-control & Guest wake refusal) + runtime audit, then enable cloud machines in E2EE workspaces. | `5C-1`, `5C-2`, Phase 7 | **M** (~3–4 d) |

## Evidence

- `packages/e2ee-core/src/internal/ledger/{records,policy,replay,snapshot-codec,admission,verified-ledger}.ts` & `packages/e2ee-core/src/host/staging.ts`: Phase 3 ledger, snapshot v7, state digest, and epoch-staging implementation.
- `packages/e2ee-core/test/generate-ledger-v2-vector.py` & `packages/e2ee-core/test/ledger-v2-vector.json`: Phase 1 Part 2 independent Python vector generator and ledger vectors.
- `packages/e2ee-lab`: E2EE lab harness and golden fixtures.
- `packages/e2ee-core/src/internal/foundation/content-format.ts`: `encodeDocumentContext`, `contentKeyInfo`, optional `additionalData` binding.
- `packages/shared/src/{workspace-streams-content,loro-streams-routing,preview-comment-types,mcp-authentication,encrypted-attachment}.ts` & `packages/loro-streams-rpc/src/e2ee-resource.ts`: exact room-to-HKDF-resource mappings, MCP credential fields, and attachment keys.
- `apps/cli/src/lib/message-handler.ts` & `apps/cli/src/lib/code-collab/AGENTS.md`: parent-session `ownerSessionId` resolution for `fi:`/`fis:`.
- `packages/e2ee-core/src/internal/machine-sharing.ts` & [machine sharing Spec](../../../../specs/e2ee/machine-sharing.md): `authorizeMachineExecution` and hosted CAS freshness assumption.
- `loro-crdt@1.19.1`: in-memory verification showing skipped frames leave causally dependent member edits `pending`, while member snapshots re-introduce skipped state.
- [Roost stream format](../../../../specs/roost-streams-format.md), [Whitepaper 0.21](../../../../specs/e2ee/whitepaper.md), [formats-v1](../../../../specs/e2ee/formats-v1.md), and [0.21 proposal](2026-12-03-e2ee-pq-signatures-and-checkpoints.md).
- Verification status: proposal only; `formats-v1` edits, Phase 3 rework, vectors, and Phase 4x/5x runtime paths are not yet implemented.
