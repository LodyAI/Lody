# Workflows

[中文](workflows.zh.md) · [Reading guide](../README.md) · [Services](services.md)

How each workflow behaves, in the order an application meets them. Each
section lists the ports it requires; `E2eeWorkflows` wires them all together.

## VerifiedLedger

_Requires `WorkspaceScope`, `LedgerViewSource`, `LedgerPinStore`._

The single rollback and fork guard. `current()` fetches a view and accepts it
only if all of the following hold:

1. It is genuine (built by this library's verifier).
2. It belongs to the workspace.
3. It extends the newest view observed in this process.
4. It contains the durably pinned checkpoint.

It then advances the pin. A view at the same checkpoint performs no write. If
writing the pin fails, the newer view is still remembered in memory, so an
older view stays refused. `ensureCurrent(view)` repeats the in-process check
for a view obtained earlier. Freshness is relative to this device's own
history; global freshness still depends on the log not hiding records.

`canWriteRetainedEpoch(epoch)` and `retainedEpochGraceRemainingMs(epoch)` check only the optional durable local observation journal, without reading the source. Product content bindings use them only after a genuinely missing current key. `EngineKeyringSync` reports `graceRemainingMs` while sealing at a retained epoch and `sealingHeld: true` when a writer cannot seal because no sealable epoch key is installed. The fifteen-minute first-observation deadline, conservative clock continuity and notice policy are defined in the [owner decision](../../../.agents/notes/implemented/architecture/2026-10-27-e2ee-epoch-receive-barrier.md); these methods grant no device or role permission. Missing journal support keeps strict current-key writes.

## LedgerFeed

_Requires `WorkspaceScope`, `LedgerFeedStore`. Options: origin, expected
checkpoint, budget._

The local verified copy of the ledger. The origin is the genesis record, a
checkpoint join (see below), or an endorsed snapshot whose `trust` is supplied
again on every open. Opening
re-verifies every stored byte up to the independently supplied `expected`
checkpoint. `accept(page, checkpoint)` verifies a `LedgerFeedSource` page,
rejecting duplicate, older or rewound pages, and appends it atomically. The
in-memory view changes only after the write commits. Budgets fail closed and
never delete committed history. `LedgerFeed.viewSource` turns the feed into a
`LedgerViewSource`.

## Checkpoint joins

_`joinFromAnchor` and `rejoinFromAnchor` require `LedgerJoinSource`._

A new device joins from an anchor its entry path authenticated outside the server
([checkpoint joins](../../../specs/e2ee/snapshot-join.md)): `genesis`, a
`checkpoint` (position `129·k` and record hash), an account-pairing `admission`
record hash (walked back to the nearest checkpoint with `resolveAdmissionAnchor`,
located by an untrusted position hint), or an email invitation's `first-use`
(the server's latest checkpoint under the 32 MiB first-use budget). A checkpoint's
snapshot is read by its `stateDigest` under `B = (p + 1) * 4,096 B` and checked
by `verifyCheckpointJoin`, which then verifies the checkpoint record itself on top
of the restored state; positions before the anchor are trusted only through
`authenticateBackwardChain`. The returned `origin` starts the device's
`LedgerFeed`, which catches up in pages from its offset. The view keeps its join
anchor (`joinAnchorOf`); after a local storage format change `rejoinFromAnchor`
rebuilds from it instead of from genesis. Recovery device R still replays from
genesis.

## LedgerSubmission

_Requires `WorkspaceScope`, `SubmissionJournal`, `LedgerLog`._

Exactly-once submission of one signed record per workspace:

```text
submit(record):  journal.prepare(original) → appendCas at parent → read back
                 → Committed (these bytes are in the log) | Conflict (another
                   record took the parent) | unconfirmed (retry with resume)
resume():        continue the saved original; never re-sign
acknowledge(r):  release a finished result
```

A record signed by a device that was revoked meanwhile ends as `Conflict`
without re-signing. The journal keeps the newest observed log checkpoint and
refuses a log that rolled back.

If an independently verified local view already contains the exact signed original,
submission confirms it locally, including when that view has advanced further.
The journal checkpoint must still belong to that verified history. Push hints and
append replies alone are never commitment proof.

For an explicit pre-CAS `LedgerLogError.reason = self-service-rate-limited`, P09 releases only a newly created self-service slot at its unchanged first-attempt revision, preserves its checkpoint and returns `retryAt`. SQLite and IndexedDB atomically compare original/checkpoint/revision. Existing SQLite journals gain only revision metadata, preserving pending originals and checkpoints. Unknown outcomes, older pending entries, competing attempts and generic HTTP 429 retain their originals; a later refusal cannot erase an earlier possibly committed request.

## InstalledEpochKeys and InstalledEpochHistory

_Requires `WorkspaceScope`, `DeviceIdentity`, `VerifiedLedger`, `KeyProtector`,
`InstalledKeyStore`._

The only owner of local key material. `saveAndReload(epoch, key)` works in
this order:

1. Check the key against the ledger commitment and seal it with
   `KeyProtector`. The sealed body is
   `purpose ‖ genesis ‖ device ‖ epoch ‖ commitment ‖ key`.
2. Verify the new blob opens.
3. Store it; the first stored blob wins.
4. Succeed only after the _stored_ blob reopens and matches.

An unreadable stored blob may be replaced only by a new blob that already
opened and matched. `read(epoch)` returns a fresh opaque key that the caller
disposes. Both re-check, after every asynchronous step, that this device is
still an active member.

`InstalledEpochHistory.read(epoch)` returns an installed key. Only when the key
is genuinely missing does it validate the whole chain of signed history
packets from the newest installed key, save the recovered older keys and
return the one requested. Corrupt, permission and storage failures are never
"recovered". This restores installed history only; it is not a vault.

Recovery searches downward from the ledger's current epoch for the highest
installed key, so older history remains readable while the current envelope is
still in transit. A missing requested key needs an installed key at a higher
epoch. Only missing records permit continuing the search; every other failure
propagates. `recoverLedgerHistory(view, key, startEpoch?)` authenticates the
starting key against that epoch's verified commitment, including epoch zero;
omitting `startEpoch` selects the view's current epoch.

## EngineKeyringSync

_Requires `WorkspaceScope`, `DeviceIdentity`, `VerifiedLedger`,
`InstalledEpochHistory` and `EngineKeyringSink`._

`sync()` makes the native engine's keyring equal to this device's verified
state: the pinned genesis, every historically admitted device public key (so
frames by later-revoked authors keep opening), every verified epoch key this
device holds except abandoned epochs, and the seal epoch. The seal epoch is the
current epoch when its key is installed, otherwise a retained earlier epoch
inside `VerifiedLedger`'s fifteen-minute budget. When the device may not write
(Guest, recovery, removed, or no sealable epoch), its writer's sealing is held
as soon as the namespace is configured, before any key is installed, because a
fresh engine refuses a hold for an unconfigured namespace; otherwise the platform installs its own seed and sealing is released.
Every step is idempotent, so callers run `sync` on each trigger (admission, a
new epoch, a ledger advance, a lost permission, an engine reconnect). This is
the single exception to "epoch keys have no public byte export"
(`INVARIANTS.md`): key bytes go only to the sink and are wiped when each call
settles. The report lists installed and missing epochs, the seal epoch and
whether the device may write.

## KeyReceiver

_Requires `WorkspaceScope`, `DeviceIdentity`, `VerifiedLedger`,
`InstalledEpochKeys`, `KeyMailbox`, `ReceiveJournal`._

Installs keys this device receives and reports them.

```text
receive(sender, frame)        verify signature, sender eligibility and frame
  → task saved (Install)      original frame persisted before any network step
  → HPKE open + commitment    every pending install repeats these checks
  → InstalledEpochKeys.saveAndReload
  → sign report, queue it (Report)
flushReports()                send queued original reports (Reported)
resume()                      finish interrupted installs after a restart
fetchAndInstall(cursor)       one mailbox page → receive each envelope
receiveStagedGroup(group)     install from a committed rotation's staged group
recordLocalInstallation(rec)  report this device's own publication
results() / acknowledge(id)   ended tasks until acknowledged
```

- A report is a signed claim of installation, not proof of custody.
- `fetchAndInstall` copies and validates the whole page before writing
  anything. Unreadable routing and sender/workspace/epoch/recipient hint mismatches
  are skipped for this fetch, without journaling or rejecting their frame digests;
  they remain retryable after the server returns honest metadata. Later rows still
  run every normal verification. `processed` counts scanned rows, not installed keys.
  An actual install failure returns no `next` cursor.
  `MailboxInstallError` names the failing frame (sender, `frameDigest`) so the
  application can decide on a repair.
- Only a genuine ledger change ends a task as `Obsolete` or `Revoked`.
- Every ledger check repeats before a report is queued or sent. The mailbox
  revision hint is asked once per step, immediately before that queue or send.

## KeyRepair

_Requires `WorkspaceScope`, `DeviceIdentity`, `VerifiedLedger`, `KeyMailbox`,
`RepairJournal`._

Asks senders for a fresh envelope when this device cannot install the current
key. `enqueue(id, rejectedDigest?)` durably binds a caller-chosen stable id to
the current epoch and the optional rejected frame before anything is sent.
Reusing the id with different fields fails `replay`. `flush` sends pending
requests (the mailbox deduplicates by id) and finishes them as `Repaired`,
`Obsolete` or `Revoked`. `Repaired` records a successful request, never an
installation.

## KeyDistributor

_Requires the receiver's ports plus `KeyReceiver`, `DeliveryOutbox`,
`DistributionJournal`, `EpochPublicationSource`._

Makes sure every current device can obtain the current key.

Optional `prepareDelivery(recipient)` authenticates and retains the same immutable
outbox original using the installed current key, without mailbox I/O. Account-wide
batch relays send this `{ id, frame }`; its completion never claims recipient
custody. Ordinary distribution reuses that exact original after retries or reopen.

```text
reconcileCurrentEpoch()     recipients from the verified ledger (never the server)
                            one task per (recipient, mailbox revision)
resumePendingDeliveries()   outbox original, or encrypt once and save it
                            put + exact read-back → Observed
results() / acknowledge()   finished tasks until acknowledged
```

By default a sender schedules every device it has not served itself at the current
revision. `reconcileCurrentEpoch(…, missingOnly)`, or `runWorkspaceKeyRound` with
`missingOnly`, starts new tasks only where the mailbox reports `NeedsEnvelope`. That
hint can only narrow the ledger's recipients. Already pending tasks still resume.

The first ciphertext per recipient and epoch is kept forever and re-sent on
every retry. A revision only triggers a retry, never a new ciphertext. Recovery
devices receive keys but never send them. `Observed` means the mailbox returned
the exact bytes, not that the recipient installed them. A full journal fails new
tasks with `task-limit`; acknowledging frees capacity without deleting history.
Different recipients are scheduled and delivered concurrently (at most eight at
once); one recipient's steps stay in order. Installed-key reads are the exception
and run one at a time: the custody writer contract lets a busy single writer fail
conflict instead of queueing (the browser adapter queues only within one tab), so
overlapping reads could block every recipient but one each round. Outcomes are still checked in
recipient/task order: a blocked recipient never blocks the others, and storage
damage fails the batch.

## EpochPublisher

_Requires `WorkspaceScope`, `DeviceIdentity`, `VerifiedLedger`,
`InstalledEpochKeys`, `CandidateProtector`, `EpochStagingStore`,
`LedgerSubmission`, `EpochCandidateStore`._

Rotates the epoch key (`publish`), or removes a member and rotates in one
signed record (`publishRemoving`, owner only). `publishRevokingDevice(deviceId)`
revokes another device of the signer's own membership and rotates in one tag 12
record (owner or admin personal device); its envelopes go to the devices left
after the revocation, the publisher included.
`publishRevokingCloudMachine(cloudDeviceId)` retires an active cloud machine and
rotates in one tag 16 record (owner or admin), so the revoked machine never sees
the new key. Every mode shares the durable candidate, staging readback, exact CAS
retry and `resume` path.

Local candidate envelope lists use their own canonical CBOR budget: at most 4096
envelopes and 8 MiB encoded bytes. Ledger records and endorsed snapshots keep
their 32-item array limit. An endorsed snapshot has no fixed total size: the
2 MiB of formats-v1 §7.2 limits each chunk. `verifyCheckpointJoin` and
`decodeSnapshotV7` take the receiver's
download `budget` (default: the bytes already held); a snapshot-origin `LedgerFeed`
uses its `budget.maxBytes`; encoders accept an optional `budget`.

`publishAbandoning(baseEpoch)` requires capability 2 and an Owner personal device. It reads the held, non-abandoned base key and signs tag11 through the same candidate/staging flow, skipping abandoned epochs in history recovery. The caller owns explicit confirmation. Every retry retains original bytes. See [control-plane availability](../../../specs/e2ee/control-plane-availability.md).

```text
generate key → seal history packet → sign record → envelope per device
→ save candidate (protected by CandidateProtector) and read it back
→ stage the complete envelope group, read it back exactly
→ LedgerSubmission.submit
→ Committed: install via InstalledEpochKeys | Conflict: discard candidate key
```

`resume` finishes the same candidate after a crash, without signing again. Once the
matching publication original is in `LedgerSubmission`, resume skips staging/readback
and reconciles that exact CAS, even if staging is unavailable. Candidate-only attempts
still stage and compare readback before their first submission. A missing
candidate may reconcile its exact retained submission only after genuine commitment or
conflict proof; it cannot authorize CAS at an unchanged parent. Normal receiver paths
install committed keys independently. Existing installed keys permit terminal acknowledgement
without reopening the candidate blob. Unpublished keys never bypass CandidateProtector.
`cleanupStaged` deletes this device's group once a different commitment
occupies its epoch. `acknowledge` releases the finished result. Only owner or
admin personal devices may rotate. A manager who bypasses staging and appends
directly can withhold the key. That is a known availability limitation, not a
confidentiality break.

Independent MVP member removal uses `WorkspaceControl.execute({ _tag: "RemoveMember", membershipId })` after an authorized `DeclareCapabilities` command for code 1 has committed. It revokes every device, preserves the epoch and advises manual rotation. `EpochPublisher.publishRemoving` retains its separate atomic tag8 contract.

## WorkspaceControl and the key round

`WorkspaceControl` (_requires `DeviceIdentity`, `LedgerSubmission`,
`LedgerSync`_) signs ordinary commands (admit member or device, set role,
revoke, transfer owner) against a freshly refreshed view and submits each once.
A pending or unacknowledged submission blocks new signing. A result is
acknowledged only after the local feed contains the checkpoint it observed.

`runWorkspaceKeyRound(limit, cursors)` (_requires `KeyRepair`, `KeyReceiver`,
`KeyDistributor`_) is one finite maintenance round: flush repairs, resume
installs, fetch one mailbox page, send reports, reconcile and send deliveries,
send reports again, list results. Each queue keeps its own cursor hint.

Receive (including committed staging) and distribution run as separate finite phases.
A failed receive cannot prevent reconciliation/delivery. `WorkspaceKeyRoundFailure`
reports both `receive` and `distribution` Results, a separate post-send report Result,
and retry `cursors`; successful phases advance independently and failed phases keep
their input hints. Successful rounds retain the existing result fields.

Mailbox fetch skips non-current senders without installing or journaling their keys.
A strict signature bound to exact routing plus a genuine historical identity absent
from current membership yields `retiredDigests`; the round queues digest-bound repair.
Unknown senders only set `refreshRequired`, never reject their digest. Hosts must
refresh their verified ledger and retry; the workspace facade already refreshes its
ledger source, and desktop maintenance uses the existing verified history-ingest path
at most once per call. This refresh occurs after independent distribution.

## E2eeWorkspace

The application facade over everything above. A `WorkspacePlatform` supplies,
per workspace, a Layer of ports (`WorkspacePorts`), the native document state
for each resource, and an optional recovery configuration. `E2eeWorkspace.open()`
builds `E2eeWorkflows` and `WorkspaceControl` in the workspace Scope and
returns one handle: ledger commands, rotation and removal, the key round,
documents (`document(resource, model)` returns the Streams binding plus
native state), results and acknowledgements, recovery.

Calls on the handle are serialized where they change state. `close()` stops
platform work, waits active operations, then releases workflows and stores.
`E2eeWorkspace.restoreFromRecovery` runs the recovery device's restore, then
opens the new personal device's workspace with the recovered keys installed.

## Recovery

`RecoveryVaults` (_requires `RecoveryVaultStore`, `RecoveryVaultLocalStore`_)
creates and unlocks vault-v1 vaults: a recovery file kept offline, or a
passkey PRF. Every create and open takes the signed-in client's service `locator`;
a file is written with that value, and opening a file whose `serviceLocator` differs
fails with `locator-mismatch` before any store read. Core compares the strings
exactly and never connects to the file's value; hosts supply one canonical value.
A passkey needs a registration that reported `enabled: true` and an
authentication with user verification and a 32-byte `results.first`; WebAuthn never reports
`enabled` at authentication. Every ceremony uses `vaultPrfInput()`, and `user.id` is
`passkeyUserHandle(vaultId)`, so a new device without the file learns the vault from the
ceremony. The encrypted index lists each passkey, and CAS references its wrap so the
service cannot delete it as unreferenced. Removing a passkey or the password wrap fails
with `last-method` when the index it replaces would leave no file, passkey or password; the
check reads the index the CAS replaces, so two devices that each remove one method cannot
both succeed. `makeWorkspaceRecovery` keeps one workspace's recovery entry
current (setup, test, replace, skip) and performs a restore. A setup whose envelope test
is overtaken by a record that revokes R or replaces the key returns `Pending`; only the
caller's own membership check reports lost access. `readWorkspaceRecoveryProgress` returns
R's transport key once setup saw R admitted, and a host counts the backup only while that
device is active in its verified ledger. `revokeOtherRecoveryDevices`
revokes every other recovery device of the membership from the verified ledger, for
whole-vault replacement. A restore stops unless the
ledger contains the package's `head` and `length` checkpoint. A recovery device
admits a new personal device after installing authenticated epoch keys. It tries the current epoch first, then the highest available committed epoch and its complete history chain. Missing or invalid envelopes do not prevent admission when an older committed key is available; at epoch zero the authenticated recovery identity alone permits admission. `partialEpochKey` distinguishes this governance recovery from current-key readiness; `epoch` is the highest recovered epoch, or null if none. Newer epochs still need repair or abandonment; account restore retains a retryable `partial` marker until current-key recovery finishes. An epoch-zero envelope still in flight remains `Pending` without admitting a zero-key device. Ledger, native-crypto and storage failures remain failures. Each private package is canonical CBOR with `formatVersion: 2`; a missing or
other version, a `deviceId` that is not 64 lowercase hex characters, a `signatureSeed` that is
not 32 bytes, a `transportPrivate` that is not the exact 48-byte RFC 8410 PKCS#8
Ed25519 encoding, an `encryptionPublic` that is not a valid 1,216-byte X-Wing
public key, an `encryptionPrivate` that is not a 32-byte X-Wing seed, or a
`credentialSecret` that is not 32 bytes fail with `invalid-input` before upload and on read.
Importing R derives its key set from `signatureSeed`, the X-Wing seed and the transport key, and
fails with `authentication` unless the recomputed deviceId, `transportPublic` and `encryptionPublic`
all match (formats-v1 §9).
`deriveRecoveryAccessCredential` derives R's service access credential (HKDF-SHA256
over R's independent 32-byte `credentialSecret`, salt genesis, info
`lody-e2ee/recovery-credential/v2\0` plus `membershipId`). Setup passes its SHA-256 to `submitOriginal` with R's admission and
`null` with every other record; `E2eeWorkspace` hands it to the platform's
`registerRecoveryCredential` before submitting, because its ledger port carries no credential. The
scheme is specified in the whitepaper's backup and recovery section and
[recovery vault](../../../specs/e2ee/recovery-vault.md).

Setup, personal restore and replacement revocation retain their signed originals
on Pending or an unproven Conflict. Only verified history showing a different
record at the saved position permits a new signature with the same device keys.
If retention removed that hash, a genuine view at or beyond the position can
instead prove the admission never happened through its complete device history,
or the revocation never happened through the target's still-active state;
CAS replaces the local journal before the next invocation submits it. Legacy setup
journals recover the position from the signed predecessor in verified history
only while registration is pending. An already active R reconciles its original
submission even when retention removed the admission hash. Finished setup clears
the original and position, retaining R's public key for explicit abandonment. A personal
restore keeps the device its journal names; another device's restore is refused unless
verified history shows that device admitted and since revoked, and only then signs and
journals its own admission by CAS.

## Documents

Document content uses content frame v1: a header naming the signer's deviceId,
XChaCha20-Poly1305 under a document key derived from the epoch key, purpose-bound
AAD and a device P-384 signature.

- **Loro / streams-crdt**: `streamsDocumentBinding({ resource, model, writeEpoch })`
  (`@lody/e2ee-core/adapters/loro-streams`) is the payload-protection binding
  for a `@loro-dev/streams-crdt` document. It seals updates (header 3) and
  snapshots (header 4, with the continuation offset inside the signed header),
  and opens what it reads. It takes its signer, ledger view and keys from
  `DeviceIdentity`, `VerifiedLedger` and `InstalledEpochHistory`.
- **Other transports**: `sealDocument`, `openDocument` and
  `authenticateDocument` (`/protocol`) take a document key, a signer and a
  verified-view lookup. A new seal requires current write permission and a verified published epoch
  no later than current, checked before encryption and again after signing.
  Pending manual rotation does not stop retained-key sends. Each
  run encrypts anew, so a retry must resend the returned bytes.
- Reading authenticates the historical author before decrypting. A revoked
  author's old content still opens and is attributed to its original member,
  also after a ledger snapshot, but this grants no current write right. This applies
  to both Streams snapshots and updates: historical ledger admission, signature,
  readable epoch and AEAD remain mandatory; current author validity is not a read gate.

## Delivery (inside the distributor)

`deliverEpochEnvelope` (internal) performs one put and read-back round. Saved
outbox bytes take precedence over preparing new ones. An `unavailable` backend
leaves the delivery `Pending` with the original unchanged; other backend
failures propagate.

### Retained feed origin

A retained origin contains this caller's local v6 export and source `offset`.
It preserves provenance, every verified hash already held by that view, and original
epoch publications as a length-delimited binary table, without the CBOR array count limit.
The retained codec and feed adapters share a 64 MiB ceiling; each feed still enforces
its configured byte budget. Rebase therefore cannot discard anchors used by pending submissions,
candidates or installations. These retained facts remain bounded by the feed byte budget;
capacity failure preserves the existing cache and journals. Remote snapshots, comparison
digests and local retained envelopes use v6. Snapshot imports invent no older hashes or
publications: current keys can arrive through the ordinary authenticated mailbox, and
later ledger publications enable staging discovery normally.

Call `rebase()` with the runtime's `VerifiedLedger` after at least 64 additional records.
It advances the monotonic rollback pin first, then atomically replaces origin, covered
rows and position in `LedgerFeedStore`. Reopen discovers that committed local origin,
including when the process died before the returned origin was saved separately.
A newer cache must contain the independently retained pin; equal positions require equal heads.

Provide `LedgerPinStore` and `LedgerFeedSource` on opening to enable bounded recovery.
For a corrupt or old-format cache, SQLite and IndexedDB implement `rebuild`: first replay
original records from genesis and prove both the highest stored tail and independent pin,
then CAS-replace only the feed cache in one transaction. Interrupted writes leave the
previous cache intact. Pins and workflow journals are never cleared. Missing history,
network/storage failure or conflicting evidence leaves recovery unsuccessful and retryable;
it does not authorize a lower checkpoint. Invalid genesis/snapshot origins and protocol-upgrade or native-verification failures
are returned directly, without network repair. A valid genesis-origin cache behind its
independent pin also catches up through the source. Custom stores without `rebuild` return
`retained-cache-invalid` for an unusable cache.

`InstalledEpochKeys.check(epoch)` verifies a stored key's current eligibility and
commitment, disposing its temporary material instead of returning a secret to a status reader.

## Execution intent

`executionIntentBytes`, `signExecutionIntent` and `verifyExecutionIntent` sign what an
encrypted input will run (formats-v1 §14). The bytes are UTF-8
`lody-e2ee/execution-intent/v2` followed by a zero byte, then the kind (1 member input,
2 machine input, 3 schedule declaration, 4 permission response), the pinned genesis (32 bytes), four
u16be-length-prefixed UTF-8 fields (workspace ID, target machine ID, scope, message ID,
each at most 1,024 bytes), the 32-byte SHA-256 of the canonical content, and the signer's
40-byte verified ledger claim (`ledgerPosition` u64be in `0..2^53-1` followed by the
32-byte `ledgerHead`). Signed with the device's ECDSA-P384/SHA-384 low-S key (`96 B`).
Nothing depends on a document operation, frame or epoch. A valid signature proves authorship
only; the verifier still checks the signer's current membership and permissions, and
the execution journal still starts each message ID once.

## Device credential binding

`deviceCredentialBindingBytes`, `signDeviceCredentialBinding` and
`verifyDeviceCredentialBinding` bind a new device's access-credential hash to an
approver's active pairing session (formats-v1 §15, binding v2). The new device signs
with its own P-384 device key over the domain `lody-e2ee/device-credential-binding/v2`
and a zero byte, followed by the 112-byte body: pinned genesis (32 bytes), pairing
session ID (16; a member join uses its `join-evidence` request ID), the device's
deviceId (32), and SHA-256 of the raw credential (32). The result is a 96-byte low-S
signature. The caller supplies the trusted session and genesis, and verifies under the
97-byte device key taken from the device's verified possession evidence; a valid
signature neither admits a device nor replaces possession proof. The Ed25519 transport
key no longer signs bindings, and a v1 binding is refused. The first creator device
does not need this proof. `test/foundation.test.ts` checks the layout against the
device signature and substitution of every context field.

Desktop error classification, independent paging and terminal acknowledgement are described in [key maintenance availability](../../../.agents/notes/implemented/bug-fix/2026-10-27-e2ee-key-maintenance-availability.md). `MailboxInstallError.cryptographicRejection` marks only a deterministic rejection at envelope verification; local writes, report signing and unknown native errors never authorize rejecting an envelope.

A recovery restore may repair a currently admitted personal identity that has lost
its installed keys. After verifying the recovery device, package checkpoint and
available committed epoch envelope (or the authenticated epoch-zero recovery identity), it requires the exact current personal signing/encryption
keys and membership. It installs through the caller's normal installed-key boundary
without another admission; a revoked or mismatched identity gains no authority.

New `WorkspaceControl.execute` ownership transfers require an active personal device of the successor. Revoking a member's last personal device requires `confirmedRecoveryOnly: true`; this acknowledgement is workflow metadata and never enters signed v1 bytes. Existing v1 records still replay under their original rules, including the owner governance check.

An unconfirmed submission may retain the failed append as `SubmissionError.cause` for allowlisted diagnostics. It remains pending and retries the original signed bytes; the cause never proves rejection or commitment.
