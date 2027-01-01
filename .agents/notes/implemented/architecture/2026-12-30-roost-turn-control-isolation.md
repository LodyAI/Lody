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
outside the writer queue. Before returning, direct and projected reads verify
the resolved host, history generation and cursor. A generation switch can
leave the old stream's cursor unchanged.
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
The watcher retries the same request and target. Once the owner verifies
the latest release and its claimed pair, it retains the decision before
touching either record. An already canceled input can still owe retirement
after restart. A newer Rust release replaces the Node target and preserves
the saved Stop boundary.

For a newly discovered identity the owner checks its primary creation against
the saved cursor, including a retained generation when a branch changes. Admission
rechecks the request ID. An earlier input stays canceled after a fresh one
resumes the queue. An input never observed on this owner before Stop has no
global ordering guarantee. Establishing that order would require evidence from
the sending device.

After Stop, a receiver can acknowledge an unfamiliar RPC only after checking
the local primary against the current Stop. A missing primary or a changed
request ID leaves the sender responsible for activation. This matters when
activation fails too. A temporary RPC payload cannot wake an idle owner after
the primary arrives. Agent and encrypted offers never grant human admission.

## Deciding once and repairing history

The Inbox binds an execution to its input, assistant and history generation.
Steer keeps that execution ID. Admission commits the source's successor,
the next binding and the ownership transfer together. Output flush and
publication follow outside admission. A Stop on the still-visible reply
can pause the execution during this interval. An accepted Stop signals the
captured handle across publication. A new request for the old reply is stale.
An interrupt can bypass the queue that normally serializes completion with
Steer. After signaling, prompt cleanup waits for the local transfer already
underway before choosing the terminal pair. Otherwise shutdown or a failed
Stop write could seal the predecessor as final. The wait excludes the
provider verdict, original prompt completion and both index rebuilds.

Submission is recorded at the transport fence. The final reply needs a separate
output guarantee. Both prompt paths drain the bound ACP updates before
recording success. A rejected update or unfinished drain prevents success.
Retries keep the original operation IDs. After the drain, the decision can
repair a missing finish marker. It cannot reconstruct an unwritten suffix.

The gate can release a buffered update before the assistant entry exists.
Persisting only the assistant ID in that case leaves a complete answer that
the coordinator cannot retrieve by input. The first ACP write carries both
IDs from the same epoch. For earlier local replies a retained binding in
the same generation can supply an absent input ID. A conflicting link or
foreign primary gives the writer no such authority.

The first decision fixes the terminal status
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
The owner can follow committed edges within this execution and generation
if a metadata handoff was lost. It retires the matching claim and sets idle
together. After release, a late primary can correct the failure pointer only
for the last handled input while no claim is active. This correction grants
no right to set idle. A terminal input alone cannot
confirm that the reply is finished. Repair closes a verified unfinished reply
even when the input already had a different verdict. If either record arrives
late, repair settles the other when authorized and retains the decision.
Dispatch checks for that decision again after reading history. A late input
cannot be marked missing or failed merely because its execution already ended.

A provider ACK proves acceptance. It survives failure and cancellation.
A local fault before the transfer aborts the same prompt and the accepted
input cannot be promoted for replay. Repair uses the primary verdict to
settle the applied Steer and clear its transient status. It retains the
decision until the pair, claim, projection and any required notice agree.
On restart the current owner can retire an undecided, submitted successor
of the same released execution and generation. A pre-transfer ACK can retire
the input when its local source ended without adopting it, even if repair
of a previous handoff has already closed that reply. Neither path
replays the accepted instruction or invents a user Stop. Only a matching
published claim can authorize the one-time system continuation.

Both Stop and process loss can leave a canceled successor. Reconstructing
intent from that status would restart stopped work. Keeping it only in
memory loses the continuation on a failed read or a late successor body.
The interrupting transaction saves the matching producer activation in
`inbox_turn_history.resume_after`. An older receipt without this field
grants no restart. After claim retirement only the same last handled input
can use the saved evidence.

For an ordinary prompt the original processing claim supplies that evidence.
Clearing it before the continuation write lost the only reason to retry.
The host now saves the stable input first. It then records a cancellation
for the matching submitted pair in the Inbox. This decision lets repair
close the input and reply together without granting another continuation.

The continuation may reach history after a Stop or before a newer RPC has
published its activation. A check during planning alone misses both orders.
The host also checks the original Stop marker on rediscovery. The Inbox
orders admission and submission against the original receipt. A matching
Stop still reaches the direct continuation until it starts. It cannot
unpause the queue or outrun a new request.

The [Operation coordinator](../../../../apps/cli/src/orchestration/coordinator-workflow.ts)
can read between the two terminal writes. A finished reply alone cannot
establish success while its input still awaits repair. Progress cards and
results require a handled Roost input at each completed hop. A new reply
starts with `workEnd=pending`. Even a closed reply waits for `final` or
`continued:<inputId>`. Only a legacy reply without this field uses the
bounded Steer ledger, which may already have evicted a record. The coordinator
checks for repeated input IDs. Following a handoff within the same execution
does not consume a level of cross-session delegation. Clock skew can sort the reply
before its input. If no following reply matches, readers check the Node and
Rust reply IDs, role and input link. Local reads check execution ownership
at the same cursor and remain available during an index rebuild.
The writer confirms the failure on the input before publishing a notice
with a stable ID for the binding. A lost acknowledgement
preserves the detailed notice. A missing notice gets a generic explanation,
keeping provider messages out of control storage. Once the pair and its claim
have settled, the owner can retry a failed notice, ledger projection or
acknowledgment while fresh input proceeds.

A superseded binding cannot write into a replacement. With no decision,
[interruption recovery](../../../../specs/interrupted-turn-continuation.md) still
applies. An explicit Stop can settle the last interrupted binding and also checks
for [orphan replies](../bug-fix/2026-10-26-dead-turns-and-orphaned-queue.md).

## Verification

[Native execution tests](../../../../apps/cli/tests/roost-session-backend-contract-queries-part-2.test.ts)
hold checkpoint or rebuild operations open through completion, failure and Stop.
They reopen partial results, exercise a reply with 2,230 tool calls, and keep
dispatch blocked through a failed repair, a busy rewrite lease and the arrival
of a missing reply during a read. [Watcher tests](../../../../apps/cli/tests/session-dispatch-watcher.test.ts)
exercise repeated Stop requests and stale queue observations. Tests also
inject a writer lock, a failed transfer and a disconnect through the v2
adapter with a synthetic Agent connection. Restart tests reopen committed
SQLite and Roost state with a metadata snapshot. They check startup without
a second Stop, a second interruption during recovery, late input and
coordinator retrieval after ACP creates the reply. The
sender test drives the browser delivery function against the CLI watcher.
These tests do not establish recovery from an unavailable database,
a blocked Native request lane or a provider that ignores cancellation.

[Implementation in #5552](https://github.com/LodyAI/Lody/pull/5552)
