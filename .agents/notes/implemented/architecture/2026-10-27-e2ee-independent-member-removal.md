# Independent member removal for the MVP

Status: implemented
Translation: current
PR: [#1979](https://github.com/LodyAI/Lody/pull/1979)

[中文](2026-10-27-e2ee-independent-member-removal.zh.md)

## Abstract

Mandatory atomic removal/rotation can postpone access revocation when key publication fails. The owner chose availability-first removal: tag10 revokes a member and every device immediately, keeps the published epoch and advises administrators to finish the key update later. Capability 1 is declared before the operation; snapshot, retained state and digest preserve this gate. Honest clients delete the local workspace after learning of the removal; invalidating server projections and credentials is the backend's part. A former member retaining the old key can decrypt ciphertext it obtains until the new epoch is used.

## Decision and responsibilities

Owner personal devices may remove any non-Owner; Admin personal devices may remove Member/Guest only. Owner role changes remain tag3. Tag2 remains rejected; tag8 retains its existing Owner-only atomic behavior. Keeping tag8 costs no compatibility adapter and preserves a coherent explicit operation. Tag10 is `[10, membershipId]` in an ordinary control-signed record. A prior tag9 capability 1 declaration is mandatory: ledger position 1 declares at least capabilities 1 and 2, and unsupported declarations stop with upgrade-required. Authorized declarations monotonically union into the state, and compact state carries the sorted capability list with no old-state migration. Readable-ledger consumers show tag10 as a member removal without a new epoch. [Member controls](2026-10-28-e2ee-member-controls-and-local-removal.md) sign it from settings.

The first implementation used Ed25519 records and state v4. The [post-quantum change](2026-12-03-e2ee-pq-signatures-and-checkpoints.md) replaced them with composite control signatures, state digest v1 and snapshot and retained formats v7.

Removal shares one state transition with all target devices and machine bindings. Historical author identities, retired member/device keys and closed joins remain; returning accounts require fresh invitations, member instances and keys. Remaining writers may seal with the published epoch while rotationRequired is true. This supersedes the mandatory coupling in the [old current-decisions note](2026-10-15-e2ee-current-decisions.md) and composes with [manual rotation](2026-10-27-e2ee-mvp-manual-rotation.md).

The ordinary command path uses existing WorkspaceControl ownership and exact-original LedgerSubmission. Cancellation, acknowledgement, conflicts and unknown outcomes keep that owner; no automatic rebase or re-sign is added.

Server acceptance must invalidate all device projections, credentials and renewal permission in the acceptance transaction, before optional cleanup. MVP relies only on existing 15-minute content-token expiry and does not actively revoke issued tokens or disconnect long-lived connections; active disconnect is not implemented. Honest clients delete this encrypted workspace's local data on the next open after learning removal, stop sync and remote execution; malicious copies cannot be erased.

## Verification and limits

The [ledger replay suite](../../../../packages/e2ee-core/test/ledger/replay.test.ts) covers role/kind authority, every device's loss of current rights, retained historical authors, usable old-epoch sealing, new-instance rejoin, real command signing, capability gates and snapshot/retained equivalence. Signed fixtures cover the readable removal, unchanged epoch, updated membership and the unsupported-capability stop. These checks do not establish deployed token expiry, real keychain behavior or installed-client deletion. The [removal Spec](../../../../specs/e2ee/atomic-removal.md) owns the current contract.
