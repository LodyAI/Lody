# Checkpoint joins (formerly snapshot-first workspace invitations)

Status: approved · checkpoint joins replace endorser-signed snapshots ([proposal](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md)); this revision adds the `cloud-api` snapshot read interface and authorization rules · [approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#implemented-state-as-of-2026-12-23)
Previously approved revision: [approval](../../.agents/notes/implemented/architecture/2026-10-28-e2ee-spec-approval.md#post-quantum-signatures-and-checkpointed-ledger-whitepaper-021)
Translation: current

[中文](snapshot-join.zh.md)

## Where checkpoint trust comes from

A new device starts from the checkpoint its entry path selects. A checkpoint is a ledger
record at a position that is a multiple of 129, which commits to a digest of the
authorization state after its parent record. For a checkpoint after genesis, the device
downloads its snapshot from hosted storage, checks it against the digest and then
verifies every following record. Genesis counts as checkpoint 0 and has no snapshot, so
when the selected checkpoint is genesis the device replays the ledger from there, even if
the ledger has later checkpoints: an invitation link made before the first one still pins
genesis. The hosted backend builds and stores the snapshot before it accepts the
checkpoint, so no device uploads one and no join message carries the authorization state.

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
[proposal](../../.agents/notes/implemented/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md#8-checkpoints-joins-and-catch-up).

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
  changing the lookup key.
  - **When `p == 0` (genesis anchor):** Position `0` is the genesis record (never
    a `tag 13` checkpoint and has no `stateDigest`). The joining device fetches
    index `0` via `history` (`fromIndex = 0`), verifies the genesis record against
    its pinned `genesisHash`, and replays forward from index `1` — no snapshot
    manifest or chunk fetch is needed.
  - **When `p > 0` (checkpoint anchor, `p = 129 * k`, `k >= 1`):** For machine
    pairing and link invitations, the joining device reads index `p` via `history`
    (`fromIndex = p`), verifies `recordHash == checkpointHash`, and extracts
    `stateDigest` from the `tag 13` record. For **account pairing**, the approval
    MAC authenticates `(genesis, admissionRecordHash)` without a checkpoint field:
    using any server-provided locator hint only as an untrusted index, the client
    verifies the admission record against `admissionRecordHash`, walks
    `previousHash` strictly backward to the nearest `tag 13` checkpoint (or
    genesis at `0`), adopts that record's `stateDigest` (or replays from genesis
    when `p == 0`), and computes the download budget using the unified position
    `p = parentPosition + 1 = checkpointPosition` as `B = (p + 1) * 4,096 B`.

### `cloud-api` contract (`packages/cloud-api`)

1. **Position-based ledger paging (`e2eeWorkspaces.history`, unchanged RPC):** Extend
   `E2eeWorkspaceHistoryRequest` with:
   ```ts
   fromIndex?: number; // zero-based non-negative safe integer; mutually exclusive with cursor and after
   limit?: number;     // optional record count cap (1..129), still bounded by the 8 MiB page budget
   ```
   - The server returns contiguous raw records starting at `startIndex === fromIndex`,
     spanning archived cold segments and the hot segment transparently, capped at
     `<= 8 MiB` (`8,388,608 B`) per page.
   - **Default revocation cutoff in new paging mode:** A new-mode request from a
     revoked device credential is cut off at the device's first invalidating
     record **by default**, ending paging with a terminal `nextCursor = null`.
     There is **no** extra opt-in field in the contract (no `allowTruncated`).
   - **Backward compatibility & rollout order for legacy clients (`#3802`):**
     Ship the new paged, resumable history readers across mobile, desktop, and
     recovery **first** (Phase 5 lifting both the 64-record page cap and the
     16,384 total-length check). While legacy clients remain in use:
     - **Continuation-page mode and head preservation:** The opaque `nextCursor`
       returned from page 1 binds both the pinned ledger head for the paging
       round and page 1's paging mode (new vs legacy). Within the same paging
       round, sending `cursor` alone is sufficient — continuation requests do
       not need to send `limit` or `checkpoint` again, and are never
       misclassified as legacy requests.
     - Only requests that neither explicitly opt into new paging (`fromIndex` /
       `limit`) nor carry a new-mode `cursor` receive legacy 64-record pages.
     - **Legacy capacity check uses the caller's readable history length** (not
       the workspace's total length — see unified readable range below): if the
       caller's readable history for this round exceeds legacy capacity (length
       `> 16,384` or `> 32 MiB`), the server MUST return an explicit
       **upgrade-required** error and MUST NEVER return a silently truncated
       fake ledger head.
   - `E2eeWorkspaceHistoryPage` is unchanged (`workspaceId`, `genesisHash`,
     `checkpoint`, `startIndex`, `recordsHex`, `position`, `nextCursor`). Note that
     the record index is `p = startIndex + i` (whereas the DTO's `position` string
     is an opaque resume cursor, never a numeric index). Clients still verify
     `startIndex == expectedNextPosition`, `previousHash == expectedHead`, genesis
     at `p == 0`, and exact checkpoint cadence **for `p > 0`** (`p % 129 === 0`
     iff `tag 13`, per [formats-v1 §4.7](formats-v1.md#47-tag-13-checkpoint)).

2. **Snapshot routes (streamed HTTP, not RPC actions):**
   Snapshot manifests and chunks are served over streamed HTTP `GET` routes
   rather than Convex RPC actions, because Convex buffers, decompresses, and
   parses an entire action response before handing it to the client, preventing
   the client from enforcing its download budget while reading.
   - **Manifest route:**
     `GET {httpOrigin}/e2ee/workspaces/{workspaceId}/snapshots/{stateDigest}/manifest`
     → raw canonical CBOR `SnapshotManifestV7` bytes.
   - **Chunk route:**
     `GET {httpOrigin}/e2ee/workspaces/{workspaceId}/snapshots/{stateDigest}/chunks/{chunkIndex}`
     → raw chunk bytes, at most `2,097,152 B` (`E2EE_SNAPSHOT_CHUNK_MAX_BYTES`).
   - **Path encoding & immutability:** Path segments are URI-encoded;
     `stateDigest` is `64` lowercase hex characters from the `tag 13` checkpoint
     record; `chunkIndex` is a zero-based non-negative integer
     (`0 <= chunkIndex < totalChunks`). Both resources are content-addressed and
     immutable.
   - **Authentication headers & CORS:**
     - `Authorization: Bearer <account session token>` (active member account session);
     - `x-lody-e2ee-credential` (bound device credential, same semantics as RPC `credential`);
     - `x-lody-cli-token` (CLI token, same semantics as RPC `cliToken`).
     - Browser CORS MUST allow `GET` and these auth headers, and MUST expose
       `Content-Encoding` and `Content-Length` via `Access-Control-Expose-Headers`.
   - **Responses:**
     - `200`: `Content-Type: application/octet-stream`,
       `Cache-Control: no-store, no-transform`, raw uncompressed bytes with an
       exact `Content-Length` header and no compression (`Content-Encoding`
       omitted or `identity`, exposed via `Access-Control-Expose-Headers` alongside
       `Content-Length`).
     - `404`: snapshot manifest or chunk is not stored.
     - Other refusals (e.g. `401`, `403`): `Content-Type: application/json` body
       of **at most `1 KiB` (`1,024 B`)** carrying `{ "code": string }` where
       `code` matches `^[a-z0-9_-]{1,64}$` (for example,
       `{ "code": "e2ee_device_revoked" }`).

3. **Client streaming read and verification sequence (aligned with `formats-v1` §7.2):** this sequence describes the
   shared client downloader (`packages/e2ee-client`).
   - **Pre-body header checks:** Before reading any `200` manifest or chunk
     response body, the client MUST reject the response if `Content-Encoding` is
     present and not `identity`, or if `Content-Length` is missing, malformed,
     or exceeds the route's applicable limit below.
   - **Bounded error-body parsing:** For any non-`200` response other than `404`,
     the client stream-reads **at most `1 KiB` (`1,024 B`)** and parses JSON
     `{ "code": string }`; if the body exceeds `1 KiB`, is malformed, or `code`
     does not match `^[a-z0-9_-]{1,64}$`, the client cancels reading and treats
     the response as a refusal; a valid `code` is surfaced verbatim.
   - **Manifest bounds & abort rule:**
     - The **manifest** checks only the manifest raw-byte cap of
       `64 + ceil(B / 2,097,152) * 32` bytes (**`<= 576 B`** under the `32 MiB`
       email budget) and its declared `Content-Length`; manifest bytes are not
       charged against the chunk budget `B`.
     - Reject before reading if `Content-Length` exceeds the manifest cap; while
       streaming, **abort immediately** as soon as received bytes exceed either
       `Content-Length` or the manifest cap, and refuse any short body whose
       final length is less than `Content-Length`.
     - After streaming, decode `SnapshotManifestV7`, check `snapshotVersion`
       (`> 7 -> upgrade-required` halt), and require
       `SnapshotManifestV7[1] == expectedStateDigest` and `0 < totalBytes <= B`.
   - **Chunk bounds, pre-request budget check & abort rule:**
     - Budget `B` bounds the snapshot size (`totalBytes <= B`). The chunk bytes
       received by **all attempts of one download combined** have a separate cap:
       **`min(3 * B, max(3 * totalBytes, 4 MiB))`**. Every received chunk byte is
       charged immediately and **never refunded** on failure or retry. (The
       approved revision capped them at `min(B, totalBytes)`; the shipped client
       allows this larger cap so a transient failure can be retried.)
     - For each `chunkIndex = 0 .. totalChunks - 1` (resumably), **before
       sending the HTTP request**, compare the remaining cumulative chunk budget
       (the cap above minus the bytes already charged) against the next chunk's
       expected byte length (`2,097,152` for
       `chunkIndex < totalChunks - 1`; `totalBytes - (totalChunks - 1) * 2,097,152`
       for the last chunk); if the remaining budget is smaller than the expected
       chunk length, **do not send the request** and fail closed.
     - On `200`, check only `Content-Length` against the expected chunk length
       and the remaining cumulative budget before reading (reject if missing,
       malformed, not matching the expected chunk length, or exceeding remaining
       budget). While streaming, **abort immediately** as soon as received bytes
       exceed `Content-Length`, the expected chunk length, or the remaining
       cumulative budget, and refuse any short body (`< Content-Length`). Verify
       exact byte length and `chunkDigest[chunkIndex]` per `formats-v1` §7.2
       before retaining each chunk.
   - Reassemble `snapshotBytes`, decode `SnapshotV7`, verify all §7.1 invariants
     and recomputed `stateDigest == expectedStateDigest`, and only then atomically
     persist the snapshot and join anchor.

### Read authorization

| Caller | `history` (`fromIndex`) | Snapshot HTTP routes (`manifest` / `chunks`) | Rationale |
| --- | --- | --- | --- |
| **Active workspace member** (account session) & **active bound device** (`kind = 0` personal, `kind = 1` machine, via `credential` / `cliToken`) | Allowed | Allowed | Standard workspace participants catching up or joining an admitted device. |
| **Revoked historically bound device** (two-step verified, below) | Allowed **up to & including** its first invalidating record | Allowed **only for checkpoints strictly before** its first invalidating record | Narrow, time-bounded control-plane read so the device can verify its own removal without learning post-revocation members, roles, or `machineId`s. |
| **Recovery device `R`** (`kind = 2` on verified ledger, `R`-only credential) | Allowed | **Denied** | `R` always replays from genesis via paged `history` (`fromIndex = 0`) and never joins from a checkpoint snapshot; denying snapshot reads enforces least privilege. |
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
  - *Over-budget recovery path (no duplicate `tag 1`):* If an email invitee hits
    `snapshot-budget-exceeded`, `tag 1` has already committed — starting a new
    link invitation would be rejected by the ledger as `replay`. Instead, the
    client uses an **"attach out-of-band anchor to existing admission"** recovery
    flow: an Admin supplies an out-of-band checkpoint anchor
    `(genesisHash, checkpointPosition, checkpointHash)` for the **nearest
    checkpoint strictly before the original `tag 1` admission** (or genesis `0`
    if none precedes it). Keeping its existing key material, join request,
    device, and membership, the client unlocks `B = (p + 1) * 4,096 B` (with
    `p = checkpointPosition`), replays from that checkpoint to verify its
    original `tag 1` admission (original request, membership instance, and own
    device public keys), and then catches up to the current head — `tag 1` is
    submitted only once.
- **Two-step verification, post-revocation cutoff, and account-session boundary for "revoked historically bound device":**
  - *Narrow guarantee scope:* The revocation read cutoff applies specifically to
    **revoked device credentials** (*"a revoked device credential can read at most
    up to its invalidating record"*). An active member's **account session**
    retains its independent read permission (a lingering account session on a
    stolen device is an account-session revocation concern, outside the E2EE
    ledger).
  - *Normative client rule:* Once a client's device credential receives
    `e2ee_device_revoked`, the client MUST **NOT** fall back to the account
    session to re-read the ledger. The shared client implements this: it reports
    the refusal and does not retry the read without the device credential.
  - *Two-step authentication (the ledger does not store `credentialHash`):*
    1. **Hosted credential binding:** Authenticate the presented credential
       against the hosted backend's device-credential binding record for
       `(workspaceId, deviceId)`.
    2. **Verified ledger identity:** Confirm on the workspace's verified ledger
       that this `deviceId` exists in `deviceHistory` for the same workspace —
       covering **genesis-admitted creator devices**, `tag 1` member admissions,
       `tag 4` device admissions, and **atomic machine replacements** (`tag 4`,
       `kind = 1`, `replaces != null`) — and read its verified `kind` and
       invalidation position. (`R` denial on snapshot endpoints is enforced
       strictly from this verified `kind == 2`.)
  - *Unified readable range & post-revocation read cutoff (enforced on both new and legacy `history` endpoints, including `cursor`, `after`, `fromIndex`, and batch reads):*
    - **`history` (unified upper bound):** For every request, first compute the
      caller's **readable upper bound** as the **earlier** of (a) the ledger head
      pinned for this paging round (`checkpoint`) and (b) the revocation cutoff
      (up to and including the first ledger record that invalidated the device:
      its `tag 5`/`tag 12` revocation, `tag 4` atomic replacement, or its
      membership's `tag 8`/`tag 10` removal). Use this single readable upper
      bound both to produce the returned `checkpoint` (`headHash`, `length`) and
      terminal `nextCursor = null`, AND to evaluate legacy client capacity
      (`> 16,384` records or `> 32 MiB` is checked against the caller's readable
      history length for this round, never the workspace's total length). If the
      current round's pinned head is earlier than the revocation record, the
      readable range advances to the revocation record on the next refresh round.
      *Example:* a device revoked at position `150` in a workspace with `20,000`
      total records has readable length `151` (`<= 16,384`), so it MUST be able
      to read up to its revocation record (`checkpoint = { headHash: recordHash(150), length: 151 }`,
      `nextCursor = null` once position `150` is returned) and MUST NOT receive
      an upgrade-required error. `cursor`, `after`, `fromIndex`, and batch reads
      all enforce this exact boundary.
    - **Snapshot HTTP routes (`manifest` / `chunks`):** Restricted to checkpoints
      **strictly before** that first invalidating record (`checkpointPosition < invalidationPosition`).
    - Members, roles, and `machineId`s added after that invalidating record are
      never readable via the revoked device credential.
  - *Other strict boundaries:* Grants **zero** access to encrypted content
    streams, attachments, key-delivery mailboxes, epoch-key envelopes, record
    appends, or snapshot uploads, and **never** applies to unknown, unbound, or
    never-admitted devices (such as pending/rejected join requests or unjoined
    invitees).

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

Checkpoint joins are implemented in
[`checkpoint-join.ts`](../../packages/e2ee-client/src/checkpoint-join.ts) over core's
[ledger verifier](../../packages/e2ee-core/src/internal/ledger/README.md). The exact
bytes of checkpoints, the state digest, snapshot chunks and pairing commands are in
[formats-v1](formats-v1.md). This revision does not enable product E2EE.
