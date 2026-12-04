# Checkpoint joins (formerly snapshot-first workspace invitations)

Status: approved · checkpoint joins replace endorser-signed snapshots ([proposal](../../.agents/notes/proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md)) · [approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#post-quantum-signatures-and-checkpointed-ledger-whitepaper-021)
Previously approved revision: [approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md)
Translation: current

[中文](snapshot-join.zh.md)

## Where checkpoint trust comes from

A new device does not replay the ledger from genesis. It joins from a checkpoint:
a ledger record at a position that is a multiple of 129, which commits to a digest
of the authorization state after its parent record. Genesis counts as checkpoint
0, and before the first checkpoint the anchor chain starts there. The device
downloads the checkpoint's snapshot from hosted storage, checks it against the
digest and then verifies every following record. The hosted backend builds and
stores the snapshot before it accepts the checkpoint, so no device uploads one and
no join message carries the authorization state.

The device trusts a checkpoint only through an anchor that its entry path
authenticates outside the server, never through role claims inside the snapshot
or the role of whoever wrote the checkpoint:

- **Account pairing:** the approval MAC, keyed by the pairing secret, binds the
  workspace's genesis and the hash of the admission record the approving device
  appended.
- **Machine pairing:** the command pasted on a remote machine pins the genesis
  hash, the approving device's deviceId and the latest checkpoint that device
  verified. For same-machine pairing the desktop app hands the local CLI the
  genesis hash, its own deviceId and P-384 key, and its latest verified checkpoint
  over the same-user local socket.
  When another personal device of the same member finishes an interrupted
  pairing, the machine keeps the anchor of the pairing's first command.
- **Member invitation by link:** the inviting device generates the link and an
  administrator sends it outside the server; it pins the genesis hash and the
  latest checkpoint that device verified.
- **Email invitation:** there is no anchor beyond the server. The device trusts
  server-provided state on first use until a safety-code comparison
  ([invitation trust](invitation-trust.md)).

The device that wrote or vouched for an anchor verified the checkpoint before
extending past it, so the anchor also vouches for the checkpoint. The same paths
serve devices that Members approve, which previously replayed the full history.
How each path uses its anchor is in the
[proposal](../../.agents/notes/proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#8-checkpoints-joins-and-catch-up).

This is an explicit anchor trust model. Accepting a checkpoint trusts the
anchoring device for that state and for historical attribution. It does not
independently validate the whole history, prove that a malicious anchoring device
told the truth, or prove that a hostile server supplied the newest state. It
replaces the endorser-signed snapshot and head attestation (`snapshot/v1`,
`head-attest/v1`) delivered through the join mailbox, and the invitation snapshot
that account pairing sent through its relay.

## Verifying the suffix

Every following record must extend the verified parent without a gap. Positions,
transport offsets and archive boundaries are locators, never authority. A
checkpoint the anchor does not vouch for, a snapshot that does not match its
digest, a missing or extra checkpoint, a missing record or a wrong parent fails
without advancing durable state. A normal join verifies one snapshot and at most
128 records; an old link or a delayed pickup pages through archived records. The
client bounds each download before it can verify it: by the authenticated
position, or by its own download budget on an email invitation's first use.

## Durable reopening and revocation

The client keeps its join anchor: genesis, or the checkpoint it joined from and
that snapshot's digest. It replaces its stored snapshot and anchor atomically only
after the digest matches, then retains original suffix records and their cursor
atomically. Reopening rechecks the stored snapshot against the anchor and verifies
only the suffix; a local storage format change rebuilds by replaying from the
anchor, not from genesis. The retained join anchor and rollback pin, never a
server response, decide where verification starts: an existing device catches up
from its pin in resumable pages, and recovery device R replays from the genesis in
its authenticated package. Replay from genesis otherwise remains an explicit audit
operation.

A bound device proven historically registered by a genuine ledger may read signed
control bytes after revocation, so it can observe its removal. This narrow read
permission grants no content, mailbox, epoch key, write or snapshot-upload access.
Unknown or unbound devices do not gain this exception.

## Implementation boundary

Checkpoint joins are proposed, not implemented (phase 5 of the
[implementation plan](../../.agents/notes/proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#implementation-plan)).
The exact bytes of checkpoints, the state digest, snapshot chunks and pairing
commands are fixed with the phase 1 vectors. The code implements the previously
approved endorser-signed entry with Ed25519 signatures: the public workspace
facade owns orchestration through explicitly supplied Effect Layers, with the Lab
as its first native consumer and Lab adapters for invitation transport and local
SQLite persistence. This revision does not enable product E2EE.
