# Atomic Roost content checkpoints

Status: implemented
Translation: current

[中文](2026-10-22-roost-atomic-content-checkpoints.zh.md)

## Abstract

A common text append used to commit four SQLite transactions: content/receipts,
binding progress, publication progress and goal projection. A Native conditional
derived-index group commits them together, but only when the SDK proves a settled
published-body edit and Native proves the entire actual event interval belongs to
this batch. Every other case keeps full catch-up and ordinary goal persistence. In
the measured workloads append p95 fell by 49% and 22%, which still does not beat Loro
on long conversations.

## Decision

The SDK owns private progress formats, binding/member validation and publication
wait dependencies. Lody supplies ordinary receipts plus a separately staged goal
projection. Staging does not mutate live goal state; only a confirmed exact
`derivedIndexesApplied` result can suppress its later separate index transaction.
metadataAttached is not that proof. Publication still verifies all actual
events and reloads on foreign or uncertain work. Unknown goals, non-body commands,
seals, pending waiters and remote events retain the existing recovery paths.

The owner requires the matching Native capability explicitly. There are no backward
storage readers, migration, weakened sync/signatures, receipt pruning or deferred
durability. The lifecycle ownership boundary is intact; an Effect migration would not
help this small pure/Native-boundary change.

The [published head](2026-10-23-roost-native-publication-boundary.md) later joined the
same transaction.

Goal staging and installed updates share one pure reducer. A private cloned goal
snapshot and original host identity fence later write elision; numeric cursor
coincidence across generation handles cannot certify it. The SDK also owns the
write/options bytes before its first await. None of these checks turn unknown
or foreign work into success.

100 small appends produce 100 Native writeBatch transactions (previously 200
writeBatch + 200 index compare/write), 1300 index reads (2200 before), and 500 event
reads (800 before). All 100 include the SDK progress and application goal group.
The independent Loro control-document persistence was unchanged. This trace
is not a timing comparison.


## Measurement

Companion API: [Roost #25](https://github.com/loro-dev/roost/pull/25). Linux, 10
write/reopen/paging workloads, two Roost trials per variant in
before/after/after/before order and one Loro reference per workload. Both use SQLite
WAL/FULL and a per-action persistence barrier. Complete business content digests
agree with Loro and complete reopen digests agree with each write.

| Workload | Before append p95 | After append p95 | Durable Loro p95 |
| --- | ---: | ---: | ---: |
| 100 rounds / 200 messages / 2000 x 256B appends; 16 KiB tool/assistant | 25.70 ms | 13.16 ms | 4.00 ms |
| Single reply, 1000 x 1 KiB appends + 16 KiB tool | 33.09 ms | 25.88 ms | 13.55 ms |

Append elapsed totals are 35.43→19.41s / Loro 5.08s for the many-message case,
and 23.89→16.94s / Loro 8.45s for the single reply. Append CPU is 17.03→12.97s
and 17.65→15.04s respectively. This reduces p95 by 49% / 22%; it does not achieve
the long-conversation goal of outperforming Loro. Many-message creation p95 is
109.45→105.04ms vs Loro 4.63ms; total paging is 0.621→0.541s vs 0.049s.
Combined SQLite bytes and whole-process RSS do not improve. No network-round-trip
speedup or Roost-exclusive memory claim follows from these local measurements.

A new main-thread-only V8 profile after the atomic cut uses the same synthetic
1000 x 1 KiB reply, with interleaved consumer readChanges disabled. It is a local
Mac diagnostic, not the Linux comparison: 3.69s sampled interval, 1000 append
operations, full content/retry verification retained. By self samples (not
inclusive stack sums), roost-content-patches.ts is 13.72%, roost-node-session.ts
10.28%, GC 7.25%, Node js_transferable 3.51%, idle 26.30%. The largest named
application functions include stageRoostTextAppends and its diff walk. This
confirms growing-body staging/diff/copy work remains; it does not attribute the
whole remaining gap or the separate new-message/paging cost to those functions.


## Verification

`roost-history-local-writes.test.ts`, `roost-history-local-owner.test.ts` and the
`roost-session-backend-contract*.test.ts` suites under `apps/cli/tests/` use real
Native SQLite. They cover a text/receipt/active-goal commit that survives a lost
reply, is not appended twice on retry or reopen and still blocks removal of the active
goal, and an applied atomic group followed by a peer changing an older goal, where
publication reloads and keeps the peer's goal.

Consumer: [Lody #1811](https://github.com/LodyAI/Lody/pull/1811). Network behavior and
Roost-exclusive memory were not measured.
