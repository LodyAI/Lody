---
name: session-sync-debugging
description: Investigate, review or fix Lody Session races and sync failures across Loro and Roost. Use for missing messages, duplicate execution, divergent clients, Stop or Steer races, queue edits and restart recovery. Trace the failure and decide which changes belong in the current PR.
---

# Debug Session timing and sync

**Follow the causes of the failure wherever they lead. Limit the patch to the
requested behavior and risks the change introduces or increases.**

Stay read-only when asked only for an explanation, investigation, audit or
proposal. A question about line count, a challenge to a finding or a request
to consider the whole system does not authorize more edits. Revisit scope
when the goal or evidence changes.

## 1. Define what counts as fixed

In a sentence or two, capture the trigger, prerequisites, required outcome and
what must never happen. Name the adjacent goal most likely to creep in. Use the
existing task context. If the user adds or replaces a goal, update the acceptance
criteria explicitly.

> With writable local control storage and primary history, Stop must cancel the
> active execution and release its slot even if a Roost index rebuild never
> finishes. A stale request must leave the next execution alone. Improving
> history paging speed is out of scope.

Identify the base and candidate revisions. Compare a stacked PR with its direct
parent first, then the integrated stack with the target branch. On a repeat
review, keep the last reviewed revision too. A newly discovered failure may
predate the latest changes.

## 2. Decide how far to investigate

Start with the shortest failing sequence. Identify the actual client, host and
history backend. Follow the [repository rules](../../../AGENTS.md) to the
relevant Specs, module contracts and implementation. Trace three kinds of
dependencies.

- **Who can change the decision?** Find competing writers, cancellation paths
  and recovery workers. Distinguish the message, content revision, operation,
  execution and current reply. A legacy queue edit can keep both the row ID
  and the turn ID while changing the body.
- **Who relies on it?** Follow execution, display, cleanup, reporting and
  retries. A Steer receipt of `applied` proves acceptance. Execution can still
  fail. Check that live settlement, restart recovery and the caller reading
  the result all preserve that distinction.
- **Who can block progress?** Mark waits, transaction boundaries and locks held
  across them. Stop may never read the index but still need a lock held by an
  edit-and-resend operation waiting for the rebuild.

For each decision, identify its owner, the point at which it takes effect and
the evidence that survives restart. Establish which orderings the protocol
allows among sending, admission, persistence, receipt delivery and UI updates.

Stop following a path once it cannot affect the requested outcome and the
patch cannot affect its behavior, timing or access to shared resources.
Sharing a file or history backend alone gives no reason to investigate further.

## 3. Decide what belongs in the patch

> **For each proposed change, imagine keeping the rest of the fix and
> omitting just that change. Which sequence of events would break an
> acceptance criterion or leave a regression?**

Before editing, explain the original failure with a minimal counterexample.
Compare the same input and controlled event order on the base and candidate.
If the patch makes a new interleaving possible, identify what previously
prevented it. Use an isolated comparison without resetting the user's checkout.

| Evidence                                                     | Action in this PR                                            |
| ------------------------------------------------------------ | ------------------------------------------------------------ |
| An old defect blocks the goal                                | Fix it and name the criterion it breaks.                     |
| New failure, wider exposure, greater harm or harder recovery | Remove the added risk. Try narrowing the patch first.        |
| Unchanged old defect outside the acceptance criteria         | Report significant findings separately. Leave the fix out.   |
| Suspected cause or mismatched test conditions                | Test what could change the decision. State any evidence gap. |

In the Stop example, fix the lock contention even if it predates the PR.
Report a queue cleanup bug that drops an edit separately if it cannot affect
Stop and the patch leaves its trigger and impact unchanged.

Assess severity and attribution separately. Apply the [P0/P1 review rules](../../../.github/codex-review.md).
Attribute a risk introduced by a parent PR to that parent and explain its impact
on the integrated stack. Filing an issue or opening a PR requires authorization.

Check whether the proposed solution creates its own requirements. Before adding
a protocol, a second copy of state or a client migration, compare a fix at the
existing decision point under the same correctness criteria. If the product
behavior must change, explain the trade-off for the user to decide.

## 4. Test the assumption behind the race

Fix the shared faulty assumption where the owner makes the decision. Recheck
mutable identity and state at commit. Use durable evidence to recover only the
missing steps. A lost receipt alone cannot justify executing the request again.

Choose only the orderings that distinguish a correct fix from a plausible
broken one for the decision at hand.

- **Stop during handoff.** Two Steers move one execution from reply A to B to C.
  Once the host accepts Stop(B), it must signal the execution it captured even
  if the receipt arrives after C is published. In a separate run, a new Stop(B)
  first arriving after C is published must leave C alone.
- **Edit during send.** Select v1 and deliver an edit v2 with the same ID
  before submission, then in a separate run after submission but before
  cleanup. A stale click must never send v2. Reopen and check that the unsent
  edit is recoverable.
- **Competing clients.** Race Send against Steer for one queue revision.
  Run once with Send winning and once with Steer winning. Check what the Agent
  executed, what both devices show and which drafts remain. The losing client
  should recognize the winner's outcome without claiming its own action succeeded.
- **Interrupted recovery.** Interrupt before a write and after commit but
  before acknowledgement. If recovery writes in stages, restart again between
  those writes. Check for lost work and replay.
- **Failure isolation.** Keep the dependency blocked while asserting that
  cancellation, release or independent work makes the required progress.

Use synthetic data and explicit signals to control ordering. Keep the shortest
counterexample in the owning behavioral suite. A test for the original defect
should fail on the base and pass after repair. For a regression during the fix,
look for a pass on the base, a failure on the intermediate revision and a pass
on the final one. Inspect persisted state and user-visible outcomes. Identify
test doubles and unverified paths.

Consult [failure containment](../../../.agents/docs/failure-containment.md) for
retry, release, fencing and readiness. For Inbox models, consult
[verify-session-execution](../../../.agents/skills/verify-session-execution/SKILL.md).
First check that the model can express the failure. A model starting with a
bound reply cannot test the gap before binding.

## 5. Reassess and stop

Keep confirmed counterexamples across reviews. Identify which assumptions the
latest diff changes, then check the whole PR against the original base. If a
second example exposes the same mistaken assumption, revisit its readers and
writers before adding another special case.

Finish when the agreed goals hold, the patch's new or increased risks are
addressed and required checks are complete. Name any criterion that still
lacks evidence. Independent pre-existing defects keep their separate scope.

Report the fix, the ordering that demonstrates it and why any significant
findings remain separate. For an investigation, give the evidence and conclusion.
