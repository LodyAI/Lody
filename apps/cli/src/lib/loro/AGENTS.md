# apps/cli/src/lib/loro — Loro repo/runtime layer

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.

## Mirrors over synced docs tolerate unknown root keys

Synced Mirrors use `ignoreUnknownProperties: true`; unknown roots must not block writes.
Test: `packages/shared/tests/session-doc-forward-compat.test.ts`.

SessionDocument Mirror is control-only. HistoryWriter writes; SessionData reads.
`session-agent-writes.ts` uses shared planners, never UI ports or a second writer.
Replacement rules: [shared](../../../../../packages/shared/AGENTS.md#session-history).

## Opening a doc pulls its stream

New wrappers from `LoroDocumentManager.getOrCreateSessionDoc()` start a subscription
and full stream sync in `SessionDocument.init()`, retained until `cleanSessionDoc`.

Rules:

- Renderer metadata is imported into the meta Flock with no transport; the
  metadata live monitor must start at repo init (`ready()`), or
  `getDocMeta` stays stale and dispatch misses `latestUserMsgId`.
- Never open docs in a loop over `listAliveRoomIds` or any other workspace-wide
  enumeration. A long-lived workspace holds thousands of historical session
  rooms; opening them all stalls startup and floods the Streams backend.
- Bulk/startup/recovery scans must first filter to candidates through indexes
  that do not join rooms: `repo.getDocMeta(roomId)` meta records, the `e/`
  existence index (`lib/loro/repo-existence.ts`), or a purpose-built local index
  (example: `session/session-fork-operation-store.ts`). Open docs only for the
  filtered candidates, under a concurrency bound (`mapWithConcurrency`, 4).
- Observation reads of another Machine's Session use
  `LoroDocumentManager.readSessionDocTransiently`: it reads a cached doc in
  place, otherwise opens a temporary wrapper outside `sessions` and destroys it.
  The room stays joined only until its first sync or `TRANSIENT_DOC_ROOM_RETAIN_MS`,
  so slow rooms still converge and no one-off read holds the room forever. A
  failed wrapper cleanup never replaces the completed read
  ([rationale](../../../../../.agents/notes/implemented/bug-fix/2026-11-02-cross-machine-read-room-lifetime.md)).
- Read-only reports on an idle native Session use `openIdleSessionReader`; check-then-write
  calls take a replica ([boundary](../../../../../.agents/docs/native-workspace-meta.md#daemon-replicas-only-for-running-sessions)).
- To drop a doc you opened for inspection, first prove no other holder adopted
  it: `LoroDocumentManager.sessions` is a shared cache with **no refcounting**,
  and `cleanSessionDoc`/`destroy` disposes every holder's mirror/subscriptions
  (the dispatch watcher's `watchedSessions` guard blocks re-subscription). When you cannot
  prove sole ownership, leave the doc cached. Never call
  `repo.unloadDoc`/`unloadDocRoom` on a live wrapper directly either (the room
  binding would leak; see `SessionDocument.destroy` in `doc.ts`), and never let
  teardown write status/meta for docs that must stay hidden (e.g. unfinished
  fork targets).

Room enumeration follows the metadata activation index: `../../session/AGENTS.md`.

`getOrCreateSessionDoc(..., { skipAutoRead: true })` affects only newly initialized
wrappers. Use it for observation in an isolated command manager, never to change
a cached execution wrapper's policy. Read-only release must preserve status;
see [observe scopes](../../commands/session-observe-runtime.ts).

## Streams cursors are replica-bound

Per identity, share `repo.sqlite3`, not replicas. Meta/Flock cursors use
`createRepoStreamsPersistence`. Only the daemon writes shared LoroDoc cursors.
Process seeds are captured with document loading in one SQLite transaction and
require nonempty peer clocks covered by the synchronized document's applied version
and no pending updates;
process saves and deletions stay in memory. The [decision](../../../../../.agents/notes/implemented/architecture/2026-09-27-loro-repo-flock-persistence-migration.md)
explains why unchecked shared reads lose data. Never use a shared `remoteCursorStore`
or schedule-only `onPersist*`. The incomplete-recovery scope survives reattachment.
Its metadata persists independently of cursors; only daemons publish it.
One-shot managers disable cloud ephemeral sinks. SQLite repo maintenance
(`createSqliteRepoMaintenanceStore` / `makeSqliteRepoMaintenance`) is daemon-only
(`shared-durable` scope): it purges local bodies and cursors for soft-deleted
non-machine docs without touching active in-memory docs or `metaFlock`
tombstones, compacts accumulated or stale `doc_updates`, and reclaims freelist
pages only with a disk-headroom check before full `VACUUM`. Test:
`tests/cli-streams-replica-checkpoints.test.ts`, `src/lib/loro/sqlite-repo-store.test.ts`.

## Shared ACP runtime config contains no secrets

`SessionDocument.applyAcpRuntimeConfigPatch` is the durable boundary for the
workspace-shared runtime baseline. It must remove every option id matched by
`isSensitiveAcpConfigOptionId`, even when an upstream caller already filtered the
ACP response; otherwise a future agent can persist and broadcast credential-like
selector values to collaborators.

One-shot command managers disable cloud ephemeral sinks while keeping durable Streams sync.

## Presence is ephemeral and partitioned by origin

Read [presence contracts](../../../../../.agents/docs/cli-lib-loro-presence.md) before changes:
origin stores and session ownership. Intent: `specs/loro-ephemeral-presence-channel.md`.

The workspace's ONE serial queue carries machine heartbeats. Publish only from a
timer, lifecycle transition or navigation; never stream/progress/chunk callbacks.
Bound every field in shared presence schemas. Same-key coalescing does not bound
distinct keys or in-flight writes; `(phase, detail)` dedupe is not a rate limit.
Safe fields only; barriers are not exact heartbeat/peer receipts. Joined/close
does not prove fresh delivery/POST cleanup. Never write periodic doc-meta lastSeen or
lastRunningSeen; write meta timestamps only at status transitions. MachineMeta.lastSeen
is retired even at registration. Online checks use `getMachinePresenceView`: a fresh
heartbeat is online without a joined room, and absence is offline only when `synced`,
otherwise unknown.

`session-active-presence.ts` owns Turn leases, native agent activity, bounded late-stream activity, Clock heartbeats and
latched stall signals. Only lease release retires a Turn; native or bounded late-stream activity can remain after it. Its Legacy entry owns execution/analytics. Intent:
`specs/session-initialization-deadline.md`.

`workspace-presence.ts` owns Scopes; `presence-replica.ts` is synchronous.
Only Legacy entries execute. No kernel Promise/timers,
extra runtime or POST/SSE queue. Failed release retains work/Cause/owner and
fences its generations; the registry retires it, never blocking the workspace.
Close joins completion. Revoke preserves local
production. CLI owns registry/token Scopes; workspace token users share one kernel.
`platform/presence.ts` uses the published SDK native entry.

## Device resources use `machine-monitor.ts`

Local renderer observer/snapshot state crosses protocol-v6 `machine-monitor` frames
and MUST sample without a cloud transport. Cloud observers/snapshots attach only after
the authorized remote bridge attaches, and detach on offline/revocation. Sampling is
observer-lease driven; never start OS probes permanently or persist snapshots.

## Catalog readers

Share Promise Repo; close readers first. Timeouts end waiters.
Retry baseline errors in-place. Only metadata and the workspace Flock stay joined;
any other catalog is released after `TRANSIENT_CATALOG_IDLE_MS` without a read
and stops retrying then. Role writes confirm remote sync.
Local-first catalog and default MCP fallback require an actual persisted remote cursor
for metadata (`'meta'`) or that Flock (`'flock:<id>'`), not local rows or an empty generation. Keep the pinned SQLite
checkpoint reader read-only; cover receipt, restart and purge through real Streams
persistence when changing this SDK-format compatibility boundary.

## Machine Flock writes for this machine are local-first

After `repo.flush()`, call `LoroDocumentManager.markMachineFlockDocDirty(...)` (or use
the manager as sync scheduler); never await `handle.syncOnce()` in user/RPC paths. `machine-flock-sync-coordinator.ts` owns the live room, dirty
state, and exponential retry; request-scoped `syncOnce()` failures must not make local
project add/update flows fail after the local write is durable.

## Durable commands are scanned, not evented

`machine-flock-command-watcher.ts` owns the machine's durable COMMAND subscription
(archive/delete/delete-local-project/provider-setup), separately from the sync
coordinator's write room. Flock rows are durable, so reconnect correctness is
SCAN-based: every authoritative join rescans every queue, and join or initial-sync
failures retry with bounded backoff. Events are only low-latency wakeups and carry
`authoritative`, which gates provider setup — a stale local setup row must not outrun
a remote cancellation. Route both the event and rejoin paths through
`MessageHandler.rescanMachineCommands`; a family wired to only one of them fails
silently, because its queue stops draining. Room-status recovery uses the shared
`isRecoverableStreamsRoomStatus` ('detached' is never recoverable). Local project
removal rules live in [../AGENTS.md](../AGENTS.md).

## Streams recovery has TWO signals and they must not be recombined

`connection-recovery.ts` has TWO signals. `onStreamsOnline` is cheap, unthrottled, and
fires on every health rising edge — it RELEASES work parked while offline (dirty
Machine Flock docs, which arm no timer of their own, plus the scheduled automation
queues). `onMetaRoomSynced` is the EXPENSIVE "rescan the workspace index" signal whose
listeners do O(rooms) work: it waits for meta catch-up and is rate-limited to one
fan-out per `LODY_LORO_META_SYNCED_MIN_INTERVAL_MS` (30s), deferred and never dropped,
because the dispatch bootstrap scan is the only retry path for a session whose
reconcile threw. A fan-out after a real meta-room outage skips that floor; a
transport-only flap does not. Recombining them turned a single stuck room into ~3400
session reconciles/minute. Backoff is flap-aware for the same reason: health that does
not survive `LODY_LORO_HEALTH_STABILITY_WINDOW_MS` (5s) counts as a failed recovery and
charges the attempt counter instead of resetting it, and `force` must not clear that
history. Regression: `tests/reconnect-storm-repro.test.ts`.

Health follows the Meta room. While Meta is joined, aggregate `disconnected`
means a doc/Flock failure: report `rooms-degraded`, retry that room with 1s to 30s
backoff, and keep cloud side effects running. While a room stays `error`, the 30s
watchdog backs off that room alone, up to 5 minutes; other rooms are not delayed. Never
reconnect the whole transport for one failed room ([rationale](../../../../../.agents/notes/implemented/bug-fix/2026-11-02-cross-machine-read-room-lifetime.md)).

Tonbo snapshot resume probes only the attached Streams Meta binding, allowing 1.5 seconds
for a response across regions. Its shared
live socket and existing workspace token provider own reconnect and refresh;
the hook cannot attach a detached workspace, emit readiness, or restart the
room sweep.
