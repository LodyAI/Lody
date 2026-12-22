# Machine identity in the permission ledger

Status: implemented
Translation: current
PR: [#1940](https://github.com/LodyAI/Lody/pull/1940)

[中文](2026-10-27-e2ee-machine-ledger-binding.zh.md)

## Abstract

Realtime authorization needs an authenticated relation between a product machine ID and its device signing key; a machine directory cannot supply that authority. The owner approved extending the machine AdmitDevice record before the ledger freeze, including atomic replacement of the old device for that same machine ID. Replacement keeps historical identities and a rotationRequired advisory for administrators to update keys; it must not block new seals or workspace use. Machine possession covers the same strict UTF-8 ID; the credential-binding proof rejects reuse across pairing sessions. The binding and replacement rules are current. The record layout below was replaced by the [post-quantum change](2026-12-03-e2ee-pq-signatures-and-checkpoints.md#7-possession-evidence-off-the-ledger): tag 4 now carries the device's key bundle and a digest of possession evidence kept off the ledger.

## Approved boundary

The approving device signs machineId together with the new device keys and an explicit old device for replacement (its deviceId; first shipped as its signing key), or no replacement. There is no new operation, capability code or tag9 declaration. At most one currently active device may own a machineId within one workspace. Replacement must name that exact active machine, have the same machineId and membership, and use the existing personal-device admission/revocation authority. Owner/Admin status does not grant cross-member machine takeover. Signing and encryption keys remain permanently non-reusable.

The old device leaves current state and the new device enters it in one transition. Every validation precedes either mutation. History retains the old identity; revocation or member removal releases only the active machineId binding. Atomic replacement sets rotationRequired. Admission must never clear an existing advisory. The owner's MVP decision on 2026-10-27 makes the flag advisory only: administrators are prompted to update keys while sending continues. [Manual rotation](2026-10-27-e2ee-mvp-manual-rotation.md) owns that policy, and [epoch reception](2026-10-27-e2ee-epoch-receive-barrier.md) owns the fixed-epoch handoff.

Clients obtain machineId-to-key bindings exclusively from a genuine verified ledger view. Backend projections only reflect the result of that verification. Projection, credentials and checkpoint remain one completion transaction on create, append and recovery. Any deterministic storage-readiness check also runs before reservation/CAS; a successful external append must not acquire a new unfinishable policy check at settlement.

## Format

This was an explicitly owner-approved, pre-freeze change to tag4. Old development machine records are refused: those workspaces are recreated, with no legacy decoder or migration. Snapshot and retained state (now format v7, with state digest v1) keep declared capabilities. Their packed device table keeps historical kind and active status, and their machine table keeps every historical binding; restoration rebuilds the active-only index. The [independent ledger vector](../../../../packages/e2ee-core/test/generate-ledger-v2-vector.py) covers machine admission and atomic replacement. The owner also approved binding machineId in the machine possession message, signed by the machine itself. CLI preparation produces that proof. Session replay is the responsibility of the bindingSignature, which binds the complete pairing exchange to its session. Session IDs are one-time pairing context and must not be added to possession or permanent ledger records. The regression boundary is the combined possession and bindingSignature material: it must fail when reused in another session. Separately, verification must reject a modified machineId, a mismatch between the machineId signed by possession and the admission record, and reuse in another workspace.

The owner-approved representation is a strict UTF-8 byte string of 1..256 bytes without normalization. Encoding rejects lone UTF-16 surrogates rather than repairing them; decoding rejects malformed or noncanonical UTF-8 and retains a leading BOM as identity data. Valid strings compare exactly because strict UTF-8 is injective. The local socket applies this machine-specific byte limit without changing account/workspace identifier limits. A machine record is `[4,1,keyBundle,possessionDigest,machineIdBytes,replacedDeviceIdOrNull]`, and its `possess/v3` evidence, stored off the ledger, covers the same machineIdBytes. The first version was `[4,1,signingKey,encryptionKey,possessionSignature,machineIdBytes,replacedSigningKeyOrNull]` with an inline possess/v2 signature.

Adopting an incompatible codec must account for unresolved original writers. It must not skip verification, delete an uncertain writer or silently treat an old machine as an unbound new device.

The [CLI E2EE rules](../../../../apps/cli/src/lib/e2ee/AGENTS.md) keep the binding constraints; some explanations live here. The Fleet PR poller owns hosted GitHub ports independently of the workspace cloud port, so the latter cannot prevent repository/branch disclosure on its own. Old catalog v1 schemas discard `contentMode`; caching unknown modes could reopen them as plaintext offline. Native SQLite recovery can change physical files before application validation, even for rejected formats. The journal clock floor is per workspace; see the [realtime journal](2026-10-26-e2ee-realtime-journal.md#clock-floor-and-explicit-recovery).

## Verification

Core regression checks that replacement retains current write and seal permission with rotationRequired still true, while the old key loses write permission, from full replay, snapshot and retained-state sources. [Core regressions](../../../../packages/e2ee-core/test/ledger/machine-bindings.test.ts) also cover strict UTF-8 bounds/BOM/no normalization, proof substitution, old-format rejection, same-member atomic replacement, branch isolation, historical key non-reuse, all three view sources, corrupted/duplicate snapshot bindings, and asynchronous signing-input capture. CLI and Electron regressions retain original bytes, reject cross-session material, preserve interrupted A-to-B activation and compare verified machine IDs. The backend must reject invalid candidates before CAS and fail old credentials immediately after settlement; it is outside this repository.

WorkspaceControl owns machineId and the replaced key before waiting; an earlier version copied only the old fields. The SDK/SQLite consumer tests both initial admission and atomic replacement, including rotationRequired. These tests do not cover a deployed gateway, real keychains or installers.
