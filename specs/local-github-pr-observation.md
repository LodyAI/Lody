# Local GitHub PR observation

Status: draft
Translation: current

[中文](local-github-pr-observation.zh.md)

A local Git project with a GitHub remote can show its conversation's PR and CI
summary using credentials available on its machine. It does not need a Lody
cloud account, GitHub App installation, or product-cloud repository registration.
A remote identifies the repository; only a successful GitHub query establishes
read access. A folder without a GitHub remote still supports local branch display.

## Responsibilities

Creation records the repository identified by the shared Git remote resolver.
Activating or explicitly refreshing an existing local workspace fills a missing
repository identity after observing its runtime branch. This does not replace an
already-recorded repository or change the local project's identity.

The machine's existing PR reconciler handles discovery, status, CI summary,
quotas, retry and polling cadence. It uses the managed credential when available,
otherwise local `gh` authentication for github.com. Local credentials stay on the
machine. Missing credentials are retried, and credential changes are observed
without restarting. Inability to query `/user` does not rule out PR access;
unidentified credentials share a conservative quota bucket.

Successful exact-branch GitHub observations are published into owner session
metadata in both local and hosted workspaces. Hosted webhook association is a
separate effect: rejection or transport failure must not hide a verified PR or
leave Create PR available. Retry association under the existing polling gates;
only successful association and publication commit a discovery success stamp.
The hosted client additionally cools down failed association requests per workspace
and repository across callers. Permission rejection waits 15 minutes; transient
failures back off from one minute up to 15 minutes. This gate neither blocks GitHub
observation/publication nor confirms a skipped association. Before exhaustion, a later eligible call
rechecks access; no timer replays an old request. Six consecutive failures exhaust
the shared workspace/repository budget. Further association calls return unconfirmed
without network I/O, and one actionable error is logged. Success before exhaustion
resets the budget. After exhaustion, fix access in Settings > Projects > GitHub connection and restart
the machine's Lody background agent to recreate the client and retry; re-login alone
does not establish repository linkage. The PR identity error explains this path.
Tracking is bounded to 256 outstanding repository gates, including in-flight calls.
A full tracker refuses new repository requests rather than evicting an exhausted
gate; an existing successful association frees its slot.
An older discovery fingerprint must not suppress this retry after a terminal PR
is published. Successful associations are remembered for the workspace runtime;
after restart, eligible discoveries can idempotently re-establish them.
Missing authentication, inaccessible repositories and failed queries
never invent a PR or erase a previously successful observation. Login and access
changes take effect at a subsequent eligible polling attempt, respecting cooldowns
and exhaustion. GitHub observation remains independent of this hosted linkage budget.

Automatic branch discovery is conservative because a branch name alone is not
evidence that a session authored a PR. It never creates a new association from a
merged or closed discovery candidate. For a new association, branch polling accepts
only a candidate whose head repository is the polled repository; an unproven fork
head is left to explicit links. Branch-name-only polling does not associate a
checkout whose runtime branch is the target repository's default branch; explicit
links remain the mechanism for intentional exceptions there. When turn-end detection
can resolve the branch's Git push target, the PR head repository must match that
target before hosted linkage. Same-repository default-branch checkouts are skipped in
turn-end detection, while a verified distinct fork head remains eligible for
legitimate fork-to-upstream linkage.

## Association and lifecycle ownership

The owning machine reconciler alone maintains associated PR membership and order.
Hosted association establishes webhook linkage; it MUST NOT replace the session's
association list. Renderers MUST NOT persist lists captured during detail reads.

Lifecycle observations are independent per canonical repository-qualified PR URL
and source. Machine reads and hosted webhooks MUST preserve each other's records.
Readers resolve the greatest GitHub update revision, falling back to the legacy
association status when no observation exists. For equal revisions, a machine
live read wins a webhook tie; ambiguous webhook-only ties converge deterministically.
GitHub's second-resolution timestamp cannot establish ordering within that second.
Later provider revisions supersede either source, including reopening a closed PR.
Receipt time MUST NOT make an older provider revision authoritative.

An observation MUST NOT create an association or revive a deleted session.
Unassociated observations remain invisible. Retention is bounded to source registers
per observed PR for the session's lifetime, not a growing event history.
Machine-offline hosted observations continue to update new clients' summaries.
Old clients read the compatibility array and may wait for the machine to refresh it;
all active clients must upgrade to remove legacy renderer list writers.

The desktop reads the same metadata for local and hosted projects. Without hosted
GitHub integration, PR links open GitHub in the browser; detailed checks, review
and mutation APIs are not enabled by local summary access. In hosted PR views, an unconfirmed association must not block reading a public
repository: successful anonymous GitHub metadata establishes read access, without
granting authenticated access or enabling mutations. A known numeric repository ID
remains binding. Public reads stay separate from authenticated caches and tokens.
When neither hosted nor public detail reads succeed, a recorded PR keeps
a recoverable presentation with its GitHub link rather than a bare failure, and
mutation affordances require both loaded details and confirmed hosted identity. Branch observation is
event-driven; PR discovery and status use bounded background polling, not a new
polling loop per view. Product-cloud requests remain forbidden in local mode.

## Explicit links

A Session can also hold pull requests that branch discovery cannot see, such as
one its agent created from another directory, branch or fork. Link records are
intent, kept per canonical PR URL: linked or unlinked, who wrote it, and when. A
user can unlink a PR from the renderer; linking needs no user step. The machine writes
records reported by the managed `gh` shim for the Session whose host-issued credential context made
the request, never one named by the child process. A child Tab's PR belongs to its
owner Session.

A link becomes an association only after the provider returns that PR; the
reconciler then appends it like a discovered PR. A PR the provider cannot read stays
listed with a reason and never becomes an association. An unlinked URL is hidden by
every reader and branch discovery never adds it back; a later link wins. PR identity
is provider-neutral; only GitHub is supported, and other URLs are refused as not yet
supported. Linking never changes the Session's working directory or branch state.

## Evidence

- [Reconciler boundaries](../apps/cli/src/lib/pr-poller/AGENTS.md)
- [Workspace Git observer](../apps/cli/src/session/workspace-git-service.ts)
- [Turn-end PR detector](../apps/cli/src/lib/pr-detector.ts)
- [Decision](../.agents/notes/implemented/feature/2026-09-24-local-github-pr-observation.md)
- [Hosted publication correction](../.agents/notes/implemented/bug-fix/2026-10-01-pr-observation-association.md)
- [Explicit links decision](../.agents/notes/implemented/feature/2026-11-21-session-explicit-pr-links.md)
