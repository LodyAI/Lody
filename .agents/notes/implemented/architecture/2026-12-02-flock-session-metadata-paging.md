# Defer archived root metadata and page sidebar and archive reads from Flock

Status: implemented
Translation: current
PR: https://github.com/LodyAI/Lody/pull/3680
Language: [中文](2026-12-02-flock-session-metadata-paging.zh.md)

## Abstract

Large workspaces decoded every `m` and `e` row in the Workspace Meta Flock at startup,
copied the whole `sessionMetaCacheAtom` map on each live patch, and scanned all sessions
through `repo.listDoc` for operation target discovery. On a 10× synthetic snapshot
(85,520 live sessions, 2.57M Flock rows, 58.39 MiB, 78.11% archived), startup blocked
the event loop for 8.88 s and peaked at 1,607.9 MiB JS heap, while single-title updates
cost 199 ms median. Startup now yields across composite-key ranges, surfaces bounded
sidebar preview candidates before full readiness (from local plaintext hints when warm
or directly from Flock scalars on cold and E2EE opens), hydrates only active sessions
and archived child tabs into 128 hash buckets, and keeps archived root sessions in a
disjoint `roomId -> userId | null` map for exact quota counts and 50-row paged archive
hydration. On the same 10× snapshot, startup peak JS heap drops to 185.1 MiB, longest
event-loop gap drops to 36.8 ms, live patches drop to 3.2 ms median, and operation
target discovery drops from 12.1 s to 1.30 s without adding derived indexes to shared
Workspace Meta.

## Problem

- **Full-store eager hydration**: `docMetaSubscriptionAtom` materialized raw CRDT metadata
  for all 85,520 sessions before rendering any sidebar row, even though 65,850 of them
  were archived root sessions (`steerOperationLedger`, `diffStats`, and prompt fields
  account for ~1.72M `m` rows).
- **Whole-map Jotai copies and broad sharing subscriptions**: Every `doc-metadata` watch
  event cloned the full `Record<string, SessionMeta>` and re-evaluated whole-list
  projections, including `useSessionSharing` and `ChatLanding` scalar checks.
- **`repo.listDoc` N+1 target discovery**: `readSessionOperationTargets` called
  `repo.listDoc({ prefix: 'session-' })`, issuing one `metaFlock.scan` per session and
  retaining every decoded record inside `loro-repo`'s `LazyMetadataCache`.

## Decision

- **Yielded active-only bootstrap and 128-bucket cache**: `scanActiveDocMetaBootstrap`
  scans `e` across prefix boundaries with a hybrid `MessageChannel` + periodic 32 ms
  `setTimeout` yielder, reads scalar fields via `flock.get` in sorted `docId` order so
  `flock-wasm`'s 32 MiB decoded block cache stays warm, hydrates machines, agent configs,
  active sessions, and archived child tabs into 128 buckets in `session-meta-cache.ts`,
  and records archived root sessions in `unhydratedArchivedRoomsAtom`.
- **Disjoint count, demand hydration, and live transitions**: `unhydratedArchivedRoomsAtom`
  is kept strictly disjoint from hydrated buckets across replacements, patches, and
  deletions. `visibleSessionCountAtom` sums hydrated buckets, unhydrated archived rooms,
  and unsaved pending placeholders so billable quota counts remain exact. Mounting
  `sessionMetaAtomFamily` for an unhydrated room triggers single-room hydration via
  `repo.getDocMeta` while keeping `sessionMetaCacheSettledAtomFamily` `false` until
  settled; local restore writes (`isArchived: false`) synchronously hydrate and promote
  the session.
- **Cold, warm, and E2EE sidebar preview without extra controls**: Plaintext runtimes
  persist up to 200 candidate IDs in `lody:sidebar-session-index:v1:`; cold plaintext,
  local, and verified E2EE runtimes share Stage 1 of `scanActiveDocMetaBootstrap` via
  `readColdSidebarSessionCandidates` (folding child-tab activity into root sessions) and
  never write E2EE IDs to `localStorage`. The preview validates visibility against fresh
  `repo.getDocMeta` reads, renders at most 20 items without an extra "Show more" button,
  and hands back to normal sidebar sections once `docMetaCacheReadyAtom` settles.
- **Validate-then-count archive paging and scalar landing counts**: `ArchiveView` uses
  `usePagedArchivedSessions` (`ARCHIVE_SESSION_PAGE_SIZE = 50`) backed by
  `archive-session-index.ts` (`lody:archive-session-index:v1:` for plaintext only;
  in-memory `WeakMap` index for E2EE). Candidates are hydrated and ACL-checked page by
  page (`validate-then-count`), with title/project fields read lazily only when sorting
  by title, grouping by project, or searching. `ChatLanding` uses scalar
  `useArchivedSessionSummaryCounts` and enables paged archive hydration only when the
  mobile archive toggle is open.
- **Direct Flock snapshot target discovery**: `readSessionOperationTargets` scans `['e',
  'session-'..'session.']` and scalar relation fields (`parentSessionId`,
  `openedBySessionId`, `isArchived`, honoring legacy 2-key `['m', docId]` rows and field
  tombstones via `getEntry`) from one synchronous Flock snapshot, hydrating full
  `SessionMeta` only for the matched target tree and falling back to `repo.listDoc` when
  `getMeta` is absent.

## Alternatives rejected

- **Derived secondary index or boot projection inside shared Workspace Meta Flock**:
  Workspace Meta replicates to every device; writing sorted activity projections there
  amplifies Streams writes and egress, and `@loro-dev/flock-wasm@0.5.0` / `loro-repo@0.29.2`
  neither expose JS `createIndex`/`query` nor preserve table-local secondary indexes
  across incremental V2 exports and compaction.
- **Hydrating active sessions in descending activity-timestamp order**: Random `docId`
  probes across a 58.39 MiB V2 file thrash the 32 MiB Wasm decoded block cache (~9.0 s
  vs ~2.9 s in lexicographical `docId` order).
- **Persisting encrypted session IDs in `localStorage` hints**: Rejected to preserve the
  plaintext-free browser storage boundary for E2EE workspaces.

## Measurements and verification limits

Measured on Apple M5 Pro (64 GiB RAM) against synthetic V2 snapshots (`1×` = 8,552
sessions / 5.71 MiB, `5×` = 42,760 / 28.88 MiB, `10×` = 85,520 / 58.39 MiB):

- **Node `v26.14.0` A/B (`10×`, opened Flock to ready)**: Boot `8,878.5 ms → 6,474.1 ms`;
  Flock scan `8,150.4 ms → 3,644.4 ms`; longest event-loop block `8,878.5 ms → 36.8 ms`;
  peak JS heap `1,607.9 MiB → 185.1 MiB`; live patch P50/P95 `199.2/219.2 ms → 3.2/4.3 ms`;
  active order SHA-256 (`f36ddd18404c1f9c`) and exact count (`85,520`) unchanged.
- **Electron `44.9.3` (Chromium 152 / V8 15.2 + IndexedDB + Wasm, `1× / 5× / 10×`)**:
  Cold sidebar top-20 from start `328.1 / 1,807.9 / 4,892.9 ms`; warm sidebar top-20
  after Repo open `11.3 / 17.6 / 16.5 ms`; archive cold Page 1 `331.1 / 2,423.7 / 5,393.2 ms`,
  cold Page 2 `54.4 / 77.0 / 95.0 ms`, warm Page 1 `40.9 / 56.0 / 70.3 ms`; ready JS
  heap `150.3 / 193.9 / 241.1 MiB`; Wasm linear memory `35.6 / 76.4 / 112.3 MiB`.
- **iOS `26.5` Simulator (`iPhone 17 Pro` WKWebView / JSC + IndexedDB + Wasm, `1× / 5× / 10×`)**:
  Cold sidebar top-20 from start `446 / 2,112 / 5,637 ms`; warm after Repo open
  `25 / 24 / 27 ms`; archive cold Page 1 `361 / 2,893 / 7,975 ms`, Page 2 `49 / 69 / 112 ms`;
  Wasm linear memory `35.4 / 76.4 / 112.3 MiB` with zero WebContent exits. Simulator uses
  host CPU and virtual memory rather than physical iPhone Jetsam limits, and cold 10×
  first-ever open (~3.2–3.6 s after Repo open) remains bounded by one `e` + active-scalar
  pass until `flock-wasm` exposes file-level `ordered_target_index` queries.
