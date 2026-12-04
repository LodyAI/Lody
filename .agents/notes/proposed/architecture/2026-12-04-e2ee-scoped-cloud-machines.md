# E2EE scoped cloud machines (off-ledger delegated model)

Status: proposed
Translation: current

[中文](2026-12-04-e2ee-scoped-cloud-machines.zh.md)

## Abstract

Platform-hosted cloud machines run on operator-managed infrastructure without an OS keychain, so admitting them as ordinary `kind = 1` machines in an encrypted workspace would hand the workspace epoch key `K_e` and full history to the platform, allow compromised cloud machines to issue reverse execution intents against user devices, and tie team assets to a single member's lifecycle and device quota. Following the owner's 2026-12-04 decisions — including exploring keeping cloud machines out of the main permission ledger — this proposal evaluates three placement architectures: **(i) `kind = 3` in the main ledger**, **(ii) a separate cloud-machine ledger**, and **(iii) completely off-ledger (Admin-signed registration in `WorkspaceFlock`, a per-epoch eligible cloud-machine roster bound to each rotation record, and composite-signed delegated grants from session-writer personal devices)**. It **conditionally recommends (iii) (strength: Medium)** provided the per-epoch roster rules are enforced (one persisted roster per rotation bound to the committed rotation record hash across `tag 7/8/11/12`, explicit cross-epoch inheritance of both eligible identities and the hard-revoked `cloudDeviceId` set, roster changes only on rotation under recommended Option A, and mandatory roster checks on every key-issuing entrypoint including initial channel-key delivery); if the owner requires that identical main-ledger safety codes guarantee an identical cloud-machine roster, choose **(i)**. Keeping cloud machines off the main ledger requires **zero changes to `formats-v1`**, **no `capability 3`**, **no `SnapshotV8` or `stateDigestVersion = 2`**, and automatically guarantees zero `K_e` delivery and zero checkpoint (`tag 13`) authority by construction, while delivering least-privilege per-session X-Wing subkey grants, hard one-way cross-machine control, `cloudDeviceId`-namespaced channel keys, strict 15-minute freshness, and device-bound org credentials (at the Option A trade-off that adding or rekeying a cloud machine requires an org-epoch rotation). Part 1 records which pre-freeze findings still apply (no v1 byte-layout changes; #3806/#3813 spec rules remain valuable for future capabilities, with #3802 implementation pending acceptance). None of the cloud-machine formats or runtime paths are implemented yet, and encrypted workspaces must not attach platform-hosted cloud machines until this design lands.

## Context

Lody is introducing platform-hosted cloud machines that run on operator-managed compute with persistent cloud volumes and no hardware-backed OS keychain. Reusing the v1 `kind = 1` (`machine`) model in E2EE workspaces breaks three core guarantees of [whitepaper 0.21](../../../../specs/e2ee/whitepaper.md) and [formats-v1](../../../../specs/e2ee/formats-v1.md):

1. **Org-key exposure.** Under v1, every active device in the main ledger receives `K_e` and `historyPacket`. Giving `K_e` to a platform-hosted machine enables the hosting infrastructure to decrypt every session and historical message across the workspace.
2. **Reverse control.** `authorizeMachineExecution` (`packages/e2ee-core/src/internal/machine-sharing.ts`) allows any active non-guest device — including a `kind = 1` machine — to request execution on another machine (and on same-member machines without a sharing policy).
3. **Ownership and quota mismatch.** `kind = 1` machines bind to one `membershipId`: member departure revokes team cloud machines, other Admins cannot take over lifecycle or sharing policy, and reprovisioning burns personal `32 active / 128 lifetime` quotas.

Plaintext workspaces are unaffected by these E2EE constraints.

## Settled Owner Decisions (2026-12-04)

1. **Post-revocation read cutoff & rekey:** Keep whitepaper 0.21's 15-minute old-epoch write grace (narrowing the revocation guarantee to "revoked cloud machine cannot decrypt content sealed under `K_{e+1}`"). In-place rekey rotates channel keys and requires re-granting sessions; suspected volume compromise pairs with an org-key (`K_e`) rotation.
2. **Least privilege & historical visibility:** Cloud machines receive only explicitly granted sessions; see §3.3 for the exact Option A vs B1/B2 analysis and recommendation.
3. **Parent-session file indexes (`fi:` / `fis:`):** Omitted by default when granting a sub-session; require separate explicit approval.
4. **Grant registry:** Stored in `WorkspaceFlock`; `read-only` grants MUST also be registered for full auditability.
5. **Grantor eligibility & lifecycle:** Any non-guest member with write permission who is a **writer of that session** may grant (from a `kind = 0` personal device); when the grantor loses eligibility (removed, demoted to Guest, or device revoked), grants they issued close.
6. **Sharing policy:** Org-owned and managed by Admins.
7. **Self-targeted machine inputs & schedules:** Disabled in v1 (schedules also off in v1). If added later, self-targeted work will use a `"propose"` flow where the cloud machine proposes and a user's `kind = 0` device approves before execution.
8. **Ledger placement & quotas (#8, #11):** Owner requested evaluating keeping cloud machines off the main ledger (separate ledger or off-ledger); analyzed in Part 2.
9. **`machineId` uniqueness:** Bidirectional deduplication was approved if cloud machines enter the main ledger; re-evaluated under off-ledger placement in Part 2 (where a dedicated channel namespace is strictly cleaner).
10. **Write-history consistency:** Open, re-evaluated alongside architecture placement in Part 2 and Open Decisions.
11. **Checkpoints (`tag 13`):** Cloud machines MUST NOT sign checkpoints.

---

## Part 1: Pre-Freeze Check (What Still Applies)

Verified against `specs/e2ee/whitepaper.md` (0.21), `specs/e2ee/formats-v1.md`, and `packages/e2ee-core`, **nothing in this design blocks the v1 format freeze**:

- **Zero v1 byte-layout changes.** Under the recommended off-ledger architecture **(iii)**, the main ledger (`formats-v1` §§1–8) is **completely untouched** — no `capability 3`, no `kind = 3`, no `SnapshotV8`, and no `stateDigestVersion = 2`.
- **Existing v1 primitives suffice.** `KeyBundle` (§3.1), composite ML-DSA-65 + ECDSA-P384 signatures (§2.3), ECDSA-P384 device signatures (§2.4), `XWingSealedBox` (§19.1), `ContentFrameV1` with optional `additionalData` (§11.2), and `tag 7` org-epoch rotation are all already in frozen v1.
- **v1 clients can never leak `K_e` to off-ledger cloud machines.** Because `K_e` staging and backfill (`formats-v1` §4.5, §4.6) send envelopes strictly to active devices in the verified main ledger, an off-ledger cloud machine is never a recipient on any v1 client.
- **Pre-freeze rules in #3806 and #3813 remain valuable.** Even if cloud machines do not need `capability 3`, the fail-closed halt and higher-version `upgrade-required` rules landed in `formats-v1` (#3806, #3813) protect all future ledger capabilities; their runtime implementation in #3802 (3a-R) remains a pending pre-freeze acceptance item.
- **Pre-launch product rule:** Until scoped cloud machines ship and are audited, **E2EE workspaces MUST NOT attach platform-hosted cloud machines** (using `kind = 1` would hand `K_e` to the platform). Plaintext workspaces are unaffected.

---

## Part 2: Architecture Comparison — Where Do Cloud Machines Live?

We compare three placements across all ten required dimensions:

- **(i) Main ledger (`kind = 3`):** Cloud machines are admitted, rekeyed, and revoked in the workspace's main permission ledger via `capability 3`, `stateDigestVersion = 2`, and `SnapshotV8`.
- **(ii) Separate cloud-machine ledger:** Each workspace maintains a second, dedicated hash-chained ledger for cloud machines only, signed by Owner/Admin `kind = 0` devices and referencing the main ledger's `genesis`.
- **(iii) Completely off-ledger (Recommended):** Cloud machines never enter any ledger. Their identity is bound by an Admin composite-signed registration (`CloudMachineRegistrationV1`) stored in `WorkspaceFlock`; all session access comes from composite-signed delegated grants (`ScopedWriteGrantNoticeV1` / `ScopedKeyGrantV1`) issued by eligible `kind = 0` session writers; revocation uses composite-signed revocation records in `WorkspaceFlock` + backend credential cutoff + normal `tag 7` org-epoch rotation on the main ledger.

| Dimension | (i) Main ledger (`kind = 3`) | (ii) Separate cloud-machine ledger | (iii) Off-ledger (Recommended) |
| --- | --- | --- | --- |
| **Auditability** | Strongest: every member's main-ledger replay and `stateDigest` / safety codes commit all cloud machines (identical safety codes guarantee identical cloud-machine rosters); per-session grants still live in `WorkspaceFlock`. | Strong for members who sync the second ledger, but unless anchored in the main ledger a malicious backend can hide or fork the second ledger; grants still live in `WorkspaceFlock`. | Members syncing `WorkspaceFlock` can verify Admin registrations and all grants (including `read-only`), **but** a malicious backend can show a registration to a granting member while hiding it from an auditor — register-before-grant guarantees operation order, not universal visibility, so **identical safety codes do NOT guarantee identical cloud-machine rosters**. |
| **Revocation timeliness & strength** | Single atomic `tag 12` (revoke + `K_{e+1}` rotation) on main ledger; 15-min freshness on one ledger. | Non-atomic across two ledgers (revoke in cloud ledger + `tag 7` in main ledger); every client must sync two ledgers for 15-min freshness. | Composite-signed revocation + standard rotation (`tag 7/8/11/12`) paired with a **per-epoch roster (`EpochCloudRosterV1`)** bound to the committed rotation record hash, explicitly committing and inheriting `revokedCloudDeviceIds` across epochs (rejecting re-admission of revoked IDs). Missing/withheld roster halts cloud-machine key issuance (fail-closed) without disrupting the workspace. |
| **Quotas (#8)** | Cryptographically enforced by main-ledger replay (separate from 4,096 org-key cap). | Cryptographically enforced by cloud-ledger replay (separate from main-ledger 4,096 cap). | Enforced by **hosted backend** workspace quota + Admin visibility in `WorkspaceFlock`. Natural because the platform itself provisions VMs, and an unregistered VM has zero authority without an Admin composite signature. Zero impact on 4,096 cap. |
| **`machineId` uniqueness (#9)** | Bidirectional cross-kind check in main-ledger replay (preserving pre-cap-3 v1 history). | Main ledger does not see cloud IDs; requires separate cloud channel namespace (`cmf:`/`crpc:`). | Main ledger does not see cloud IDs; **separate cloud channel namespace keyed by `cloudDeviceId`** (`flock:{w}:cmf:{cloudDeviceIdHex}`, `crpc:{cloudDeviceIdHex}`) eliminates cross-kind collision AND eliminates the `u16` `channelDocEpoch` wrap limit on rekey! |
| **Channel renewal (#11)** | Rotating Admin reads active `kind = 3` from main ledger, posts `e+1` grants to sealed mailbox; `channelDocEpoch` from ledger `replacementCount`. | Rotating Admin reads cloud ledger, posts `e+1` grants to mailbox; `channelDocEpoch` from cloud-ledger `replacementCount`. | Rotating Admin publishes `EpochCloudRosterV1` bound to the rotation record and posts `e+1` channel grants to the sealed mailbox; under Option A, initial channel keys on registration/rekey also wait for a verifiable rotation roster (`docEpoch = 0` on the new `cloudDeviceId`). |
| **Write history (#10: a / b / c)** | (a) historical grant replay works; (b) isolated sub-docs work; (c) per-grant async close works. | Same as (i): (a), (b), (c) all work identically; cloud-machine `signingPublicKey` resolved from cloud ledger. | Same as (i): (a), (b), (c) all work identically; cloud-machine `signingPublicKey` resolved from Admin-signed registration + grantor's `ScopedWriteGrantNoticeV1` (anchored to main-ledger `kind = 0` signers). |
| **Governance** | Owner/Admin `kind = 0` admission/revocation in main ledger; Admin-managed sharing policy. | Owner/Admin `kind = 0` admission/revocation in cloud ledger (referencing main-ledger roles); Admin-managed sharing policy. | Owner/Admin `kind = 0` composite-signed registration/revocation and Admin-managed sharing policy in `WorkspaceFlock` / `MachineFlock`, verified against main-ledger roles. |
| **Impact on v1 freeze & main ledger** | Requires `capability 3`, `stateDigestVersion = 2`, `SnapshotV8`, new `tag 4/5/12` rules; forces v1 clients to halt on `[9, [3]]`. | **Zero main-ledger changes** (no `capability 3`), but requires building/auditing a second full ledger + checkpoint + snapshot system. | **Zero main-ledger changes** (no `capability 3`, no `SnapshotV8`, no `stateDigestVersion = 2`, no second ledger). Unupgraded v1 clients fail closed on unknown `signerDeviceId` (not in `deviceHistory`). |
| **Hosted backend trust assumptions** | Lowest for inventory/revocation ordering (main ledger CAS). | Backend can withhold unanchored second ledger; orders cloud-ledger CAS. | Backend enforces quotas, delivers `WorkspaceFlock` registrations/revocations, and enforces mid-epoch token cutoff. Backend **still cannot** forge Admin/grantor composite signatures, cannot obtain `K_e` or ungranted keys, and cannot trigger cross-machine execution. |
| **Implementation effort** | High (core ledger, Merkle v2, `SnapshotV8`, vectors, plus grant/mailbox/app stack). | Highest (duplicate ledger engine + dual-ledger sync/freshness, plus grant/mailbox/app stack). | **Lowest, but narrower gap with (i)** (reuses frozen v1 primitives, `WorkspaceFlock`, and `tag 7`, but to approach (i)'s guarantees adds a roster subsystem: unique persisted per-rotation roster, `revokedCloudDeviceIds` inheritance, gap reprovisioning, and atomic rekey). |

### Complexity Estimate (Benchmarked Against 0.21 Phases)

| Architecture | Formats & Specs | `e2ee-core`, Client & Hosted Changes | Rough Effort (0.21 scale) | Rework on In-Progress 0.21 Phases 3–5 |
| --- | --- | --- | --- | --- |
| **(i) Main ledger `kind = 3`** | New `capability 3` Spec: `tag 4/5/12` for `kind = 3`, `stateDigestVersion = 2`, `SnapshotV8`, `RetainedStateV8`, `possess-scoped/v1`, grant/mailbox/policy formats; revise whitepaper, `formats-v1`, `e2ee-foundations`, `machine-sharing`, `control-plane-availability`, `permission-ledger`. | Core: ledger replay, Merkle tree v2, `SnapshotV8` encoder/decoder, `authorizeMachineExecution`, `contentPermissions`, key-grant crypto. Client: V8 join/restore, `WorkspaceFlock` grant registry, mailbox, `grantId`-bound frames, Role/MCP injection. Hosted: V8 checkpoint builder, cold archive V8, `possess-scoped/v1` verifier, mailbox, scoped tokens, VM org credentials. | **~1.5–2× (Phase 3 + Phase 4)** (≈ 6–8 weeks engineering + ledger/V8 audit). | **No immediate rework** before freeze, but Phase 3 (ledger/Merkle) and Phase 5 (checkpoints/V7 snapshots) code must later be extended to v2/V8. |
| **(ii) Separate cloud-machine ledger** | New cloud-ledger Spec (record format, checkpoints, snapshots, fork rules, main-ledger role cross-ref) + grant/mailbox/policy formats; revise whitepaper, `e2ee-foundations`, `machine-sharing`. Main `formats-v1` untouched. | Core: **second ledger verifier/replay/snapshot engine** + cross-ledger role validator + cloud `authorizeMachineExecution` + grant crypto. Client: dual-ledger sync, dual 15-min freshness, dual fork handling, `WorkspaceFlock` registry, mailbox, `grantId` frames. Hosted: second ledger CAS/checkpoints/cold archive, mailbox, scoped tokens, VM org credentials. | **~2–2.5× (Phase 3 + Phase 5)** (highest — builds and audits a second ledger system on top of the grant/app stack). | **Zero rework** on Phases 3–5. |
| **(iii) Completely off-ledger + `EpochCloudRosterV1`** | New off-ledger Spec (`possess-cloud/v1`, `CloudMachineRegistrationV1`, `CloudMachineRevocationV1`, `EpochCloudRosterV1`, grant/mailbox/policy formats); revise whitepaper, `e2ee-foundations`, `machine-sharing`, `outage`. Main `formats-v1` untouched. | Core: registration/revocation/grant verifier, `EpochCloudRosterV1` chain/revoked-set/atomic-rekey/gap-reprovisioning state machine, `authorizeCloudMachineExecution` (reading verified registration + main `LedgerView`), `ScopedFrameAdditionalData` helper. Client: `WorkspaceFlock` registration & grant registry, persisted per-rotation roster, mailbox, `grantId` frames, `cmf:`/`crpc:` channels, Role/MCP injection. Hosted: mailbox, backend workspace quota, device-bound VM org credentials, scoped Loro Streams + per-request RPC tokens. | **~1.1–1.3× Phase 4** (still lowest because it avoids `capability 3`, Merkle v2, `SnapshotV8`, and `R` changes, but the gap with **(i)** has narrowed from ~half to ~35–55% less effort due to the per-epoch roster subsystem). | **Zero rework** on Phases 3–5 (only keep the cheap Phase 4 allowlist hook and Phase 5 pluggable anchor/fork hooks). |

### Pitfalls and Edge Cases to Consider

1. **Under (iii), how does a reader know an off-ledger public key is still valid — and what if the hosted backend withholds the revocation?**
   - Without a ledger CAS, `CloudMachineRevocationV1` lives in `WorkspaceFlock`. If an Admin revokes a cloud machine mid-epoch *without* rotating `K_e`, a malicious backend could withhold that `WorkspaceFlock` update so a reader or grantor still thinks the cloud machine is registered.
   - *Mitigation (per-epoch roster, §3.1):* Hard revocation pairs with an org-epoch rotation (`tag 7/8/11/12`) whose rotating signer issues a unique composite-signed `EpochCloudRosterV1` bound to the committed rotation record hash, explicitly committing the monotonically inherited `revokedCloudDeviceIds` set (so no verifier can ever re-admit a revoked `cloudDeviceId`). Every key-issuing entrypoint — including initial channel-key delivery — checks that roster and halts cloud-machine key issuance if the roster is missing or continuity is broken (including after an unupgraded client rotates), while the workspace itself runs normally; recovering from any continuity gap requires reprovisioning cloud machines with brand-new `KeyBundle`s and `cloudDeviceId`s (so hiding a roster can at most cause a DoS, never resurrect a revoked ID). Because live writes also require `frame.orgEpoch == currentOrgEpoch`, withholding the roster or `WorkspaceFlock` can never trick an honest member into issuing `e+1` keys to a revoked cloud machine. Mid-epoch soft revocation (without rotation) remains backend-dependent.
2. **What happens to delegated grants when the granting member is removed, demoted, or their device is revoked?**
   - Across all three architectures, every reader verifies the grantor's current membership, role, and `kind = 0` device status against the **main ledger**. Removing a member (`tag 8`/`tag 10`), demoting them to Guest (`tag 3`), or revoking their device (`tag 5`/`tag 12`) immediately closes live write acceptance for all grants they issued as soon as readers see the main ledger — no separate `WorkspaceFlock` revocation needed. To also evict the cloud machine's cryptographic read access to that session's `docKey`, the workspace rotates `K_e` (`tag 8` / `tag 7`).
3. **Under (ii), how are two ledgers ordered, checked for consistency, and handled on fork?**
   - Two independent CAS logs have no total order: an Admin's demotion on the main ledger races with cloud-machine admissions on the cloud ledger unless every cloud-ledger record cites `(mainPosition, mainHead)` and verifiers cross-check both chains.
   - More critically, unless the main ledger anchors the cloud ledger's head, a malicious backend can hide the cloud ledger or serve **forked cloud ledgers** to different members without breaking main-ledger `stateDigest` or safety codes. Fixing that requires either anchoring cloud-ledger heads in the main ledger (re-introducing main-ledger changes) or maintaining dual safety codes and dual fork-claim handling across both ledgers.
4. **What data does an offline reader need to verify historical cloud-machine frames?**
   - Under **(i)**: main ledger (`deviceHistory`) + session's `ScopedWriteGrantNoticeV1`.
   - Under **(ii)**: main ledger + cloud ledger (or its checkpoint snapshot) + `ScopedWriteGrantNoticeV1`.
   - Under **(iii)**: main ledger (to verify the Admin's and grantor's `kind = 0` keys) + `CloudMachineRegistrationV1` + `ScopedWriteGrantNoticeV1`. By embedding (or co-storing) the signed `CloudMachineRegistrationV1` alongside `ScopedWriteGrantNoticeV1` in the session document, an offline reader opening a session needs **only the main ledger + that session document** (never needing `WorkspaceFlock` just to verify historical frames).
5. **How must existing `ExecutionIntent` and RPC authorization change?**
   - Today, `authorizeMachineExecution` (`packages/e2ee-core/src/internal/machine-sharing.ts`) and `contentPermissions` (`replay.ts`) look up `target.device` in main-ledger `state.devices` (`machine.kind === 'machine'`).
   - Under **(i)**: add a `kind === 'scoped_machine'` branch inside `authorizeMachineExecution` / `contentPermissions`.
   - Under **(ii)** and **(iii)**: `cloudDeviceId` is not in main-ledger `state.devices`, so a sibling `authorizeCloudMachineExecution` takes the verified `CloudMachineRegistrationV1` (for (iii)) or verified cloud-ledger view (for (ii)) alongside the main `LedgerView` — verifying the caller (`kind = 0/1`, non-guest) against the main ledger and the target (`cloudDeviceId`, `generationId`, unrevoked) against the registration/cloud ledger. The cloud machine itself still verifies every caller purely against the main ledger.
6. **How far does auditability go?**
   - **(i)** gives main-ledger, safety-code-bound auditability of cloud-machine inventory (identical safety codes guarantee identical cloud-machine rosters; per-session grants in `WorkspaceFlock` still share the CRDT withholding boundary).
   - **(ii)** gives hash-chained inventory audit only if clients know the cloud ledger exists and is not forked (grants still in `WorkspaceFlock`).
   - **(iii)** lets every member syncing `WorkspaceFlock` verify Admin registrations, revocations, and all grants (including `read-only`), **but with an important limit**: a malicious backend can show a registration to a granting member (who may then legally issue session keys) while hiding it from an auditing member. "Register before grant" guarantees operation order, **not** that every member saw the registration, so **identical safety codes can correspond to different cloud-machine rosters** — this is the core guarantee **(iii)** gives up relative to **(i)**.
7. **How does Recovery Device `R` handle cloud machines?**
   - Under **(i)**, `R` must understand `kind = 3` and `SnapshotV8` when replaying the main ledger from genesis (and exclude `kind = 3` from `K_e` recipients).
   - Under **(ii)** and **(iii)**, `R` is **100% unaffected**: `R` replays only the frozen v1 main ledger from genesis to recover `K_e`, with zero awareness of cloud machines.
8. **How does channel renewal work on org-epoch rotation (`K_e -> K_{e+1}`)?**
   - Under **(i)**: rotating Admin reads active `kind = 3` from the main ledger and posts `e+1` channel grants to the sealed-grant mailbox.
   - Under **(ii)**: rotating Admin must sync the cloud ledger before posting `e+1` channel grants.
   - Under **(iii)**: the rotating Owner/Admin derives the new `EpochCloudRosterV1` from the previous verified roster (inheriting both eligible entries and `revokedCloudDeviceIds`, never regenerating from raw `WorkspaceFlock` registrations), publishes it bound to the committed rotation record hash, and posts `e+1` channel grants (`flock:{w}:cmf:{d}`, `crpc:{d}`) to the `K_e`-independent mailbox. Any other online Admin/member device verifying the new `EpochCloudRosterV1` can also post `e+1` channel grants idempotently.

### Conclusion: Recommendation, Strength, and Pros/Cons

- **Recommended Architecture:** **Conditionally recommend (iii) Completely Off-Ledger**, provided the per-epoch eligible cloud-machine roster (`EpochCloudRosterV1`, recommended Option A: rotation-only roster changes + explicit `revokedCloudDeviceIds` commitment) and its hard rules (§3.1) are enforced.
- **Recommendation Strength:** **Medium** (Strong over **(ii)**; conditional over **(i)**: with the roster rules, backend withholding only fails closed on cloud-machine key issuance while keeping the main ledger frozen and `R` untouched — **however, if the owner requires that identical main-ledger safety codes guarantee an identical cloud-machine roster, choose (i)**).
- **Pros/Cons Summary:**
  - **(i) Main ledger `kind = 3`:** *Pros:* strongest inventory auditability (identical safety codes guarantee identical cloud-machine rosters), atomic `tag 12` revoke+rotate, cryptographic ledger quota. *Cons:* requires `capability 3`, `stateDigestVersion = 2`, `SnapshotV8`, touches `R` and core ledger, forces v1 clients to halt on `[9, [3]]`, ~2× effort.
  - **(ii) Separate cloud-machine ledger:** *Pros:* leaves main ledger frozen and `R` untouched. *Cons:* highest implementation/audit effort (second ledger + checkpoints + snapshots), non-atomic two-ledger revocation, still vulnerable to whole-ledger hiding/forking unless anchored in the main ledger.
  - **(iii) Completely off-ledger + `EpochCloudRosterV1` (Option A):** *Pros:* zero main-ledger changes (no `capability 3` / `SnapshotV8`), `R` untouched, automatic zero-`K_e` & zero-`tag 13` by construction, `cloudDeviceId`-namespaced channels eliminate `machineId` collision and `u16` rekey limits, roster withholding fails closed on cloud-machine key issuance (at most DoS, never resurrecting a revoked ID) without disrupting the workspace, main ledger already orders rotations and checks signer roles (avoiding off-ledger ordering/demotion complexity), still lowest overall effort (~1.1–1.3× Phase 4). *Cons:* to approach **(i)**'s guarantees, **(iii)** introduces a dedicated roster subsystem (unique persisted roster per rotation, `revokedCloudDeviceIds` inheritance, gap reprovisioning, and atomic rekey), narrowing the complexity gap with **(i)**; backend enforces quotas and can hide a registration from an auditor while showing it to a grantor (identical safety codes do NOT guarantee identical cloud-machine rosters); adding or rekeying a cloud machine requires an org-epoch rotation under Option A; any unprovable roster continuity gap (including an unupgraded client rotating) requires reprovisioning cloud machines with fresh `KeyBundle`s and `cloudDeviceId`s; and a sibling `authorizeCloudMachineExecution` path is required.

**Re-evaluating Decision #9 (`machineId` uniqueness) under (iii):** Because the main ledger has no knowledge of off-ledger cloud machines, bidirectional `machineId` deduplication in main-ledger replay is unnecessary and impossible without adding ledger coupling. Instead, **(iii)** uses a **dedicated cloud-machine channel namespace keyed by `cloudDeviceId`** (`flock:{w}:cmf:{cloudDeviceIdHex}`, `crpc:{cloudDeviceIdHex}`):
- Structurally impossible to collide with any `kind = 1` local machine (`flock:{w}:mf:{m}`, `rpc:{m_b64}`).
- Every in-place rekey generates a fresh `KeyBundle` and therefore a new `cloudDeviceId`, automatically deriving fresh channel keys at `docEpoch = 0` with **no `u16` 65,535 replacement limit**.

---

## Part 3: Detailed Design under Recommended Architecture (iii)

### 3.1 Off-Ledger Identity, Registration, Rekey, and Revocation

**Guarantees:** Every member can audit all cloud machines in `WorkspaceFlock`; cloud machines have zero presence in the main ledger (so zero `K_e` delivery and zero `tag 13` authority by construction); and Admin governance is independent of any individual member's tenure.

- **Key set & `cloudDeviceId`:** Each cloud machine generates a standard v1 `KeyBundle` (`formats-v1` §3.1, strict P-384, canonical X-Wing, strict Ed25519 `transportPublicKey`) and derives `cloudDeviceId(32)` per §3.2. `cloudDeviceId` and all five component keys MUST NOT collide with any device in main-ledger `deviceHistory` or any other registered cloud machine.
- **Provisioning evidence (`possess-cloud/v1`):** Before registration, the VM generates dual-signed (`deviceSignature` + `controlSignature`) evidence over `["lody-e2ee/possess-cloud/v1\0", genesis, cloudDeviceId, keyBundle, machineId, provisioningId, expiresAt]`, verified by the approving Owner/Admin `kind = 0` device and retained by the backend.
- **Admin-signed registration (`CloudMachineRegistrationV1`):**
  - Stored in an append-only, signature-verified map in `WorkspaceFlock` (encrypted under `K_e`, readable by all members, unreadable by cloud machines), and its public metadata is submitted to the hosted backend for device-bound credential issuance.
  - Carries `[1, genesis, cloudDeviceId, keyBundle, machineId, generationId, replacesCloudDeviceId | null, registrarDeviceId, ledgerPosition, ledgerHead, possessionDigest]` with a **composite control signature** (`ML-DSA-65 + ECDSA-P384`, domain `"lody-e2ee/cloud-machine-reg/v1\0"`) by an active `owner` or `admin` `kind = 0` personal device.
  - **In-place rekey (`replacesCloudDeviceId != null`, atomic in a single roster):** Admin signs a new `CloudMachineRegistrationV1` with a fresh `keyBundle` / `cloudDeviceId` sharing the same `generationId` and `machineId`. In the next `EpochCloudRosterV1`, replacement MUST be an **indivisible, atomic transition** performing all three steps together: (1) add the new `cloudDeviceId` to `eligible`, (2) remove the old `replacesCloudDeviceId` from `eligible`, and (3) add the old `replacesCloudDeviceId` to `revokedCloudDeviceIds`. **Every verifier MUST reject any `EpochCloudRosterV1` containing two or more eligible `cloudDeviceId`s for the same `(machineId, generationId)`** (or failing to place `replacesCloudDeviceId` into `revokedCloudDeviceIds`). Because channel resources are keyed by `cloudDeviceId`, `MachineFlock` and RPC channel keys automatically rotate at `docEpoch = 0` once admitted. Previously granted sessions are **not** migrated locally; they must be re-granted to the new `cloudDeviceId` (and suspected volume compromise pairs with an org-key rotation per Decision #1).
- **Per-epoch eligible cloud-machine roster (`EpochCloudRosterV1`) — Hard Rules:**
  1. **One unique roster per rotation, explicitly committing `revokedCloudDeviceIds`:** Whenever an Owner/Admin `kind = 0` device commits any epoch-advancing record (`tag 7`, `tag 8`, `tag 12`, or Owner-only `tag 11`), that **exact same signing device** composite-signs a single `EpochCloudRosterV1` (`"lody-e2ee/epoch-cloud-roster/v1\0"`, binding `genesis`, `orgEpoch = e+1`, `rotationRecordHash(32)` of the verified committed rotation record, `prevRosterHash(32) | null`, the sorted `eligible` list of `(cloudDeviceId, machineId, generationId)` with at most one eligible `cloudDeviceId` per `(machineId, generationId)`, and the sorted **`revokedCloudDeviceIds`** set of all hard-revoked `cloudDeviceId`s, with `eligible ∩ revokedCloudDeviceIds == ∅`). The rotating device persists this unique roster locally and resends only the exact original on retries (never signing a second conflicting roster for the same `rotationRecordHash`). On hard revocation, the revoking Admin MUST verify that the roster bound to the committed rotation record excludes the revoked `cloudDeviceId` from `eligible` and includes it in `revokedCloudDeviceIds`.
  2. **Every key-issuing entrypoint MUST check the roster:** Initial grants, `read-only` grants, renewals, wakes, backfills, **and initial channel-key delivery** MUST all verify that `granteeDeviceId` is in the verified `EpochCloudRosterV1` (and any valid intra-epoch addendum if Option B is chosen) for the current `orgEpoch` and NOT in `revokedCloudDeviceIds`. If the roster for the current `orgEpoch` is missing, the client halts all cloud-machine key issuance (fail-closed) while normal workspace operations continue unaffected.
  3. **Revocations persist monotonically across epochs (applies to both A and B):** The next rotating Owner/Admin MUST inherit both eligibility and `revokedCloudDeviceIds` (`prevRevoked ⊆ revoked`) from the **previous verified `EpochCloudRosterV1`** — NEVER regenerating eligibility from historical `CloudMachineRegistrationV1` rows in `WorkspaceFlock` (otherwise a malicious backend hiding a revocation record could resurrect a revoked cloud machine at `e+2`). Every verifier MUST reject any roster (or addendum under Option B) that re-admits a `cloudDeviceId` present in `revokedCloudDeviceIds`. Re-admitting a previously revoked cloud machine MUST generate a fresh `KeyBundle` and fresh `cloudDeviceId` with a new explicit Admin `CloudMachineRegistrationV1`.
- **First enablement, continuity-gap reprovisioning, and initial channel-key delivery:**
  - **Continuity gap = mandatory fresh-key reprovisioning:** Because the main ledger proves that a rotation occurred at epoch `e` but does not prove whether a roster was signed for `e`, hiding an earlier roster looks identical to "no roster was signed for `e`." Therefore, **whenever roster continuity cannot be cryptographically proven (e.g., any intervening epoch lacks a verifiable `EpochCloudRosterV1`), clients MUST treat it as a gap** and halt cloud-machine key issuance (normal workspace operations continue unaffected). To recover from a gap, an upgraded Owner/Admin `kind = 0` device commits a new org-epoch rotation and signs a fresh `EpochCloudRosterV1` starting from an empty roster (`prevRosterHash = null`, `revokedCloudDeviceIds = []`), and **every cloud machine MUST be reprovisioned with a brand-new `KeyBundle` and brand-new `cloudDeviceId` — no `cloudDeviceId` that existed before the gap may ever be approved again** (verifiers reject any post-gap admission of a `cloudDeviceId` they previously observed before the gap). Hiding a roster can therefore at most force reprovisioning (DoS) and can **never** resurrect a revoked cloud machine.
  - **First enablement (same rule):** Epoch 0 has no rotation record. To enable cloud machines, an upgraded Owner/Admin `kind = 0` device commits an org-epoch rotation (`tag 7/8/11/12`), signs the initial `EpochCloudRosterV1` starting from empty (`prevRosterHash = null`, `revokedCloudDeviceIds = []`), and admits **only** newly provisioned `cloudDeviceId`s (never pre-existing IDs).
  - **Optional optimization (`"no-roster-this-epoch"` declaration):** As an optional future optimization, a rotating signer could issue a mutually-exclusive `"no-roster-this-epoch"` declaration bound to `rotationRecordHash` to prove continuity across an intentional empty epoch without forcing reprovisioning; however, this **cannot prevent gaps caused by an unupgraded v1 client rotating** (since v1 clients emit neither a roster nor a no-roster declaration).
  - **Initial channel-key delivery timing:** All initial channel-key deliveries (on first registration or in-place rekey) MUST wait until the cloud machine is included in a verifiable `EpochCloudRosterV1` (or a valid `EpochCloudRosterAddendumV1` if Option B is chosen) — never delivered immediately before roster verification.
- **Roster update timing (Owner option, Decision 2 below):**
  - **(A) Roster changes only on org-epoch rotation (Recommended):** `EpochCloudRosterV1` is signed only by the rotating Owner/Admin `kind = 0` device and bound to `rotationRecordHash`. Because the main ledger already totally orders rotation records and verifies the rotating signer's authority, concurrent-addition conflicts and Admin-demotion timing ambiguity naturally do not exist. *Trade-off:* adding or in-place rekeying a cloud machine requires an org-epoch rotation (`K_e -> K_{e+1}`).
  - **(B) Append-only intra-epoch roster addenda (Alternative):** An active Owner/Admin `kind = 0` device may sign an append-only `EpochCloudRosterAddendumV1` (`"lody-e2ee/epoch-cloud-roster-addendum/v1\0"`) within the current epoch (revocations still require rotation, and every verifier still rejects any `cloudDeviceId` in `revokedCloudDeviceIds`). If chosen, Option B MUST additionally enforce at least two rules: (1) independent intra-epoch additions are merged as a set and fixed by the next rotation's `EpochCloudRosterV1` (noting that withholding an addendum only blocks key issuance on grantors who did not receive it, not on grantors selectively shown it by the backend); and (2) once an Admin is demoted, any intra-epoch addenda they signed that have not yet been confirmed by a rotation's `EpochCloudRosterV1` become invalid and MUST be re-confirmed by a current Admin.
- **Revocation (`CloudMachineRevocationV1` + rotation + roster exclusion):**
  - Any active `owner` or `admin` `kind = 0` device appends a composite-signed `CloudMachineRevocationV1` (`"lody-e2ee/cloud-machine-revoke/v1\0"`, binding `genesis`, `cloudDeviceId`, `machineId`, `revokerDeviceId`, `ledgerPosition`, `ledgerHead`) to `WorkspaceFlock` and notifies the backend to revoke the VM's device-bound credential and stream tokens.
  - **Hard key eviction (Decision #1):** The Admin commits an org-epoch rotation (`tag 7` / `8` / `11` / `12`, advancing `K_e -> K_{e+1}`) and confirms that the `EpochCloudRosterV1` bound to the committed `rotationRecordHash` excludes the revoked `cloudDeviceId` from `eligible` and adds it to `revokedCloudDeviceIds`. Per Decision #1, whitepaper 0.21's 15-minute old-epoch write grace is retained, so the revocation guarantee is scoped to *"the revoked cloud machine cannot decrypt content sealed under `K_{e+1}`"*.
- **VM join anchor:** The VM bootstraps ledger verification from an Owner/Admin-signed checkpoint anchor (verified against the main ledger's `genesis` and `checkpointHash`, extending 0.21 Phase 5's entry paths).
- **Quotas (Decision #8):** Enforced by the hosted backend per workspace (suggested default: `<= 64` active cloud machines), completely independent of the main ledger's 4,096 org-key-holding active device cap and capability-2's 32/128 personal limits.

### 3.2 Execution, Fork Handling, and Write Authority

**Guarantees:** A compromised cloud machine cannot control any other device, cannot trigger itself in v1, cannot be woken by a Guest, cannot operate on stale ledger state, cannot have new live writes accepted after cutoff, and cannot write outside its strict resource/purpose/`grantId` allowlist.

- **Hard one-way control (`authorizeMachineExecution`):**
  - **Zero initiator authority:** Because a cloud machine is not in the main ledger, any main-ledger `ExecutionIntent` (`kind = 1, 2, 3`), Machine RPC request (`purpose = 8`), or cross-machine scheduled task signed by `cloudDeviceId` is automatically rejected.
  - **Self-targeted inputs & schedules (Decision #7):** Disabled in v1 (schedules also off in v1). Future self-targeted workflows will use a `"propose"` mechanism where the cloud machine submits a proposal and a user's `kind = 0` personal device approves it before execution.
  - **Eligible callers:** Active `personal` (`kind = 0`) or local `machine` (`kind = 1`) devices of an active `owner`, `admin`, or `member` on the main ledger. `guest`, `recovery` (`kind = 2`), and other cloud machines are denied. Both the hosted wake path and `authorizeMachineExecution` reject `guest`.
- **Sender-side check before dispatching tasks or secrets:** Any invoking client MUST verify an active matching `(sessionId, granteeDeviceId, grantId, access)` **before** sealing and sending any session task payload, Role prompt, or MCP config over the cloud machine's channel. Long-lived bearer credentials capable of controlling other devices or workspace management (`packages/shared/src/mcp-authentication.ts`) MUST NOT be injected via `rpc-secret`; injected MCP credentials MUST be scoped/delegated to the task or excluded.
- **Org-owned sharing policy (Decision #6):** `OrgMachineSharingPolicyV1` is composite-signed by an active `owner`/`admin` `kind = 0` device, bound to `(workspaceId, genesis, machineId, generationId)`, stored in the cloud machine's `MachineFlock` (so the cloud machine can read it directly without extra key resources) with monotonic `revision` + `previousDigest` CAS for concurrent Admin edits. Consistent with [machine sharing](../../../../specs/e2ee/machine-sharing.md) (lines 43–58), hosted backend CAS enforces signer eligibility at commit time for demoted Admins.
- **Fork-claim conflicts:** Conflicting fork claims from any `owner` or `admin` membership on the main ledger halt the cloud machine's workspace until resolved by an Owner/Admin personal device.
- **Strict 15-minute freshness:** Cloud machines receive **no** 4h/24h backend-outage grace window ([outage Spec](../../../../specs/e2ee/execution-freshness-outage.md)); execution fails closed whenever verified main-ledger freshness exceeds 15 minutes.
- **No client re-signing bypass:** Clients MUST NOT re-sign cloud-machine-originated content into resources the cloud machine is forbidden to write (such as `{workspaceId}:meta` or `WorkspaceFlock`).

### 3.3 Resource Mapping, Key-Grant Protocol, Mailbox, Registry, and Write-History Consistency

**Guarantees:** Derived keys match real client encryption resources; sub-session grants omit parent file indexes by default; all grants (including `read-only`) are auditable in `WorkspaceFlock`; renewal cannot deadlock; `read-only` grants cannot write; and live write authority ends at cutoff while historical replay follows Decision #10.

#### Exact Resource, Stream, Purpose, and Token-Scope Table

Let `w = workspaceId`, `s = sessionId`, `d = cloudDeviceIdHex` (64 lowercase hex chars):

| Logical room | Loro Streams `streamId` | HKDF `resource` (`formats-v1` §11.2) | Allowed cloud-machine purposes | Cloud-machine token scope |
| --- | --- | --- | --- | --- |
| Cloud MachineFlock | `{w}:cmf:{d}` | `flock:{w}:cmf:{d}` | `3` (`flock-update`), `4` (`flock-snapshot`) | Read/write (own channel only) |
| Cloud RPC request | `{w}:e2ee-crpc:req:{d}` | `crpc:{d}` | *(read only; `8` forbidden for write)* | Read-only (own request stream) |
| Cloud RPC response | `{w}:e2ee-rpc:res:{requesterDeviceIdHex}` | `crpc:{d}` | `9` (`rpc-response`) | Write **bound to authorized pending request** (never wildcard `res:*`) |
| Session doc | `{w}:s:{s}` | `doc:session-{s}` | `1` (`doc-update`), `2` (`doc-snapshot`) | Read-only or read-write per grant |
| Roost session history | `{w}:sh:{s}` | `roost:{w}:sh:{s}` | `10` (`roost-update`) only (no snapshots) | Read-only or read-write per grant |
| Preview comments | `{w}:pc:{s}` | `doc:preview-comment-{s}` | `1` (`doc-update`), `2` (`doc-snapshot`) | Read-only or read-write per grant |
| Code Collab file index *(separate shared resource, Decision #3)* | `{w}:fi:{ownerSessionId}`, `{w}:fis:{ownerSessionId}` | `flock:{w}:fi:{ownerSessionId}`, `flock:{w}:fis:{ownerSessionId}` | `3` (`flock-update`), `4` (`flock-snapshot`) | **Omitted by default for sub-sessions**; granted only if explicitly approved |

- **Forbidden global resources** (never granted keys or tokens): `{w}:meta` (`resource: "meta"`), `WorkspaceFlock` (`{w}:wf` / `flock:{w}:wf`), `{w}:shortcut-index` (`flock:{w}:shortcut-index`), `{w}:sr` (`flock:{w}:sr`), any `kind = 1` machine channel (`mf:`/`rpc:`), and ungranted sessions.

#### Sealed Key-Grant Envelope (`ScopedKeyGrantV1`), Write-Ahead Registry, and Least-Privilege History

- **Grantor rule (Decision #5):** Only an active `personal` (`kind = 0`) device of a non-guest member with write permission who is a **writer of that session** may issue or renew a session grant (channel grants are issued/renewed by any active Owner/Admin `kind = 0` device, or authorized member on wake). When the grantor loses eligibility (member removed, demoted to Guest, or grantor device revoked on the main ledger), grants they issued automatically close for live writes. Any active Owner/Admin `kind = 0` device or the original grantor may also explicitly close a grant.
- **Grant body** (canonical CBOR, separating machine-channel grants from `sessionId`-bound session grants):
  ```text
  ScopedChannelGrantBodyV1 = [
    1,                // grantVersion = 1
    1,                // grantKind = 1 (cloud machine channel)
    genesis,          // bstr(32)
    grantId,          // bstr(16)
    grantorDeviceId,  // bstr(32) (active kind = 0 on main ledger)
    granteeDeviceId,  // bstr(32) (registered cloudDeviceId)
    granteeMachineId, // bstr(1..256), strict UTF-8
    orgEpoch,         // uint (u32)
    expiresAt,        // uint (Unix UTC ms)
    ledgerPosition,   // uint (u64)
    ledgerHead,       // bstr(32)
    entries,          // array(1..N) of [hkdfResource(tstr), purposeScope(uint), docEpoch(u16 = 0), keyCheck(bstr(32))]
  ]

  ScopedSessionGrantBodyV1 = [
    1,                // grantVersion = 1
    2,                // grantKind = 2 (session)
    genesis,          // bstr(32)
    grantId,          // bstr(16)
    grantorDeviceId,  // bstr(32) (active kind = 0 session writer on main ledger)
    granteeDeviceId,  // bstr(32) (registered cloudDeviceId)
    granteeMachineId, // bstr(1..256), strict UTF-8
    sessionId,        // tstr: explicitly bound approved session ID
    orgEpoch,         // uint (u32)
    access,           // uint (0 = summary-only, 1 = read-only, 2 = read-write)
    expiresAt,        // uint (Unix UTC ms)
    ledgerPosition,   // uint (u64)
    ledgerHead,       // bstr(32)
    entries,          // array(0..N) of [hkdfResource(tstr), purposeScope(uint), docEpoch(u16 = 0), keyCheck(bstr(32))]
                      // (empty when access == 0; >= 1 session resource when access in {1, 2})
    sharedEntries,    // array(0..M) of [hkdfResource(tstr), purposeScope(uint), docEpoch(u16 = 0), keyCheck(bstr(32))]
                      // (empty when access == 0; separately approved shared resources, e.g. parent fi:/fis:)
  ]
  ```
  where `entries` and `sharedEntries` are strictly sorted by `(hkdfResource, purposeScope, docEpoch)`, enforce the hard resource allowlist, carry exact HKDF `resource` strings, and bind `keyCheck = SHA-256("lody-e2ee/scoped-subkey-check/v1\0" || genesis || hkdfResource || purposeScope || orgEpoch || docEpoch || subkey)`. When `access == 0` (`summary-only`), `entries` and `sharedEntries` MUST be empty, zero subkeys are sealed, and the grant **cannot** be exchanged for any read/write Loro Streams token on the original session.
- **Sealed payload & envelope signature:** When `entries` or `sharedEntries` is non-empty, `XWingSealedBox` (`formats-v1` §19.1, `info = "lody-e2ee/scoped-key-grant/v1\0"`, `aad = encodeCbor(grantBody)`) seals the concatenated 32-byte subkeys in `entries` followed by `sharedEntries` order (empty bytes when `access == 0`), signed by `grantorDeviceId` with ECDSA-P384 (`96 B`, low-S) over `"lody-e2ee/scoped-key-grant/v1\0" || encodeCbor(grantBody) || sealedBox`.
- **Least-privilege historical visibility (Decision #2):**
  - **What Option A actually grants:** Option A grants **ONLY that single authorized session** — HKDF binds `resource` one-way, so no other session's key can ever be derived from it. The *only* extra content Option A exposes is **pre-grant frames within that same session and same `orgEpoch`** (plus any earlier `orgEpoch`s the user explicitly opts to include).
  - **Can "post-grant content only" be achieved, and at what cost?**
    - **B1 (Summary-only handoff):** Achievable today with zero new crypto boundaries via `access = 0` (empty `entries`/`sharedEntries`, zero original-session keys or stream tokens); the client sends a handoff summary over the machine channel. *Cost:* the cloud machine cannot directly read or write the original session stream.
    - **B2 (Continuous read-write with an isolated post-handoff key):** Achievable by moving post-handoff writes onto an independent key boundary (e.g., per-session `docEpoch` bump or a new post-handoff session stream) whose first snapshot contains only the user-selected handoff state. *Cost:* requires a new key-boundary/stream handoff mechanism and writer cutover coordination across clients.
  - **Least-privilege recommendation:** Support **B1 (summary-only)** for handing off sensitive existing sessions when full original history is not needed, and **Option A (single-session grant, current `orgEpoch` only by default, optional historical `orgEpoch`s)** when the user explicitly wants direct read/write on the existing session; defer **B2** until per-session `docEpoch` key boundaries are designed.
- **Write-ahead ordering between `WorkspaceFlock` registry and sealed-grant mailbox (Decision #4):**
  - Grants are delivered via a `K_e`-independent backend mailbox keyed by `(genesis, granteeDeviceId)`. **All** initial channel grants (on first registration or in-place rekey) and `e+1` renewals wait until the cloud machine is present in a verifiable `EpochCloudRosterV1` (or a valid `EpochCloudRosterAddendumV1` if Option B is chosen).
  - **Strict ordering (idempotent by `grantId`):** The `kind = 0` grantor MUST verify roster eligibility (§3.1), persist the verifiable grant entry (including `read-only` grants, per Decision #4) in `WorkspaceFlock`, and submit the signed public grant metadata **before** the mailbox permits pickup of `ScopedKeyGrantV1`. Audit records distinguish `"granted"` from `"picked-up"`. Renewal re-checks current eligibility of the session, grantor, and cloud machine roster/registration.

#### `grantId` Frame Binding, Keyless Gateway, and Write-History Consistency (Open Decision #10)

- **Composite `additionalData` binding `grantId` + SDK AAD (zero inner `ContentFrameV1` change):** Every cloud-machine content frame written to a granted session passes:
  ```text
  ScopedFrameAdditionalData =
    "lody-e2ee/scoped-grant-aad/v1\0" (30 B)
    || grantId(16)
    || u16be(len(baseAdditionalData))
    || baseAdditionalData
  ```
  (`baseAdditionalData` = existing SDK AAD such as Roost's 51-byte `lsce::envelope_aad`, or empty; total `<= 1,024 B`). The outer stream envelope carries `scopedGrantId` (`16 B`).
  - **Keyless hosted gateway** (holds no content keys): reconstructs `ScopedFrameAdditionalData`, resolves `signingPublicKey` from the Admin-signed `CloudMachineRegistrationV1`, verifies the `ContentFrameV1` ECDSA-P384 device signature, and checks backend-visible write-grant metadata and resource/purpose allowlist.
  - **Key-holding client readers**: reconstruct `ScopedFrameAdditionalData`, verify `CloudMachineRegistrationV1` + `ScopedWriteGrantNoticeV1` (anchored to main-ledger `kind = 0` signers), verify `ContentFrameV1` signature, and verify the **AEAD tag** and decrypt using the session subkey.
- **Write notice (`ScopedWriteGrantNoticeV1`):** For `read-write` session grants (`access == 2`), the grantor signs `encodeCbor(ScopedSessionGrantBodyV1)` alone with a **composite control signature** (`ML-DSA-65 + ECDSA-P384`, domain `"lody-e2ee/scoped-write-notice/v1\0"`) and appends it — together with the Admin's signed `CloudMachineRegistrationV1` so offline readers need only the main ledger and that session document — to an append-only, signature-verified set (ignoring CRDT deletes).
- **Recommended v1 write-history model — Option (a) (consistent with [whitepaper 0.21](../../../../specs/e2ee/whitepaper.md) line 138):**
  - **Live acceptance:** Readers accept a cloud-machine session frame live when `scopedGrantId` reconstructs `ScopedFrameAdditionalData`, signature + AEAD verify against `registration.keyBundle.signingPublicKey`, valid `CloudMachineRegistrationV1` (unrevoked) and `ScopedWriteGrantNoticeV1` (`access == 2`) exist for `grantId`, **`frame.signerDeviceId == notice.granteeDeviceId == registration.cloudDeviceId`**, `(hkdfResource, purpose, docEpoch)` matches an entry in `notice.entries` or `notice.sharedEntries`, `frame.orgEpoch == notice.orgEpoch == currentOrgEpoch`, grantor is still eligible on the main ledger (Decision #5), `notice.expiresAt` is not expired, and no `ScopedGrantCloseV1` has been observed for `grantId`.
  - **Historical / post-cutoff replay (Option (a), recommended for v1):** Readers accept a historical cloud-machine frame if `frame.signerDeviceId == notice.granteeDeviceId == registration.cloudDeviceId` and valid composite-signed `CloudMachineRegistrationV1` + `ScopedWriteGrantNoticeV1` (`access == 2`, matching `grantId`, `(hkdfResource, purpose, docEpoch)`, `orgEpoch`) existed for that signer, epoch, and resource — matching v1's existing historical rule for revoked `kind = 0/1` devices ([whitepaper](../../../../specs/e2ee/whitepaper.md) line 138). Devices may locally badge an old-epoch or post-cutoff frame first observed after cutoff as **`late`** (advisory UI indicator only) while still merging it so causally dependent member edits replay cleanly.
  - **Explicit residual risk under Option (a):** A colluding operator can back-fill forged cloud-machine-signed frames into **resources, purposes, and epochs where that cloud machine previously held a `read-write` grant — including the current epoch when explicit grant close, off-ledger revocation, or in-place rekey does not advance `orgEpoch`** (and merging such frames into the current epoch can alter the user's current session view). It still **cannot** write to ungranted sessions, `read-only` sessions, or new epochs (`K_{e+1}`), cannot reuse old frames under a later re-grant (`grantId` mismatch), cannot forge member (`kind = 0/1`) signatures, and has **zero impact on `K_e` or session-key confidentiality or one-way control**.
  - Stronger alternatives **(b) isolated cloud-machine sub-documents/streams** and **(c) per-grant asynchronous close roots** are compared with **(a)** in Remaining Open Decisions below.

### 3.4 Hosted Backend and Application Contract

- **Device-bound org credential:** The VM authenticates to the hosted backend ONLY with a workspace-scoped credential bound to its `cloudDeviceId` (never a member's account session or legacy CLI token).
- **Backend-visible grant metadata:** Posted alongside `ScopedKeyGrantV1` (after `WorkspaceFlock` registry persistence) so the token minter verifies eligibility and mints exact `read-only` / `read-write` tokens without seeing decrypted content.
- **Complete Loro Streams & transport scope:**
  - `{workspaceId}:ledger:{genesisHash}` (read-only, for 15-minute main-ledger freshness and intent verification);
  - Its own sealed-grant mailbox (`cloudDeviceId`, read/ack);
  - Its own `MachineFlock` (`{workspaceId}:cmf:{d}`, read/write);
  - Its own RPC request stream (`{workspaceId}:e2ee-crpc:req:{d}`, read-only), per-request-authorized RPC response writes (`{workspaceId}:e2ee-rpc:res:{requesterDeviceIdHex}`, never wildcard `res:*`), and iroh dialing via verified `transportPublicKey`;
  - Presence publishing scoped to its own presence;
  - Explicitly granted session streams per §3.3 (`s:`, `sh:`, `pc:`, and `fi:`/`fis:` only when explicitly approved);
  - Attachment relay scoped to granted sessions only.
- **Task intake & durable dispatch:** Exclusively via own `MachineFlock` (`cmf:`) and RPC/iroh channel — never via `{workspaceId}:meta`.
- **Per-turn Role and MCP injection:** Invoking client verifies active session grant first (§3.2), resolves Role instructions and scoped MCP configuration locally, and injects them per turn inside the encrypted execution payload (and `rpc-secret` v2 for scoped secrets).

---

## Remaining Open Decisions for Owner

With Decisions #1, #3, #4, #5, #6, #7, and #12 settled, four decisions remain for final owner sign-off:

1. **Architecture placement & safety-code audit guarantee (Part 2 — Decisions #8, #9, #11):**
   - **Conditionally recommended (strength: Medium): (iii) Completely off-ledger + `EpochCloudRosterV1` (Option A)** (Admin registration in `WorkspaceFlock`, one persisted roster per rotation bound to `tag 7/8/11/12` `rotationRecordHash` committing both eligible identities and inherited `revokedCloudDeviceIds`, mandatory roster check on every key-issuing entrypoint including initial channel keys, `cloudDeviceId`-namespaced channels `cmf:`/`crpc:`, backend workspace quota). Zero main-ledger changes, `R` untouched, lowest effort.
   - **Choose (i) Main ledger `kind = 3`** if the owner requires that **identical main-ledger safety codes guarantee an identical cloud-machine roster** (under (iii), a malicious backend can show a registration to a granting member while hiding it from an auditor, so identical safety codes can correspond to different cloud-machine views).
   - *(ii) Separate cloud-machine ledger* is not recommended (highest complexity and non-atomic two-ledger revocation without solving hiding/forking unless anchored in the main ledger).
2. **Roster update timing under (iii) (when new cloud machines become eligible):**
   - **(A) Roster changes only on org-epoch rotation (Recommended):** `EpochCloudRosterV1` is signed only by the rotating Owner/Admin and bound to `rotationRecordHash`. Because the main ledger already orders rotations and verifies the signer's authority, concurrent-addition conflicts and Admin-demotion timing ambiguity do not exist. *Trade-off:* adding or in-place rekeying a cloud machine requires an org-epoch rotation (`K_e -> K_{e+1}`).
   - **(B) Append-only intra-epoch roster addenda (Alternative):** Avoids rotating `K_e` when adding a cloud machine, but revocations still require rotation, every verifier must still reject any `cloudDeviceId` in `revokedCloudDeviceIds`, and at least two extra rules are required: (1) independent intra-epoch additions merge as a set and are fixed by the next rotation's `EpochCloudRosterV1` (withholding only blocks grantors who did not see the addendum); and (2) after an Admin is demoted, any addenda they signed that have not yet been confirmed by a rotation's `EpochCloudRosterV1` become invalid and must be re-confirmed by a current Admin.
3. **Least-privilege historical visibility on existing sessions (Decision #2):**
   - **Recommended:** Support **B1 (summary-only, `access = 0`, zero original-session keys/tokens)** for sensitive handoffs + **Option A (single-session grant, current `orgEpoch` by default, optional historical `orgEpoch`s)** when direct read/write on the existing session is wanted; defer **B2 (continuous read-write with isolated post-handoff key boundary)** until per-session `docEpoch` boundaries are designed.
4. **Write-history consistency after cutoff (Decision #10):**
   - **Option (a) — Follow whitepaper 0.21's concession (Recommended for v1):** Accept historical cloud-machine frames backed by a valid composite-signed registration + `ScopedWriteGrantNoticeV1` (`access == 2`, matching `grantId`, resource, purpose, `orgEpoch`); optionally badge post-cutoff late frames locally as `"late"`.
     - *Guarantees:* Zero `K_e` exposure, strict per-session/`grantId` scope, and after a normal rotation — as long as required frames, write-grant proofs, and keys are obtainable — an Admin not having opened a session never blocks replay.
     - *Residual risk:* Colluding operator can back-fill forged cloud-machine frames into previously granted `read-write` resources, purposes, and epochs — including the current epoch when explicit close, off-ledger revoke, or rekey does not advance `orgEpoch`.
     - *Cost & complexity:* Lowest (zero Loro schema change, zero rotation-time session sync).
   - **Option (b) — Isolate cloud-machine writes into per-machine sub-documents/streams:** Member documents never causally depend on cloud-machine streams; UI merges views at render time.
     - *Guarantees:* Confines any cutoff/unverified omission strictly to cloud-machine output; member edits and snapshots are completely immune.
     - *Cost & complexity:* High (changes session document storage, CRDT sync/projection, and cross-platform UI merging).
   - **Option (c) — Per-grant asynchronous close by grantor or session writer:** Grantor or session writer asynchronously signs that session's `closedFramesRoot`; frames stay `"pending-verification"` until closed.
     - *Guarantees:* Avoids forcing rotating Admin to sync every session and narrows omission scope to a single session's signer.
     - *Cost & complexity:* Medium-high (unbounded `"pending-verification"` window when offline, backfill window before close, and **only pins frames collected by that signer** — missed frames and causally dependent member edits stay `pending` even after signing unless set completeness or dependency recovery is also defined).

---

## Phasing and Dependencies

Under recommended architecture **(iii)**, scoped cloud machines require **zero main-ledger changes** and land cleanly **after** 0.21 Phases 1–7 without blocking v1 freeze or opening.

### Pending Pre-Freeze Acceptance & Low-Cost Hooks in Current 0.21 Phases

- **0.21 Phase 3 / 3a-R (#3802, pending acceptance):** Implement #3806 and #3813 rules (higher snapshot/manifest/retained version `-> upgrade-required`, persisted host halt, and post-restart incoming/outgoing halt behavior) for future ledger capabilities.
- **0.21 Phase 4:** Switch `contentPermissions` (`replay.ts`) and `authorizeMachineExecution` (`machine-sharing.ts`) from device-kind deny-lists to explicit allowlists.
- **0.21 Phase 5:** Keep fork-claim halt authority and entry-path anchors pluggable.

### Specs and Formats to Revise or Add (under Architecture (iii))

- **Spec revisions:** [whitepaper](../../../../specs/e2ee/whitepaper.md) (0.22+ off-ledger cloud-machine section), [foundations](../../../../specs/e2ee-foundations.md), [machine sharing](../../../../specs/e2ee/machine-sharing.md), [execution freshness during a backend outage](../../../../specs/e2ee/execution-freshness-outage.md). *(Main ledger `formats-v1` §§1–8, `SnapshotV7`, and `stateDigestVersion = 1` require ZERO changes.)*
- **New byte-layout Spec:** `possess-cloud/v1`, `CloudMachineRegistrationV1`, `CloudMachineRevocationV1`, `EpochCloudRosterV1` (+ `EpochCloudRosterAddendumV1` if Option B is chosen), `ScopedChannelGrantBodyV1` / `ScopedSessionGrantBodyV1` (including `access = 0` summary-only), `ScopedWriteGrantNoticeV1`, `ScopedGrantCloseV1`, composite `ScopedFrameAdditionalData` (`grantId` + `baseAdditionalData`) + outer `scopedGrantId`, and `OrgMachineSharingPolicyV1`.

### Implementation Phases (under Architecture (iii))

| Phase | Scope | Depends on 0.21 Phase |
| --- | --- | --- |
| **CM-1: Spec & vectors** | Confirm the 4 remaining owner decisions; author off-ledger cloud-machine byte-layout Spec and independent Python test vectors (`possess-cloud/v1`, `CloudMachineRegistrationV1`, `CloudMachineRevocationV1`, `EpochCloudRosterV1`, optional `EpochCloudRosterAddendumV1` if Option B, `ScopedChannelGrantBodyV1` / `ScopedSessionGrantBodyV1`, `ScopedWriteGrantNoticeV1`, `ScopedFrameAdditionalData`). | 0.21 Phase 1 (done) & Phase 2 |
| **CM-2: Registration, roster, revocation, mailbox & registry** | Implement Admin-signed registration/rekey/revocation in `WorkspaceFlock`, persisted per-rotation `EpochCloudRosterV1` (covering `tag 7/8/11/12`, explicit `revokedCloudDeviceIds` commitment & monotonic cross-epoch inheritance, atomic in-place rekey removing old ID into `revokedCloudDeviceIds` & single-ID-per-`(machineId, generationId)` invariant, continuity-gap fail-closed & fresh-key reprovisioning), VM checkpoint join anchor, `ScopedKeyGrantV1` (`XWingSealedBox` with `cmf:`/`crpc:` and exact HKDF resource table), write-ahead `WorkspaceFlock` grant registry (including `read-only`) + `K_e`-independent sealed-grant mailbox, post-roster initial channel-key delivery & rotation channel renewal, `ScopedWriteGrantNoticeV1` / `ScopedGrantCloseV1`, and `OrgMachineSharingPolicyV1`. | 0.21 Phase 4, Phase 5 & Phase 6 |
| **CM-3: Execution, write allowlist & hosted isolation** | Enforce hard one-way control (zero cloud-machine initiators, no self-targeted intents/schedules in v1), sender-side grant check & scoped MCP credentials, 15-minute main-ledger freshness without outage grace, Owner/Admin fork-claim authority, keyless gateway + key-holding reader `grantId`-bound write allowlist + live-write rejection & historical replay verification, device-bound VM org credentials, backend workspace quotas, exact Loro Streams + per-request RPC response token scoping, and per-turn Role/MCP injection. | 0.21 Phase 4, Phase 5 & CM-2 |
| **CM-4: Verification, external audit & rollout** | Cross-implementation vector tests and negative/replay tests (zero `K_e` delivery by v1 clients, unupgraded v1 client fail-closed on unknown `signerDeviceId`, `revokedCloudDeviceIds` re-admission rejection, atomic rekey dual-ID rejection per `(machineId, generationId)`, continuity-gap fail-closed & pre-gap `cloudDeviceId` rejection after reprovisioning, copied-volume rekey/revoke eviction on `K_{e+1}` & `cmf:`/`crpc:`, **new live writes rejected after cutoff**, **historical frames under original grant replayable**, **old frames rejected when masquerading under a new `grantId`**, `read-only` write rejection, parent `fi:`/`fis:` isolation, grantor-eligibility-loss closure, reverse-control & Guest wake refusal), extend external cryptographic audit, then enable cloud machines in E2EE workspaces. | 0.21 Phase 7 & CM-3 |

## Evidence

- `packages/e2ee-core/src/internal/ledger/policy.ts`: `SUPPORTED_CAPABILITIES = new Set([1, 2])`, `declareCapabilities`, capability-2 32/128 counters, `canGovern`.
- `packages/e2ee-core/src/internal/foundation/content-format.ts`: `encodeDocumentContext`, `contentKeyInfo`, optional `additionalData` binding.
- `packages/shared/src/workspace-streams-content.ts`, `packages/shared/src/loro-streams-routing.ts`, `packages/shared/src/preview-comment-types.ts`: exact room-to-HKDF-resource mappings (`meta`, `doc:session-{s}`, `doc:preview-comment-{s}`, `flock:{flockDocId}`, `roost:{w}:sh:{s}`).
- `packages/loro-streams-rpc/src/e2ee-resource.ts`: `e2eeRpcResource`, `e2eeRpcRequestStream`, `e2eeRpcResponseStream`.
- `apps/cli/src/lib/message-handler.ts` & `apps/cli/src/lib/code-collab/AGENTS.md`: parent-session `ownerSessionId` resolution for `fi:`/`fis:`.
- `packages/shared/src/mcp-authentication.ts`: MCP credential fields requiring scoping/exclusion on cloud machines.
- `packages/e2ee-core/src/internal/machine-sharing.ts` & [machine sharing Spec](../../../../specs/e2ee/machine-sharing.md): `authorizeMachineExecution` and hosted CAS freshness assumption.
- `packages/e2ee-core/src/host/staging.ts`: `EpochStagedGroupDto` 4,096-envelope limit tied to main-ledger org-key recipients.
- `packages/shared/src/encrypted-attachment.ts`: per-file random attachment keys.
- `loro-crdt@1.19.1`: in-memory verification showing skipped frames leave causally dependent member edits `pending`, while member snapshots re-introduce skipped state.
- [Roost stream format](../../../../specs/roost-streams-format.md), [Whitepaper 0.21](../../../../specs/e2ee/whitepaper.md), [formats-v1](../../../../specs/e2ee/formats-v1.md) (with #3806 and #3813), and [0.21 proposal](2026-12-03-e2ee-pq-signatures-and-checkpoints.md).
- Verification status: proposal only; no cloud-machine formats, vectors, or runtime paths are implemented or verified yet; pre-freeze halt/version-mapping implementation in #3802 remains pending acceptance.
