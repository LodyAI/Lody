---
name: failure-containment-review
description: Review Lody PRs or local changes for lifecycle failures that block independent work, lose recovery state or allow unsafe reuse. Use for teardown, retry, fencing, readiness, transport and shared resource ownership.
---

# Review failure containment

Use the [failure containment guide](../../../.agents/docs/failure-containment.md)
for the resource contract and the [review rules](../../../.github/codex-review.md)
for severity. Keep the review read-only.

## Trace a changed failure path

Record the requested base and reviewed revision. For local work include staged,
unstaged and relevant untracked files. If a base is unavailable, say which
comparison remains unverified.

Start at a changed wait, catch, release, retry, fence or cache write. Pick a
realistic trigger such as SQLite contention, a quota failure, a lost connection
or an absent peer. Compare the same failure on the base. Inspect the lower
owner's guarantees after partial failure, then follow callers to the visible
outcome. A reference count alone cannot establish safe reuse or persistence.

| Question                  | What to trace                                                                                                               |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Who sees the failure?     | Follow a new rejection through facades, awaited callers and background cleanup. What happens if diagnostics fail too?       |
| What can still finish?    | Check independent cleanup and bounded termination on quit, sign-out and deletion under persistent failure.                  |
| Who owns unresolved work? | Trace raw I/O after a waiter times out. Can a cached rejection block the only retry? Identify retention and release bounds. |
| Is reuse safe?            | Check whether concurrent callers adopt the retained Repo or join its close. Look for unconfirmed results cached as success. |

For example, if a flush fails during quit, trace both the remaining disposals
and the last copy of unsaved work. Continuing disposal can destroy recovery
state. Stopping every disposal can prevent termination. Identify which resources
actually depend on the failed flush and who reports unconfirmed persistence.

## Decide what to report

Report [P0/P1 findings](../../../AGENTS.md#code-review-rules) with a source
location, trigger, change from the base, user impact and smallest safe remedy.
Mark unverified owner behavior as conditional. Exclude unchanged defects and
fences required to prevent unsafe overlap.

When a design review asks about scope, look for unused exports, superseded
implementations and facades mirroring owner state. Use the
[migration sizing guide](../../../.agents/docs/cli-effect-ts.md#small-migrations-during-feature-and-fix-work)
to identify independent units. Complexity alone does not justify a P0/P1 finding.

For a delegated review, pass the actual scope and revisions with this prompt.

> Review `<scope>` at `<revision>` against `<base>` using `failure-containment-review`.
> Trace ordinary failure through callers and check the lower owner's guarantees.
> Report only new or worsened P0/P1 outcomes with evidence. Leave files unchanged.
