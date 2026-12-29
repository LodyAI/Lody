# Validate the queued commit and plan test runners once

Status: implemented
Translation: current

English | [中文](2026-12-05-merge-queue-ci.zh.md)

## Abstract

Pull-request checks can pass on a narrower test scope or an older base while
main still breaks after merge. CI validates GitHub's queued combination with
full required checks, and allocates only the affected test runners on ordinary
ready PRs. Drafts keep static checks and do not allocate test runners. The
active queue replaces full required checks on main pushes, while main keeps
native and browser coverage outside the queue.

## Evidence and decision

- On 2026-12-04 19:30–2026-12-05 03:40 UTC, a sample of 1,000 workflow runs and
  approximately 2,200 jobs included 139 PR CI runs and 25 main CI runs. Checkout,
  setup and install cost about 66 seconds per test group, plus roughly 15 seconds
  for CLI adapter preparation. A group stopped after checkout and planning
  10–18% of the time, even though it needed a runner. Linux test-group queue
  time at p90 was 6–8 minutes.
- Since November 21, 69 of 488 completed main CI runs failed (14%). Seven sampled
  failures had green required PR-head checks. The sample does not distinguish base
  drift from affected or related-test misses. Full checks on the queued combination
  address both mechanisms before merge. Once the queue is enforced, repeating those
  same required checks on main adds work but no new integration coverage. Ready
  PRs still run affected checks. Drafts defer tests until `ready_for_review`; the
  required `Tests` name still reports a conclusion and the queue always runs full.
- Plan once and fail open to all six groups. Static checks start independently.
  On `merge_group`, only strict docs-only diffs against `merge_group.base_sha`
  may skip tests and static typecheck/lint; any code, test, config, site-docs
  content, or unreadable diff runs full checks.
  The [test-group and pnpm cache decision](2026-09-26-ci-test-groups-and-pnpm-store-cache.md)
  still explains why combining the CPU-bound shards on one runner is slower.
  Strict up-to-date branch checks would also retest against the current base, but
  would make authors update and rerun after other PRs land. The queue owns that work.
- The 141 desktop gate runs in the sampled window produced only six desktop runs.
  A cheap event filter passes any plausible opt-in, leaving the gate's precise
  decision and the existing edit and label behavior intact. In the same sample the
  advisory browser suite took 6.5 minutes at p50, and downloading browsers took
  36–81 seconds. Drafts and queued commits do not need that advisory job, and
  matching browser versions reuse downloads.

## Verification

[Planner behavior tests](../../../../.github/scripts/run-ci-tests.test.mjs) cover full,
affected, empty and malformed scopes. Queue success and cache gains need hosted
evidence after rollout. The separate
[specialist acceptance decision](2026-11-05-pr-ci-specialist-acceptance.md) retains
the manual and daily suites.
