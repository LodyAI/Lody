# Lody Next Rust architecture for reading and writing conversations

Status: proposed
Translation: current

[中文](2026-12-30-lody-next-architecture.zh.md)

## Abstract

Opening a conversation can wait on a remote read even when the messages are on disk. Rendering a few sidebar rows can still require visiting every session. Start with a personal Rust service that shares replicas across windows while each window independently pages, watches and releases its own view. Model handoff, cancellation and failure as individually testable transitions and let the host perform I/O and scheduling. Local first paint, renderer memory, interoperability and standalone Wasm each need separate evidence.

This note proposes an implementation of the [main protocol](../../../../specs/rust-app-server-protocol.md) and [on-demand views](../../../../specs/rust-app-server-views.md). Field names and types illustrate the design. The only proposed wire addition is negotiated replacement of a bounded page. See [operation recovery](2026-12-29-app-server-operation-recovery.md) for durability and retry requirements and the [migration DAG](2026-12-30-rust-app-server-migration.md) for cutover order.

[Screens](#1-start-with-the-two-screens) · [Windows](#2-share-the-service-across-windows) · [Rust boundaries](#3-rust-boundaries) · [Sending](#4-move-sending-into-rust) · [Observability and recovery](#5-detect-isolate-and-recover-from-failures) · [Verification](#6-verification-and-delivery-order) · [References](#7-references-and-trade-offs)

## 1. Start with the two screens

| User action | UI sends | Rust supplies | What must stay off the first paint path |
| --- | --- | --- | --- |
| Open sidebar or change filters | Conditions, grouping, order, expansion position, page budget | A page of groups, rows for visible groups and continuation positions | All projects, children, exact totals or history bodies |
| Open conversation or reference | Session, tail or stable message ID, budget | Authorized local history window and independent session state | Cloud catch-up, model availability, remote control document readiness |
| Scroll either way | An edge cursor or a new anchor | A provably adjacent page or an explicit gap | Scanning from the start, a full turn directory or full tool output |
| Follow the latest turn | Position, in-flight frame count and per-frame byte cap | Rows arriving from sync, changes to existing rows and sync status | Polling or rereading all history on the client |
| Send, interrupt or steer | Stable input ID, fixed target, intent | Separate evidence of acceptance, saving, handoff and execution | A remote receipt to dismiss the input interaction |

The [sidebar filter](../../../../packages/components/src/hooks/use-visible-session-metas.ts) and [list rendering](../../../../packages/components/src/components/sidebar-updated-session-list.tsx) start with collections before slicing roots. One [history path](../../../../packages/components/src/providers/native-remote-session-store.ts) waits for control and observation readiness. [History derivation](../../../../packages/components/src/lib/conversation-view/create-conversation-view-from-reader.ts) can keep paging in the background. Measure storage reads, decoded rows, background scans, bridge bytes and peak cache use before and after first paint. DOM counts alone miss that work.

### 1.1 Exchange

| Call | Responsibility |
| --- | --- |
| `view/read(Query, Window)` | One read of groups, adjacent pages, a reference or receipt without a subscription |
| `view/watch(Query, Window, push?, replace?)` | Register and get the initial value at one cut. Request ID becomes `watchId`. Hand over the old watch only on success |
| `view/changed` → `view/ack` | Sequence per watch. The SDK applies atomically and acknowledges a contiguous sequence and revision only when it can return capacity |
| `view/changed(dirty)` → `view/read(watchId, seenSeq, ifRevision)` | The SDK refreshes that window automatically. Keep one pending marker. ACK cannot skip it |
| `call/cancel`, `watch/close`, `scope/invalidated` | Cancel a read, end a watch or clear access-restricted data with priority. None can retract an admitted business write |

The SDK can map `limit` to `Window.rows`. Stop at the first row or byte cap. Ordinary pages default to 32 rows and allow at most 128. A full message including its envelope fits 65,536 bytes, a control message 4,096 bytes. Honor smaller budgets. Return `budgetTooSmall` if even a minimal row with cursors cannot fit. Read large fields by versioned range. Pages carry `{revision, items, before, after, consistency, coverage, sync}`. Each row has a stable ID and revision. Cursors can reread the same logical page while valid. Report `stale` on expiration instead of consuming a server-side position.

### 1.2 A query language for the sidebar

Rust enums describe permitted queries and generate the platform types. Each kind defines filters, grouping and order. For example, show work by two team members on machine m1, grouped by status. Read eight groups, then five roots in Focus. The example omits the connection and authorization envelope.

```json
{
  "query": {
    "kind": "navigation",
    "list": { "kind": "active", "scope": "team", "owners": ["u1", "u2"], "machines": ["m1"], "groupBy": "status", "zone": "Asia/Shanghai" },
    "part": { "kind": "groups" }
  },
  "window": { "at": "first", "rows": 8, "bytes": 8192 }
}
```

Keep `list`, switch `part` to `{kind: roots, group: focus, layout: L7}` and set `rows: 5`. Expanding a root requests `children(parent, L7)` separately. Layout version `L7` identifies a grouping, membership and order and can travel in group references. It differs from an individual page revision. Even with 100,000 children, `rows: 1` only returns one row and a bounded summary. Collapsed groups retain titles and counts. When the initial group is known, request visible rows concurrently and verify versions before display.

| Selection | Rust behavior |
| --- | --- |
| Active | Mine or team with owner, machine and project filters. Union within one field, intersection across fields. Omitted means unrestricted. An empty set matches nothing. Omit unselected filters in the existing UI binding |
| Status, recent, project, local time | Respect the [sidebar rules](../../../../specs/sidebar-status-view.md). Keep pinned and custom groups separate. Use manual keys in Focus, ascending wake time in Later, descending completion time in Settled. Use descending effective group activity for recent. Keep manual project order and hidden entries. Fix the instant and zone for relative time |
| Archive | A separate enum branch. Flat or by project. Search title, repository, branch, member, machine name and path. Order by message time either way or by title. Reject unsupported combinations |
| Locate and navigate | Find a group and row by stable ID. Support group ordinal within the same layout, neighbors and deduplicated shortcuts. Skip placeholders. Do not require paging from the start |

Limit candidates and fields by current authorization, filter, deduplicate, resolve relationships, aggregate and order, then slice. Compare text as NFC UTF-8 bytes by default. Missing values come last, scoped unique IDs break ties in ascending order. Cursors must follow the final layout. With [settled children](../../../../packages/shared/src/status-view/layout.ts) of one parent completed at 10 and 8 and an unrelated row at 9, the display order is 10, 8, 9. Seek by latest group time and stable group key, then row time and ID within the group. Seeking by 8 alone skips 9. Bind opaque cursors to connection, authorization generation, normalized query, comparator, version, direction, full exclusive key and page budget. Filter changes cancel old queries. Moves use parent and neighbor IDs, never a page offset.

**Grouping has domain semantics.** Distinguish direct tabs, opening origin and logical children, including absent parent versus deliberate detachment. Show direct tab summaries on the root. A child may match when the parent was filtered out. Snoozing the parent must leave a child's pending approval visible. Exclude placeholders for settled children from counts. Distinguish roots, conversations and collapsed children. Give every count a scope and an exact, lower bound or unknown status. Replies preserve manual positions. Wake times, midnight and offscreen approvals affect the relevant rows and groups without creating fictitious activity.

**The service also reads on demand.** Use the [status layout](../../../../packages/shared/src/status-view/layout.ts) and [Rust projection](../../../../apps/cli-rs/crates/lody-mobile-projection/src/catalog.rs) as small reference models. Incrementally maintain authorized summaries, reverse relationships, common ordering keys and the next time boundary. Seek by key, then scan in one direction. Cap candidates, bytes and work time for sparse filters. Preserve progress and allow an empty page with a continuation or an explicit wait. Rank results provisionally until global order is proven. Protect derived indexes as strictly as their sources and allow rebuilding. Avoid rematerializing all rows per page, opening every body or indexing every filter combination.

### 1.3 First paint of a conversation

Open `history(session, messages)` and `sessionState(session)` concurrently. Read 24 tail rows or a window around the referenced message. Track history, control, sending, queue and execution readiness independently. A user can read authorized history while sending still needs permission or a machine.

```mermaid
sequenceDiagram
    participant UI as Window and SDK
    participant S as Personal service
    participant D as Local replica
    participant C as Sync or execution
    UI->>S: view/watch w7 tail(24) push(2,16384)
    S->>D: Verify read scope, register local changes, read baseline
    par Initial result
        D-->>S: v10, local m7 through m9
        S-->>UI: seq 0, v10, sync pending
    and Combine sync requests for the same resource
        S->>C: Catch up and stay subscribed
        C-->>D: Add m10 or only change sync status
    end
    S-->>UI: seq 1, v10 to v11, current window
    S-->>UI: seq 2, v11 to v12, append to m10
    UI->>S: view/ack w7, 2, v12
```

1. Check valid local evidence first. Recheck scope and visible fields before each delivery. Pending authorization, locked state or missing keys yield an immediate permitted status without protected bodies or counts. If authorized with no local rows, return an empty window with catch-up pending. Show an empty conversation only with evidence of absence.
2. Register locally and take a consistent snapshot. Without an atomic primitive, register first, read, recheck the watermark and retain at least a pending refresh for concurrent changes. When the local work budget runs out, deliver verified fragments and progress. A remote result may arrive first. Cover it in the baseline or a subsequent notification. Ordinary notifications wait for the initial response. Revocation has priority.
3. Today's [document reads](../../../../apps/cli-rs/crates/lody-client/src/desktop_workspace/docs.rs) and upstream [observation](https://github.com/loro-dev/loro-repo/blob/6d397d237cf6383a42e46e953d5c03c14a646c96/rust/crates/loro-repo-client/src/observation.rs#L1405-L1435) may perform `PullOnce` first. Separate **local read and observation** from **background sync demand** in the storage adapter. Verify both catalog and history. A short timeout, moving the same blocking future into another task or disabling sync globally cannot provide this guarantee.
4. Include sync progress, authorization and index coverage in revisions. End the pending state even if catch-up finds no rows. Preserve still-readable local rows on sync failure and report the reason. On local loss of connection or transient uncertainty, retain existing content within Protocol §6.5 bounds. Clear immediately on cross-device disconnect or confirmed revocation.

### 1.4 Bidirectional scroll and push

- **Reading.** Prefer one watch covering visible rows. If they span pages, make the reading anchor page primary and keep a bounded watch for each other visible page. Prefetch offscreen neighbors with one-shot reads, then validate versions and watch before display. Use exclusive `before` and `after` cursors for adjacent pages. Return reverse reads in display order. Preserve `m8` and its pixel offset when reading there. Backfill above must leave the reading position intact. Signal new tail activity without scrolling unless following the tail. Move the watch with `replace`, release unused watches and evict both sides within budget. On an uncertain replacement, close both known watch IDs before reopening by anchor. Read large outputs by row, field revision and UTF-8 byte range. Cancel on collapse.
- **Continuity.** Prove adjacency in a snapshot or continuous coverage in a live source. Reuse a proven unchanged interval when text only grows and adjacent boundaries hold. Membership or order changes require rebuilding outward from the center. Show gaps while adjacency is unproven. Report deleted anchors and offer neighbors only with a known original position. Reopen once by anchor on stale cursors. Never splice independent page versions.
- **Completeness.** `null` marks a known edge, `unavailable` an unsupported direction. `coverage` reports complete, partially scanned or limited results in the requested scope. `sync` tracks synchronization. Reaching the local end cannot prove cloud completeness.

| Change | Delivery | Condition |
| --- | --- | --- |
| Visible reply grows from “好” to “好的” | `appendText(id, field, offset: 3, text: "的")` | Unchanged prefix, absolute UTF-8 end 3 before and 6 after |
| Existing message changes or tool status changes | `replace(id, item)` | Same row, still fits the window |
| First cloud rows arrive, a new reply changes tail membership, or only sync status changes | The draft sends `dirty` and the SDK reads again. Propose negotiated `patch: {base, window: Page}` | New window preserves positioning and row budget and fits one frame. Replace atomically with a matching page and notification revision |
| No credit, missing continuity or oversized result | Coalesce changes and retain one `dirty` if direct delivery fails | One refresh at a time, no queue of missing tokens |

Sequence 1 above assumes negotiated window replacement. It saves one round trip on insertion, reuses initial page decoding and adds no method. Keep `viewDelta` v1 intact and avoid a list-edit language. Compare round trips, peaks and bytes for initial catch-up and successive insertions. Keep v1 alone if benefits are marginal. Use appends for continuous text. Applying each patch must equal a full projection at the same cut, including row revisions, cursors and sync state.

Two 16,384-byte frames permit 32,768 encoded bytes in flight. Reserve decoding, copies, simultaneous old and new pages and control headroom separately. Check connection, scope, sequence, baseline and offset. On a busy refresh keep the `dirty` sequence and revision and retry with bounded backoff without waiting for another notification. Close and report exhaustion. Ignore duplicates and never acknowledge gaps. Reopen by anchor with a limit. The cross-language bridge signals availability once and computes changes since the last version each UI consumed. Slow windows must leave other windows and upstream sync responsive.

Use **128 MB** per renderer for Lody frontend logic today. Report platform overhead such as Electron separately. The SDK, plugins, dedicated workers, UI and copies across all connections share the budget. Follow [Views §5](../../../../specs/rust-app-server-views.md#5-memory-budget-per-renderer) and reserve room for stop, revocation and finishing input first. Keep 32 MB as a later optimization target.

## 2. Share the service across windows

**One local data profile, deployment and current user share one personal service.** The device-local identity works before sign-in. The service owns user-level feeds and the directory of accessible workspaces. Keep resources only for visible work, sync responsibilities or background tasks. Each execution machine has at most one execution daemon per runtime configuration. Attach only workspaces authorized for that machine. A device can run just the personal service.

```text
Window A · Project A + Today ─ SDK A ─┐
                                       ├─ Personal service ─ User feeds
Window B · Project B + Today ─ SDK B ─┘          ├─ W1 ─ Shared Today, history, indexes
                                                 └─ W2 ─ Directory only, attach on demand
Local daemon or remote machine ← separately authorized commands and receipts → Personal service
```

The [Desktop composition root](../../../../apps/cli-rs/bins/lody-app-server/src/assembly.rs) already supports exclusive ownership and a shared engine. Local roles can share a process and one writer to the same directory while retaining independent permissions and lifetimes. Prevent a second writer. Stopping execution must leave personal workspaces attached. One stalled workspace must leave authorization, stop and paging available elsewhere.

| Owner | Lifetime |
| --- | --- |
| Personal service | Account, directory, credentials, sync and limits. Invalidate the old generation before switching accounts and isolate pending uploads by original identity. Device-local `lw_` data stays local on sign-in |
| Workspace | Authorization evidence, keys, indexes and sync responsibility. Window selection changes only its references. Avoid deriving targets from the [runtime](../../../../apps/cli-rs/crates/lody-client/src/runtime.rs) global `active_workspace` |
| Connection and watch | Scope, query, baseline, credit, selections and scroll position. Disconnect or close cleans up this connection only. Verify identity and authorization again on reconnect and reopen by stable anchors without old cursors |
| Document and operation | Share replicas by identity, deployment, workspace, resource and generation. Visible reads, edits, unsaved changes and background sync have distinct ownership. Stop projections after the last view closes. Evict the replica only when saving and handoff have reliable owners |

**Three independent invalidation boundaries.** Connection generation identifies the recipient, workspace authorization generation determines access, object generation identifies which instance to close. The current handshake can change shared read generations and a workspace switch can close plain reads. Localize both effects. A one-shot read may still be visible after completion. Keep validating its authorization independently until invalidation or disconnect.

**Two windows editing Today.** A and B have distinct edit origins, selections, IME composition, echoes and undo. Open the backing document once. Serialize commits to the shared state. Independent CRDT writers have distinct peers. A and B each insert “好” at the same position with separate operation IDs, baselines and stable positions. Rust resolves the edits against current content and publishes each window's permitted slice. Remove echoes using evidence of included operations from that origin. Equal text proves nothing. Preserve input and report a conflict if a position cannot be safely transformed. Undoing A preserves B's work. Deleting a target cannot reattach its comment to unrelated text.

**Release.** Closing A ends its watches alone. B disconnecting releases display credits while unsaved work retains an owner. Evict when durable and recover from existing records after restart. Bind acquisition and close to an instance generation so delayed cleanup cannot remove a reopened document. Revocation invalidates both relevant scopes immediately, cancels reversible reads, fences late results and handles pending writes under policy. Clearing a screen and erasing storage are separate decisions. The [Today manager](../../../../apps/cli-rs/crates/lody-client/src/today/manager.rs) currently closes by page, shares undo and diffs against current full text. This example needs edits based on the original version, per-origin ownership and undo, including across days. Plugins use the same document and editing interface. The common service needs no calendar semantics.

## 3. Rust boundaries

### 3.1 Terms

| Term | Proposed ownership |
| --- | --- |
| View Agent | Drop the name. An `Observation` value tracks a window, baseline, sent and acknowledged sequences, credit and a pending refresh. It runs no model and needs no dedicated thread. Agent Runtime on the machine runs the model and tools |
| View Engine | Call it `views`. Handle windows, cursor constraints, watch handoff, patches and flow. Leave grouping, message semantics and turn navigation to `navigation`, `history` and `session_state` |
| Access Control | `access` decides fields and actions using verified identity, deployment, workspace membership, encryption authority, resource permissions and caller role. Preserve [existing decisions](../../../../apps/cli-rs/crates/lody-client/src/desktop_workspace/access.rs). Extract pure policy from runtime and file operations. UI controls may reflect the result. Recheck at execution |
| Ports | Capabilities needed from outside, such as reading local history, handing off to a machine, reading time and scheduling a wake. Include unpredictable inputs such as IDs and clocks as well as I/O. Adapters implement them. Pure grouping and sorting remain functions |

### 3.2 Compile dependencies

An arrow means the code on the left may reference types on the right. At runtime the UI calls the SDK, the SDK sends requests over a connection and the service invokes adapters. Keep those relations distinct.

```mermaid
flowchart LR
  UI[Platform bindings] --> SDK[lody-client-sdk]
  SDK --> P[lody-app-protocol]
  H[Desktop or embedded composition] --> S[lody-app-service]
  H --> R[lody-client · existing personal runtime]
  S --> P
  S --> B[lody-ports · pure types and boundaries]
  R --> L[lody-mobile-projection · reusable layout]
  P --> B
  R --> B
  D[Machine composition] --> K[lody-kernel · execution state machine]
  D --> B
```

**A1 boundary.** Platform and host wiring in the diagram are goals. The [SDK](../../../../apps/cli-rs/crates/lody-client-sdk/src/lib.rs) and the [service core](../../../../apps/cli-rs/crates/lody-app-service/src/lib.rs) each have only the [protocol](../../../../apps/cli-rs/crates/lody-app-protocol/src/next.rs) as a production dependency. Only the [synthetic conversation](../../../../apps/cli-rs/crates/lody-app-service/examples/next_trace.rs) and tests pair them directly. `Authority` and `LocalHistory` supply authorization and local windows. The host prepares data asynchronously and the service consumes ready bounded results. `Observation` owns the registration and `Watch` describes the request. The desktop handshake, routing and storage stay unchanged.

- **Contract.** Define methods, parameters, responses, roles, errors and notifications once. Decode unknown inputs at the edge. SDK and service each depend on the protocol and can test against scripted peers and ship independently.
- **Decisions.** Organize `lody-app-service` into `access`, `views`, `navigation`, `history`, `session_state`, `input` and `documents` modules. Business decisions take bounded inputs and results without opening files or owning clients. Share layout without mobile host dependencies. Borrow the [execution state machine](../../../../apps/cli-rs/crates/kernel/src/session/phase.rs) pattern. Keep the [daemon out of mobile](../../../../apps/cli-rs/crates/arch-check/tests/architecture_gate.rs). Update the UniFFI direct dependency allowlist, new module purity and transitive dependency checks together at integration.
- **Host composition.** Put adapters in existing runtimes or composition roots. `lody-client` is the service-side personal runtime holding the engine, evidence, cryptographic operations, cloud connections and sync. Inject every external capability through a small replaceable interface. Avoid one trait, process or crate per method and a general event bus.
- **Platform integration.** Desktop uses separate logical connections. Native platforms can embed the service. Web can connect to a personal service. The SDK owns connection generations, request correlation, reconnects, paging, subscriptions and bridge memory. TS, Swift and Kotlin handle controls, scroll and system input. Keep Lody keys, cryptographic operations and direct Convex connections out of renderers. Rust uses public contracts for cloud identity, control and subscriptions. Content uses existing sync and object channels. The local composition makes no product cloud connections.

### 3.3 Types and side effects

**Prefer pure functions.** Query normalization, grouping, ordering, page boundaries, permission decisions, delta application, send eligibility, transitions and retry decisions take values and return values, typed errors or bounded actions. Keep ambient clocks, globals, environment, logging and engines out. Equal inputs and event order give equal decisions. Services call injected ports directly for simple reads and writes. Reserve state machines for reentry, races, timeouts or recovery.

**Make every external effect replaceable.** Consumers define narrow traits and receive them explicitly at construction. Move genuinely shared contracts to `lody-ports` and keep private interfaces in the owning module. Hosts wrap existing implementations in adapters. Tests can replace any one while using real implementations for the rest. Business code cannot bypass injection via globals, static calls, implicit default clients or direct task creation.

| Capability | Injection and simulation |
| --- | --- |
| Local history, documents, indexes, files and settings | Domain methods express bounded reads, watches, atomic saves and version preconditions. Simulate pre-commit failure, lost post-commit reply, partial reads or indefinite stalls |
| Sync and execution | Separate cloud control, sync sources, object channels, execution and host bridges. Simulate half-open connections, duplicates, reordering, stale generations, backpressure, cancellation and disconnect |
| Devices and grants | Inject platform events, identity and grant evidence, system custody and cryptographic operations returning scoped handles or results. Use synthetic credentials in tests and enforce real authorization on the trusted side |
| Execution and diagnostics | Hosts supply clocks, timers, randomness and IDs, scheduling and cancellation, processes, environment, logs and metrics. Decisions see sampled values. Tests can stop time or fail the recorder |

For example, construct a sender with only its outbox, machine, scheduling and diagnostic interfaces as needed. Pure logic emits actions. Injected executors perform I/O and return events. These illustrative types distinguish handoff and steer results.

```rust
enum Handoff {
    LocalOnly,
    Offering { attempt: AttemptId },
    Unknown { attempt: AttemptId },
    Taken { proof: Receipt },
    Rejected { reason: Rejection },
}

enum SteerResult {
    Applied(Receipt),
    NotApplied { recovery: RecoveryOwner, fallback: Fallback },
    Unknown,
}

enum Action {
    Offer(CheckedTarget, InputRef, AttemptId),
    Lookup(ReceiptKey),
    WakeAt(Deadline),
}

fn step(state: &mut Delivery, event: Event) -> SmallBatch<Action>;
```

Make `WorkspaceId`, `SessionId`, `InputId` and `TurnId` distinct. Only the authorization module constructs a checked target with identity, workspace and generation. Recheck validity at use. Allow retries only for provably resumable steps. Distinguish known unstarted, committed and unknown outcomes. Map adapter errors to typed reasons without matching log messages.

Each step uses current state and emits a bounded batch of actions. The host takes actions, releases the borrow, performs I/O and returns results with generation, attempt and expected revision. Drop stale reads. Reconcile possibly committed writes against the original operation, never a new target. Release shared state locks before `await`. Tests can insert events precisely before a request, after commit or before delivery.

**Make errors visible to types and builds.**

1. New production code in the SDK, services and adapters excludes `panic!`, `unwrap`, `expect`, `todo!`, `unimplemented!`, `unreachable!` and assertion-based exits. Deny the corresponding Clippy lints on production targets, including `panic`, `unwrap_used`, `expect_used`, `todo`, `unimplemented`, `unreachable` and `indexing_slicing`. Handle untrusted data with `get`, pattern matching, checked lengths and arithmetic, nonzero values and fallible capacity requests. Bad input must survive debug builds too. Limit test assertions to test targets without crate-wide exemptions. The existing [expect ceiling](../../../../apps/cli-rs/crates/arch-check/tests/architecture_gate.rs) gives new code no allowance.
2. Extend architecture checks to constrain direct and transitive dependencies of pure modules and protocol types. Forbid direct file, network, environment, system time, randomness, engine and task runtime access in business modules. Check production dependencies separately from test tools. Negative cases must demonstrate rejection of forbidden dependencies, interchanged scoped IDs, forged authorized types and prohibited exits. Check expiry and stale callbacks at runtime. Run common behavioral cases against both substitutes and real adapters at each injected boundary.
3. Lints cannot prove that dependencies never abort. Hosts supervise task exits, isolate failed instances and release independent resources. Reconcile possibly committed writes by original identity. Before rebuilding, verify that the prior writer has stopped or is fenced out. Withhold unsafe resources from reuse. Handle fatal exits through host isolation and durable recovery. Never catch globally and continue using uncertain state.

### 3.4 Parallelism is optional

Order admission per session, commits per document and delivery per watch. Use one session key for writes from different windows. The remote machine remains authoritative for execution. Waiting on network, model or human input releases the decision path so stop, responses and revocation can proceed.

- **Single thread.** Core tasks need only take turns. The host supplies time, yielding, cancellation and external events. Bound work per browser task and yield to the event loop to avoid microtask starvation. Portable code requires no thread pool, blocking, filesystem or universal `Send` bound.
- **Native acceleration.** Desktop, iOS and Android can run independent reads, parsing and decoding in bounded pools. Limit CPU, I/O, in-flight bytes and per-workspace shares by device and foreground state. Check cancellation between chunks and recheck revisions on return. [Started blocking work](https://docs.rs/tokio/latest/tokio/task/fn.spawn_blocking.html) can outlive dropped handles. Return capacity only on actual exit.
- **Pressure.** Schedule workspaces fairly. Reserve capacity for stop, revocation, close and user responses. Shed prefetch, coalesce projections, shrink hidden windows and reject excess work if necessary. Bound the control lane too. Isolate connections that cannot deliver. On shutdown stop admission, cancel, save or hand over work and wait within a deadline. Require proof before reuse.
- **Web.** Share queries, transitions and SDK first. A standalone Wasm service must prove storage, single-writer control, custody, recovery, background behavior and memory separately. Running on a single thread satisfies only one of the [admission criteria](../../../../specs/rust-app-server-protocol.md#681-admission-criteria-for-a-standalone-wasm-service).

## 4. Move sending into Rust

`input/submit` carries the workspace, session, target machine, input ID, content or sealed reference and intent. Echo recoverable input immediately. On click freeze identity, target, configuration, references, attachment order and positions and reserve session order. Rust resolves those dependencies, authorizes, saves locally, syncs as needed, hands off to the machine and owns timeout and reconciliation. Model results enter the existing history and control data, then reach authorized windows through watches. A command response cannot replace history or advance the watch baseline.

**Keep the evidence separate.** Local `accepted` means admission only. Release the last unsaved copy only when `saved` covers the original and dependencies. Sync catch-up, machine receipt, ownership of recovery, model start and termination are separate facts and may interleave. The existing [delivery path](../../../../packages/components/src/lib/session-send-delivery.ts) and [machine entry](../../../../apps/cli-rs/crates/runtime/src/loro_session_runner/rpc_turns.rs) illustrate why acceptance into memory or a control document receipt alone cannot prove history durability. Only durable machine admission or a corresponding execution record proves `Taken`. For steps requiring restart recovery, persist the original identity, original or recoverable reference and reconciliation evidence before the first external side effect.

| Intent | Preconditions | Concurrent window or outage |
| --- | --- | --- |
| Normal send, queue | No executable row before attachments are ready. Later text cannot overtake it | Follow Protocol §8.3 per sender and session. Durable commit of `i7` to the same ordered sync carrier allows `i8`. Report `Taken` separately. Other sessions continue |
| `turn/stop` | Bind and recheck expected turn. Pause the original queue | Separate stop receipt from turn termination. If B already started `t8` when A stops `t7`, never stop `t8` |
| Interrupt and send | Capture the old activity before submitting. Track interruption and input separately. Preserve queue pause state | Settle an expired target without stopping the new one. Never substitute ordinary stop on an unsupported machine |
| Human Steer | Bind the active assistant turn. Distinguish applied, explicitly unapplied and unknown | Fall back to normal follow-up with the same ID only when explicitly unapplied, the machine owns no recovery and fallback is permitted. [Cross-machine agent delegation](../../../../specs/rust-app-server-protocol.md#86-stop-steer-respond-and-delegate) has its own rules |

**Lost reply after commit.** The SDK only reads `inputReceipt`. The personal service owns [identical acceptance recovery](../../implemented/architecture/2026-10-13-backend-independent-send-acceptance.md). Distinguish `ReconcileOnly` and `RetryAcceptance` in types. Only the recovery owner may construct the latter after checking the original, target grant, deduplication scope, fingerprint and durable cancellation. Recheck before dispatch. Coalesce connectivity, wake and manual retries. A missing receipt stays unknown but provably deduplicated acceptance can retry automatically. Exclude offered steer, abandonment and actions without atomic evidence. Decide fast dispatch separately. Persist abandonment and fence old jobs before releasing affected order. On failure keep unresolved order. Late receipts only update the original.

**Offline bursts.** Verify [writable replicas](../../../../packages/components/src/lib/roost-session-bridge.ts) separately from machine-only RPC. On replicas continue after each ordered save with receiver ordering guarantees. Upload confirmation governs [fast dispatch](../../../../packages/components/src/lib/session-send-delivery.ts). Machine-only paths without a durable ordered carrier wait for handoff. Input still local at shutdown can arrive only when its original replica comes back online.

**Storage compatibility.** Preserve existing SQLite, directories, Roost, Meta, document IDs, Streams and encryption formats. Query indexes are disposable. The old [input store](../../../../packages/components/src/lib/session-input-storage.ts) may contain the sole copy. Reconcile under its original identity and stop the old writer before handover. Keep unprovable outcomes unknown through migration. Test old write → Next read and append → old reopen. Also test self-host synchronization between independent directories. Each proves a separate property.

## 5. Detect, isolate and recover from failures

### 5.1 Trace a single action

Assign an ephemeral correlation ID to an interaction. Preserve causal links across SDK, service, storage, sync and machine. Record shared pulls once and link each waiter. Propagate only approved trace context between processes. Correlation IDs confer neither authority nor idempotence. Use [tracing](https://docs.rs/tracing/latest/tracing/attr.instrument.html) with `skip_all` and explicitly allowed fields. Instrument async jobs without holding an entered span guard across `await`.

| Area | Signals | Diagnosis |
| --- | --- | --- |
| List and history | Scheduling, authorization, first local read, first result, paint and catch-up times, scanned rows and bytes returned | Disk, lock, network, UI or accidental cloud dependency |
| Streaming | Source watermark, watch sequence lag, oldest unacknowledged age, bytes in flight, coalescing and refresh reason | Quiet upstream, service backlog or slow consumer |
| Sending and stopping | Admission, saving, dispatch, reconciliation, takeover, start and finish, current target match | Evidence, safe continuation and stale command rejection |
| Background work | Queue age, time since meaningful progress, attempts and budget, next wake, active resources and dropped logs | Spin, blockage, retry storms, leaks and blind spots |

Use monotonic clocks for local durations. Correlate devices by causality and local durations. Use bounded categories as metric dimensions and retain IDs only in restricted local records. Follow [error recording conventions](https://opentelemetry.io/docs/specs/semconv/general/recording-errors/). The outcome owner records one terminal event, inner retries record attempts, expected cancellation is separate. Give users stable error codes and available actions. Detect stalled work while it is running.

### 5.2 Bound automatic recovery

1. Assign one recovery owner per failure. Coalesce reconnects by source, fill gaps in shared sync and restore only visible watches in the SDK. Explicit reconnect joins the current attempt. Apply per-source and global [retry budgets](https://sre.google/sre-book/addressing-cascading-failures/), exponential backoff, jitter and server retry deadlines. Duplicate data, object recreation and window changes do not reset failure counts.
2. Reopen lost pages by anchor and isolate and rebuild corrupt derived indexes. Reconcile uncertain writes first and resume only with proof of safe recovery. Stop delivery on insufficient authority. Stop admitting writes that cannot be retained when storage is full. On exhaustion report degradation and wait for meaningful environmental change or a limited probe. Reserve CPU and connections for unaffected workspaces.
3. Extend the [diagnostic buffer](../../../../apps/cli-rs/bins/lody-app-server/src/diagnostics.rs) and [logging facilities](../../../../apps/cli-rs/crates/telemetry/src/init.rs). On first failure, lack of progress, uncertain reconciliation or exhausted retries, persist a bounded local record of surrounding events, versions, reason, stage, watermarks, queues and budgets. Merge repeats, rotate by size and age and count failed writes without recursive logging.
4. Exclude bodies, prompts, tool arguments, paths, keys, credentials and raw remote errors. Local mode keeps telemetry disabled. Export remains subject to [public diagnostic limits](../../../../packages/cloud-api/src/native-engine-diagnostics.ts) and user authorization. Authorized agents can analyze sanitized records, synthesize event sequences, shrink to the same failure and propose regression tests. No automatic raw uploads, production write replay or self-modifying production code.

### 5.3 Prove the next request still works

Apply the [containment rules](../../../docs/failure-containment.md) to each replaceable boundary. Pair each fault with a follow-up action. Verify healthy paths while the fault persists, then remove it and recover the original scope without restarting. Check durable state, deliveries, retry bounds and live resources on each replay.

| Injection | During failure | After recovery |
| --- | --- | --- |
| Stalled sync or failed turn in session A | A taken input never dispatches again. A can send its next eligible input. B can send, read and stop. Workspace switching never waits on A | Resuming sync cannot duplicate execution. Late failure cannot overwrite a newer turn |
| Lost handoff reply or missing exit evidence from an old execution | Distinguish possible local dispatch from retired execution. Isolate only risky writers and dependent successors. Reconcile or stop local redelivery under Protocol §8.4 | [Missing old release receipts cannot permanently reject new input](../../implemented/bug-fix/2026-10-29-inbox-no-durable-block.md). Never replay retired work and keep unsafe resources isolated |
| Rejected refresh, network flapping or revocation | Coalesce refresh by source and clear failed tasks on timeout. Pause only actions needing fresh evidence. Revocation ends delivery in scope immediately | Recheck on credential or material environment change. Old refresh cannot overwrite new identity. Cancel unowned timers when the last waiter leaves |
| Broken preview, [bridge serialization failure or transient load](https://github.com/LodyAI/Lody/pull/5437) | Degrade optional fields, keep malformed messages out of the send queue and release their reservations. Later valid messages, control replies and other windows progress | Reread only affected pages without skipping unconfirmed sequences. Bound backoff under sustained load without accumulating listeners |
| Storage failure, full diagnostic disk or shutdown timeout | Never claim a false save or discard the only input. Continue independent cleanup, retain live dependencies and bound shutdown | New work can retry once capacity returns. Reconcile possible commits by original identity. Reuse only after exit or fencing of the previous owner |

Each shared task tracks owner key, generation, deadline and waiters. Settle waiters on success, failure, timeout, cancellation or shutdown. Remove tasks by matching generation. Losing the last UI waiter cannot undo a taken write or cancel another owner's sync. Late exits cannot remove replacement tasks. Backoff occupies no business execution slot. Underlying work still running remains charged and concurrency limited.

## 6. Verification and delivery order

Run the same scenario from pure functions to real processes. Give each level its own pass criteria and isolate failures at the narrowest boundary. Existing starting points and missing evidence follow.

| Level | Start here | Evidence still needed |
| --- | --- | --- |
| Each edit | [Session reference model](../../../../apps/cli-rs/crates/kernel/tests/session_ref_model.rs), [sidebar vectors](../../../../packages/shared/tests/status-view.test.ts), [input behavior](../../../../packages/components/tests/session-send-delivery.test.ts) | Interleave reads, writes, cancellation, expiry and clocks. Exhaustively compare small paged, reverse and locate results against full queries. Patches equal fresh reads. Only atomic deduplicated acceptance can auto-retry |
| Simulated runtime | [Simulated clock and cloud](../../../../apps/cli-rs/crates/lody-sim/src/lib.rs), [fault combinations](../../../../apps/cli-rs/crates/lody-sim/tests/swarm_chaos_liveness.rs), [Today convergence](../../../../apps/cli-rs/crates/lody-sim/tests/today_crdt_convergence.rs) | Record seed, event order, logical time and fault points. Step through a replay. Exercise serial and parallel schedules, compare outcomes, pending writes and resource release |
| Real engine and machine | [Sending](../../../../apps/cli-rs/crates/lody-sim/tests/roost_send_create_daemon.rs), [Steer and queue](../../../../apps/cli-rs/crates/lody-sim/tests/roost_steer_mq_daemon.rs), [room sync](../../../../apps/cli-rs/crates/lody-sim/tests/shared_engine_room_sync.rs) | Real persistence, processes or actual implementations with a controlled model. Kill before and after commit. Check recovery, old reopen, stale stop and no resubmission after two-window abandonment across restart |
| Full Desktop | [Desktop runner](../../../../apps/cli-rs/parity-e2e/run-desktop-e2ee.mts), [controllable backend](../../../../apps/cli-rs/parity-e2e/fake-e2ee-cloud.mts), [self-host](../../../../apps/cli-rs/parity-e2e/mobile-selfhost-server.mts) | Isolate accounts and directories. Verify normal and Next bidirectional writes, cold restart, two windows on one document, weak network recovery, memory, privacy and shutdown. Report simulated and actual self-host results separately |

**Fault injection.** Test environments alone expose arm → wait for hit → assert intermediate state → release → confirm recovery and cleanup. Use an independent control path. Control both directions of HTTP, WebSocket and streaming subscriptions. Use a [network proxy](https://github.com/Shopify/toxiproxy#toxics) for bandwidth, latency and disconnects. Distinguish pre-commit rejection from a lost response after commit with explicit domain signals. Avoid timing guesses using fixed sleeps.

- Block cloud responses until an authorized local result arrives. Verify no offscreen bodies opened. Deliver remote data before, during and after initial reads. Exercise status-only catch-up, historical inserts and new streaming messages.
- Open two windows. Hold acknowledgments from A while B types continuously. Verify bounded A and responsive B. Switch A to another workspace without closing B's document. Revoke and close during reads, before delivery and during replacement. Never resurrect stale data.
- Set a simulation parameter such as three retries per source in 30 seconds. Window changes, reconnects and heartbeats without progress cannot exceed it. Recover missing work once. Distinguish scheduled idle from a stuck task. Record stalled duration, maximum queue, real progress and remaining owners after recovery.
- Control ledger advancement and key arrival independently. [Ledger sync](../../../../apps/cli-rs/crates/lody-client/src/e2ee_runtime/lifecycle.rs) attempts key recovery. Normal delivery should restore access immediately. To test write grace, confirm rotation, delay key delivery, verify entry to grace, rewind the simulated clock, prove a valid edit was rejected and absent from storage, then release and verify recovery.

**Measure memory in T1 too.** Trace live Lody allocations from cold start and use the empty shell to cross-check platform overhead. Measure the empty shell, static split view, real components with the same content, two active watches through the SDK and the editor in sequence. Hold row count fixed while paging both ways, streaming Chinese, switching workspaces and using IME composition. Track concurrent old and new pages, fonts and glyphs, layout, in-flight copies and hidden windows. Distinguish steady state, transient peaks and sustained growth. Test coalescing to one pending notification with the slowest consumer. Report a presentation mode that stays over budget under sustained load as unsupported. Shrinking protocol pages alone may be insufficient.

**Feedback speed.** Use scoped `cargo test -p` and `cargo check --target wasm32-unknown-unknown` for portable decisions and protocol. Use nextest for process isolation with groups for exclusive resources. Use [Cargo timings](https://doc.rust-lang.org/cargo/reference/timings.html) to measure clean targets, warm reruns, function edits, protocol type changes and full Desktop separately. Vary dependency optimization, debug information and linking independently and include runtime. Keep a symbolized diagnostic configuration. Reuse builds only after matching source, lockfiles, toolchains, features, platform and packaged resources. Isolate data and faults per case. Retain cold-start acceptance.

**Existing data paths for T1.**

| Entry point | Integration and verification |
| --- | --- |
| [Local workspace catalog](../../../../apps/cli-rs/crates/entry/src/local_workspaces_ipc.rs) and [metadata](../../../../apps/cli-rs/crates/lody-client/src/desktop_workspace/meta.rs) | Check the window, open folder, session existence and generation in the host. The `lw_` prefix grants no access. The existing observation supplies a full initial value. Verify batched indexing and a changes-only subscription for the sidebar, label incomplete coverage `partial` and never present page-local sorting as global order |
| [History selection](../../../../packages/shared/src/schema.ts) and [document reads](../../../../apps/cli-rs/crates/lody-client/src/desktop_workspace/docs.rs) | Keep `historyBackend` fixed, defaulting to Loro when absent. Observe the history in `session-{id}` before reading visible positions and fields. Discard results spanning transaction versions. Measure cold room load, oversized rows, wire frames and renderer peaks separately. Limiting response bytes alone gives no bound on prior room or field loading in the engine |
| [Direct Roost write](../../../../apps/cli-rs/crates/lody-client/src/desktop_workspace/roost.rs) and [send transaction](../../../../apps/cli-rs/crates/lody-client/src/rpc/roost_write.rs) | Preserve the channel for sessions that opted in. Neither a preflight comparison nor a `sealed:v1` receipt by itself proves atomic binding of ID to original content during concurrent writes. Test matching and conflicting concurrent submissions under one ID, disconnect after commit and legacy receipts for each channel. Without proof, reconcile only and never retry on another backend |

**First path.** A1 uses synthetic data through the real SDK and service core and compares native and browser steps. Implement `viewDelta` v1 only. Defer the page replacement proposal. T1 covers list, history, text send, streaming, stopping an old turn, two-window reconnect and reconciliation in a fresh local Desktop workspace. Test steer and restart interleavings early in the state machine. S3 owns interrupt-and-send and steer UI. H5 owns whole-instance restart. Next verify same-directory rollback and two-way self-host compatibility before expanding encrypted, cross-workspace and platform coverage.

## 7. References and trade-offs

| Reference | Borrow | Constraint for Lody |
| --- | --- | --- |
| Codex | [Typed start, steer and interrupt](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/app-server-protocol/src/protocol/common.rs#L1201-L1224) declare [serialization scope](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/app-server/src/request_serialization.rs#L59-L103). Exercise resume using a [controlled running turn](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/app-server/tests/suite/v2/thread_resume.rs#L6034-L6062) and check causality with [trace tests](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/app-server/src/message_processor_tracing_tests.rs#L666-L748) | Share admission order across connections for one session. Avoid its [unbounded in-process consumer queue](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/app-server-client/src/lib.rs#L5-L22) |
| Zed and GPUI | [Share in-progress buffer opens within a project](https://github.com/zed-industries/zed/blob/a83ce67129ca2ba66addf5f5707cd2aa775f9f5b/crates/project/src/buffer_store.rs#L921-L966), [recheck versions on async return](https://github.com/zed-industries/zed/blob/a83ce67129ca2ba66addf5f5707cd2aa775f9f5b/crates/project/src/lsp_store/semantic_tokens.rs#L147-L194), [save multiplayer execution plans](https://github.com/zed-industries/zed/blob/a83ce67129ca2ba66addf5f5707cd2aa775f9f5b/crates/collab/tests/integration/randomized_test_helpers.rs#L139-L219) and use [virtual time, seeds and leak checks](https://github.com/zed-industries/gpui/blob/8033604e6b36262fd4548998ff5d0091d824ff37/docs/src/concepts/testing.md#L124-L195) | Share loads while isolating authorized projections, edit origins and selections. Production needs no UI framework dependency |
| rust-analyzer and Turso | [Separate analysis from the outside world](https://rust-analyzer.github.io/book/contributing/architecture.html#birds-eye-view), [shrink simulation plans](https://github.com/tursodatabase/turso/blob/41ed11426dc461c07cf4870413b93df951391383/testing/simulator/main.rs#L209-L311) | Extract decisions that need deterministic replay. Confirm reduced cases still trigger the original failure class and invariant |
| Rust builds | Compare [Codex development settings](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/Cargo.toml#L667-L675) with [Zed incremental builds, symbols and targeted optimization](https://github.com/zed-industries/zed/blob/a83ce67129ca2ba66addf5f5707cd2aa775f9f5b/Cargo.toml#L905-L945) | Reduce the normal rebuild scope first. Measure in this repository before changing release parameters |
