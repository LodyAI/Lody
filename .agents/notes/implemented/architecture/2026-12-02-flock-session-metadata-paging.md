# Yielded Flock metadata bootstrap, 128-bucket session cache, and single-snapshot target lookup

Status: implemented
Translation: current
PR: https://github.com/LodyAI/Lody/pull/3680
Language: [中文](2026-12-02-flock-session-metadata-paging.zh.md)

## Abstract

Large workspaces scanned every `m` and `e` row in one unyielded pass at startup, ran a
second full metadata scan inside `createWorkspaceRuntime` when background sync started
before `docMetaCacheReadyAtom` settled, cloned the entire `sessionMetaCacheAtom` map on
each live `doc-metadata` patch, and called `repo.listDoc` (N+1 Flock scans) during session
operation target discovery. On a 10× synthetic snapshot (85,520 live sessions, 2.57M Flock
rows, 58.39 MiB), startup froze the event loop for 8.88 s, single-title updates cost
199.2 ms median, and `readSessionOperationTargets` took 12.1 s. Startup now yields across
composite-key Flock ranges, shares the active scan through `waitForDocMetaCache`, stores all
active and archived sessions in 128 hash buckets (`session-meta-cache.ts`), and resolves
operation target trees from one synchronous Flock snapshot — cutting live patch latency to
3.2 ms median and target discovery to 1.30 s while keeping 100% behavioral parity across
sidebar layout, Archive search/sort/bulk-select, Home Week metrics, and Share Management.

## Problem

- **Unyielded startup scans and duplicate bootstrap**: `docMetaSubscriptionAtom` scanned all
  `e` and `m` rows without yielding, and `createWorkspaceRuntime`'s background sync
  coordinator triggered its own full `listDocMetaEntries` pass whenever `readReadyDocMetaCache`
  returned `null` during startup.
- **Whole-map Jotai copies and broad projections**: Every `doc-metadata` watch event cloned
  the full `Record<string, SessionMeta>` and re-evaluated whole-list consumers (`home-now`,
  `home-week`, and `useSessionSharing`).
- **`repo.listDoc` N+1 target discovery**: `readSessionOperationTargets` called
  `repo.listDoc({ prefix: 'session-' })`, issuing one `metaFlock.scan` per session and
  retaining every decoded record inside `loro-repo`'s `LazyMetadataCache`.

## Decision

- **Yielded composite-key Flock bootstrap and shared startup wait**: `listDocMetaEntries` in
  `doc-meta-batch.ts` scans `e` across composite-key boundaries and `m` in 128-doc sorted
  `docId` slices using a hybrid `MessageChannel` + periodic 32 ms timer yielder
  (`createScanYielder`) so `flock-wasm`'s 32 MiB block cache stays warm without starving the
  UI event loop. `waitForDocMetaCache` lets `createWorkspaceRuntime` await the in-flight
  `docMetaSubscriptionAtom` scan instead of running a duplicate scan, and `listMachineIds`
  queries only `MACHINE_DOC_PREFIX`.
- **128-bucket session metadata cache preserving full active + archived parity**:
  `session-meta-cache.ts` partitions all sessions (active and archived) across 128 hash
  buckets while tracking insertion order separately. `updateSessionMetasAtom` copies only
  touched buckets, `createSessionListAtom` memoizes per-bucket projections (`sessionListAtom`,
  `archivedSessionListAtom`, `allActiveSessionsAtom`, `home-now`, `home-week`), and
  `sessionReadRootsAtom` isolates the four durable fields that affect read-grant inheritance
  in `useSessionSharing`.
- **Direct Flock snapshot target discovery**: `readSessionOperationTargets` scans `['e',
  'session-'..'session.']` and scalar relation fields (`parentSessionId`,
  `openedBySessionId`, `isArchived`, honoring legacy 2-key `['m', docId]` rows and field
  tombstones via `getEntry`) from one synchronous Flock snapshot, hydrating full
  `SessionMeta` only for the matched target tree and falling back to `repo.listDoc` when
  `getMeta` is absent.

## Alternatives rejected

- **Pre-readiness flat sidebar preview (`sessionListPreview`)**: Rendering a flat 20-item
  `Updated` list before `docMetaCacheReadyAtom` settles causes a visible layout jump in
  default `workspace` organize mode (missing project folders, pinned sections, status marks,
  and child-tab effective timestamps until full readiness replaces the tree).
- **Client-side unhydrated archived root deferral (`unhydratedArchivedRoomsAtom` + JS
  50-row archive paging)**: Omitting archived root sessions from `sessionMetaCacheAtom`
  drops recently archived conversations from `home-week` 15-day activity totals, turns
  instant synchronous `/archive` search/sort/grouping into async index passes, restricts
  Archive bulk select-all and mobile "Show Archived" to loaded pages, and hides archived
  session titles from Share Management and machine/project admin views. True O(page) cold
  sidebar and archive reads belong on Flock's native file-level `ordered_target_index`
  (`loro-dev/flock#158`) once `@loro-dev/flock-wasm` and `loro-repo` publish the query API.
- **Derived secondary index inside shared Workspace Meta KV rows**: Workspace Meta
  replicates to every device; writing sorted activity projections as KV rows amplifies
  Streams writes and egress.

## Measurements and verification limits

Measured on Apple M5 Pro (64 GiB RAM) against the 10× synthetic Flock V2 snapshot (85,520
live sessions, 2.57M rows, 58.39 MiB):

- **Single-title live patch latency (Node `v26.14.0`)**: P50 / P95 drops from
  `199.2 / 219.2 ms` to **`3.2 / 4.3 ms`** via 128-bucket copy-on-write updates.
- **Event-loop responsiveness during bootstrap**: Hybrid `MessageChannel` + 32 ms timer
  yielding bounds individual scan slices instead of blocking the event loop continuously for
  `8.88 s`, and `waitForDocMetaCache` eliminates the duplicate full scan from
  `createWorkspaceRuntime`.
- **Session operation target discovery (`readSessionOperationTargets('restore')`)**: Drops
  from `12,102.6 ms` (`repo.listDoc` N+1 scans) to **`1,299.8 ms`** on the 10× snapshot.
- **Remaining startup memory/latency bound**: Because full `SessionMeta` parity keeps all
  archived sessions hydrated in `session-meta-cache.ts`, O(page) cold-open latency and
  archived-row heap elimination wait on adopting native `ordered_target_index` queries from
  an updated `@loro-dev/flock-wasm` release.
