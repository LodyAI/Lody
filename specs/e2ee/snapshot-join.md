# Checkpoint joins (formerly snapshot-first workspace invitations)

Status: draft · checkpoint joins replace endorser-signed snapshots ([proposal](../../.agents/notes/proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md)); this revision adds the `cloud-api` snapshot read interface and authorization rules
Previously approved revision: [approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#post-quantum-signatures-and-checkpointed-ledger-whitepaper-021)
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
position (`(p + 1) * 4,096 B`), or by the fixed local download budget on an email
invitation's first use (`32 MiB` snapshot + at most `128` suffix records / `8 MiB`;
see [formats-v1 §7.2](formats-v1.md#72-chunking--2-mib)).

## Snapshot read interface (`cloud-api`)

This section fixes the hosted read interface for checkpoint snapshots and
position-based ledger paging, aligned with [formats-v1 §7.2](formats-v1.md#72-chunking--2-mib).

### Addressing: by `stateDigest` vs by `checkpointPosition`

- **Alternative A (by `checkpointPosition` only):** Simple key, but couples object
  lookup to a positional locator rather than the cryptographic digest committed by
  the `tag 13` checkpoint record and complicates immutable caching.
- **Alternative B (by `stateDigest` — Recommended):** Clients address both the
  manifest and its chunks by `(workspaceId, stateDigest)` (`64` lowercase hex chars).
  *Rationale:* matches the proposal's content-addressed model, uniquely identifies
  immutable archived snapshots across retries and hot-segment rotation, enables
  safe object-storage caching, and supports future snapshot transports without
  changing the lookup key. To discover `stateDigest`, a joining device first reads
  the `tag 13` checkpoint record at `checkpointPosition` via `history` (`fromIndex`),
  verifies `recordHash == checkpointHash` (when anchored), and extracts `stateDigest`
  from that record.

### `cloud-api` DTO shapes (`packages/cloud-api`)

1. **Position-based ledger paging (`e2eeWorkspaces.history`):** Extend
   `E2eeWorkspaceHistoryRequest` with:
   ```ts
   fromIndex?: number; // zero-based non-negative safe integer; mutually exclusive with cursor and after
   limit?: number;     // optional record count cap (1..129), still bounded by the 8 MiB page budget
   ```
   - The server returns contiguous raw records starting at `startIndex === fromIndex`,
     spanning archived cold segments and the hot segment transparently, capped at
     `<= 8 MiB` (`8,388,608 B`) per page.
   - `E2eeWorkspaceHistoryPage` is unchanged (`workspaceId`, `genesisHash`,
     `checkpoint`, `startIndex`, `recordsHex`, `position`, `nextCursor`). Clients
     still verify `startIndex == expectedNextPosition`, `previousHash == expectedHead`,
     and exact checkpoint cadence (`position % 129 === 0` iff `tag 13`).

2. **Snapshot manifest (`e2eeWorkspaces.snapshotManifest`):**
   ```ts
   export type E2eeSnapshotManifestRequest = {
     workspaceId: string;
     /** 64 lowercase hex chars (32 B stateDigest from the tag 13 checkpoint record). */
     stateDigest: string;
     cliToken?: string;
     credential?: string;
   };

   export type E2eeSnapshotManifestReply = {
     workspaceId: string;
     genesisHash: string;         // 64 lowercase hex chars
     stateDigest: string;         // 64 lowercase hex chars (untrusted echo; verify against SnapshotManifestV7[1])
     checkpointPosition: number;  // 129 * k (k >= 1); untrusted locator hint (verify against SnapshotV7[3] + 1)
     /** Canonical CBOR SnapshotManifestV7 bytes, lowercase hex. */
     manifestHex: string;
   } | null;
   ```

3. **Snapshot chunk (`e2eeWorkspaces.snapshotChunk`):**
   ```ts
   export type E2eeSnapshotChunkRequest = {
     workspaceId: string;
     /** 64 lowercase hex chars (32 B stateDigest). */
     stateDigest: string;
     /** Zero-based chunk index (0 <= chunkIndex < totalChunks). */
     chunkIndex: number;
     cliToken?: string;
     credential?: string;
   };

   export type E2eeSnapshotChunkReply = {
     workspaceId: string;
     stateDigest: string;         // 64 lowercase hex chars
     chunkIndex: number;
     totalChunks: number;         // untrusted hint; verify against SnapshotManifestV7
     /** Standard RFC 4648 base64 of raw chunk bytes (<= 2,097,152 B). */
     chunkBase64: string;
   } | null;
   ```
   *(Encoding trade-off: `manifestHex` uses lowercase hex consistent with `recordsHex`
   and `frameHex` because manifests are tiny — `<= 576 B` under the email budget;
   `chunkBase64` uses standard RFC 4648 base64 instead of hex to cut 2 MiB chunk
   wire overhead from 4.0 MiB to ~2.80 MiB while staying on the same `cloud-api`
   RPC transport.)*

4. **Client verification sequence (aligned with `formats-v1` §7.2):**
   - Fetch `snapshotManifest`, enforce the pre-decode manifest byte cap
     `64 + ceil(B / 2,097,152) * 32` **before** CBOR decoding, check
     `snapshotVersion` (`> 7 -> upgrade-required` halt), and require
     `SnapshotManifestV7[1] == expectedStateDigest` and `0 < totalBytes <= B`.
   - Fetch `snapshotChunk` for `chunkIndex = 0 .. totalChunks - 1` (resumably),
     verifying exact decoded byte length and `chunkDigest[chunkIndex]` per
     `formats-v1` §7.2 before retaining each chunk.
   - Reassemble `snapshotBytes`, decode `SnapshotV7`, verify all §7.1 invariants
     and recomputed `stateDigest == expectedStateDigest`, and only then atomically
     persist the snapshot and join anchor.

### Read authorization

| Caller | `history` (`fromIndex`) | `snapshotManifest` / `snapshotChunk` | Rationale |
| --- | --- | --- | --- |
| **Active workspace member** (account session) & **active bound device** (`kind = 0` personal, `kind = 1` machine, via `credential` / `cliToken`) | Allowed | Allowed | Standard workspace participants catching up or joining an admitted device. |
| **Revoked historically bound device** (proven registered by a genuine ledger) | Allowed | Allowed | Narrow control-plane read so the device can observe its removal (no content, mailbox, epoch-key, write, or snapshot-upload access). |
| **Recovery device `R`** (`kind = 2`, `R`-only credential) | Allowed | **Denied** | `R` always replays from genesis via paged `history` (`fromIndex = 0`) and never joins from a checkpoint snapshot; denying snapshot reads enforces least privilege. |
| **Unjoined invitee** (holding a link or email invite token before `tag 1` commits) | **Denied** | **Denied** | See trade-off below. |

- **Unjoined invitees trade-off & email first-use timeline (no contradiction with the `32 MiB` budget):**
  - *Alternative (allow `inviteToken` to read the anchor snapshot before `tag 1`):*
    Would let an invitee inspect the workspace before submitting a join request.
  - *Decision (Deny — Recommended):* An unjoined invitee only uses
    `preview({ token })` (to obtain the offer's `genesisHash`, `checkpointPosition`,
    and `checkpointHash`) and `submit({ token, keyPackageHex })`. `SnapshotV7`
    contains every member's `userId`, role, and every historical/active `machineId`;
    exposing it before an Admin commits `tag 1` would leak the full workspace roster
    to any unapproved party holding a forwarded link, and no protocol step requires
    the snapshot before `tag 1` commits.
  - *Email invitation "first use" happens **after** `tag 1` commits:* Once an Admin
    commits `tag 1`, the invitee is an active workspace member / bound device on
    the server and authenticates normally to fetch its initial snapshot and suffix.
    This step is called "unauthenticated first use" in [formats-v1 §7.2](formats-v1.md#72-chunking--2-mib)
    solely because — unlike a link invitation — an email invitation carries no
    out-of-band authenticated `(checkpointPosition, checkpointHash)` anchor, so
    the client cannot derive `B = (p + 1) * 4,096 B` from an authenticated position
    and therefore enforces the fixed `32 MiB` local budget until safety codes are
    compared.
- **Meaning and boundaries of "revoked historically bound device":**
  - *Meaning:* A device whose `deviceId` (and `credentialHash` binding) appears in
    the workspace's verified ledger history (`deviceHistory`, i.e., genuinely admitted
    by `tag 1` or `tag 4`) and presents that bound device credential, even after
    revocation (`tag 5` / `tag 12`) or membership removal (`tag 8` / `tag 10`).
  - *Strict boundaries:* Grants read-only access to **signed control-plane bytes
    only** (`history`, `snapshotManifest`, `snapshotChunk`) solely so the device
    can cryptographically verify its own removal and transition to a revoked state.
    It grants **zero** access to encrypted content streams, attachments, key-delivery
    mailboxes, epoch-key envelopes, record appends, or snapshot uploads, and **never**
    applies to unknown, unbound, or never-admitted devices (such as pending/rejected
    join requests or unjoined invitees) or to `R`-only credentials on snapshot endpoints.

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
