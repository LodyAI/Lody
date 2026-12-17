# Public ledger workflows

Follow the package [boundary](../../../AGENTS.md) and [record/replay contract](README.md).

- Keep record domains, supported v1 operations and explicit snapshot qualification.
  No arbitrary-state authority, injected verifier or unknown-prefix skipping.
- Admission/genesis lives only in `admission.ts`; use fixed borrowed-signer
  verification and existing genuine-view proof/permission gates. Proof is consent,
  not account identity or admission. Producer genesis bytes do not prove publication,
  endpoint freshness, key durability or recovery backup.
- A ledger user ID is the frozen `accountUserId` encoding of an account ID; never change its
  layout. See [the decision](../../../../../.agents/notes/implemented/architecture/2026-11-06-e2ee-ledger-user-id.md).
- Preserve nullable join expiry; no new strict deadline claim or ordinary tolerance
  change. Reject obsolete RemoveMember/tag2; tag8 retains Owner-personal atomic removal/rotation. Capability 1 declares tag10
  removal: Owner removes non-Owner; Admin removes only Member/Guest. Preserve epoch,
  advise rotation, drop all current devices and retain retired identities.
- Creation borrows already retained key/identity, never generates or stores secrets.
  Capture public fields/capabilities before async work. Do not add secret byte export
  or protection callbacks without the explicitly discussed host trust boundary.
- Prepared ordinary records remain parent-relative; no implicit rebase/re-sign.
  Application Scope owns storage/network/native handles, cancellation and await.

- `LedgerFeed` retains original v1 frames and opaque offsets. Only the exact
  origin can be bound once, then explicitly rebased only after VerifiedLedger advances its pin; never skip known records or unknown snapshot
  prefixes. A separately trusted endpoint is required, not inferred from remote
  position. Persist records and cursor atomically; no progress on failure.
  Local retention budgets fail closed, without deleting committed history.
  Optional `LedgerFeedInvalidation` retires RAM grants synchronously with a changed
  verified head/count publication; it performs no I/O and supplies no authority.
- Borrowed SDK reads propagate abort and are retained/awaited until settlement.
  Close this Scope before destroying the SDK owner. ACK/CAS and snapshot bootstrap
  remain separate contracts; no fallback append or new snapshot header.

- Ledger v1 freezes at the first production creation (see the foundations Spec);
  before that, format changes need owner approval and a regenerated vector. Records,
  genesis, operations, evidence, state digest and snapshot/retained v7 follow
  formats-v1 Part A. Tags 12 and 13 belong to the base set (formats-v1 §4.4); any later
  operation needs a prior tag9 capability declaration. An unsupported genuine
  declaration is `upgrade-required` in replay, snapshot and retained restore alike,
  never corruption or a skipped record. Positions 129·k hold exactly the tag 13
  checkpoints, whose `stateDigest` replay recomputes. No legacy-ledger
  adapters, old-state import, schema conversion or version downgrade. Current-format
  historical replay and rollback protection remain mandatory.

- I/O owners use cooperative fixed-native verification; the same pure replay owns
  authority. Persisted suffix bytes are reverified on open; a caller-owned retained v7 origin restores without replay. SQL is not authority;
  compare the verified head/count pin and current metadata point without scanning
  old rows or SQLite schema/write counters on every operation. Local OS/database
  tampering is outside the whitepaper threat model. Shared SQLite helpers own file
  creation, application/version, WAL/FULL and binding checks; unchanged pins are read-only.

- A snapshot-origin `LedgerFeed` begins only at independently qualified signed
  snapshot bytes and an explicit transport locator. Requalify on every open;
  persist exact snapshot/suffix/position together. No SQL-chosen endorser, unknown
  prefix skipping or implied snapshot-only submission authorization.
- Retained state (`exportVerifiedState`/`restoreVerifiedState`) restores only the
  caller's own export: no signature or curve-point recheck, no acceptance from
  another party, no unretained fact invented. A supplied `stateDigest` is
  recomputed from the bytes after decoding. Restore results equal full replay.
- State formats are versioned and current-only. Local retained v7 preserves existing
  verified hashes and publication originals through compaction; it never invents
  pre-snapshot evidence. The canonical authorization-state digest (formats-v1 §6) and
  snapshot v7 (§7) keep component-key digests and the device P-384 key for every
  historical device, and full control/X-Wing/transport keys only for active devices.
  Changing authorization state `S` bumps its wire formats together; local evidence
  changes only the retained envelope.
- `VerifiedLedger` is the single rollback guard: genuine view, same workspace,
  continuation of the newest observed view, containment of the durable pin.
  Unchanged pins are not rewritten; failed pin writes keep the in-memory view.
- A genuine view may classify a signing key from current plus retained device
  history for an exact local refusal. Classification is not authority and never
  replaces signature/policy verification.

Retained origins include their source locator. A pin ahead of the restored view
must be proved by the suffix; a cache ahead of the pin must prove it. Equal
positions require equal heads. Rebase CAS compares the full tail and removes
covered records atomically. Reopen discovers the committed local origin. Cache
rebuild proves the highest tail and independent pin before atomic replacement;
it never clears pins or workflow journals. Verification provenance is never upgraded.

- Owner-approved pre-freeze machine tag4 binds strict UTF-8 machineId (1..256 bytes,
  no normalization) in both record and possession evidence. Generation is the initial
  admission's deviceId; atomic replacement keeps it. No session ID/capability is added.
  Only a same-member personal device can atomically replace its exact active machine;
  retain old keys/history. rotationRequired advises key updates; it must not block sends.
  Current-only, no legacy
  machine record reader. Snapshot/retained/digest v7 preserve every historical binding.

- Capability 2 enables Owner-personal tag11 abandonment and per-membership 32-active/128-lifetime device limits; a Guest may then admit personal and recovery devices, never machines. Preserve earlier replay rules; retain abandoned keys and author history, but refuse new seals in abandoned epochs. Snapshot/retained/digest v7 retain every explicit base-epoch link.
- Until device-signed objects move to deviceIds (phase 4), current devices are keyed by
  their Ed25519 transport key and records by deviceId; map a record signer to its
  envelope key only through `deviceTransportKey` on a genuine view. Restored states keep
  only the digest of a retired device's transport key, so a caller already holding a
  key binds it with `deviceHasTransportKey`, and identity-only checks look the signer up
  by deviceId. Results must not differ before and after a restart.
- KeyBundle admission applies the strict Ed25519 transport-key check that envelopes
  require. Inspection results and borrowed signers hand out independent byte copies.
  Snapshot and retained decoders share replay's tag 11 back-link rule and retained
  publication slots must hold their own epoch's publication. Snapshots have no fixed
  total size: the caller's budget bounds them (receiver download budget, a feed's
  `budget.maxBytes`, or the held bytes).
- Position 1 of every ledger is `[9, ...]` declaring at least capabilities 1 and 2;
  replay, snapshot and retained decoding reject anything else (`invalid-operation`).
  Writers sign it through `signWriterPrefix` (core workflows via `appendDueCheckpoint`,
  hosts that sign directly via `WorkspaceControl.appendDuePrefix` or their own append).
  A genuine unsupported declaration sets the durable authorization halt in
  `LedgerPinStore` (see the [invariant](../../../INVARIANTS.md)).
- Cloud machines (tags 14–16, formats-v1 §4.8) live in their own `cloudMachines` table,
  never in `devices`: they receive no epoch key, sign no record and belong to no membership.
  Tag 16 goes through `EpochPublisher.publishRevokingCloudMachine`.
- The cooperative async replay only warms the composite cache: it ignores warm-up
  failures, including `native-unavailable`, because the synchronous kernel re-verifies
  every signature and alone decides acceptance and the failure position.
