# Incremental projection for the Lody Roost owner

Status: implemented
Translation: current
PRs: https://github.com/LodyAI/Lody/pull/1804, https://github.com/LodyAI/Lody/pull/1806

[中文](2026-10-22-roost-owner-incremental-projection.zh.md)

## Abstract

Lody's Roost integration used to do whole-message work around small native edits: a
CPU diagnostic found repeated JSON encoding/decoding of unchanged window rows and
body conversion merely to build an identity index. The owner now converts only
changed rows, installs certified local text appends without rereading them, and
reuses unchanged sealed decoded bodies within one SDK handle. Native reads stay
authoritative and SDK pagination still owns membership and cursors. These cuts
improve append cost but do not by themselves reach the long-conversation goal.

## Evidence and scope

The same-host Linux long-workload comparison is recorded in
[Roost #22](https://github.com/loro-dev/roost/pull/22). Its v8/v9 comparison uses
identical Lody runtime source and does not attribute the effect of every earlier
Lody optimization. Content cloning, post-commit full-message refresh, and window
reloads already exist in Lody commit cf1ee8dcbd / PR #1329. The patch-write path
added in a4de9a264 / PR #1626 retains that refresh. This establishes provenance of
these specific operations, not absence of every possible historical regression.

A fresh local Mac diagnostic uses the real Lody backend and v9 Native addon,
1000 individual 1 KiB low-repetition appends, a 16 KiB tool result, SQLite WAL/FULL,
and persistence after every action. Main-thread V8 sampling covers the write
stage; interleaved readChanges is disabled to separate consumer reads. Content and
receipt retry assertions are retained. It is a diagnostic, not a before/after
optimization benchmark or a Rust-worker profile.

In that diagnostic, 10.44 seconds of 21.17 seconds of sampled wall time are self
samples in Roost's JSON codec: 49.3% of all samples, 65.9% excluding idle/program.
Inclusive stack groups overlap and must not be summed. The original Native-only
microbenchmark omits Lody's receipts/control/projection work and cannot establish
complete-flow performance. Synthetic profiles and the temporary harness are kept
outside the repository under the existing packed-storage research artifacts.

A second diagnostic has 50 rounds / 100 messages, 200 appends and one 16 KiB
tool result per assistant. Codec self samples are 2.51 seconds of 11.71 seconds,
42.4% excluding idle/program. Both runs verify complete business content and
receipt retries, then verify the same full digest after reopening in a new
process. These identify avoidable work; they do not quantify its removable share
or compare a new implementation with Loro. Whole-message cloning is present but
must not be called the largest CPU cost based on these profiles.

## Decision

1. Identity indexes derive the key from businessId/segmentId directly, without
   converting and validating a body that is then discarded. A refresh retains
   unchanged row projections and converts only changed rows. Native reads, receipts,
   validation boundaries and publication ordering are preserved.
2. An unsealed local edit stages a private projection delta and installs it only when
   Native's returned event interval and ownership evidence certify the exact
   successful transaction. A lost reply, foreign mutation, pending remote work or
   uncertain generation uses authoritative reconstruction; receipt presence alone is
   not sufficient.
3. Branch state, logical count and pagination cursors remain SDK-owned. Lody does not
   duplicate the private branch format to advance a tail append.
4. Common streaming updates use deltas from the semantic reducer with structural
   sharing instead of whole-turn cloning and diffing; the
   [end-to-end mutation note](2026-10-22-roost-end-to-end-incremental-mutations.md)
   completes this. Sending every raw notification as appendText would change behavior
   for fragmented thinking/plan markup, text normalization, tool updates and Unicode
   scalar offsets.

There is no legacy-format reader, migration, receipt pruning, deferred durability or
weaker signature/seal check, and public lossless JSON validation is not disabled.

The trigger is a serialized owner mutation or an external observation. The owner
retains raw Native requests until settlement. Caller cancellation does not make an
uncertain commit safe to repeat. Only committed state is installed, the
revision/checkpoint advances after its matching projection, and uncertain ownership or
coverage invalidates and rebuilds. The
[atomic metadata decision](2026-10-21-roost-atomic-commit-metadata.md) owns persistence.

## First-step results

The owner reuses rows by the exact physical message object and
captures the corresponding decoded window before asynchronous refresh. The
decoded-content shortcut also compares the complete business/segment identity.
Native still supplies the changed authoritative body after each commit; no
transaction, signature, receipt, publication or durability check is removed.
The added real-backend regression mutates an exposed copy, retries a Unicode
notification, interleaves a sealed-row correction through a peer, appends again,
and compares complete history after a new owner opens it.

Linux measurements use one unchanged v9 addon for both Lody variants, WAL/FULL
and a barrier per action. The many-message workload has 100 rounds / 200 messages
/ 2000 appends and 2,220,771 visible JSON bytes. The single-reply workload has
1000 x 1 KiB appends and 1,041,086 visible JSON bytes. Each assistant retains a
16 KiB tool result. Figures are medians of two before/two final-source after
runs; the Loro reference has one run, and the order is not fully alternating.

| Metric | Before | Reused projections | Same-content Loro |
| --- | ---: | ---: | ---: |
| Many-message append p95 | 37.31 ms | 30.01 ms | 3.86 ms |
| Many-message total append time | 61.10 s | 48.97 s | 5.07 s |
| Many-message append CPU | 43.70 s | 29.86 s | 2.39 s |
| Many-message new-message p95 | 341.61 ms | 332.65 ms | 4.56 ms |
| Single-reply append p95 | 131.45 ms | 110.30 ms | 12.30 ms |
| Single-reply total append time | 75.67 s | 64.69 s | 7.80 s |
| Single-reply append CPU | 68.43 s | 57.16 s | 6.73 s |

Append p95 improves by about 19.6% / 16.1%, and append CPU by about 31.7% / 16.5%.
This did not reach the performance goal: at this step new-message cost was still
dominated by the reload path and the full growing reply was still read. There is no demonstrated storage reduction: those
paths and formats are unchanged, and small database-size differences include
random identities/compression. Sampled whole-worker RSS is not Roost-exclusive
memory and is not used as an independent memory-improvement claim.

The first read samples have variable paging tails. Three additional alternating
read pairs pass all 12 process checks, but their per-run page-p95 median is
86.07 -> 94.35 ms and does not justify a no-regression claim. Eight crossover
reads then run each source against each same database: on the baseline database,
median total paging is 764.63 -> 763.29 ms; on the candidate database it is
802.79 -> 860.02 ms. Individual paired differences reverse direction and ranges
overlap substantially. This does not identify a consistent source-code slowdown,
and the small noisy sample does not prove every read path is regression-free.

## Certified local append

Phase timings on the first-step source isolated post-commit refresh as 7.01 s of
9.73 s for 500 x 1 KiB appends; the actual atomic Native commits totaled 0.43 s.
These local diagnostic timings include nested phases and must not be added.
The owner stages text-appending patches against the exact
installed unsealed primary snapshot. It clones private SDK and application
content, applies the already planned append paths, and uses the usual logical
projection and permission overlay. It installs those snapshots only after a
successful Native commit certifies its event interval and the installed window
has not changed. Seals, state records, other operations, uncertain replies,
uncertified intervals and changed windows keep authoritative refresh. No new
interpreter for general Roost edits, storage format or lifecycle is introduced.


## Certified append measurements

Two before/two after Linux runs compared this cut with PR #1804 using the same
v9 addon and SDK. Runs alternate baseline, candidate, candidate, baseline; Loro
is a separate same-content reference. Both workloads retain the 16 KiB tool
output and use SQLite WAL/FULL plus persistence per action. Median single-reply
append p95 is 105.77 -> 37.64 ms (Loro 15.30 ms), total append time 63.41 ->
29.18 s, CPU 56.22 -> 21.23 s. Many-message append p95 is 32.45 -> 26.20 ms
(Loro 4.00 ms), total 50.34 -> 42.80 s, CPU 30.83 -> 24.49 s. The reduction
helps growing replies but did not fix the window
reload: new-message p95 remains 346.22 -> 339.16 ms (Loro 4.79 ms). Do not infer
a gain from the two-sample initial-message metric for the single-reply case.

A separate diagnostic traced 100 small text appends. Per append it
observed 39 indexRead calls, 13 eventsAfter calls, about four index scans and five
write transactions: content+receipt, binding cursor, two publication-progress
commits and goal projection. This diagnostic is not an isolated Linux before/after
result, and overlapping request timings must not be added to wall time. It exposes
SDK catch-up and derived-progress overhead, which the
[atomic checkpoint](2026-10-22-roost-atomic-content-checkpoints.md) then reduced.


## Sealed decoded window reuse

The consumer reuses private decoded primary/segment bodies only within the same
SDK handle and after matching business/segment identity, physical Turn ID, nextSeq,
seal hash and every parent edge. The SDK still supplies branch state, logical
count, completeness and cursors; Lody does not synthesize a tail append. Changed
seals, unsealed rows and new generations decode normally. State and permission
lookups are invalidated/reapplied as before, so caching an immutable primary
cannot suppress a later state correction. Decode each new window once for its
logical projection, comparisons and installed private rows. The SDK's separately
bounded sealed body reuse is [Roost #23](https://github.com/loro-dev/roost/pull/23).

### Sealing an installed primary

The single-primary refresh used to reject a successfully read sealed result
and reload the whole latest window. This is unnecessary when the identity is
already installed and no branch mutation is being handled: sealing changes its
sequence/hash, not branch membership. The refresh keeps the same generation/window
fence and installs the SDK's authoritative single-row result, including its sealed hash.
The enclosing publication still verifies every event and reloads on foreign or
uncertain work. Membership changes and missing/outside-window rows keep full
SDK-owned paging.


### Linux attribution

Same-content durable Linux runs (WAL/FULL, per-action acknowledgment, two Roost
trials per configuration, 100 rounds / 200 messages / 2000 appends of 256 bytes,
16 KiB synthetic tool result per assistant) isolate the combined cuts:

| Configuration | Append p95 ms | New message p95 ms | Append CPU seconds |
| --- | ---: | ---: | ---: |
| #1804 / original SDK | 29.87 | 347.95 | 30.78 |
| Certified text + decoded reuse + SDK body cache only | 26.88 | 148.27 | 25.56 |
| Above + SDK settled/progress shortcut | 21.98 | 137.21 | 17.25 |
| Above + final single-primary seal refresh | 23.43 | 115.89 | 17.09 |
| Durable same-content Loro reference (one trial) | 4.85 | 6.03 | 2.43 |

The seal cut improves the measured message boundary, not steady append p95; the
latter varies between trials. Do not attribute all combined gains to this Lody
PR. The main matrix's single 1000 x 1 KiB reply improves append p95 from 112.41 to
33.97 ms, vs Loro 14.86 ms; the final seal ablation only reruns the many-message
case. Many-message reopen/paging stayed worse than Loro (0.970s tail / 0.684s paging
vs 0.467s / 0.041s).

## Verification

`apps/cli/tests/roost-history-local-writes.test.ts`, `roost-history-local-owner.test.ts`,
`roost-history-local-branch.test.ts` and `roost-session-backend-contract*.test.ts` use real
Native SQLite. They cover caller isolation from internal caches, retries of a Unicode
notification, a sealed-row correction through a peer, stale snapshots, lost replies,
sealing while window rereads are unavailable, a peer branch append during the seal, and
full reopened equality.
