# Member removal and staged epoch publication

Status: approved · whitepaper 0.21 post-quantum ledger revision: control-signed records, checkpoints and tag 12 ([proposal](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md)) · [approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#post-quantum-signatures-and-checkpointed-ledger-whitepaper-021)
Previously approved revision: [approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md)
Translation: current

[中文](atomic-removal.zh.md)

## Ledger transition

The MVP removal action is tag 10 `[10, targetMembershipId]` in an ordinary
record, under the same control-signature and record-hash domains as every other
record. A prior authorized tag 9
declaration of capability 1 is required. Owner personal devices may remove any
non-Owner member; Admin personal devices may remove Member/Guest only. Owner
cannot be removed. Owner alone may promote or demote Admin through tag 3.

Removal immediately drops the membership and all its personal, machine and
Recovery devices from current authority, retaining historical authors, member
instances, join requests and retired keys. It preserves the epoch and commitment
and sets `rotationRequired = true` as an advisory reminder. Remaining writers
continue sealing with the published epoch. Administrators explicitly finish the
key update in settings; failed publication leaves the old epoch usable. A former
member retaining the old key can decrypt any ciphertext it obtains until a new
key is used; server access revocation is therefore essential.

Snapshots, retained state and the authorization-state digest that checkpoints
commit to are current-only and preserve the monotonic declared capability set;
snapshots use format v7 ([proposal §10](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#10-authorization-state-digest-and-snapshot-format-v7)).
Unknown supported-shape declarations
require an upgrade; older state formats are rejected, not migrated. Ledger v1 is
not yet production-frozen. Its independent vectors (`ledger-v2-vector.json` and
`cloud-machines-v1-vector.json` in `packages/e2ee-core/test`) declare capabilities 1
and 2 and contain tag 12, but no tag 8 or tag 10 record and no unknown capability;
only the ledger tests cover those. Tag 2 remains rejected. Existing tag 8
`[8, targetMembershipId, nextEpoch, commitment, previousEpochKey]` keeps its
Owner-personal atomic removal/next-epoch semantics, but is not the MVP removal UI.
Current clients differ: desktop always removes with tag 10, while the Web and
Capacitor clients use tag 8 when the Owner removes a member and tag 10 when an Admin does.
An active Owner/Admin personal device may separately publish tag 7. It may also
revoke another device of its own membership and publish the next epoch in one
tag 12 record `[12, targetDeviceId, epoch, commitment, history(72)]`, valid only
where tag 5 followed by tag 7 would be valid at that position. Tag 12 is in the
v1 base set without a capability declaration; its exact bytes are fixed by
`ledger-v2-vector.json`, and separate tag 5 and tag 7 records stay valid. Epoch overflow
and reused commitments fail; publication clears the rotation reminder.

Server acceptance must invalidate every device projection, credential and renewal
permission in the same acceptance transaction. Auxiliary cleanup and rotation do
not gate removal. The owner-approved MVP mitigation requests E2EE content tokens with at most
480 seconds of validity. With the fixed gateway's 60-second JWT leeway and
300-second SSE lifetime, the nominal read-delivery budget is 840 seconds
(14 minutes), leaving 60 seconds toward a 15-minute target. This is not an
end-to-end cutoff: request-body buffering, upstream waits/retries, clock error,
response draining and storage commit are not bounded by that headroom. Previously
issued 900-second tokens retain their old lifetime during rollout. Ordinary
workspace tokens are unchanged. Strict absolute-expiry enforcement for SSE and
long-poll, rechecks after buffering/retry, and storage-side commit deadlines are
deferred upstream work, not launch blockers. The MVP does not actively revoke
issued JWTs or disconnect a connection when a member is removed. Honest
clients stop sync/remote execution and delete this encrypted workspace's local
data when removal is learned on the next open. For keys,
[client custody](client-custody.md#after-confirmed-removal-or-revocation) lists what
each client deletes. This does not
erase maliciously retained copies. Readmission requires a new invitation, membership
instance and device keys; retired credentials never revive.

## Stage first, commit once

1. If the next ledger position is a checkpoint position, first append that
   checkpoint or adopt the one another writer appended ([proposal §8](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#8-checkpoints-joins-and-catch-up)).
   Then generate the candidate key, original signed record R and its hash h, and signed
   HPKE envelopes for **every** post-transition active device, including Recovery
   and Guest; for tag 12 these are the devices still active after its revocation.
   Persist all originals locally before dispatch. Protect the candidate
   key with the initialized host port.
2. Stage the whole group atomically, addressed by
   `(genesis, nextEpoch, commitment, h, recipient)`. One Convex mutation writes
   all recipient rows or none. Read back the group and compare count and every
   original frame byte. A failed stage/readback never dispatches CAS.
3. Submit the same R through the existing P09 CAS. Streams remains content-blind.
4. On success the ledger is the only activation point. On conflict discard the
   local protected candidate; do not install, re-sign or silently retry another
   candidate. On an unknown outcome reconcile exact original R through P09 and
   retain/reuse the same staged group, including after a process crash. A draft whose
   record was never handed to submission may be dropped when the ledger has moved past
   it or it can no longer be opened; a later explicit publication then creates a new
   candidate, and the dropped draft's staged group, if any, is not cleaned up.

A staged envelope is inert until a genuine verified ledger includes its tag 7, 8,
11, 12 or 16 record, exact epoch, commitment and signer. This historical publication proof
remains distinct from ordinary mailbox sender eligibility: later revocation of
that publisher does not strand still-eligible staged recipients. Recipients
verify their current device/key binding and the actual HPKE/commitment before
installation. Later-joined devices use the existing mailbox and repair path.

The storage adapter must authenticate device possession, bind the staging caller
to R's signing device and make the full group immutable at its locator. Verifying R
and every envelope's fixed outer signature/context at staging is an optional tier of
the reference host; the hosted backend applies structural checks only
([backend guide](../../packages/e2ee-core/docs/backend-guide.md#3-epoch-staging)). The honest
publisher reads the group back byte for byte, and recipients verify R, every envelope
signature and the key commitment before installing. A retry either matches every
original byte or fails; it never replaces or shrinks a group. Account membership
or an account's management role alone is not device possession. Where cloud
credentials identify only an account, stage/delete requests need a device-signed
proof bound to the operation, workspace and complete group/request fields.

Only R's original signing device may delete its own group, including every page
of a physical cleanup. The Convex mutation checks the original signer and deletes
its rows in the same transaction. Missing groups return success without deletion. Other members and other management devices are denied,
even if they supply a genuine occupied tuple. The server enforces this device
binding; it does not read Streams or accept `occupied` as ledger authority.
The honest client additionally requires a genuine committed _different commitment
at the same epoch_ before requesting cleanup. A timeout, age, untrusted host hint or absent record never does. Local
results/originals retain their explicit acknowledgement contract.

## Owners and limits

Core exposes only stage/read/conditional-delete effects. Portable DTOs live in
cloud-api; the private Convex adapter owns cloud persistence, and the Lab's SQLite
adapter uses one native transaction per whole group. Neither storage nor an
account role supplies signed-ledger authority. The client supplies and verifies
its independent genuine view; storage cannot certify global freshness.

A buggy or malicious publishing device can bypass staging and directly CAS a valid
record, or delete its own staged group despite the client cleanup rule.
This is key withholding: the epoch commits but recipients may be stuck without
its key. It is a measured Lab limitation, not prevented by Streams or cross-store
transactions. Staging protects the honest publisher's crash window; it does not
force a malicious publisher to make usable ciphertext or preserve it forever.

## Approval and evidence

The user approved the 2026-10-28 revision of this Spec, and on 2026-12-04 the
post-quantum changes above (control-signed records, checkpoints before signing and
tag 12). Neither revision enables production or selects vault/native custody,
strict B, account recovery or an MLS replacement. See [producer and replay](../../packages/e2ee-core/src/internal/ledger/ADMISSION.md),
[staging port](../../packages/e2ee-core/src/internal/keys/staging.ts),
[rotation workflow](../../packages/e2ee-core/src/internal/keys/publisher.ts) and
[Lab](../../packages/e2ee-lab/README.md).
