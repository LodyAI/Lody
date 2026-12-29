# Pulse recap samples must merge turns and dampen active-session revalidation

Status: implemented
Translation: current

[中文](2026-12-29-pulse-sampler-turn-merge.zh.md)

## Abstract

The Pulse workspace recap rendered different totals on every render while agents
were running: cumulative hours swung by hundreds of hours in seconds and per-day
intensity cells changed value without any user action. Two mechanisms combined.
The turn sampler invalidated a busy session's cache entry on every `updatedAt`
change, refetched only the trailing 80 turns, and replaced the cached window, so
turns that aged out of the window silently left the sample and their hours
disappeared. Independently, per-day intensity summed raw turn durations, so
thirteen parallel agents over one day reported a 300+ hour day. The sampler now
merges refetched pages into the cache by `turnId` and revalidates active entries
at most every 15 seconds; the recap keys its scan on a `id:status:updatedAt`
fingerprint so cheap scans react to transitions while only stale entries are
refetched. Per-day intensity merges concurrent spans with `mergeIntervals` and
splits turns at midnight, so a day can no longer exceed its wall-clock hours.

## Decision

`use-pulse-sampler.ts` owns the sampling policy:

- `mergeSampledTurns` folds each fetched page into the cached list keyed by
  `turnId`; refreshed copies replace in place, new turns append. The sample grows
  monotonically within a cache entry's lifetime and never shrinks because the
  fetch window slid.
- `sampleEntryStale` treats unchanged entries as fresh, idle-entry changes as
  stale immediately, and busy/waiting entries as stale only after
  `ACTIVE_SAMPLE_FRESH_MS` (15s). The TTL exists because active sessions churn
  `updatedAt` continuously; exact invalidation there means a refetch per render.
- The scan effect keys on a fingerprint of `sessionId:status:updatedAt` for the
  target sessions, not on the array identity and not on the completion `version`
  counter. Either of those restarts in-flight workers on every render or every
  completed fetch, which was the feedback loop behind the flapping.

`buildWorkspacePulse` buckets per-day intensity by splitting each turn span at
midnight boundaries and summing `mergeIntervals` output per day. The KPI
"Agent Hours" headline intentionally stays a concurrency-summed total — it is
labeled as cumulative agent time and feeds the tools/model/waiting split, all of
which are per-agent quantities. Mixing bases inside one number would be worse.

`pulse-screen.tsx` freezes the range start at mount/range change instead of
resolving it against the ticking clock, so sessions do not drift across a moving
boundary and re-enter the candidate set every five seconds.

## Alternatives

- **Full-history backfill instead of merging.** Rejected: the `sessionTurns`
  cursor is an end-relative numeric offset that shifts as turns are appended, so
  backward paging is unreliable, and hydrating thousands of turns for fifty
  sessions costs memory the recap does not need. Merging converges to the same
  coverage for sessions observed long enough, at incremental cost.
- **Larger trailing window (e.g. 500 turns).** Rejected as the fix: it only moves
  the cliff — a session past the cap still loses hours on every refetch, and the
  flapping pattern remains for the longest sessions, which dominate the totals.
- **Wall-clock for the KPI headline too.** Rejected: the headline exists to size
  the tools/model/waiting decomposition, which is inherently per-agent. The day
  view is where users read "how loaded was that day", so that is where
  wall-clock merging belongs.

## Trade-offs and limits

Active-session data can lag up to 15 seconds in the recap, and totals still
increase between TTL-gated refetches — they no longer decrease or oscillate.
Unfinished turns older than the 80-turn fetch window that actually completed keep
an open-ended span (extended to `now`) until they re-enter the window; this
inflates their duration for very long active sessions and self-corrects once the
session settles. Sessions beyond the sample limit (default 50) remain unsampled,
as before, disclosed by the methodology footnote.

## Verification

`packages/components/src/plugins/builtins/pulse/pulse-sampler.test.ts` covers the
merge monotonicity, the staleness matrix, per-day overlap merging (13 parallel
24h spans yield 24h, not 312h), and midnight splitting. `pnpm check` passes.