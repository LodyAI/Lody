# Stopping and settling a turn during a Roost index failure

Status: implemented
Type: architecture
Translation: current

[中文](2026-12-30-roost-turn-control-isolation.zh.md)

## Abstract

A single assistant reply can generate thousands of tool lookup keys. An oversized
or stalled rebuild used to block Stop and the writes that end a turn, leaving
a running indicator even when the Agent never started. The execution owner and
local Inbox now decide the outcome, and Roost settles the bound records by ID.
This works while optional indexes are unavailable, provided local control storage,
the authoritative records and their publication path still work.

## Why the split matters

[Scalar dispatch](2026-10-22-roost-dispatch-scalar-projection.md) avoids reading
all bodies before every prompt. [Inspection](2026-10-31-roost-selective-history-reads.md)
needs many more fields. When both shared one completion marker, an interrupted
tool index build removed access to pending identities. Even point writes waited
behind the same rebuild on the owner queue. Splitting a large write fixes the
size error alone. A timeout on the reader still leaves its writer occupied.

Each projection has its own tables and complete marker. Version 3 requires
rebuilding an older marker from authoritative members. A unique build token
guards clearing, population and final publication. Every batch counts physical
keys, including its marker. Verified bounded updates can join the content write.
Further index maintenance is bounded and asynchronous. Reads and rebuilds run
outside the writer queue, rechecking generation and cursor before returning.
A stale worker cannot certify a replacement build. A failed projection may delay
its own queries and discovery of the next prompt.

A read outside the writer can still prevent Stop if it holds the session
rewrite lease. Queue promotion reads the projection first and validates the
draft and its Stop status under the lease. Edit and resend also inspects the
index before acquiring the lease. Inside it, the editor rechecks the goal,
latest input and preceding boundary (including agent switches) from primary
records. The writer validates membership again at commit. Interrupted encrypted
claims use primary history pages to find completion evidence under the lease.

## Where Stop takes effect

[Session admission](../../../../specs/session-orchestration.md#idempotent-message-consumption)
orders Inbox Stop, fresh admission and transport submission. Stop snapshots
known pending identities and the local history generation and cursor inside the
gate. One SQLite transaction checks the execution, records the request ID,
pauses the queue and invalidates earlier pending work. The Agent signal and
[bounded cleanup](../bug-fix/2026-10-17-turn-release-survives-failure-handling.md)
use the live handle. Mirroring draft state can follow. The watcher acknowledges
only the applied marker. Stop and repair share backoff logic. Each retains its
own next read independently of dispatch.

An earlier host may have left no binding to repair. A pause alone cannot
acknowledge Stop while the rewrite lease prevents checking the orphan reply.
The watcher retries the same request and target. A newer shared release from
Rust supersedes the Node target without changing the saved Stop boundary.

For a newly discovered identity the owner checks its primary creation against
the saved cursor, including a retained generation when a branch changes. Admission
rechecks the request ID. An earlier input stays canceled after a fresh one
resumes the queue. An input never observed on this owner before Stop has no
global ordering guarantee. Establishing that order would require evidence from
the sending device.

## Deciding once and repairing history

The Inbox binds an execution to its input, assistant and history generation.
Steer can move the visible pair while retaining the execution ID. Submission is
recorded at the transport fence. The first decision fixes the terminal status
and end time. Ambiguous transport failure records `delivery_unknown` and prevents
automatic replay. A later Stop can still pause pending work. Diagnostic release
receipts can be absent after a successful release. They cannot distinguish
an answered input from an uncertain submission. An automatic batch has no
authority over a direct human turn. The existing Inbox transaction therefore
owns the small binding and verdict, independent of those records.

[Live completion and repair](../../../../apps/cli/src/session/turn-settlement.ts)
check the primary input inside the Roost writer. A terminal input keeps its
verdict and cancellation reason even if the Inbox recorded a different outcome.
In that case the writer skips the competing update and failure notice. A lost
acknowledgement cannot turn the conflict into a missing input. The retained
verdict determines the failure pointer. An older completion cannot clear a
successor's claim or mark that session idle. A queued activation alone does not
transfer ownership. ACP still flushes and finishes a live reply.

After release, on a watcher wake or on restart, the owner retries terminal work
under the rewrite lease without sending another prompt. It checks the generation,
roles, input link and existing terminal evidence before patching missing fields.
Only matching processing metadata retires. A terminal input alone cannot
confirm that the reply is finished. Repair closes a verified unfinished reply
even when the input already had a different verdict. If either record arrives
late, repair settles the other when authorized and retains the decision.
Dispatch checks for that decision again after reading history. A late input
cannot be marked missing or failed merely because its execution already ended.

An applied Steer records provider acceptance. Its execution can still fail
or be canceled. While an Inbox decision awaits repair, only the bound pair
can establish its outcome. Repair keeps the delivery marker on a late input,
records the observed verdict and clears the transient status before
acknowledgment. A released binding without a verdict stays interruptible.
A superseded binding cannot assign a verdict to its replacement.

The [Operation coordinator](../../../../apps/cli/src/orchestration/coordinator-workflow.ts)
can read between the two terminal writes. A finished reply alone cannot
establish success while its input still awaits repair. Progress cards and
results check the Steer ledger after each terminal reply and require a
handled Roost input at every completed hop. Clock skew can sort the reply
before its input. If no following reply matches, readers check the Node and
Rust reply IDs, role and input link. Local reads check execution ownership
at the same cursor and remain available during an index rebuild.
Failure notices have a stable ID for each binding. A lost acknowledgement
preserves the detailed notice. A missing notice gets a generic explanation,
keeping provider messages out of control storage. Once the pair and its claim
have settled, a failed notice can retry while fresh input proceeds.

A superseded binding cannot write into a replacement. With no decision,
[interruption recovery](../../../../specs/interrupted-turn-continuation.md) still
applies. An explicit Stop can settle the last interrupted binding and also checks
for [orphan replies](../bug-fix/2026-10-26-dead-turns-and-orphaned-queue.md).

[Native execution tests](../../../../apps/cli/tests/roost-session-backend-contract-queries-part-2.test.ts)
hold checkpoint or rebuild operations open through completion, failure and Stop.
They reopen partial results, exercise a reply with 2,230 tool calls, and keep
dispatch blocked through a failed repair, a busy rewrite lease and the arrival
of a missing reply during a read. [Watcher tests](../../../../apps/cli/tests/session-dispatch-watcher.test.ts)
exercise repeated Stop requests and stale queue observations. These tests use a
simulated Agent. They do not establish recovery from an unavailable database,
a blocked Native request lane or a provider that ignores cancellation.
