# Epoch keys

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

Behavior: [workflows](../../../docs/workflows.md). Ports: [services](../../../docs/services.md).

- Only `InstalledEpochKeys` touches installed key material; every other workflow
  borrows its `saveAndReload`/`read` and receives opaque keys. Never add a generic
  secret export, per-call protection callback, or a second owner of the store,
  except `EngineKeyringSync`, which borrows through `InstalledEpochHistory` and
  copies key bytes only to `EngineKeyringSink`.
- Protection authenticates the whole fixed purpose/genesis/device/epoch/commitment
  /key payload; epoch-zero's genesis-free commitment cannot let a blob move between
  workspaces. No plaintext fallback, new wire algorithm or recovery format.
- Await native settlement and wipe operation-owned plaintext on success, failure
  and interruption. Scope close refuses admission, waits native work, then closes
  storage; a timeout does not prove native work stopped.
- Save/reload/unprotect/commitment checks precede any installation report. Valid
  stored originals win; an unreadable blob is replaced only after the new blob
  opened and matched the same verified commitment. Reports are claims.

- `KeyReceiver`: every pending envelope installation repeats real HPKE and
  commitment checks, including after reopen; a disk phase or old report never
  stands in. Queued reports retry their original bytes without re-signing. Copy
  and validate a whole fetched page before any write; a failed install returns no
  `next`. Skip routing/hint mismatches for this fetch, without saving/rejecting them.
  Skip non-current senders: only genuine historical retirement plus exact signed
  routing may return `retiredDigests` for repair; unknown senders request ledger
  refresh and retain their digest for retry. Continue later rows and the cursor.
  `MailboxInstallError` diagnoses the exact frame; it never rejects it.
- Discovery/repair revisions and mailbox statuses are hints, never authority. Only
  a genuine current ledger ends a task as Obsolete/Revoked. Finite pages let blocked
  work be skipped without starving later tasks; no hidden loop.
- Reported/Repaired/Observed are local attempt history, never custody or
  installation proof. Keep originals and results until explicit acknowledgement.

- `KeyRepair` binds stable caller ids to workspace/device/epoch/rejected digest
  before dispatch; retries never invent another id. Never dispatch through a view
  older than one already observed, even after a failed pin write.
- `KeyDistributor` discovers targets from the genuine ledger, never a server list.
  The first outbox ciphertext per recipient/epoch is immutable and re-sent on every
  revision; Recovery devices never send. Capacity blocks new tasks, never deletes.
  `prepareDelivery` authenticates and retains that same original locally without mailbox I/O.
  Recipients' round trips may overlap, but installed-key reads stay one at a time:
  the custody writer contract lets a busy writer fail conflict rather than queue.

- `EpochPublisher` candidates use `CandidateProtector`, never installed-key
  protection, and authenticate purpose/context/original record/envelope digest.
  Persist and open the candidate, stage the complete post-transition group and
  compare exact readback before the first submission. A matching pending submission
  resumes without repeating staging/readback. Retry exact records; install only
  genuinely committed epochs; Conflict discards the candidate key. Retained submission
  recovery requires genuine checkpoint/key proof before ACK; damaged candidate keys
  require independent committed-key receipt. Never bypass CandidateProtector for
  unpublished keys or re-sign an uncertain record. Delete staged
  groups only for a genuine different commitment at the same epoch, by the group's
  signing device. Storage never supplies ledger authority.
- `InstalledEpochHistory` recovers from the highest installed key at or below the
  verified ledger's current epoch, skipping only missing keys while searching.
  Recovering a missing key requires a starting epoch above the requested one. It verifies the
  whole chain before writes, wipes copies on every exit and retries only genuinely
  missing keys. It restores no envelopes, publishes nothing, selects no vault.
  Its bounded RAM epoch-key cache binds to `(length, head)` and a monotonic
  `CacheGeneration`, wipes synchronously via `.fill(0)` on `invalidate()`, close,
  head change, revocation or rollback, and disposes borrowed keys via
  `acquireUseRelease` on any non-success exit.

- Envelopes are epoch-env/v3 (formats-v1 §13): `AAD || enc1120 || ct48 || deviceSignature96`
  (max 2,048 bytes), AAD naming sender and recipient by deviceId, signed with the
  sender's P-384 key under `lody-e2ee/epoch-env/v3\0`, with X-Wing (`0x647A`) HPKE (`lody-e2ee/hpke-epoch/v2\0`, [decision](../../../../../.agents/notes/implemented/architecture/2026-12-03-e2ee-xwing-hpke.md));
  context and the sender's signing key come from the caller's genuine ledger, never the frame.
  Check the outer signature before decryption and current authority after it.
  Recovery devices cannot send. Installation reports (`key-installed/v2`) and staging
  requests (`epoch-staging-request/v2`) use the same deviceIds and P-384 signatures (§15).
- Envelope signature checks may skip only a frame this process already verified under
  the same key (memoized by key and whole-frame hash, positive results only); public
  checks always finish verification before succeeding, and the publisher caches only the
  exact frame copy it verified. Group checks on publish, receipt and recovery verify
  asynchronously. The publisher seals against one genuine pre-state and rechecks the head
  after. Only sealing, signing and group verification run inside `LocalCryptoWork`;
  candidate custody keeps its own bound (`CANDIDATE_PROTECTION_WAIT_MS`). Any deadline
  releases the round at once; the native call wipes its plaintext only after it settles,
  and closing the publisher waits for every such call.
- Ordinary history packets keep the v1 commitment/AAD domains and epoch-zero exception; tag11 uses a distinct abandonment AAD bound to both epochs. No
  nonce override. `recoverLedgerHistory` requires a genuine view and returns the complete reachable chain or no keys, skipping abandoned epochs.
