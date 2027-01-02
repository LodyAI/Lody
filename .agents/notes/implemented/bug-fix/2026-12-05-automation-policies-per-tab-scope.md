# Automation policies bind exactly one Session, including child Tabs

Status: implemented
Translation: current

[中文](2026-12-05-automation-policies-per-tab-scope.zh.md)

## Abstract

Session automation settings (quota recovery, idle compaction, archive after
merge, Auto delivery) were stored per Session but enforced across inconsistent
scopes. Enabling them inside a child Tab did nothing for PR-driven policies —
PR events were scoped only to the owner — while compaction and automation
archive waited on the whole `archive-tree`, so sibling or parent activity
blocked a Tab's own independent work. Settings now bind exactly the Session
they were configured on: PR facts are republished per member Session, readers
resolve linkage through the owner meta, and only containment gates archive and compaction.

## Problem

1. **PR-driven policies never fired for child Tabs.** The PR poller folds
   child Tabs into the owner entry and `observePullRequests` scoped every
   checkpoint and event to `meta.id` of the owner. `internalPolicy` requires
   `event.scope.sessionId === rule.scope.sessionId`, so `archive-after-merge`
   and Auto delivery enabled on a child Tab never saw an event.
2. **Tree-wide settlement cross-contaminated independent Sessions.**
   `session.group.settled` (except Auto delivery) and `authority.archive`
   scanned `archive-tree`, which follows `openedBySessionId`. A busy Session
   merely opened by the tree blocked archive-after-merge, and a busy root or
   sibling Tab blocked a child Tab's own compaction and archiving even though
   the archive action only ever commits containment targets
   (`collectSessionArchiveTargets`).
3. **Owner-held linkage was invisible below the root.** PR links, lifecycle
   and `workspaceDirty`/`workspaceUnpushed` live on the owner meta
   (`turn-post-processing-service.ts`); a child Tab enabling Auto delivery
   found no candidates, and `github.pr.is_merged` read the child meta that
   carries no links.

## Decision

- **Exact per-Session binding is the policy contract.** A rule's scope and
  grants never expand to ancestors or siblings; enabling a setting inside a
  child Tab means that Tab alone. Recovery and compaction were already correct
  per Session because their events are per-Session facts.
- **PR facts are group facts republished per member.** The poller passes the
  owner plus its contained Tabs to `recordObservations`;
  `observePullRequests` writes one checkpoint and event per member Session.
  Duplication is deterministic (`automationIdentity` ids) and checkpoint
  staleness rules dedupe repeat publication. Readers that need linkage or
  workspace publication (`advanceDelivery`, `observeCurrentPr`,
  `configureSessionPolicies`' current-merge admission) resolve them through
  the owner meta when the Session itself carries none, mirroring
  `resolveWorkspaceSessionContext`'s owner fallback.
- **Containment defines the archive barrier.** `session.group.settled`
  always evaluates `contained` (the target Session plus its own Tabs), and
  `authority.archive` scans the same set it mutates: the settle scan, the
  rewrite barriers, and the archived targets are one group. Sessions merely
  opened by the tree are independent work with their own lifecycle and never
  gate or join a neighbor's automation.
- **Completion follows commit.** When the opener leaves Focus, idle descendants
  can reappear as top-level rows. [#5455](https://github.com/LodyAI/Lody/issues/5455)
  addresses this with a reversible Status change after archive. A visible working,
  open-PR or snoozed parent protects its branch. Only local evidence is used,
  so a missed update can leave a row in Focus without delaying archive.
- **Delivery demand folds into owner polling.** `deliveryObservationOwners`
  returns raw rule Session ids; the poller's target builder folds member
  demand into the owner entry because polling enumerates owners.

## Alternatives

- **Cloning PR linkage onto child Tab meta.** Rejected: the owner remains the
  single writer of linkage and lifecycle; copying would create two writable
  copies whose reconciliation has no owner. Publishing per-member events keeps
  one fact writer and only duplicates read-side scope.
- **Keeping tree settlement for archive-after-merge.** Rejected: a Tab that
  finishes the group's PR would wait on unrelated opened Sessions it cannot
  influence, and archiving anything beyond containment would contradict the
  archive operation's own target contract (users are never asked to opt in).

## Validation

- `session-authority.test.ts`: child Tab archives itself alone after merge
  (root and siblings untouched), busy root/opened Session never gates a Tab's
  settle or archive, and owner facts drive Auto delivery enabled on a Tab with
  its continuation queued there.
- `pr-poll-scheduler.test.ts`: observations publish owner-then-members, and a
  child-only delivery enablement raises the owner to the high lane.
- Full `automations`, `workspace` and scheduler suites pass unchanged; the
  existing "opened remote Session" Auto delivery test already encoded
  containment.
