# Session input delivery and recovery

Status: draft
Translation: current

[中文](session-input-delivery.zh.md)

## Scenario and decision

A person taps Steer on a queued message on their phone while a computer saves an edit to
the same message. They leave the conversation before the phone receives a reply. On
reopening it, they need to find their edits, tell which version went through or remains
unconfirmed, and understand whether another send risks duplicate execution.

This draft proposes that **the device keeps the input, the Session host decides which
revision may run, and the executor records the outcome**. The device can accept input
offline. Shared queue changes await confirmation while the host is offline. The host
orders decisions independently of device clocks and bubble order. Local-only workspaces
use the local host without a cloud connection.

This covers human first messages, shares, follow-ups, queued sends, Steer and actions
such as executing a plan or retrying that produce input. Edit & Resend and Interrupt &
Send retain their branch and cancellation semantics. The following is proposed
behavior. The final section identifies gaps in current clients.

## Six acceptance requirements

1. Before automatically releasing a copy, the system must be able to recover the
   complete revision from another durable copy.
2. Message identity and content revision are separate. A receipt for an older revision
   cannot confirm, hide or delete a newer one.
3. Persistence, history acceptance, activation publication, host ownership, application
   and completion each need their own evidence.
4. Keep the input and an inspection path when the outcome is unknown. A timeout,
   disconnect or missing record never authorizes resubmission to the Agent.
5. Only dependent work waits on a failure. Other Sessions and independent controls
   remain usable.
6. Given the same facts, permissions and capabilities, clients, runtimes and history
   backends expose the same revisions, permit the same actions and agree on progress.

## How input changes hands

### From Send to local persistence

Show the input on Send without waiting for attachments, the network or a reply. Only
after persisting the input and intent may the device clear the matching draft and
start delivery. A late save cannot clear a newer draft. After restart the same identity
can see inputs still in local custody while offline.

If persistence fails, keep the content editable and copyable, indicate it is unsaved
and withhold delivery. A full disk precludes a restart guarantee. Isolate oversized
or corrupt records so later writes need not rewrite them. Preserve ordering between
dependent inputs in one Session. Stop never waits behind a failed send.

Attachments require recoverable originals or durable references. Never send a partial
selection. [Desktop drafts waiting for uploads](composer-send-during-upload.md) retain
their cancellation and leave protection. Crash recovery starts at durable acceptance.
Preparing attachments cannot redirect a targeted Steer to a later turn.

### Recognizing a retry

| Identity                                            | Contract                                                                                                                                       |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Message `inputId` and revision `revisionId`         | A substantive edit keeps the message ID and creates a revision. Independent sends have distinct IDs even for identical content.                |
| Operation `operationId`                             | Reuse it across reconnects and restarts. Reject a different revision, action or target under the same ID and preserve the conflicting content. |
| Target `expectedTurnId` and execution `executionId` | The target binds the selected turn. The execution identifies the actual run and its generation. One run may absorb several Steers.             |

These are logical identities. Existing identifiers may serve them. A revision binds the
author, original input, ordered attachments and references, and resolved execution
configuration. Reverting to previous text still creates a fresh revision. Retries keep
the resolved prompt and configuration. Display preserves the user's original input.
Matching text, attachment counts or queue containers alone prove no equivalence.

Scope each operation to the original account, backend environment, workspace, Session
and machine. Account changes, revocation, archive and machine changes invalidate stale
delivery callbacks. Recovery rechecks authority and respects encrypted storage and
signing rules. Explicit replacement or discard, authorized deletion and security erasure retain their
own scope and permissions. Cleanup cannot initiate execution.

### Which revision may run

Enqueue, edit, move, remove, automatic promotion, Send now and queued Steer share one
decision order. The device supplies the revision it observed. The authorized Session
host checks the revision, order, pause and edit state and records its decision in one
atomic durable commit. Before a successor takes over, exclude the old host from further
commits and recover the preceding decisions.

A consumption decision also binds the source revision, destination and target message
ID. **Claim before creating executable history or calling the Agent.** Even distinct
operations competing for one revision can win only once. Ordinary promotion retains
the ID. Reissuing a paused draft allocates a new ID once and retains the mapping.

| First decision                | Effect on the later operation                                                                                                             |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| The computer saves v2 over v1 | Reject the phone's claim on v1. Keep v2 in place. The old request cannot send v2.                                                         |
| The phone claims v1           | Keep v2 as a recoverable conflicting draft on the computer for comparison, copying or an explicit new send. Retiring v1 leaves v2 intact. |
| Automatic promotion claims v1 | Send now or Steer observes the existing destination and cannot create a second execution.                                                 |

Remove only the claimed queue revision once both matching history and a durable request
are confirmed. Ordinary input publishes an activation. Steer records a request bound to
the original turn. After a crash resume only missing steps. Keep the source recoverable
and unavailable to other consumers until handoff.

## Recovery ownership

The device is responsible for getting the complete request to the host. Once the
host durably records ownership and recoverable input it drives progress even if its
reply is lost. Repeated requests return existing progress. Direct and queued sends
use the same handoff. History and requests may arrive in either order. Execution
requires matching both and exclusively claiming that input revision.

Each source of evidence answers one question. A storage commit receipt or authoritative
read identifies the saved revision. A durable activation identifies the revision
requested for execution. The host claim identifies the recovery owner. Only an Agent
result bound to the operation, target turn and execution establishes application.
The executor's terminal record establishes how the run ended. RPC arrival, a reply
or live Session presence cannot substitute for those records.

The same Steer can lose two replies. The first loss is recoverable by looking up the
host's record. After the second, even the host cannot tell if the Agent applied the
input without further evidence.

```mermaid
sequenceDiagram
    participant D as Device
    participant H as Session host
    participant A as Agent
    D->>H: Submit revision and target turn
    H->>H: Validate and persist ownership
    H--xD: Ownership receipt lost
    D->>H: Inspect original operation
    H-->>D: Claimed, awaiting submission
    H->>H: Match history and request, record intent to submit
    H->>A: Submit to original turn
    A--xH: Application receipt lost
    H-->>D: Unknown outcome, keep input
```

| Evidence                                         | Permitted next action                                                                                                                                                        |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Proven unsubmitted                               | The device may submit the original intent.                                                                                                                                   |
| Shared write outcome unknown                     | Inspect first. Repeat the identical storage write only where the store guarantees one effect for that operation and content. This never authorizes another Agent call.       |
| Ordinary history present, activation unconfirmed | Check ownership, terminal and removal evidence. Repair only a proven missing activation for this input. Preserve the body and any newer activation pointer.                  |
| Activation or Steer request stored               | The host can discover it on startup, reconnect and sync. RPC and document events wake the same owner using one claim record.                                                 |
| Host owns recovery                               | The client only inspects. The executor durably records intent to submit before calling the external Agent. If a restart cannot rule out the call, treat delivery as unknown. |
| Completed, canceled or removed                   | Retain replay protection. Late receipts and stale replicas cannot reactivate this input or change a successor.                                                               |

Inspection is read-only. Repairs recheck identity, revision, permission and current
execution ownership. Bound automatic checks and retain manual inspection and
reconnection recovery after the budget runs out. Opening a Session alone never
rewrites history. A crash between recording intent and calling the Agent can leave
an input unknown even if the call never happened. The protocol accepts that cost
to avoid duplicate execution.

### Steer decisions

- **Before submission**, unconfirmed support, no active target or incompatible
  configuration follows the existing queue or ordinary follow-up policy. Interrupt &
  Send binds only the originally observed turn.
- **Applied** binds this input to the run and excludes ordinary dispatch. Settle every
  absorbed input when its run ends. Application alone cannot establish successful completion.
- **Proven not applied** allows the recovery owner to record one ordinary follow-up
  decision for the same input. The first cancellation policy wins. User Stop allows
  promotion. Edit & Resend, revocation and cleanup preserve input. A client may repair
  legacy activation only on proven non-delivery without host recovery ownership.
- **Possibly applied** preserves the outcome and input. Neither another Steer nor an
  automatic follow-up is safe. An informed user may explicitly send again with a fresh
  identity. Without verifiable provider evidence the protocol cannot guarantee
  exactly-once external effects.

## Display, cleanup and compatibility

The UI, foreground sender and background worker derive visible content, allowed
repairs and releasable data separately from the same facts. Merge complete copies
of one revision for display. An early reply, missing page, cache eviction, `pending`
or a later input's receipt cannot hide unconfirmed input. Offer distinct actions
for a safe retry and an uncertain result requiring inspection.

Release a local body only after durable storage takes the exact content and attachments,
the input remains displayable on reopen and recovery responsibility has transferred.
Keep the necessary operation results until old requests can no longer be accepted.
Even after compaction, a missing receipt cannot establish non-execution.

Distinguish Loro local document writes, shared sync confirmation and cross-device
decisions. Roost history and control records can arrive separately. Resume the same
operation. Recovery preserves the Session's chosen backend.

Upgrade readers and hosts before enabling writers by protocol capability. Enable
versioned consumption only where older writers cannot bypass the decision. Otherwise
retain local edits as unconfirmed and keep independent safe operations available.
Upgrades and rollbacks cannot reinterpret an unresolved operation as a fresh send.

## Acceptance scenarios

These are required outcomes to test. Use the same synthetic events on iOS, Android,
desktop and Web across applicable WebView and Rust clients, both CLIs and both Loro
and Roost. Interrupt before and after each durable commit and external call. Duplicate
and reorder notifications. Check all six requirements at every step. After reconnection
compare retained revisions, visible state, allowed actions and actual execution records.

| Scenario                                                                         | Required observation                                                                                           |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Leave after failure, reopen, then restart offline                                | The saved failed input remains visible and actionable without a reply.                                         |
| One oversized message followed by a short send elsewhere                         | The second proceeds with sufficient storage. A full disk cannot turn failed writes into a saved indication.    |
| Duplicate operation, conflicting reuse of an ID, deliberate identical sends      | Respectively return the recorded result, reject and keep the conflict, and create independent inputs.          |
| Concurrent edit and consumption on two devices, including paused drafts          | Both orderings preserve edits. Manual and automatic paths together consume a revision at most once.            |
| History arrives, activation fails, a newer input arrives                         | Repair activation or find the existing claim without rewinding the pointer.                                    |
| Steer is proven not applied, only ordinary history lands                         | No second Steer. The recovery owner repairs activation or preserves input under the first cancellation policy. |
| Early, missing or duplicate wake-up and a host restart                           | Stored requests remain discoverable. Proven unsubmitted work progresses without duplicate Agent calls.         |
| Agent receives input but its reply is lost, then Stop, a new turn or restart     | Inspect only the original operation. No transfer to the next turn.                                             |
| Several Steers, reply before input, stale receipt last                           | Each input appears once with its own execution association and terminal outcome.                               |
| Equal-count attachment or quote replacement, version conflict and cache eviction | The edit remains recoverable. The older revision cannot hide the newer one.                                    |
| Host change, revocation, an offline old client returning or rollback             | Stale writes cannot overrule a decision. Unresolved input cannot replay or leak to another identity.           |

## Trade-offs for review

- Can shared queue edits wait for the host's decision while offline devices confirm
  only local persistence?
- Should all clients pay for a local durable write before delivery of ready input?
  Unprepared desktop attachments keep their existing contract.
- [Cross-machine Agent chat](session-orchestration.md) accepts a risk of duplicates
  by promoting some unconfirmed Steers. This draft preserves that exception.
  Should a separate change move it to target-host recovery?

## Evidence and limits

- [History writes](session-history-writes.md) and [queue edits](message-queue.md)
  define existing write and edit boundaries. [Attachment handoff](session-files.md)
  allows asynchronous persistence after local Loro acceptance. This draft requires
  persistence before delivery of ready input.
  [Desktop upload waiting](../.agents/notes/implemented/feature/2026-09-21-composer-send-during-upload.md)
  remains in memory.
- The [control port](../apps/cli/src/session/session-backend.ts) already exposes queue
  and Steer receipts. The [queue record](../packages/shared/src/schema.ts) lacks the
  consumed revision. The [backend rationale](../.agents/notes/proposed/architecture/2026-09-30-roost-transition-delivery-lifecycle.md)
  explains the limits of checks just before removal.
- Synthetic inputs and controlled sync ordering against the
  [iOS draft](https://github.com/LodyAI/lody-ios/pull/537) (`f3bf4589`) reproduced
  lost edits, hidden revisions, cross-Session storage failures and premature termination
  of activation checks. Lost concurrent edits reproduced on both backends. These checks
  neither validate the proposed cross-client guarantees nor identify the cause of an
  individual device incident.
