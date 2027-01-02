# Cross-machine reads must not hold rooms or degrade the transport

Status: implemented
Translation: current
Issue: [#2194](https://github.com/LodyAI/Lody/issues/2194)

[中文](2026-11-02-cross-machine-read-room-lifetime.zh.md)

## Abstract

A daemon MCP read of another Machine's data (`lody_catalog` action `agent_roles` without a
Machine filter, `lody_session_list`, `lody_session_status_many`,
`lody_session_history`) joined that Machine's Flock or Session room and kept it
joined until the process ended. When such a room never finished its initial sync,
each 120 s `initial_sync_timeout` made the aggregate Streams status
`disconnected`. Recovery then reconnected the whole workspace, rejoined that room,
rescanned owned Sessions and skipped cloud side effects. The cycle repeated about
every 121 s until restart. The fix bounds the lifetime of rooms held by those reads
and stops one failed room from counting as a transport outage. Large list scans
also bound how many rooms they can start, so a slow first sync cannot leave one
subscription per historical Session.

## Mechanism

- Catalog readers held every requested Flock forever: `held` had no removal path,
  the reader ended in `Effect.never`, and failures retried without a limit.
- MCP Session reads used `getOrCreateSessionDoc`. That call adopts the doc into the
  shared, unrefcounted `sessions` cache, which nothing evicts for another Machine's
  Session.
- In `loro-repo@0.25.0` the aggregate is `disconnected` when any room is in error.
  `connection-recovery.ts` treated that as unhealthy: it reconnected the workspace,
  ran the meta-ready ceremony and set `isTransportConnected()` to false.
- In `streams-crdt@0.19.2` `initial_sync_timeout` is retryable. The failed join
  state stays attached, and `repo.reconnect()` revives it through `rejoin()`.

The same code was present in 0.108.x. Cross-machine Roles and reads made the
trigger common. The Streams patch added in 0.109.0 runs only with payload
protection, so it does not explain the plaintext reports.

## Decision

1. **Health follows the meta room.** While the meta room is joined, an aggregate
   `disconnected` is reported as `rooms-degraded`. It is healthy for recovery
   purposes: only the failed rooms are swept, starting about 1 s after the failure
   and backing off to 30 s while they keep failing, so this Machine's own room
   recovers as fast as before. A later aggregate `connected` does not cancel the
   sweep, because loro-repo reports `connected` for any join start or successful
   sync without re-aggregating; the backoff resets only after failures stop for
   60 s. No
   transport-wide reconnect, recovery edge or O(rooms) rescan starts.
   `isTransportConnected()`, which gates cloud side effects, is true while the meta
   room is joined. `waitUntilMetaSynced` waits for the meta room even when another
   room made the aggregate disconnected. Adapter close and real outages take the
   meta room down too, so they keep the full recovery path.
2. **Catalog leases are transient.** Metadata and the workspace Flock stay joined.
   Any other catalog reader is released `TRANSIENT_CATALOG_IDLE_MS` (5 min) after
   the last `hold`/`ready` call. An idle reader stops waiting for its baseline and
   stops retrying. Reads that arrive while an idle reader is still releasing
   start a fresh reader instead of renewing the retiring one, and shutdown still
   awaits the retiring release. A release defect is reported at
   shutdown but is not cached: the next read starts a fresh reader.
3. **Session reads of another Machine are transient.**
   `readSessionDocTransiently` reads a cached or initializing doc in place.
   Otherwise it opens a temporary `SessionDocument` outside `sessions`, under the
   doc's local ownership chain, and destroys it with status preserved. The cloud
   room is reserved before joining and shared with the renderer. The first history
   read can wait up to 8 s, including time spent joining. A timed-out wait is not
   repeated on the same bridge. Status and list reads spend no foreground sync
   wait. The reservation lasts through first sync or 150 s, allowing the 120 s
   Streams deadline to run. Immediate release repeatedly aborts slow initial
   syncs and can leave a finished turn looking busy. Live adoption, renderer
   departure and shutdown cancel the bridge. A late join releases its own lease
   before checking whether the doc can be evicted. Unloading earlier can cause
   the SDK to rebind the room. Cleanup errors never replace a completed read.
4. **A list is an observation, including for this Machine's idle Sessions.**
   Limiting concurrent reads alone still permits one retained subscription per
   row. A scan rotates eight remote candidates. Pending bridges count at
   admission and a full budget starts no queue. An expired join still occupies
   its slot until the SDK returns. Known-id reads remain independent. While a
   foreground history read waits, a list can borrow the initialized wrapper.
   Polling never extends a cached Session's idle lifetime or reopens a retiring one.
   Its owner stops lending and drains current readers before disposal. Exports
   share the same lifetime rules but retain normal sync and cleanup errors.
   Roost receives the read intent on both directory calls so a cached reader
   cannot silently backfill, renew an idle lease or start unbounded warmups.
   Live work, a nonempty queue or an unfinished latest assistant suffices. A failed
   read leaves that item's live evidence intact.
5. **Cache the busy bit only with a verifiable version.** A live Loro doc must
   have no pending transaction and the same op count and frontiers before and
   after reading. An unowned plaintext SQLite snapshot needs the same digest
   and no incremental rows. Overlapping reads of that exact snapshot share work.
   On settlement keep only the bit and discard failures. A cache miss reads
   the base and updates in one transaction.
   A sibling process can append without changing either Session metadata or
   the base digest. Reusing an idle in-memory doc can miss that write. Encrypted,
   native and Roost storage retain their own read boundaries.

## Alternatives

- **Only adopt [loro-streams#440](https://github.com/loro-dev/loro-streams/pull/440)**
  (240 s deadline, non-retryable timeout). This lengthens each cycle and changes
  which caller retries. Catalog retries still rejoin, and every failure still makes
  the aggregate disconnected, so the machine-wide effect remains. It is still worth
  adopting once published.
- **Change the aggregate in loro-repo.** That is the correct long-term owner of
  per-room status, but it needs an SDK release. The Lody-side health rule does not
  depend on it and stays correct if the SDK later reports per-room failures
  separately.
- **Destroy cached Session docs after MCP reads.** Rejected: `sessions` has no
  refcount, and destroying a doc another holder adopted breaks that holder (see
  `apps/cli/src/lib/loro/AGENTS.md`).
- **Keep the old recovery and only add reconnect backoff.** That backoff already
  existed (`tests/reconnect-storm-repro.test.ts`). It bounds the reconnect rate but
  still marks the machine offline and skips cloud side effects for the whole
  failure.

## Trade-offs

- After 5 idle minutes, the first catalog read reports `catalog_syncing` again
  until the new reader reaches its baseline.
- A cold replica may be stale until another scan selects it or a direct read
  refreshes it. Every request re-evaluates live state and authorization. The list
  budget limits opportunistic joins only, so explicit reads and active Sessions
  can raise the total room count above eight.
- A failed individual room remains `rooms-degraded` and can be retried after release.
- Why some rooms never finish their initial sync from another machine
  (server, proxy or room data) is not addressed here.

## Verification

- `apps/cli/src/lib/loro/connection-recovery.test.ts` covers a failed doc room with
  a joined meta room: a per-room sweep after about 1 s that backs off, and
  cloud side effects and meta waits still available. It also covers a
  disconnected transport without a meta room.
- `apps/cli/tests/reconnect-storm-repro.test.ts` scenarios A and D: a flapping
  aggregate with a joined meta room causes zero fan-outs and scans. Scenario B: a
  real outage still backs off.
- `apps/cli/src/lib/loro/workspace-catalog-sync.test.ts` covers another Machine's
  catalog that never syncs: it is released after the idle window, extended by
  reads, not rejoined without a read, and can be joined again later.
- `apps/cli/src/mcp/daemon-session-tools.test.ts` covers another Machine's Session:
  status keeps the room until its first sync and then releases it; history
  answers from the replica when the first sync stalls, does not wait again while
  that room is retained, and releases it at the bound; a later read joins again;
  a failed wrapper cleanup keeps the completed read; adopting the doc releases a
  retained room; one unreadable Session leaves list and status siblings intact
  and recovers on the next call.
  It also exercises concurrent scans, a direct read at capacity, late join
  takeover and writes through a second SQLite connection.
- `apps/cli/src/session/roost-remote-read-sync.test.ts` exercises warmup admission,
  idle expiry and nonblocking paging on an already-open partial replica.
- The tests control the network boundary. Live Streams performance and end-to-end
  recovery on two physical machines remain unverified.
