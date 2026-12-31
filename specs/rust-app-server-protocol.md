# Lody Rust app-server protocol

Status: draft
Translation: current

[中文](rust-app-server-protocol.zh.md)

## 1. Requirements and scope

A user sends a message with an image. The window reloads while a second device watches the same session and another window edits Today. On return the user needs to know whether the message was saved, whether the machine took it and whether to retry. Even in a workspace with 100,000 messages, answering those questions should take only a small, targeted read.

### 1.1 Design goals

| ID | The user needs | Protocol guarantee |
| --- | --- | --- |
| R1 | A small interactive client | The current limit is **128 MB** of peak Lody frontend memory per renderer, excluding platform overhead such as Electron itself. Lists support paging, ordering, filters and direct lookup. Large objects support ranges. A background change cannot push the whole data set. |
| R2 | Identity and data protection across clients | Rust performs all Lody cryptography. The current identity and grants constrain every read, write and delivery. Connectivity, membership, device approval and content access are separately observable. |
| R3 | Recovery after a disconnect | Recover durable operations after losing the request number. Report acceptance, persistence, sync, handoff and final outcome separately. Report unknown when evidence runs out. |
| R4 | Offline edits and collaboration | Open documents on demand and retain unsent changes and conflicting input. Releasing a window leaves other windows and background work intact. |
| R5 | Consistent actions across platforms | Desktop, native iOS, Android and trusted thin clients use a common Rust Client SDK. Supported actions, watch results and recovery rules mean the same thing across bindings. Settings distinguish where a change was saved, sync and activation. |
| R6 | Independent extensions | Today and future plugins use the same restricted host capabilities. A host with the required capabilities needs no new core RPC for a new package. Mixed versions expose only compatible operations. |
| R7 | Availability after failure | Contain failure to the smallest scope that depends on the outcome. One bad item, failed turn or disconnected source cannot block later independent requests. Expose the reason and next step for affected work. |

### 1.2 Scope and conventions

This document specifies interactions between clients and the personal Rust app-server. It allows a one-time replacement of the local wire protocol. User data, remote capability negotiation, ACP and public MCP semantics survive that change. Database layout, port selection and individual plugin data models are outside its scope.

| Reading order | Sections |
| --- | --- |
| Design and interfaces | [§2 System model](#2-system-model) · [§3 Interface overview](#3-interface-overview) · [§4 Common call rules](#4-common-call-rules) |
| Connection and data | [§5 From connection to an open workspace](#5-from-connection-to-an-open-workspace) · [§6 Authorization, cryptography and security boundaries](#6-authorization-cryptography-and-security-boundaries) · [§7 Documents and sync](#7-documents-and-sync) |
| User actions | [§8 Input and execution](#8-input-and-execution) · [§9 Sessions, tabs and bulk selection](#9-sessions-tabs-and-bulk-selection) · [§10 Settings, configuration and account services](#10-settings-configuration-and-account-services) |
| Execution and OS integration | [§11 Machines, projects and background work](#11-machines-projects-and-background-work) · [§12 Host integration and shutdown](#12-host-integration-and-shutdown) |
| Examples and verification | [§13 Worked examples](#13-worked-examples) · [§14 Conformance scenarios](#14-conformance-scenarios) · [§A Implementation gaps and references](#a-implementation-gaps-and-references) |

[Demand-driven views](rust-app-server-views.md#1-requirements-and-scope) specifies paging, memory limits and Code Collab V3 for every read. [Workspace plugins](workspace-plugins.md#1-requirements-and-scope) specifies packages, Services and Agent Tools. Both use the identity, authorization and recovery rules in this document.

The [implementation and migration DAG](../.agents/notes/proposed/architecture/2026-12-30-rust-app-server-migration.md) for all three documents identifies parallel work, per-scope cutover prerequisites and evidence for retiring old entries.

The sections below specify intended behavior. “Must” and “must not” state requirements. “May” indicates a choice. Examples illustrate rules and acceptance scenarios test them. [§A Implementation gaps and references](#a-implementation-gaps-and-references) records implementation gaps. **The standalone Web cutover still needs a product decision** under [§6.8](#68-standalone-web-cutover).

## 2. System model

A bounded renderer must be able to evict offscreen data. Recovering work across disconnects requires progress to outlive windows and connections. Keys must also stay outside the renderer. Together these constraints put authoritative state in Rust, scoped reads in the UI and user actions in commands.

### 2.1 Actors and trust boundaries

The personal service interprets intent and checks authority. The components responsible for writing, syncing and executing each confirm their own steps. The **owner** of a step is the component that can verify its outcome.

```mermaid
flowchart LR
D[Desktop or native UI] -->|Platform binding| C[Rust Client SDK]
T[Thin client or trusted Web] -->|Restricted binding| C
C -->|In process, local IPC or trusted display channel| R[Personal Rust app-server]
R -->|Deployment-specific access| B[Convex or self-hosted control service]
R -->|System interaction| H[Trusted host]
R -->|Scoped views and transactions| P[Isolated plugin Service]
R -->|Document sync and object storage| S[Streams and object service]
R -->|Separate authorization| A[Execution machine]
```

| Deployment | Data owner | Disconnection |
| --- | --- | --- |
| Desktop, native iOS and Android | Desktop runs a local service. A native app can embed that Rust service and use UniFFI. The same boundary applies within a process | If cloud connectivity fails, authorized local replicas can remain editable. The service retains pending sync work |
| Remote thin client or Web with trusted display support | Connect to the user's personal service. Its admitted host is the encrypted workspace endpoint. The thin client handles display, input and protected system transport | Disconnect prevents fresh reads, save guarantees and independent merge. Temporarily retain only bounded unconfirmed input for the original identity to reconcile. Independent offline use requires a local service |

All windows of one renderer share 128 MB for Lody UI, data, SDK, plugins, dedicated workers and in-flight copies. Report platform and independent personal service costs separately. Keep 32 MB as a later optimization target. [Views §5](rust-app-server-views.md#5-memory-budget-per-renderer) governs accounting and acceptance.

### 2.2 Lifecycle of an operation

| Phase | Client need | Evidence | Definition |
| --- | --- | --- | --- |
| Connect | Which peer is connected | Handshake establishes identity, role, version and resource limits | [§5.1](#51-handshake-and-caller-eligibility) |
| Select and check access | Which workspace and which actions | Directory, access evidence and allowed actions, available before attachment | [§5.6](#56-workspace-connectivity-access-and-actions) |
| Read and edit | Which portion is visible | Version, coverage and sync in the view. Edits target the observed object | [§7](#7-documents-and-sync) |
| Submit and recover | How far the action got | The command confirms established facts. A receipt recovers them by business identity | [§4.4](#44-outcomes-errors-and-retries) |
| Release and exit | Which work continues | Watches, attachments, host instances and remote work have distinct lifetimes | [§12.6](#126-reset-shutdown-and-upgrade) |

A connected window can have an offline workspace. An authorized workspace can still be waiting for a key. A synced message can still await handoff. Each state must be independently observable.

### 2.3 Shared Rust Client SDK

When opening a session, the UI picks the message to show and when to scroll back. The SDK maintains that window and watches for changes. The personal service determines which messages are visible, where to read them and which inputs are durable. **SDK** below means the caller's Rust library. The existing `lody-client` and document engine remain on the service side.

| Layer | Responsibilities | Boundary |
| --- | --- | --- |
| UI and platform binding | Controls, scroll anchor, input method, optimistic echo, lifecycle signals and OS interaction. Forward cancellation and release to the SDK | Supply the observed target, version, user intent and available memory. Components need no wire sequence numbers |
| Rust Client SDK | Handshake, request correlation, connection generations, reconnection, watches, paging, delta application, acknowledgement, refresh, budgets and release | Expose bounded current values, coverage, loading, available actions, typed errors and receipts. Merge only established evidence about outcomes |
| Personal Rust app-server | Authorization on each operation, domain rules, queues, recovery evidence, cloud access, cryptography, sync, queries and projections | Deliver permitted data and verifiable outcomes. Never trust SDK claims about permissions or cache state |

**The UI uses three kinds of domain operations.** Names illustrate bindings. See the [interface overview](#3-interface-overview) for connection state, reconnection and host callbacks.

| UI need | SDK contract |
| --- | --- |
| Read once | `read(query, window)` returns a bounded result. Cancellation ends this wait only |
| Keep visible | `observe(query, window)` returns a disposable handle. Listeners receive current state first, then the latest available window. `move(window)` changes position within that query. Following an edge and staying on a row are distinct choices. Changing filters or order starts a new query. `close()` is idempotent and ends callbacks |
| Submit intent | Use a role-specific operation such as `session.send(input)`. Merge echo, notifications, responses and reconciliation by business ID. For unknown outcomes the SDK checks the receipt. The service decides whether an operation can resume under [§4.4](#44-outcomes-errors-and-retries) |

**Watch lifetime.** Components may share a watch only with identical connection, grant generation, purpose, query, projection, window and budget. Distinct edit sources can share underlying reads at the service but cannot share watches containing folds, selection, echo or undo state. Give each its own reference and split before scrolling independently. Cancel pending reads and close the watch on last release. On reconnection the SDK revalidates identity and restores visible windows using their original positioning intent. Old callbacks, pages and cursors cannot cross generations.

**Cross-language delivery.** Start from the version each listener actually took. Deliver a bounded window initially and on structural changes. For continuous updates deliver changed rows, contiguous fragments or references under the original grant. Keep one pending notice for a slow UI and coalesce changes when it takes the value. A UI showing “好” can take “的。” in one update. If two rows changed include both. Fall back to the current row or window when continuity is uncertain. Never copy the page across the bridge per fragment. Track consumption locally without extra wire acknowledgements. Deliver command results separately and prioritize mandatory clears.

Desktop delivers Rust SDK results to TS through a restricted bridge. Swift and Kotlin use UniFFI. A thin client may embed the same library and trusted Web may use its unprivileged Wasm build. [§6.6](#66-cross-device-display) still governs remote display. In-process calls may skip serialization but enforce the same validation, cancellation and limits. Charge UI-side SDK buffers, language conversions and pending results to the renderer. The SDK holds no cloud credentials, Lody keys, complete documents or second durable outbox.

### 2.4 Sharing Rust with Web

Build the calling SDK, service domain core and host adapters separately. The **SDK** connects to different personal services. The **service core** shares command decisions, authorization, query projections, delta production and recovery rules. The **host** provides storage, custody, network, clocks, system randomness, log output, scheduling and system interaction. Storage adapters report commit evidence, definite failure or an unknown outcome. The core decides whether to report `saved` or resume. Expose differences through the capability intersection in [§4.3](#43-types-and-capability-negotiation).

| Deployment | UI to service | Service and upstream owner |
| --- | --- | --- |
| Desktop, iOS, Android | Platform binding → Rust SDK → local IPC or in-process call | Native host runs the Rust core with deployment-specific cloud adapters |
| Web display | Page → unprivileged Wasm SDK → trusted display channel | A separate personal service. Closing the page releases display resources only. The page has no workspace connection to Convex, Streams or object storage |
| Standalone Web host, pending review | Page → same SDK → bounded message channel → Rust service in a worker | Browser adapters host the portable service core and connect to permitted upstreams subject to [§6.8](#68-standalone-web-cutover) |

Separate the two Wasm builds by purpose. The page uses only the unprivileged SDK. Portable code cannot require processes, native sockets, file locks or a specific async runtime. Build the SDK and portable core separately for the browser target. Check transitive dependencies for native features. Do not advertise local agents, system terminals, arbitrary directories or persistent background jobs where browsers cannot provide them. A selected and authorized remote executor can still offer its own capabilities.

## 3. Interface overview

This index covers 67 named requests, three one-way notifications and three local adapter methods across the three documents, along with the remaining domain actions, selectors and extension interfaces. [SDK bindings](#23-shared-rust-client-sdk) use these interfaces. [Convex integration](#59-convex-and-cloud-responsibilities) stays inside the service. [§4 Common call rules](#4-common-call-rules) applies to every method.

| Entry | Direction | Purpose |
| --- | --- | --- |
| [§3.1 Reads, watches and query selectors](#31-reads-watches-and-query-selectors) | SDK ↔ personal service | Read, watch, push, acknowledge, invalidate and cancel. A selector identifies the data |
| [§3.2 Connection, identity and workspace](#32-connection-identity-and-workspace) | Local adapter or client → personal service | Connection, account, workspace, pairing and governance |
| [§3.3 Input, execution and sessions](#33-input-execution-and-sessions) | Authorized client → personal service | Input, queue, execution and sessions |
| [§3.4 Configuration, machines, jobs and host](#34-configuration-machines-jobs-and-host) | Authorized client or trusted host → personal service | Configuration, machines, jobs, host lifecycle and OS integration |
| [§3.5 Domain actions, host callbacks and dedicated channels](#35-domain-actions-host-callbacks-and-dedicated-channels) | Per action | Domain actions with names still open, reverse requests and dedicated channels |
| [§3.6 Plugins and Code Collab V3](#36-plugins-and-code-collab-v3) | Client, plugin, host and execution machine | Plugins, tools and existing Code Collab V3 operations |

Named requests go from the caller to the personal service. Host callbacks are listed separately. Adapter calls run locally. Selectors, V3 operations and plugin SDK capabilities are valid only at their own entry points. This is a semantic index. Each unnamed domain action still requires its own closed type.

### 3.1 Reads, watches and query selectors

| Interface | Input or direction | Immediate outcome | Definition |
| --- | --- | --- | --- |
| `view/read` | Query and window (optional refresh on the first account directory page), or watch, observed sequence and baseline revision | Item, page, range, loading state or refresh result | [Views §2.1](rust-app-server-views.md#21-methods-and-notifications) |
| `view/watch` | Query, window and optional push limits. Move by prior watch and new window | Initial result, `watchId` and effective limits at one cut | [Views §4.1](rust-app-server-views.md#41-create-replace-and-close) |
| `view/changed` | Service → SDK, one-way | Applicable delta, window invalidation or watch termination | [Views §4.2](rust-app-server-views.md#42-deltas-and-invalidations) |
| `view/ack` | SDK → service, one-way | Cumulative acknowledgement of applied deltas permits more pushes | [Views §4.3](rust-app-server-views.md#43-acknowledgement-and-recovery) |
| `scope/invalidated` | Service → SDK, one-way control | Stop delivery and clear display data under the old grant | [§6.5](#65-offline-use-revocation-and-cleanup) |
| `watch/close` | Watch identity | Releases this watch only | [Views §4.1](rust-app-server-views.md#41-create-replace-and-close) |
| `call/cancel` | Pending `view/read` on this connection | Request cancellation. The original read must still settle | [Views §2.1](rust-app-server-views.md#21-methods-and-notifications) |

The following selectors are inputs to read or watch. [Views §6 Query catalog and definitions](rust-app-server-views.md#6-query-catalog-and-definitions) defines filters, order and lookup keys for each family.

| Query family | Named selectors and other subjects | Definition |
| --- | --- | --- |
| Entry and workspace | `startup`, `runtimeState`, `workspaceState(workspaceId)`, `attention`, directories, pending operations and `inputReceipt` | [Views §6.1](rust-app-server-views.md#61-entry-workspaces-and-notifications) |
| Projects and execution | Projects, repositories, PRs/MRs, `machineState`, agents and ACP | [Views §6.2](rust-app-server-views.md#62-projects-machines-and-external-sources) |
| Sessions and navigation | Sidebar, `navigation`, `history(session, messages)`, `sessionState(sessionId)`, search and `candidates` | [Views §6.3](rust-app-server-views.md#63-sessions-navigation-and-search) |
| Collaboration, configuration and governance | Inbox, bots, jobs, settings, `draft`, memory, diagnostics, `providerSetup`, `providerLimits`, admission, ledger and `sendEligibility` | [Views §6.4](rust-app-server-views.md#64-collaboration-configuration-and-governance) |
| Content and media | Document and plugin viewports, files, diffs, terminals and previews | [Views §6.5](rust-app-server-views.md#65-documents-files-and-media) |

### 3.2 Connection, identity and workspace

| Interface | Target or input | Outcome and verification boundary | Definition |
| --- | --- | --- | --- |
| `transport.state()` | Adapter, this connection | Connection state and local network hint | [§5.2](#52-ui-connection-to-the-personal-service) |
| `transport.watch()` | Adapter, this connection | Current value followed by changes | [§5.2](#52-ui-connection-to-the-personal-service) |
| `transport.reconnect()` | Adapter, this connection | Coalesced attempt. Connection requires a successful handshake | [§5.2](#52-ui-connection-to-the-personal-service) |
| `auth/start` | Installation, method and attempt | Next step in sign-in or registration | [§5.3](#53-startup-and-account) |
| `auth/cancel` | Original attempt | Ends this attempt. Check redemption only with evidence, otherwise preserve the unknown outcome | [§5.3](#53-startup-and-account) |
| `auth/retry` | Current account recovery | Rechecks the account. Startup shows progress | [§5.3](#53-startup-and-account) |
| `auth/signOut` | Current account generation | Invalidates the identity. Local and remote cleanup are separate | [§5.3](#53-startup-and-account) |
| `workspace/select` | Window or navigation and workspace | Selects a target, including a locked one | [§5.4](#54-discovery-selection-and-creation) |
| `workspace/create` | Account and creation inputs or original request to resume | Tracks creation, payment, device setup and backup | [§5.4](#54-discovery-selection-and-creation) |
| `workspace/attach` | Connection, identity and workspace | Binds a limited scope and reports readiness | [§5.7](#57-attach-and-detach) |
| `workspace/detach` | Existing attachment | Releases this attachment only | [§5.7](#57-attach-and-detach) |
| `workspace/reconnect` | Explicit workspace | Starts or joins a check. Read workspace state for completion | [§5.8](#58-workspace-reconnection) |
| `pairing/start` | Device and attempt | Pairing progress. Approval requires separate checks | [§6.3](#63-control-operations-and-recovery) |
| `admission/decide` | Request, device and observed key package version | Decision and key delivery are separate | [§6.3](#63-control-operations-and-recovery) |
| `machine/resolveConflicts` | Devices and forks observed by the owner | Remaining conflicts and execution eligibility | [§6.3](#63-control-operations-and-recovery) |
| `ledger/audit` | Workspace and verification scope | Audit progress and gaps | [§6.3](#63-control-operations-and-recovery) |
| `ledger/compare` | Ledger versions to compare | Relationship and proven prefix | [§6.3](#63-control-operations-and-recovery) |

### 3.3 Input, execution and sessions

| Interface | Target or input | Outcome and verification boundary | Definition |
| --- | --- | --- | --- |
| `input/submit` | Original input, pinned target, attachments and configuration | Confirms local acceptance. Look up further steps by input ID | [§8.2](#82-submission-and-attachments) |
| `input/retry` | Original input ID | Resumes only missing steps with deduplication evidence | [§8.3](#83-reconciliation-and-retry) |
| `input/abandon` | Original sender, target and input ID | Durably stops local redelivery. Remote outcome is independent | [§8.4](#84-stopping-local-redelivery) |
| `queue/move` | Row and neighboring positions | Revalidated order | [§8.5](#85-queueing-editing-and-withdrawal) |
| `queue/edit` | Row, edit lock, observed version, save operation ID and editable content | Lock or in-place save result | [§8.5](#85-queueing-editing-and-withdrawal) |
| `queue/promote` | Selected row and optional `interruptExpectedTurnId` | Checks idle or interrupts the observed active turn, lock and pause state, then runs under the original `inputId` without pausing the queue | [§8.5](#85-queueing-editing-and-withdrawal) |
| `queue/withdraw` | Row and input ID | Machine confirms withdrawal, start or unknown | [§8.5](#85-queueing-editing-and-withdrawal) |
| `turn/stop` | Expected turn or activity | Stop request and turn outcome are separate | [§8.6](#86-stop-steer-respond-and-delegate) |
| `interaction/respond` | Pending request, server-issued binding version/token and choice | Executor adopts at most one answer | [§8.6](#86-stop-steer-respond-and-delegate) |
| `session/retrySync` | Session and original target | Repairs session and history sync without resending | [§9.1](#91-readiness-and-target) |
| `session/editAndResend` | Original user turn and replacement ID | Result by replacement ID | [§9.2](#92-history-forks-and-proposals) |
| `session/fork` | Source turn, location and destination ID | Creation and readiness are separate | [§9.2](#92-history-forks-and-proposals) |
| `session/goal` | Session and goal action | Goal state and queued work | [§9.2](#92-history-forks-and-proposals) |
| `proposal/decide` | Session, item, card and baseline | Target save and card disposition are separate | [§9.2](#92-history-forks-and-proposals) |
| `session/markRead` | Observed read position | Advances to that boundary only | [§9.3](#93-reading-naming-and-closing) |
| `session/markUnread` | Selected item | Unread marker with activity time preserved | [§9.3](#93-reading-naming-and-closing) |
| `session/acknowledgeFailure` | Original failure message | Acknowledges this failure only | [§9.3](#93-reading-naming-and-closing) |
| `session/suggestTitle` | Session, attempt ID and generate or cancel | Title candidate or that attempt’s cancellation result | [§9.3](#93-reading-naming-and-closing) |
| `session/setTabClosed` | Tab and observed relationship | Shared tab state | [§9.3](#93-reading-naming-and-closing) |
| `session/setCollaborationStopped` | Logical session tree | Per-machine setting and actual stop reported separately | [§9.3](#93-reading-naming-and-closing) |
| `session/setParent` | Session and new parent or detach intent | Verified relationship | [§9.4](#94-sidebar-archive-and-delete) |
| `session/setStatus` | Target, observed version and status | Per-item outcome and affected scope | [§9.4](#94-sidebar-archive-and-delete) |
| `session/undoStatus` | Original operation and unchanged items | Reverses only applicable changes | [§9.4](#94-sidebar-archive-and-delete) |
| `session/terminate` | Observed machine session instance | Executor confirms this instance ended | [§11.1](#111-machines-projects-and-source-control) |

### 3.4 Configuration, machines, jobs and host

| Interface | Target or input | Outcome and verification boundary | Definition |
| --- | --- | --- | --- |
| `settings/change` | Owner, target, version and changes | Outcome and activation conditions per save unit | [§10.1](#101-changing-a-setting) |
| `provider/install` | Machine, kind and target version | Installation or upgrade job and stage | [§10.4](#104-providers-mcp-and-roles) |
| `provider/probe` | Saved configuration | Measured capabilities, source and progress | [§10.4](#104-providers-mcp-and-roles) |
| `provider/authenticate` | Machine, configuration and flow | Current interaction, verification and publication | [§10.4](#104-providers-mcp-and-roles) |
| `machine/ping` | Machine | This round trip | [§11.1](#111-machines-projects-and-source-control) |
| `machine/sample` | Machine | Fresh sample or failure | [§11.1](#111-machines-projects-and-source-control) |
| `machine/restart` | Target machine | Do not resend after an uncertain restart | [§11.1](#111-machines-projects-and-source-control) |
| `machine/upgrade` | Machine generation, target and recovery policy | Progress, actual version and rollback per machine | [§11.1](#111-machines-projects-and-source-control) |
| `schedule/save` | Task, revision, generation and target | Save, registration and cloud alarm tracked separately | [§11.3](#113-schedules-and-automations) |
| `schedule/run` | Observed version and manual run ID | Handoff, start and outcome by run | [§11.3](#113-schedules-and-automations) |
| `automation/configure` | Session or tab and specific option | Independent settings | [§11.3](#113-schedules-and-automations) |
| `automation/cancel` | Original wait ID | Cancels that wait and unsent continuation | [§11.3](#113-schedules-and-automations) |
| `surface/update` | Window and visible sessions | Updates or clears time-limited visibility | [§12.1](#121-visibility-and-push) |
| `push/register` | Trusted host, installation, account generation, channel, purpose and binding version | Registers a token or live activity and confirms its binding | [§12.1](#121-visibility-and-push) |
| `push/unregister` | Trusted host and versioned prior binding | Revokes the local binding and reports remote cleanup separately | [§12.1](#121-visibility-and-push) |
| `share/intake` | Trusted staging manifest and edit or send intent | Draft or outbox handoff | [§12.2](#122-receiving-and-publishing-shares) |
| `share/publish` | Frozen selection and original request | Check upload, sealing and publication separately | [§12.2](#122-receiving-and-publishing-shares) |
| `runtime/networkChanged` | Service host, instance and increasing version | Records a network hint. Connectivity needs verification | [§5.2](#52-ui-connection-to-the-personal-service) |
| `runtime/suspend` | Managing host, instance and OS budget | Drain and lock release for both stores | [§12.4](#124-suspend-resume-and-reclaim-memory) |
| `runtime/resume` | Managing host and instance | Resumes and rechecks identity, rights and watches | [§12.4](#124-suspend-resume-and-reclaim-memory) |
| `runtime/trimMemory` | Instance and reclamation target | Reclamation of reloadable copies | [§12.4](#124-suspend-resume-and-reclaim-memory) |
| `agent/start` | Trusted host and local instance | Starts local execution. Check readiness of the selected instance | [§12.5](#125-local-agent-and-instance-state) |
| `agent/stop` | Trusted host and local instance | Stops local execution while preserving the workspace | [§12.5](#125-local-agent-and-instance-state) |
| `agent/restart` | Trusted host and local instance | Serializes restart by instance and rechecks ownership and preferences between steps | [§12.5](#125-local-agent-and-instance-state) |

### 3.5 Domain actions, host callbacks and dedicated channels

| Boundary | Interfaces specified by responsibility | Definition |
| --- | --- | --- |
| Both peers | Verify credentials and negotiate role, version, capabilities and limits | [§5.1](#51-handshake-and-caller-eligibility) |
| Display and personal host | Grant, renew, revoke, submit intents for visible targets and versions and transfer approved device content | [§6.6](#66-cross-device-display) |
| Service → trusted host | Purpose-bound confirmation, credential entry, file selection, response and cancellation | [§6.1](#61-roles-and-reverse-requests) |
| Workspace administration | Invites, links, applications, seats, members, transfer, rename, leave, deletion and account closure | [§5.5](#55-membership-and-workspace-lifetime) |
| Devices and keys | Claim, confirm pairing, rotate keys, update devices, revoke, share, audit and recover | [§6.3](#63-control-operations-and-recovery) |
| Session access | Machine, audience, session and registered-root grants | [§6.4](#64-single-session-sharing) |
| Documents | Open on demand, edit ranges and selections, save, sync, index and release | [§7](#7-documents-and-sync) |
| Send preparation | `attachment/stage` (`begin`, `chunk`, `status`, `list`, `original`; business lane) and `attachment/cancel` (control lane, returns `{ canceled }`) for an attached workspace scope | [§8.2](#82-submission-and-attachments) |
| Execution and delegation | Interrupt and send, steer, delegate batches, deliver via inbox and continue | [§8.6](#86-stop-steer-respond-and-delegate) |
| Session administration | `session/create`, `session/rename`, `session/setArchived`, `session/setPinned`, `session/delete`, `session/batch`, `session/createTab`, `session/newChild`; assignment, naming, grouping, archive, restore, delete and bulk selection | [§9.4](#94-sidebar-archive-and-delete) |
| Navigation ordering | `navigation/moveSession`, `navigation/moveSection` (reorder sessions across groups and reorder pin sections with optional layout revision CAS) | [§9.4](#94-sidebar-archive-and-delete) |
| Drafts | `draft/save` and `draft/clear` (per-connection versioned draft store); edit, restore, clear and consume by identity and entry | [§10.3](#103-draft-lifetime) |
| Execution setup | `settings/change`, `provider/install`, `provider/probe`, `provider/authenticate`, `catalog/create`, `catalog/update`, `catalog/delete`, `agent/rename`, `agent/delete`, `agent/selectSessionModel`; authentication interactions, model refresh, MCP, Roles, quick prompts and provider-specific actions | [§10.4](#104-providers-mcp-and-roles) |
| Accounts and services | Profile, credentials, GitHub, payment, usage, diagnostics and feedback | [§10.5](#105-account-billing-and-diagnostics) |
| Machines and projects | `project/add`, `project/remove`, `project/archive`, `project/enable`, `project/stop`; machine lifecycle, project directories, repositories, worktrees, PRs/MRs and conflicts | [§11.1](#111-machines-projects-and-source-control) |
| Dedicated channels | Terminals, tunnels, web annotations, device preview and control | [§11.2](#112-terminals-web-and-device-preview) |
| Background work | `schedule/save`, `schedule/run`, `automation/configure`, `automation/cancel` (control lane); scheduled messages, pause, resume, cancel and per-item cleanup | [§11.3](#113-schedules-and-automations) |
| Inbox and bots | Reminders, cards, bot requests, triggers, channels, memory and migration | [§11.4](#114-inbox-bots-and-memory) |
| OS notifications | Trusted hosts pass incoming pushes to the personal service to verify recipient, expiry and summary | [§12.1](#121-visibility-and-push) |
| OS sharing | Receive external content and deliver links, images or static copies | [§12.2](#122-receiving-and-publishing-shares) |
| Data transfer | Local directories, export, import and cloud migration | [§12.3](#123-local-directories-transfer-and-cloud-migration) |
| Installation host | Reset, binding repair, process handoff, exit and upgrade | [§12.6](#126-reset-shutdown-and-upgrade) |

### 3.6 Plugins and Code Collab V3

| Caller and entry | Scope | Definition |
| --- | --- | --- |
| Package → host | Declarations for navigation, links, controls, settings, catalog, events, transfer, CLI and tools | [Plugins §3.1](workspace-plugins.md#31-registration-and-native-ui) |
| `plugin/invoke` | Bound action, version, arguments and business identity. Reads use views | [Plugins §3.2](workspace-plugins.md#32-queries-actions-and-system-resources) |
| Service → Rust | `docs.root`, `docs.resolve(key)`, `docs.newRef()`, scoped projections and single-document transactions | [Plugins §5.1](workspace-plugins.md#51-documents-references-and-indexes) |
| Service → Rust | `blobs.put(writeId, source, destination)`, `blobs.read(ref, range)`, `pickFolder()` and restricted system resources | [Plugins §5.3](workspace-plugins.md#53-objects-directories-and-quotas) |
| Service → personal service | Optional `compute`. Plugin actions start or cancel work. Views expose progress | [Plugins §6](workspace-plugins.md#6-optional-local-compute) |
| Execution machine → plugin | Agent Tools per installed package and turn authority. Today retains `lody_today` and `lody_today_edit` | [Plugins §7.7](workspace-plugins.md#77-agent-tools-cli-and-migration) |
| Rust → V3 | `Browse` uses `query(dir)`, `search` and `check`. `Files` uses `query(file)`, `read` and `locateLine` | [Views §7.2](rust-app-server-views.md#72-directories-search-and-file-reads) |
| Rust → V3 | `DiffList`, `Diff`. `diff` pins a comparison and `diff-read` retrieves sides or patch segments on demand | [Views §7.3](rust-app-server-views.md#73-comparison-and-diff-reads) |
| Rust → V3 | `Save` uses `single` or `begin → put → commit`. `status` reconciles and `abort` cancels staging | [Views §7.4](rust-app-server-views.md#74-save-and-reconciliation) |

## 4. Common call rules

### 4.1 Messages and scope

| Message | Required fields | Lifetime |
| --- | --- | --- |
| Request in either direction | `id + method + params` | ID is unique per connection and initiating direction |
| Response | Original `id` and exactly one of `result` or `error` | Matches that request only. Errors carry a stable code and identifiers needed for reconciliation |
| Notification in either direction | Typed event without `id` | Scoped to the corresponding grant, watch and version. May precede the command response |

### 4.2 Identifiers and scope

| Identifier | Scope | Use |
| --- | --- | --- |
| Request `id` | Connection and initiating direction | Match one response. Allocate new requests after reconnect |
| Grant scope `scopeId` | Service-assigned for one grant generation on this connection | The SDK invalidates all derived results with this scope. The ID conveys no authority |
| Watch `watchId` | Current connection and watch request | Associate changes, refresh, replace or close. Disconnect releases it |
| Business identity | Verified caller, original scope, stable target and object ID | Verify work across connections. Input uses the message ID, execution the turn ID, approvals and delegations their own IDs |
| Observed revision | Original object or query result | Check a write precondition or a read baseline. Grants no access |

Startup, sign-in and pairing can be scoped to an installation or account. Error wording, current selection and a new connection’s request number cannot identify prior work.

### 4.3 Types and capability negotiation

Each core method determines parameter and result types, allowed roles and binary payloads. Notifications are typed too. Rust owns the executable core protocol definition. Clients share a role-constrained call interface. Remove nested `client/execute` actions and untyped event payloads. Keep explicit authorization for built-ins. Validated declarations constrain dynamic plugins. They cannot dispatch core methods. Windows need no storage selection, remote envelope construction or encryption routing logic.

Available actions are the intersection of client adapter, Rust service, target capabilities and current authorization. The handshake advertises only versions, limits and query families visible to the current role. Large catalogs are paged.

- Rust defines selectors and commands as distinct closed types. TS, Swift, Kotlin and thin clients share versioned fixtures for arguments, results, enums and integer ranges.
- Identities, revisions, cursors and values beyond safe integer range must round-trip losslessly. Disable the capability on missing required fields or incompatible action versions. Ignoring optional display fields must preserve them on writes.
- Declare roles, effects, verification and shutdown behavior per action. Each effect must specify a lookup identity and deduplication scope or state that retry is unsafe. Reading a name, probing, renaming and removing may each need different rules.

For every visible action trace the control through query, intent and owner to an outcome. During migration run the same business cases through real bridges, runtimes and machines including unsupported and read-only paths. Window operations, system permissions, menus, browser partitions and application installation stay on the host. Rust absorbs raw document ports, generic RPC and key operations.

### 4.4 Outcomes, errors and retries

Reads retrieve authorized state without subscribing or starting an agent. Watches acquire the baseline and changes in one operation. Commands confirm established facts only. The service requests purpose-specific system interactions from a trusted host.

| Observation | Meaning | Next step |
| --- | --- | --- |
| `Busy` | Overload rejected the request before execution | Bounded retry with backoff |
| Definitive denial or conflict | A precondition failed | Keep input and reread the authorized target and revision. A changed payload on retry under the same identity must return a conflict |
| `OutcomeUnknown` | Timeout, disconnect or reply loss leaves a sent write unresolved | Look up the original receipt with `view/read` (when available) first. For input, only identical acceptance with §8.3 atomic deduplication evidence may auto-retry |
| Missing record, expired identity, changed machine owner or unavailable verification | Evidence remains insufficient | Keep the outcome unknown. Never recreate deleted history or expired identity. Use a new input ID only for a deliberate new send |
| Owner verifies safe recovery | Original ID and content deduplicate, or the same state can be set again under still-valid conditions | Resume only missing steps. Other writes must not retry automatically |

Reading the current value does not identify the writer. Only evidence from the owner tied to the original operation confirms its completion. Keep an unknown result when no receipt is available. Client-generated IDs and local serialization cannot supply upstream deduplication or version checks.

After restart even the request ID may be missing. For work promised to survive restart, its owner retains original identity and required recovery evidence before the first effect. Outbox, pending workspace creations and installations each expose outstanding items within the currently authorized scope, including first sends before a session appears in the catalog. Reconcile by original ID without guessing from history. Mark limits for temporary preparation or uncertain retention and never promise recovery for those items.

**Failure scope and recovery ownership.** A failed request ends that request. Pause only actions that require an unavailable dependency. Continue admitting independent requests. Report the cause, scope, confirmed stage and safe next step. Retain input where allowed. Never turn a rejection, timeout or failed shared task into a permanent session, workspace or service state.

| Trigger | Local response | What remains available |
| --- | --- | --- |
| Invalid optional preview, statistic or decoration | Omit the field or show a placeholder and record a diagnostic. Mark incomplete projection coverage under the view rules. Never infer deletion or sync from absence | Read other rows and continue. If identity, grants, integrity, required structure or a write precondition cannot be verified, reject the affected read or write |
| Sync failure, stream interruption or model failure | Mark only that source or turn. Never redeliver a taken input. Retain confirmed saves and unsynced work | Read authorized local windows. Decide later sends under §8 without waiting for unrelated catch-up |
| Transient network failure, expired credentials or failed refresh | Coalesce refresh per account, credential source and grant generation. Suspend only actions requiring fresh evidence while eligibility is unknown. Enforce definitive denial, revocation, lock and expiry under §6 | Work within valid offline grants. Re-evaluate on reconnect, foreground, reauthentication or explicit retry without a restart. Never silently switch accounts or weaken authorization |
| A connection can no longer frame or deliver messages | Isolate that logical connection and release its watches and buffers. Reopen with a fresh generation. Keep late results out of the new connection | Other windows and independent requests continue. Reconcile uncertain writes by their original identity |

Give each cause one recovery owner. Retry automatically only when the step is safe to repeat. Bound attempts, per-attempt and total time, concurrency and backlog. Respect server delays and use jittered backoff. Stop hot loops at exhaustion and release capacity. Coalesce manual reconnect with background recovery. A material change or due probe can retry. Duplicate signals cannot renew a budget forever. Diagnostic failures cannot trigger business retries or prevent cleanup.

### 4.5 Concurrency, cancellation and flow control

The owner orders conflicting operations. Stops, host responses and other sessions must progress while waiting on an agent, network or person. Cancelling a wait, closing a watch, withdrawing queued input, stopping work and undoing an effect are distinct operations.

Project file preview, terminals, simulator media and remote tunnels retain their channels. Code Collab saves still reconcile by original version and save identity. Preserve the draft on conflict or uncertainty. Reserve capacity for Stop, close and reverse replies so large files and slow windows cannot consume it all.

Both control and content obey [Views §5.2 Message limits and flow control](rust-app-server-views.md#52-message-limits-and-flow-control). At a limit, narrow the window, pause production or report the limit explicitly. A full dump is never a fallback.

## 5. From connection to an open workspace

### 5.1 Handshake and caller eligibility

Local clients use Unix sockets, Windows named pipes or in-process adapters. The handshake verifies credentials, protocol major version, role and capabilities and negotiates message and in-flight limits. Reject any required mismatch. Cross-device use also requires [§6.6 Cross-device display](#66-cross-device-display).

Each window instance owns a logical connection even over a shared transport. The trusted bridge scopes access by source and preserves SDK request IDs throughout. Cancellation, notifications, acknowledgements and closure use the same ID space. An encoding failure before dispatch rejects just that request. Reconcile a failed write response by original operation. If a watch update cannot be encoded or delivered, invalidate or terminate the watch without silently skipping an update. If ordered delivery still fails, the port changes or the window reloads, close only that instance’s connection.

### 5.2 UI connection to the personal service

| Adapter state | Permitted behavior |
| --- | --- |
| Connecting, reconnecting or disconnected | `transport.state()` gives current state and disconnect reason. `transport.watch()` starts with the current value and releases on close. The local network hint is online, offline or unknown. Live workspace state is unknown |
| Service unreachable | The button invokes `transport.reconnect()` locally and coalesces concurrent requests. Never send that request over the broken connection. |
| Connected | Report connected only after handshake. Recheck identity and target. Rebuild only needed attachments and watches. Report loss when the connection dies. |

On loss of the connection or port replacement, stop old delivery, cancel watches and isolate in-flight results. Apply the deployment and authority rules in [§6.5](#65-offline-use-revocation-and-cleanup) to already displayed content. If only upstream is down, the local service continues to check valid offline authority. On reconnect verify the original device, identity, target and current permissions before opening fresh scopes. Never accept new data on old scopes.

The host running the personal service reports network changes through `runtime/networkChanged` or an equivalent local callback. Include instance, increasing revision, foreground state, availability, interface type, constrained and metered hints. Accept only the latest revision for the instance. It can trigger rechecks or defer warming, never establish connectivity. A display device changing networks affects only its own connection.

### 5.3 Startup and account

`startup` is a single-item view for a trusted local entry point. Return deployment and supported sign-in methods, current attempt, account recovery, selected workspace and available actions. Distinguish restoring, cache only, verified, temporarily unverifiable, confirmed invalid and signed out. Preserve local work after exhaustion. `auth/retry` needs no workspace. Local-only deployments expose a stable local user and directory without cloud sign-in. A saved login is a startup hint only.

| Action | Scope and result |
| --- | --- |
| `auth/start` | Start supported sign-in or registration. Verification, resend and password reset requests report the next step. Sending mail does not sign the user in. Native resets finish on a trusted site. Distinguish unverified, denied, throttled and unsupported |
| Callback and `auth/cancel` | Route OS and browser callbacks to the original installation channel and attempt only. Keep credentials out of ordinary views. Cancel only this attempt. After a timeout check only with existing credentials or evidence specific to the attempt. If unverifiable keep the outcome unknown and end that attempt. Allow a fresh sign-in without redeeming the original code again |
| `auth/signOut` or switch account | Invalidate the old generation immediately. Report local sign-out, credential clearing and remote cleanup separately. Late results cannot restore the previous identity |

### 5.4 Discovery, selection and creation

**Directory discovery**

Watch the directory on account recovery, even when empty. A first-page account directory `view/read` may request `refresh: true` without a workspace. Coalesce concurrent refreshes for that login and return verification progress or the latest result. Reject the option on continuation pages. Refresh neither signs in nor attaches a workspace. Foreground return, network recovery and membership changes also trigger reconciliation. Pause directory watches in the background and rebuild independently with backoff on return. Stale replies cannot undo a completed local create, rename or departure.

**Selection and direct navigation**

`workspace/select` changes only the current window or native navigation selection. A locked workspace may still show authorized management and recovery actions. Resolve notifications, invitations and deep links directly by the intended account, workspace ID or alias and target. Recheck when identity and catalog are ready. A target switch or timeout ends only this navigation, preserving the original action. Check whether this entry supports waiting for unlock. A missing page cannot establish absence. Never redirect to another target, autojoin or unarchive.

**Creation and recovery**

For new requests only, `workspace/create` checks creation flags, mode, slug availability and allowance. Reconcile a resumed attempt by original identity and request first. Its own slug or allowance consumption cannot block it. Still verify identity, mode and authority for the actual action. Report creation, payment, device preparation and backup separately. Rust persists the account, name, slug and original genesis for encrypted requests. Resume by request. Archiving hides it and suppresses auto-resume. Before deleting a confirmed pending request reconcile its original identity. Delete a created workspace through its owner. Drop a request directly only with proof of no reservation. Unknown outcomes and failed deletion retain the request and archive state.

### 5.5 Membership and workspace lifetime

**Membership and ownership**

Ordinary membership supports per-recipient invitations, acceptance or withdrawal, join link replacement or revocation, a reason for applying and per-request decisions. Show and recheck seat cost before approval. Use membership identity, never just email. Check authority separately for name, slug, icon, role, removal and transfer. Transfer requires an existing member and confirmation of the workspace name. Ordinary members can leave directly. An authorized administrator removes encrypted members through the ledger.

**Deletion and account closure**

Check subscription restrictions before deletion. Scheduled cancellation is not expiration. An owner without keys can delete under existing account authority. Report account closure and individual workspace results separately. Service confirmation or absence from both complete directories can establish removal from the account alone. Neither proves device revocation or authorizes key deletion. Failed refresh or navigation cannot undo confirmed effects. Late receipts cannot override a newer selection.

### 5.6 Workspace connectivity, access and actions

Before selection, read account service state from the startup view. For one target, use `view/read` or `view/watch` with `workspaceState(workspaceId)` and an explicit ID under the current local identity or account. Visible workspaces and pending applications are queryable before `workspace/attach`. Reading does not select a workspace, start a network connection or open content. Invisible and nonexistent targets give the same result.

The service must return these fields at one revision.

| Field | Question answered |
| --- | --- |
| `cloud`, `meta` | Is the account service reachable? Is this workspace's Meta connected? Each reports unknown, idle, connecting, syncing, online, reconnecting, offline, blocked or not applicable, with the last confirmation time, plus a reason code and next retry time where applicable. On expiry of online evidence report unknown or reconnecting. System network hints cannot renew it. Meta is online only after joining and catching up on each connection. Individual document progress and execution machine reachability have their own views |
| `access` | Are the account and service host device admitted? Rust reports authorized, pending approval, unverified, denied, revoked or not applicable, with evidence time and a cache-only flag. Label cached evidence as the last verified result, never a fresh online check. For ordinary cloud workspaces verify mode and membership. For encrypted ones report membership, device approval, ledger-verified enrollment and current key availability separately. Approval without confirmed enrollment remains unverified. With verified membership and enrollment but no usable key, show authorized and awaiting key. Encrypted content stays closed. If only the latest key is missing, allow the verified readable range |
| `actions` | Can this caller open content, edit locally, sync and reconnect? Give reasons for restrictions such as sign-in, pairing, unlock or key delivery. Apply the read-only, offline and revocation rules in [§6.4](#64-single-session-sharing) and [§6.5](#65-offline-use-revocation-and-cleanup). Cloud status and cloud admission do not apply to local-only workspaces. A timeout or missing list row cannot establish revocation. Displayed results grant no rights. Recheck every operation |
| `recovery` | Is a check in progress? When did the last one finish and what blocked it or caused failure? Keep only the latest state. After completion update the UI from the actual state of each field |

Check actual Rust capabilities and blocking reasons per step. An adapter limited to reading or changing memory cannot claim commitment. `workspaceState` distinguishes locked, unbound, recovery needed, incompatible storage, genesis conflict, sealing held and upgrade required. Report readable coverage, current key availability and ability to seal separately. Waiting for a new key does not remove access to still-authorized old content. Previous-epoch writes require the existing 15-minute grace conditions. Reconnection cannot renew the window. Update actions on expiry and recheck at use.

### 5.7 Attach and detach

`workspace/attach` binds the connection, actual identity, workspace, engine and authorization generation. A purpose can only narrow that scope. `workspace/detach` releases only the caller’s attachment. Account admission can precede attachment. Opening a directory or attaching a workspace does not imply full sync. See [§7 Documents and sync](#7-documents-and-sync).

**First key.** For a verified admitted device still missing the first key, allow a control-only reader attachment. While the user waits in the foreground, the service shares key reception by identity and workspace. Observe the mailbox or recheck with capped backoff when hints are unavailable. An empty mailbox is inconclusive. Ledger heads alone cannot signal arrival. Recheck admission and keys before opening content for remaining demand. Stop the corresponding task on access loss, account change or last release. Pause waiting driven by a backgrounded UI.

### 5.8 Workspace reconnection

With the service reachable and permission to query and retry, call `workspace/reconnect({workspaceId})`. A `Display` submits only authorized intents for a visible target at the observed revision.

| Condition | Rust behavior |
| --- | --- |
| Detached | Refresh admission evidence only. A pending applicant can check again |
| Attached | Recheck access. While waiting for the first key, check only control state and key reception. With content permission repair needed Meta and document connections, including disconnected rooms under an online parent |
| Local-only, blocked or permanently closed | No network in local-only mode. Explain blocks. Never restart after permanent closure |

A check cannot recreate the workspace, force full sync, replay commands or start pairing.

| Immediate result | Meaning |
| --- | --- |
| `started` | A check has started |
| `joined` | A check for the same identity, workspace and authorization generation already exists. This request shares its outcome |
| `blocked` | Cannot check now. Includes the reason |
| `notApplicable` | Local-only, no network required |

Manual retry, foreground, wake and network recovery share this path. Authorize each window separately and coalesce eligible concurrent requests. Starting or joining confirms admission only. Check the view in [§5.6](#56-workspace-connectivity-access-and-actions) for the outcome. After a lost reply read again and retry safely.

Bound automatic retry count and apply backoff. Keep manual retry available after exhaustion. Never restart a permanently closed owner. Discard stale results after identity, engine or authority changes or a newer check. Other workspaces remain unaffected.

Rust isolates short-lived sync grants by environment, login generation and workspace. Stop using a cached grant on expiry, rejection or endpoint change. Where recovery is permitted, renew under the original identity and verify the current endpoint. Isolate failures to that scope. One sync rejection cannot prove account logout. Never reuse prior grants after confirmed revocation.

### 5.9 Convex and cloud responsibilities

When a user joins a workspace on a phone, it should appear even on a desktop with an empty directory. The **personal service** watches the account, reconciles ordinary and encrypted membership sources, checks admission and updates the affected directory pages. The SDK watches a directory view. One upstream change may affect several views and one view may combine several sources.

| Data or action | Authority and personal service responsibilities | UI and host responsibilities |
| --- | --- | --- |
| Login, membership, invitations, workspaces and visible machines | Manage login sessions, credential refresh, cloud queries and writes. Verify machine, project and session visibility against ordinary cloud grants. For encrypted workspaces directory and ledger head changes prompt verification under [§6](#6-authorization-cryptography-and-security-boundaries) | Open the sign-in page and return callbacks to the original attempt. Observe `startup`, the directory, `workspaceState` and paged details |
| Seats, entitlements, usage, push registration and cloud settings | Read authoritative values and verify each action's outcome. Keep the owners in [§10.2](#102-settings-owners-and-activation). Device preferences and machine settings stay with their owners | Request OS permissions, obtain the push identifier and open payment pages. Check outcomes on return |
| Sessions, documents, attachments and execution | Obtain scoped short-lived credentials. Use the selected history store, Streams for sync and object storage for binary data. The authorized executor calls the model and reports execution results | Submit intent and watch `sessionState` and the history window. Convex does not relay each model fragment |

**Shared service ports.** The personal service accesses hosted Convex or a self-hosted service through typed domain ports on `LodyControlBackend`. Keep public contracts in `packages/cloud-api`. Share request and result mapping, subscription management, renewal and error handling in Rust. Hosts supply transport, system custody, login interaction and trusted deployment configuration. Auth, control, Streams, object and push endpoints may differ.

**Deployment and identity.** Isolate credentials, subscriptions, visible caches and push bindings by deployment and login generation. Durable work retains its original deployment, account and operation identity. Reauthorize after sign-in before reconciliation or resumption. On endpoint changes stop old delivery first. Never replay across deployments or fall back to the default cloud.

**Access boundary.** The UI, SDK and plugins have no direct workspace cloud connection, personal credentials or generic proxy for calling cloud functions by name. Executors keep their own machine identity. Local-only deployments never initialize or probe product cloud services. Local workspaces in a cloud build also work independently of cloud access.

**Upstream watch lifetime**

1. Share equivalent reads by deployment, account and login generation, workspace, grant generation, visible fields, operation and normalized arguments. The foreground account owns the directory. Visible views, outstanding work or active authorization scopes hold other reads until last release.
2. Do not block the initial read on a live connection. When a source supports observation but cannot guarantee continuity from the initial snapshot, start the read and subscription together. Show verified results, reconcile any gap once subscribed and coalesce hints received during the read. After reconnect, foreground return or missed events catch up from verified state. Report live, refresh only or unavailable and last verification per source. Discard retired subscriptions and stale responses even on immediate reopen with identical arguments. Apply [§6.5](#65-offline-use-revocation-and-cleanup) when authorization evidence is insufficient.
3. Use the login service's organization list for ordinary membership. A Convex membership fingerprint triggers revalidation. Verify encrypted membership separately. Merge by workspace ID and retain verified encryption status. Page summaries and fetch members separately. Report limited coverage on missing pages, truncation, dropped records or failed sources. Never infer departure, revocation or a downgrade to ordinary from these gaps.
4. Only complete results with hard size limits may be read once and sliced. Other sources require targeted reads or consistent versioned pages. Report limitations instead of subscribing to unbounded data and trimming. Replace a list used for authorization only after checking completeness. Apply explicit targeted denials immediately.

**Migration.** Check actual upstream support per operation for single reads, observation, conditional writes, deduplication and receipts. Defer only actions missing required guarantees. Compare old reads within their original authorization. Before taking over writes, retire the old entry, transfer pending operations and verify a single writer. If the new path fails, keep original business IDs and unresolved outcomes. Never fall back to the old writer for a second attempt. [§6.8](#68-standalone-web-cutover) covers standalone Web.

## 6. Authorization, cryptography and security boundaries

### 6.1 Roles and reverse requests

| Role | Allowed operations and limits |
| --- | --- |
| Local window | Read views and submit commands under current rights. No key management. Static sharing is limited to published content |
| Trusted host | Own OS interactions and permitted local Agent lifecycle actions. Ordinary calls have deadlines. System prompts may wait for an answer, cancellation or host replacement. Responses bypass work awaiting them |
| Read-only diagnostics | Read approved diagnostics without taking over the host |
| Runner | Bind source, execution context and actual user. Authorize targets separately. After a clean turn, finish follow-up work under the grant. Stop, exit or a new turn ends it. Calling another user’s private Bot grants no access to private chat |

For a system interaction initiated by a window, the trusted host binds it to the original operation and source UI instance (desktop page, iOS scene or Android Activity). Recheck before opening and on reply. If the instance is destroyed, reloads or loses authority, cancel the interaction and discard late replies. Never route it to the focused window instead. Reconcile committed effects by original operation.

**Encrypted workspace derivation rules take precedence.** For shared members only the active driving turn can derive work, and only on that machine. Descendants retain one non-derived, personally signed root and share at most 20 durable start reservations across restarts. Check member rights, machine sharing and all implicated projects at start and subsequent protected actions. For an owner on the same machine retain and revalidate the root signer. Recheck root authority before owner cross-machine dispatch and retain the machine signature path. Runner behavior, plugin tools, continuation and steer fallback cannot override these restrictions.

### 6.2 Key custody and cryptography

**Rust app-server performs all Lody cryptographic operations, including for Web.**

- The trusted side holds login credentials, device identities, key rings, recovery material, ledger proofs, stream tokens, attachment keys and signed originals. Purpose-specific service adapters use system key stores, passkeys and non-exportable hardware keys. Trusted UI handles system confirmation and returns a limited result.
- Windows and plugins cannot receive key encryption keys (KEKs), arbitrary signing payloads, raw key wrapping material or generic decryption or signing authority. KEK protection, passkey responses and recovery files stay on the trusted service host. Missing OS capabilities disable the corresponding action.
- Keep personal OS custody and failure protections. Machine credentials cannot substitute for a personal identity. A new service host joins or recovers independently as a personal device.

This also covers ordinary workspaces. Rust handles protected ACP exchanges, Git and machine configuration requests, Code Collab signatures and file digests, sharing credentials, backups, attachments, images, streaming transfer and cache verification. `UiClient` no longer calls `seal`, `openContent` or `sign`, or receives stream tokens. Resolve references into manifests and keys inside the service. Views cannot pass through raw document JSON, operation logs or key-bearing manifests. Render share PNGs locally on the service and deliver by grant. Only the authorized recipient and explicit delivery path may receive a share credential. Keep it out of general logs, caches and history.

| User action | Required evidence |
| --- | --- |
| Sign in, create, invite, join, pair or recover | Bind account, original request and genesis. Resolve uncertainty by original request. Account pairing may precede opening any workspace. Candidates only filter. Track approval, verified ledger, device membership, usable current keys and repair separately per workspace. Open available workspaces first. Never create a plaintext substitute while keys are pending |
| Inspect people, devices, sharing policy or recovery | Verify ledger originals, continuity, devices and policies. Handle epoch changes, key delivery, recovery vaults, device notes and revocation. Page redacted projections only. Directories, labels, head notifications and server tombstones alone can neither grant nor end access |
| Open or modify a session, image, file or plugin | Admission depends on verified mode and local identity. Without encrypted evidence, pending classification preserves existing host-local rights. Desktop may edit an existing copy. Native creation and plaintext outbox persistence still require admission. Block ordinary transports, send admission, sharing, export and remote display until classification. Retire a contradictory provisional instance and isolate pending content. Retained encrypted evidence prevents downgrade. Control-only access cannot open content or execution channels |
| Sync, submit, answer, schedule, use remote files or tools | Rust constructs and verifies actions, signatures, authorization generations, replay evidence and responses. Recheck purpose before sealing, execution and delivery. E2EE protects documents, Meta, history, objects and applicable RPCs. Never ask UI to assemble ciphertext or verify signatures. Presence uses only the approved plaintext allowlist |
| Share, copy, migrate or hand content to an Agent | Before any read or upload for a static share of encrypted data, confirm publication of a server-readable copy. Display permission grants no disclosure authority. Tools and models receive only authorized projections. No raw collaboration documents, keys or unrestricted file paths in those results |

### 6.3 Control operations and recovery

Control operations may be available before content can be read. Authority for each step depends on evidence verified by the personal service.

**Personal pairing and machine claims**

`pairing/start` supports codes on either side, automatic requests and reverse scanning. Bind previews, replacement codes, pending decisions, rejection, withdrawal and approval of selected workspaces to the attempt. Check the device and request-specific code. A ledger code cannot substitute. Separate expiry, refusal and withdrawal. Closing a page does not prove withdrawal. Check machine claims, machine identity and the displayed digest separately from personal pairing.

**Invitations and governance**

Separate email or link issue and revocation, application, approval or refusal and collection. Rust checks the request on the issuing device. Failed verification blocks approval. Follow existing confirmation rules if verification is unavailable. Owner or Admin explicitly submits `admission/decide` bound to the request, device and reviewed key package revision. Replacement requires review. Only repair missing delivery after approval. Bind role change, transfer, removal and revocation to the exact membership or device. Rust desktop Owner removal rotates atomically. Admin removal can rotate separately. Distinguish device revocation with and without rotation. Confirm the workspace name for the last unbacked device.

**Explicit key rotation**

Authorized users may request rotation on its own. Share progress by account, workspace and original epoch. Track ledger publication, local installation, delivery and acknowledgement separately. Neither a cleared reminder nor page closure proves completion. Preserve existing sends and local data on failure. Resume only missing steps.

**Machine sharing and suspension**

The owner signs the complete set for the machine, device generation and policy revision. Disabling team sharing retains project choices and session grants. Reread on conflict. Only explicit retry changes the request. `machine/resolveConflicts` verifies the reviewed machine device and fork set. Report remaining conflicts and actual resumption separately.

**Device profiles**

Report display details only for the current personal device from its own host. Deduplicate by device and profile revision. Profiles and notes cannot establish identity. Reporting failures or missing data cannot block governance.

**Ledger and repair**

`ledger/audit` fills history by version up to verification from genesis and reports progress and gaps. `ledger/compare` reports match, newer, older with or without proven prefix, mismatch or unknown. Ordinary UI gets verified results only. A trusted local Rust surface alone may display public record bytes on demand outside the display protocol. Separately authorize clearing corrupt cache, resetting observation progress and archiving a workspace or account identity. Only after confirmed wipe may supported devices confirm checkpoint replacement against original genesis and previous revision. Success leaves an unbound, locked device.

**Recovery**

Expose account vault, coverage and events before opening a workspace. Distinguish standalone recovery files, vault, passwords and Passkeys. Verify that a selected file reopens. Never remove the last unlock method. Require and reverify the file before depending on it alone. Backup, recovery and vault replacement report governance and content access per workspace. Allow resuming or abandoning unfinished steps. Retire old devices only after verifying key delivery to new recovery devices under the original plan. Closing a watch never abandons work.

### 6.4 Single-session sharing

1. Manage team and individual read grants separately by machine, session and audience. Only the current machine owner may change them. Show intent immediately, serialize by machine, recheck conflicts and preserve newer choices on late replies. The service obtains and signs the complete encrypted policy.
2. Pending choices and version hints grant no access. Combine effective grants and apply inheritance for direct tabs and side chats. Read access includes history and permitted Turn Diff. It grants no execution, management, terminal, file write or machine-wide file rights.
3. Reading registered roots or live Diff in ordinary workspaces requires separate scope confirmation by the owner unless already covered by machine rights. Existing shares never expand automatically. Follow [session access](session-access.md) and [V3](code-collab-v3.md).

Recheck grants even when content stays unchanged. Track ordinary machine, project and session visibility. Track encrypted ledger and machine sharing policy separately. Policy versions can change independently of the ledger. On a version hint verify the latest policy under current device identity, machine generation and existing rules before recomputing inheritance. An account summary alone grants no access.

The service filters history and references per viewer. Existing workspaces share content keys. Members holding those keys have no guarantee of per-session cryptographic isolation.

### 6.5 Offline use, revocation and cleanup

**Display scope invalidation.** The service assigns each delivery scope a connection-unique `scopeId`. Mark protected results with this scope. Later notices can refer to it via a bound `watchId`. A projection combining sources needs its own scope. Revalidate it when any source narrows access. On narrower permissions, lock, hard expiry or loss of authorization control integrity, stop delivery under the old scope, discard queued data and send `scope/invalidated {scopeId}` using independent control capacity. Disconnect the affected connection if delivery fails.

The SDK and binding immediately hide and clear affected pages, one-shot results, content references and pending deltas. Cancel old watches. Control can precede the initial result. Exclude old callbacks until all in-flight deliveries drain. Close that connection if tracking would exceed its limit. Only revalidation can open a new scope. Clearing a display never authorizes deletion of durable local data. Disconnection and offline retention follow deployment rules.

**Three verification outcomes.** One-shot results may stay visible. Share checks by scope independently of content watches. Recheck before expiry. Report the scope and hard retention deadline. The SDK accepts protected results only for valid scopes. A scheduled recheck and hard grant expiry are distinct events.

| Outcome | Colocated Desktop or native UI | Cross-device Display |
| --- | --- | --- |
| Valid, including verified offline admission | With a connected service and valid offline admission, a cloud outage beyond five minutes still allows paging and opening other authorized local sessions under existing grants | Subject to the §6.6 lease and an active connection |
| Temporarily unverifiable or plain disconnect | Pause deliveries and actions requiring new proof. Show disconnected or pending. Retain only that identity’s visible bounded windows and unconfirmed input. Allow local scrolling and continued draft editing without new protected reads, exports or writes | Clear displayed content immediately on disconnect. Retain unconfirmed input only under §6.6. If only cloud connectivity fails, the connected host uses valid evidence |
| Confirmed denial, revocation, identity mismatch, Lody lock or an authorization control gap | Immediately stop and clear affected views and in-memory input before new delivery. Switching cloud accounts clears old account scopes | Clear immediately as well. Old leases cannot be reused |
| Expiry alone, without confirmed loss of access | Clear received content and projections. Mask and retain only independently identifiable unsent user text in the original window’s memory, still budgeted. Restore after verifying the same identity, target and grants. Clear on confirmed loss, identity switch, lock or close | Clear input with content on lease expiry |

**Local retention ceiling.** Local `lw_` folders bind to the local identity without a network timeout. Only on local UI disconnect or if even offline admission cannot be verified, retain old ordinary cloud and encrypted views for at most five minutes from the last service confirmation of display eligibility, capped by the earliest existing admission, offline, device or display deadline. This can only shorten a grant. Retain nothing when proof must be continuous, cleanup cannot be enforced independently or a restricted remaining lifetime cannot be verified. Coalesce renewals while connected without polling each view. The SDK expires remaining time independently on a monotonic clock. Retry and disconnect never renew it. Mask on suspension. Check time and authority before resuming, clearing if elapsed time is uncertain. The draft exception excludes quoted bodies, remote completions, attachments and plugin results. Clear inseparable content. Use memory in the original window only. This does not permit persistence, reopening or expansion. Clearing leaves securely saved pending work intact.

Distinguish lost control ordering, undeliverable known invalidation and intentional revocation disconnect from ordinary outage. The host blocks delivery and enforces clearing via an independent control path. Close the affected display instance if clearing cannot be confirmed. Connections without this protection cannot use local retention.

**Offline and cleanup.** Local folders belong to the local machine identity across sign-in changes. Preserve verified local admission for ordinary and encrypted workspaces separately. Only the specified latest-ledger outage permits existing remote machine windows of 24 hours for same-member reads, four hours for same-member execution and 15 minutes for other members, still subject to sharing policy. Failures never renew these windows. Stop on explicit denial or untrusted evidence. Restart requires online revalidation. This exception grants no display access.

| Event | Required behavior |
| --- | --- |
| Lody lock, scope closure, logout, cache cleanup or transient failure (apply retention above) | Invalidate affected in-flight results. Keep identities and uncertain operations held by the service |
| Interrupted grant evidence | When continuous verification is required and evidence is insufficient, pause affected delivery and recheck. Losing optional ledger hints does not invalidate existing evidence or trigger polling. A missing list entry cannot confirm revocation |
| Narrower ordinary grants or shares | On confirmed denial immediately end affected and inherited access. Durably invalidate stale admission caches across restart and offline fallback until newer authorization. This does not justify clearing device keys |
| Confirmed encrypted member or device revocation | A ledger verified locally from pinned genesis explicitly removes the member or revokes the device, or the original device credentials receive a matching typed denial under that account. Immediately end that identity’s access and display grants. Pairing again does not inherit them |

Isolate and drain by original account, workspace, genesis and device identity. Treat indexes and plugin-private data like their sources. Follow each host’s custody rules for terminal markers, deletion scope, key retention and replacement timing. Resume interrupted cleanup without letting old callbacks affect a new identity. Other workspaces stay available.

### 6.6 Cross-device display

**Remote display adds a personal grant.** It defaults off and exposes neither the local port nor management interface. The user verifies the requesting display and pairing on the unlocked personal host, chooses account, workspace, read or specific interactions and expiry. Bind a separate display credential to this user, device, host and grant. Only the trusted host can approve it initially. Grants are inspectable and revocable. They create no workspace device entry and copy no workspace device key. A shared executor, relay or cloud service cannot take over through machine identity.

#### 6.6.1 Channel and display lease

- System adapters on both ends establish a mutually authenticated, confidential, integrity-protected end-to-end channel to the confirmed peers. Disable early data. Relays carry only protected traffic. The client system handles transport credentials and protection only. Disable remote display without trusted device credentials or protected transport.
- At each connection verify current users, device credentials, scope and expiry at both ends. Bind a fresh connection generation. Old numbers and cursors cannot restore access. The service issues short display leases. Renewal or reconnect cannot extend the underlying grant. On loss of contact immediately obscure the screen and release pages, caches and handles. Retain only bounded unconfirmed input within that lease. Display lock, backgrounding, suspension, account change or lease expiry also clears input. Enforce expiry locally even offline. Revalidate before resuming.
- Timeout, handshake interruption or a failed connection from an unauthenticated peer rejects that attempt only. It cannot terminate a grant or displace a verified connection. Withhold delivery until verified. The original device may retry under the original conditions. Replace an existing connection only after successful authentication.

#### 6.6.2 Screen lock, application lock and revocation

- **Distinguish host screen lock from Lody lock.** System lock immediately hides local content and by default stops remote display under the rule below. On an unlocked host the user can explicitly enable continued display and reconnection during system lock for this device. This defaults off and explicitly includes both manual and automatic screen lock. Only a previously connected display qualifies within the original grant and deadline while the same user, personal custody and current rights remain verifiable. After disconnect the same foreground device must authenticate again, establish a new channel and invalidate the old connection. An expired lease cannot be reused. While locked prohibit new devices, grants, pairing, expansion and disclosure of secrets. Withhold this option where screen lock cannot be distinguished from sleep or custody loss.
- Lody lock, stopping display, host sleep, loss of custody, confirmed identity change, explicit denial of the current grant or verified revocation stops delivery and renewal. Signal cleanup and discard late results. The screen lock option cannot override these events. Require fresh host verification before resuming. Stopping display or revocation ends the grant. The display clears the screen and input on receipt. If unreachable, loss-of-contact and local expiry rules apply. Already seen or copied content cannot be recalled.

#### 6.6.3 Controls, input and files

- `Display` can only observe granted views, submit authorized intents bound to visible targets and versions, and reconcile its own actions. Separately grant copying, import, export, writing and execution. No management connections, machine RPC, arbitrary paths, host takeover or identity confirmation. Intersect the grant with current rights at every delivery and execution. Device pairing, disclosure of secrets and changes to admission or grant expansion require trusted host confirmation.
- Built-in screens reuse bounded SDK views and typed actions. Keep layout, language, accessibility, input composition and focus local. The service checks the current view, visible target, permitted action and observed version. A stale click must never hit another row after reorder. Submit intents without replaying keys, drag or composition. Only dynamic plugins negotiate [host controls](workspace-plugins.md#31-registration-and-native-ui). Enable only lossless actions when controls are missing. The display protocol delivers no executable scripts.
- File grants name device, direction, version and purpose. After picking a file on the display, confirm transfer to the personal host, then stream. Only a validated, stored file can be referenced. Downloads go to a user-selected destination after completion. Permission to read a host file grants no transfer to a display or executor. Clipboard, camera, microphone and browser require the corresponding gesture and system permission. Cache cleanup cannot erase user files or guarantee removal from the system clipboard.

### 6.7 Local custody handoff

A custody change on the same machine also requires per-workspace verification. While the previous custodian remains usable, prove the new service can recover the identity, trust anchor and pending records, or use existing pairing or recovery to admit a new identity and verify access to original content. Settle work bound to the previous identity first in the latter case. Never sign on its behalf. Block cutover for an affected workspace if any step fails. Preserve the only admitted device while approval is still needed. Keep a single writer for that installation throughout the handover. Never fall back to renderer decryption.

### 6.8 Standalone Web cutover

The new protocol enables only authorized `Display` access by default. In this mode pages, workers and Wasm cannot hold workspace identities or perform Lody cryptography. Without a personal service or trusted channel, offer only guidance to install or open a trusted host. Never switch automatically to standalone hosting, open a workspace in the page or delegate decryption to the cloud or an execution machine.

#### 6.8.1 Admission criteria for a standalone Wasm service

The goal is to open a Web workspace without a desktop or phone online. The service runs in a dedicated worker. The UI uses the same operations from [§2.3](#23-shared-rust-client-sdk). **This deployment has no approval to take over live workspaces.** A same-origin worker cannot establish isolation from the page or guarantee a separate renderer process. While cryptography must stay outside the renderer process, ordinary workers cannot perform it, including protected requests for ordinary workspaces. Browser custody needs a separate trust decision, revised custody and recovery contracts and the following verification.

| Capability | Evidence required from the host and service |
| --- | --- |
| Identity and custody | Pages and plugins can only read projections and submit intent through authorized operations. The service alone holds identity and upstream credentials, with dedicated adapters for protected storage and user confirmation. Verify same-origin authority boundaries, device admission, recovery, revocation and custody failures. A worker, a non-exportable key or successful login cannot prove isolation |
| Storage and tabs | Persist and recover documents, pending inputs and receipts transactionally. Rebuildable indexes can be discarded. Isolate deployment, installation and storage partition, account and workspace. Allow one writer per replica. Other tabs connect to the owner or wait with cancellation and a deadline, then report contention. Suspension or timeout never proves retirement. Verify it before takeover. Never interpret quota, read-only access, eviction or loss as a successful save, empty store or plaintext workspace |
| Network and execution | Use browser-supported HTTP and WebSocket adapters for the services in [§5.9](#59-convex-and-cloud-responsibilities). Verify login renewal, cross-origin rules, Streams catch-up, chunked objects and remote dispatch. Deliver only to authorized machines. Limit capabilities on failure and never hand credentials to the page to forward requests |
| Interruption and recovery | Suspension or termination can occur at any step. Saving must not depend on unload handlers. Report `saved` only after a committed transaction provides recovery evidence, with local retention limits made clear. On reopen verify identity and exclusive ownership before looking up original receipts and rebuilding watches. Handed-off execution may continue. Do not promise local delivery after closing the page |
| Memory | Lody allocations on the page and dedicated worker share the 128 MB peak limit, including Wasm linear memory, bridge copies and caches. Reduce capabilities or offer display mode only if it cannot fit. Running service code does not exempt a worker from this budget |

**Recovery passwords.** The default Argon2id operation in the [recovery vault](e2ee/recovery-vault.md) requires 64 MiB. A larger frontend budget neither changes the custody boundary nor demonstrates that the host can absorb concurrent peaks. The candidate standalone Wasm host cannot offer creation or unlock with this default profile. A capable native personal service performs these steps on the trusted side with the original parameters. Never lower them, pass passwords to a page or delegate the work to the cloud.

For example, an admitted standalone host watches only `sessionState` and the history tail on opening a session. The worker service saves and dispatches input. Remote output syncs to the service and the SDK applies visible deltas. After closing the tab during submission, check `inputReceipt` on reopen to distinguish pending and established handoff. For unknown handoff, only identical acceptance with atomic deduplication may resume under §8.3. Web needs no separate send, subscription or write interface.

#### 6.8.2 Moving existing Web installations to display mode

The handoff below applies only to `Display`. Its record confers no admission to a standalone Wasm host. That host cannot take over existing storage or replace the old entry before separate design and review of identity, pending work and exclusive writer handoff.

This proposes replacing the approved standalone Web path in [personal custody](e2ee/client-custody.md) and [recovery vault](e2ee/recovery-vault.md). Cutover requires separate review and updates to both contracts. The old client retains its original contract until handover. Preserve its entry while the replacement or drain remains unverified. Do not retire the path globally without evidence covering all older installations. The new protocol never takes old keys, races the old client on the same local state or reverts to browser custody after cutover. Isolate new displays from legacy storage, workers and credentials. If isolation is unavailable, complete all handovers and cleanup sharing that browser storage before enabling display mode. Changing pages alone is insufficient.

**Per-installation handoff**

Hand over each **browser installation and storage partition, account and workspace** separately. For both ordinary and encrypted workspaces, sign the same account into a desktop or native personal service and prove it can open the same workspace and read original content. For encrypted workspaces also verify device admission, genesis and usable keys. If the browser is the sole admitted device, use it while still available to approve a new personal device through the existing flow or complete independent recovery with a recovery file, passkey or recovery password on a supported host. Never move the non-exportable browser KEK.

Before cutover check the original installation and account for pending recovery, vault replacement and creation. Include creations with only a request ID even when there is no workspace or device record. Resume or explicitly abandon them under existing rules. Retain the original entry for unsettled scopes. For each workspace, isolated from old storage, preflight the actual channel, display grant and permitted actions in the target browser against the replacement host. Do not activate a second writer. Where a recovery password is the only path, demonstrate recovery on that host. Defer both cutover and old device retirement if either check fails.

First stop new writes in all old tabs and background workers for that scope. Under current rights drain or explicitly resolve unsynced edits, pending approvals and inputs bound to the previous identity. The service checks final progress and the replacement path. Persist handover and disable old writes for that scope. Resume interrupted transitions at the recorded step. When an offline browser returns, first identify old local state and preserve the original client's completion path for that installation. Another browser's success, an empty vault, inactivity or page upgrade cannot establish completion. Apply existing custody rules to revocation and uncertain identity. Migration cannot restore authority.

**Confirm transfer and cleanup separately.** For encrypted workspaces verify both the replacement device and final progress first. With user confirmation on the trusted host, an admitted personal device of the same user revokes the exact old browser device in that workspace under the [existing ledger rules](e2ee/permission-ledger.zh.md). Never revoke the only entry first or revoke other installations. The old client must independently establish the revocation evidence in [§6.5](#65-offline-use-revocation-and-cleanup). Drain borrowers, remove that installation's KEK and readable caches, and retain prescribed wrapped records, receipts and trust anchors under the existing custody rules. Track and resume revocation and cleanup independently. A timeout or a receipt on another device cannot trigger local removal. Until cleanup completes keep only the old completion path for that scope and withhold display-only mode and claims of erasure.

#### 6.8.3 Pages outside the workspace

Separate login, invitation landing, billing and published static sharing pages remain available on the web without a personal device connection. They confer no workspace opening or device admission. Web pages handle interaction only. Use a purpose-limited Rust app-server for any Lody cryptographic work. Public sharing handles only the authorized published copy. The current [static sharing contract](session-sharing.md) has the browser verify compressed bytes. Service verification and paged delivery require prior revision of that contract too. Grant the hosted service no personal keys or source workspace access.

## 7. Documents and sync

### 7.1 Open and merge

**Attachment establishes scope**

`attach` returns scope and readiness only. Read directories through indexes. Session summaries, unread counts, calendars and configuration must not open every body. Keep the corresponding Meta, named Flock, Loro document or Roost history owner. A workspace and identity have one engine writer. Stop intake, drain and verify local persistence before a switch. Late results from the old engine cannot write to the replacement.

**Load on demand**

1. Share in-flight opens and sync in the same authorization domain. Read local data first and fetch deltas from the applied version vector. When dependencies are missing, history has been compacted or gaps remain, merge a verified snapshot and preserve local operations. Never reset by replacing local data.
2. The service may load a full LoroDoc. The UI receives only the first required slice or explicit loading state. Report oversized documents as limited. Partition new models by business object.
3. Content remains unknown without a local copy or catch-up. Where authorized and allowed, create a local branch at the same address and accept only additions independent of existing content. Keep coverage unknown until merge. Operations requiring completeness wait for that merge.

### 7.2 Edit and persist

**Edit targeting and conflicts**

Edits carry edit source, original operation identity, document and stable target, base version, selection and replacement. Echo immediately. Rust orders dependent edits of an object. It may combine adjacent input while acknowledging each item. Independent writers have distinct Loro peers. Transform only when location and intent remain provable. On conflict retain input. Other stores keep their conditional write rules.

**Retiring local echo.** On initial read, refresh, reopen and in `meta` for relevant deltas the editing view identifies this source's operations included in the current revision by ID or equivalent gap-free progress. Reconcile only bounded pending inputs. The SDK updates the window and retires those echoes atomically. Identical peer text, a write response or a delta acknowledgement cannot prove inclusion. Without evidence keep uncertain input as a separate draft and reconcile the original operation without overlaying it again.

**Tracking positions.** The service resolves stable selections and comment anchors against the same content revision, returning only positions in the visible slice or lookup information. Defer positioning and request the relevant slice on a version mismatch. Mark deleted targets detached. Never relocate a comment to new content at the same offset.

**Durability and sync progress**

`accepted` confirms admission only. `saved` requires recovery of the operations and dependencies from service storage, established by version coverage or equivalent durable evidence. Bind identity and content to the recoverable record or persist original CRDT updates before application. Look up duplicates, supplement only the same updates. Expired evidence or uncertain recovery yields unknown, never a new insertion. Separately report registration, room join, initial catch-up, pending changes and proven remote progress. Return short version markers. Keep raw vectors inside the service.

### 7.3 Indexing and release

**When the last reader leaves**

Update indexes incrementally. Report covered versions when lagging. Exact work waits for coverage or checks authorized originals. Reconcile by original business ID before reconnecting active windows. Canceling one waiter leaves others running. Release read copies on last close, retaining active transactions, pending durable uploads and deduplication evidence. Rooms may pause and resume by original address after authorization. Cursors, drafts and caches cannot substitute for durable sync.

For read windows, coverage and memory bounds see [Views §2.1 Methods and notifications](rust-app-server-views.md#21-methods-and-notifications), [Views §3 Lookup, filtering and pagination](rust-app-server-views.md#3-lookup-filtering-and-pagination) and [Views §5 Memory budget per renderer](rust-app-server-views.md#5-memory-budget-per-renderer). Plugins also use [Plugins §5 Data, authorization and sync](workspace-plugins.md#5-data-authorization-and-sync).

## 8. Input and execution

### 8.1 Five independent confirmations

The user message ID identifies the input. An input may remain queued, be withdrawn, start a turn or join a running turn. The execution turn has its own ID. Track these facts separately and merge evidence by ID even when a notification arrives before a reply.

| Fact | Who can confirm | What does not follow |
| --- | --- | --- |
| Acceptance `accepted` | Local writer accepts a queue row, history row or pending original | Recovery after a crash |
| Persistence `saved` | Store can recover the original and dependencies | Visibility on other devices |
| Sync | Sync layer establishes remote progress for a stated scope | Machine handoff |
| Handoff | Machine has a durable admission or matching execution record | Wake or a provisional history row is insufficient. Admitted work can still be queued |
| Final outcome | Final state and result of the identified turn | Deduplication, a stop receipt or a disconnect alone cannot establish success |

### 8.2 Submission and attachments

Query `sendEligibility` for session creation or turn submission, including permissions, target, quota and attachment limits. A known rejection precludes upload and wake. Unknown quota follows the entry point's policy without bypassing admission. Recheck at execution. Coalesce required cloud machine wakes by original machine. Browsing candidates does not wake them and a successful wake cannot establish input handoff.

**Preparation and queueing**

Freeze identity, target, allowlisted per-turn execution configuration (`agentConfigId`, `agentRoleId`/`agentRoleRevision`, `modeId`, `modelId`, `configOptionValues`, `mcpServerIds`, `memory`), quotes, attachment order and inline positions at Send. Never trust client-supplied role snapshots or raw executable paths. Report actual type, progress, cancellation and storage per item. Retry missing steps only. Preserve readable placeholders and attachments without position support. Later text in the session cannot overtake this write. Do not create an executable placeholder before readiness. Closing a page can still lose staged content. Read ordinary same-machine sources in place. Persist generated content first. Failed reads cannot trigger automatic upload. A path confers no remote file access. Explicitly replace such attachments when changing machines. Uploading an offline image later preserves submission identity.

**New session or tab**

First `input/submit` to a reserved new session ID can include optional atomic first-turn session creation parameters (`createSession`) alongside execution choices and Role revision. Parent session, project and project group are mutually exclusive sources. Freeze selected members and branches for multi-repo work. Return session and input IDs. Confirm creation, catalog visibility, input acceptance and execution takeover separately. Opening a draft creates no session. Staged items known to be undelivered can return to editing with attachments.

`input/submit` confirms local acceptance without waiting for a repository-wide flush or the network. For offline Roost input, the sender retains the original and reconciles with the original history owner. Merge a local placeholder with the body bearing the same ID. On persistence failure show unsaved state and keep retryable content.

`accepted` cannot release the last unsaved copy. The service retains the original after takeover. Within budget the display retains unconfirmed fragments or recoverable service references until `saved` covers input and dependencies or the user explicitly discards them. Persist large inputs in chunks before releasing corresponding space. Pause new input at capacity. Use display copies for reconciliation only, with no automatic replay. Closure or crashes can lose volatile data. Cleanup on lock, revocation or expiry takes precedence.

### 8.3 Reconciliation and retry

Under [§4.4 Outcomes, errors and retries](#44-outcomes-errors-and-retries), use `view/read` to look up `inputReceipt` by original workspace, target, verified caller and input ID. Without evidence the outcome remains unknown. Within a declared retention period the original list also exposes locators for recently completed inputs even after outbox cleanup. No second body copy is needed.

**Separate reads from recovery.** `view/read` only reports receipts and allowed next steps. Hiding a placeholder, closing a view and a missing record cannot release the only copy, prove non-delivery or release ordering. The personal service alone owns sender recovery. It serializes explicit `input/retry`, background recovery and abandonment per original sender, target and input ID. Decide in two steps.

1. **Is redelivery safe?** Repeat acceptance only if the recipient commits input identity, immutable content fingerprint and history or queue mutation atomically, with deduplication covering the original, late arrivals and the new attempt. Require the original, frozen configuration and attachments. Recheck identity, write grant, target, retention and durable cancellation. A different payload under the same ID conflicts. Duplicate acceptance cannot create another session, execution or steer.
2. **When to proceed.** Coalesce network recovery, wake, startup recovery and target availability. Reconcile first. Even with no receipt yet observed, automatically retry qualifying acceptance under §4.4 with the original identity and content within bounds. Prove safe retry separately for missing wake or dispatch. Only reconcile when atomicity is unavailable, evidence has expired or steer has already been offered. Never resubmit withdrawn, abandoned or deleted inputs or across a target change or lost access. Never mint a new ID for an old write or infer non-execution from timeout.

**When the next input may proceed.** Track sender ordering separately from execution handoff. `inputReceipt` reports whether sender order has been released and why. For `i8` following `i7` from the same sender in the same session, apply these rules.

- Release as soon as the predecessor and dependencies are durably committed in order to the same syncable history or queue whose owner prevents overtaking. The machine may be offline. Bare `accepted`, sender staging and unordered uploads are insufficient. Prove continuity across channel, history or queue boundaries and target changes. Fast-path RPC cannot bypass order. Until upload confirmation show pending local sync without promising remote visibility after shutdown.
- Without such a carrier require evidence of machine handoff. Neither path waits for model completion. Also release on definitive preparation failure without further dispatch, terminal rejection or abandonment under §8.4. First durably settle or isolate any old job that could still dispatch independently. Retain correctable failed input.
- A failed turn, index lag, diagnostic failure or sync in another workspace cannot extend released ordering. The next input still follows its own admission and queue pause rules.

While order is unresolved, hold only dependent successors. At exhaustion of reconciliation and safe retry budgets, show unknown and available §8.4 actions. Waiting holds no worker, session lock or other session’s capacity. Independent stop, replies, reads and other senders remain available.

### 8.4 Stopping local redelivery

**Stop waiting.** On the same sender and session, an unknown handoff of `i7` blocks `i8` only while sender order remains unresolved under §8.3. It need not wait for Agent completion. The original sender can issue `input/abandon` against the original scope, target and input ID after acknowledging that execution may have started and subsequent messages may proceed without local redelivery. This leaves the remote history and queue intact and gives no remote execution order guarantee.

The sending Rust service serializes abandonment, handoff and late receipts by session. First persist a stop marker in shared sender storage. All windows, recovery and stale jobs must honor it before redelivery or further dispatch. Release `i8` only after joining or fencing local work already issued, without waiting for the remote machine. Failure to persist keeps the barrier. On duplicate requests or lost replies, `inputReceipt` reports local abandonment separately from the handoff result. Return an already confirmed outcome if it won the race. After abandonment the outcome may remain unknown. Late evidence only updates the original record and cannot reactivate it.

When abandoning the first input, retain the reserved Session ID and immutable creation parameters. Verify routing and creation for that same Session before subsequent delivery. Fill missing creation metadata only with safe deduplication. Exclude the original body, attachments and execution intent. On deletion, archive, a changed target or uncertain write access, preserve subsequent drafts and report the specific obstacle. Never recreate a session under the previous identity.

### 8.5 Queueing, editing and withdrawal

The shared queue owns pending drafts. Turning the page cannot establish that a row disappeared. An interrupted operation cannot switch to a different row.

| Action | Request and checks | Completion condition |
| --- | --- | --- |
| `queue/move` | Supply row ID and neighboring position | Use the revalidated row position |
| `queue/edit` | Acquire, renew or release the row lock. Revalidate it on save. A valid lock prevents promotion. Accept full editable composer content (text, attachments, quotes and per-turn configuration), never degrading to text-only or stripping saved turn configuration on edit | Preserve row, position and input ID. Update author and applicable signatures only when content changes. Reconcile each save by its own operation ID and return the stored version. After promotion check the version actually taken. Keep the edit draft if unproven |
| `queue/promote` | Check target row, idle state, lock and pause status. Recheck a changed head. Optional `interruptExpectedTurnId` interrupts the observed active turn and immediately runs the already-queued head item without pausing the queue or minting a new `inputId` (`turn/stop` retains its default of pausing the queue). Wake requests can take only eligible rows | Remove the row only after promotion to history succeeds under its original `inputId` |
| `queue/withdraw` | Identify row and input ID. The machine decides for remote work that can start automatically | Report withdrawn, started or unconfirmed. Local removal or sync alone cannot prove withdrawal |

### 8.6 Stop, steer, respond and delegate

**Execution control**

`turn/stop` and actions targeting current activity use `expectedTurnId` or the corresponding activity ID. Recheck at execution so a late stop cannot interrupt the next turn.

Use `input/submit` with `mode` set to `interruptAndSend` or `steer` for interrupt-and-send and user steering. Include a new input ID and expected activity. Look up input and control facts separately by input ID. Reject unsupported modes explicitly. Never split them into two requests coordinated by the window.

- Stop pauses existing drafts. Explicitly resending a paused item uses a new ID.
- Interrupt and send preserves queue state. It neither pauses the queue nor reactivates paused items.
- Steering distinguishes applied, definitely not applied and unknown. Human `steer` must support attachments (matching existing product behavior; never forbidding attachments on steer). An ordinary user may follow up under the original input ID only after confirming non-application, absence of recovery ownership by the executor and an allowed fallback. Never resubmit after takeover or on uncertainty. Cross-machine Agent delegation has a narrow exception. If the executor has not taken over recovery and input is still pending adoption, ordinary dispatch may take over with a risk of duplicate execution after a lost reply.

**Responses**

A session can have several pending prompts, including ones from background work. `interaction/respond` binds to the pending request and an opaque server-issued binding version/token delivered via `sessionState`, so thin clients never scan session history to reconstruct runtime identity. It preserves original options, multiple selections, replacements and notes. A Cancel answer selects the offered option. Dismissal alone submits nothing. Read-only members cannot answer. Dismiss the prompt on confirmation and show pending state. The executor adopts at most one answer. Resolve conflicting window choices using its evidence. Withdrawal or expiry closes only the matching prompt. Surface undelivered answers and allow retry. A plan mode change grants no additional permissions.

**Delegation and automatic work**

Look up each batch target by requesting session and `operationId`. Admission can precede input creation. The original inbox delivers results. Standalone work requires no callback. Schedules, automations and continuations retain their own triggers, provenance and authorization. Prepared history alone cannot start them. Window loss leaves them running. A background command that lost its host cannot be automatically restarted.

## 9. Sessions, tabs and bulk selection

### 9.1 Readiness and target

`sessionState(sessionId)` is independent of the history page. Rust reports the current target, separate history, control and send readiness, live presence, unfinished turn, inputs awaiting takeover, allowed actions and blocking reasons separately. Without live evidence do not display running. Allow Stop for a controllable unfinished turn and queue ordinary follow-ups behind it. Steer also requires a live target and capability. `session/retrySync` restores only the original target's session and history, never resubmitting an input. Verify Agent switch support at the target. A pending switch pins the machine and provider. While unresolved do not send, resume or steer on the previous Agent.

**Recovery for visible sessions.** While a foreground view still watches a session, the personal service coalesces recovery for that target. Keep retrying transient stream outages with backoff capped at 30 seconds on mobile. Pause retries driven by that UI in the background and recheck immediately once on foreground return. Timers cannot override explicit closure, revocation, protocol mismatch, overflow or restart protection. Follow the corresponding recovery conditions. This is independent of a single workspace reconnect and the SDK connection to the service.

### 9.2 History, forks and proposals

Session writes carry original scope, stable target and observed revision. Check ambiguous outcomes under the original business identity. Do not repeat work without deduplication evidence.

**Sent message**

Prepare an editable draft by original user turn for `session/editAndResend`. Submit replacement ID, content, quotes and retained or new attachments. The executor rechecks the last editable message and excludes adopted steer inputs, preserving configuration and unchanged blocks. Check by replacement ID. On definite failure roll back only the uncontested range under history rules.

**Fork**

`session/fork` specifies source session, completed turn, destination ID and location. Distinguish shared directory from new worktree. Where required confirm committed content only. Report rejection, confirmation needed, created, partial or unknown. After creation retry only target sync if it is still unavailable. Copy through a selected message is a separate authorized range read. A missing boundary never expands it. Mark missing history, unfinished replies and omitted attachments. Creating a Markdown attachment preserves the rest of the draft.

**Goal and retry**

`session/goal` supports advertised set, resume, pause and clear actions. Work starts acknowledge queueing only. Keep the newest pending action without adding a user message or changing configuration. Stop cancels the turn before pausing the goal. Bind quota or capacity continuation to the failure notice, expose ownership and remaining cancelable retries. Explicit resends use new input IDs. A window cannot continue work already claimed by the executor.

**Proposal**

`proposal/decide` targets a session, item and card. Read the difference and eligibility first. Recheck requester, target ownership and baseline. Only the requester decides a Role proposal. Check the owner for schedule edits. Rejection leaves the target unchanged. On acceptance confirm target save and card disposition separately. Use the original proposal and activity records to finish missing steps only. Plan execution rechecks the current plan and submits a new input outside plan mode.

### 9.3 Reading, naming and closing

**Reading and naming**

`session/markRead` marks through the actual position seen. Automatic marks require foreground viewing and respect manual unread. `session/markUnread` can flag quiet items without moving activity time. `session/acknowledgeFailure` targets the exact failed message ID. Opening a tab may also acknowledge the root’s expired reminder, never concurrent arrivals or parent content. `session/suggestTitle` returns a candidate only. Rename on confirmation. Dismissing the sheet can cancel that generation by original caller, session and attempt ID. Discard late candidates when completion races cancellation. Leave later attempts alone. Input suggestions bind machine and session and cannot overwrite a draft.

**Closure and collaboration**

`session/setTabClosed` changes shared visibility and preserves personal selection and order. Closing the main tab does not stop execution. Handle side chats by use and permissions. Recheck closure before asynchronous termination. `session/setCollaborationStopped` resolves the tree by logical relations and checks each machine's capabilities before writing. Stop the root first and resume it last. Report application per machine and actual stops separately. Resuming cannot replay missed wakes.

### 9.4 Sidebar, archive and delete

**Relationships and direct opening**

`session/setParent` reparents or explicitly detaches. Check authority, unarchived roots and absence of cycles. Preserve opening provenance. Check ownership changes, archive, restore and exact deletion independently. Direct lookup can return opener, logical parent, precise tab, closure, pending sync or unavailability. Wait for confirmation of the reopened target and never navigate to a neighbor instead.

**Status and undo**

`session/setStatus` uses observed revisions to pin, group, snooze, complete or restore. Preview affected child conversations and confirm each result. Serve reminder choices for the selected time zone. `session/undoStatus` restores only actually changed items and order still untouched since that operation. Never reinstate an expired reminder. Read-only sessions permit pinning. Clearing status as a side effect requires management rights. Unpinning preserves order. Creating, editing, deleting or reordering shared groups requires workspace write access. Removing a group returns members to active work. Keep local hiding separate.

**Bulk scope**

Freeze bulk scope per action. Mark-all-read includes collapsed and unloaded matches. Handle open internal tabs on the same machine before the root, excluding side chats. Native archive deletion selects only the expanded scope and then verifies directly contained tabs. Archive by completion time rechecks the original completion, skipping reopened or newly completed rows. Use frozen positions so newer messages remain unread.

**Archive and delete**

Archive, restore and delete select root and direct tabs from one ready snapshot. Include logical descendants only for explicit tree archive. Exact deletion acts on specified IDs. Late writes must never revive permanently deleted sessions.

## 10. Settings, configuration and account services

### 10.1 Changing a setting

| Step | Required distinctions |
| --- | --- |
| Read | Explicit, inherited and effective values, source and revision |
| Submit | Owner acceptance, conflict, denial or unknown outcome |
| Follow-up | Saved, synced, verified, published, active or awaiting restart |

Each writable setting declares its scope, owner, domain, inheritance rule, write access, save threshold and activation conditions. `view/read` can query by section, key or selected identity. Return explicit value or absence, effective value, source, writability, restriction reason, version and activation. Distinguish unloaded, unauthorized, inherited, explicitly off and empty collections. Show only presence for secrets.

`settings/change` handles registered value changes only.

1. Specify target, observed revision, operation ID and typed assignments or resets. Send only changed fields. Use verified input references for large values and stable IDs to add, remove or move collection members.
2. Reject arbitrary paths, escalated scopes and replacing a collection from one page. Each owner validates and commits an entire atomic unit. Report results separately across owners.
3. On a version conflict return a current authorized projection and preserve the draft. CRDT preconditions cover locally known versions only. Other devices’ concurrent writes still merge under existing rules.
4. Conditional cloud settings require the upstream owner to check the observed version. Keys with unconditional assignment alone keep their original semantics. Never promise conflict protection or attribute a matching readback to a particular write.

Installation, verification, payment, authorization, deletion and restart retain their own commands.

On confirmation dismiss the control immediately and show pending state. Match results to operation and field generation. Late failures cannot overwrite new input. On definite failure revert only the corresponding change and retain correctable input. Check uncertain outcomes with the owner. Invalidate affected resolved values, choices and capabilities on changes to activation, grants or dependencies. Frozen submissions retain original intent under current permissions.

### 10.2 Settings owners and activation

| Owner | Actions | Activation and failure |
| --- | --- | --- |
| Window and display device | Appearance, language, fonts, shortcuts, navigation, pinning, width, links, message and queue preferences, notifications and system grants | Distinguish window, device and account preferences. Display values cannot change host OS settings. Report conflicts, denial, lack of support and next-start changes. Device preferences need no cloud sync |
| Personal host | Startup, wake locks, local Agent, directories, caches, indexing, engine, diagnostics, feedback and upgrades | Require host control. Separate preference, actual state and pending restart. Disabling search stops it immediately and clears indexes per workspace with markers for unopened ones. Redact selected diagnostics and feedback |
| Account, workspace administration and optional cloud | Identity, profile, memberships and invitations, devices, encryption, recovery, machine sharing, static shares, GitHub, usage, quota and billing | Confirm at the real owner. Separate login, connectivity, verification, publication and active grant. Distinguish environment overrides, device and account choices for usage. Machine sharing binds machine, policy version, original request and grant generation. Local-only sends no cloud requests |
| Workspace, project and machine documents | Projects, repositories, branches, MCP, Roles, prompt shortcuts, defaults, schedules and automation settings | Identity and resource determine write rights. Personal local shortcuts remain independent. Catalog writes succeed at local Flock durability. Later upload failure cannot roll them back. Settings neither await nor report catalog uploads. CLI may report separately. Shared Roles exclude secrets, MCP selections and memory bodies |
| Execution machine private configuration | Agents, providers, models, auth, permissions, environment, connections, setup and pending review | Submit under current machine admission and original revision. Keep, replace or remove secrets through trusted input. Mirrors are for display. Never queue offline configuration in shared documents. Saving, setup, verification, capability publication and adoption need separate evidence |
| Bots, memory and workflows | Identity, avatars, instructions, memory contents and scope, triggers, membership and session links | Apply by actual owner, visibility and file version. Retry unfinished steps only. Editing content and enabling execution have separate grants |
| Session and turn draft | Model, mode, permission, Fast, MCP, Role and target | MCP uses the first explicit project, machine or workspace value in order. `[]` disables all. Unknown dependencies cannot be guessed. Isolate by account, workspace, session and target. Consume only generations frozen into a local turn or queue entry. Keep newer edits and pre-admission failures. Upload failure never consumes again. Run configuration drafts live only in service memory until restart or corresponding deletion, removal or logout. With unknown Role dependencies freeze a manual choice as no Role under the existing rule |
| Plugin | Declared device, workspace, project and machine fields and enablement | Use the corresponding owner. Visibility, installation, service enablement, current turn availability and data access remain independent. Deactivation retains settings |

### 10.3 Draft lifetime

**Unsent content and configuration have separate lifetimes.** `draft` supports versioned edit, restore and clear by identity, workspace and entry point or session. Read text, mentions, quotes, pasted blocks and attachment references on demand. Preserve durable desktop landing drafts, in-memory desktop session drafts and the persistence conditions of each native entry. Previews do not write drafts. Never create plaintext caches for unknown or encrypted modes. Consume only the submitted generation and never restore over newer edits after a failure. Submitted inputs retain independent recovery and retention rules.

### 10.4 Providers, MCP and Roles

Read `providerSetup` by machine, configuration revision, launch source and attempt. Reopen to observe progress. Closing only releases the watch. Use published rows for selection and the owning machine’s redacted version for edits. Check installation ID, observed attempt and phase before retry or cancellation. Review, preparation and failure states permit management without granting execution.

**Install and prepare**

`provider/install` separates installation from supported upgrades. Coalesce identical targets by machine and agent type. Return original job, current and target versions and phase. Review retention or removal, preparation retry or cancellation and published deletion have separate outcomes. A late cancellation cannot delete a published entry.

**Test and refresh**

Save before testing with `provider/probe`. Startup discovery can reuse matching cache. Tests, manual refresh and post-login verification require a live result. Negotiate force and per-model lookup separately. Report source and progress for models, permissions, reasoning and Fast. Empty options mean degraded discovery and cannot validate or replace a good result from that source.

**Sign in without a session**

`provider/authenticate` binds machine, configuration or pending setup and `flowId`. Query the current step or cancel. Method choice, consent to open or copy the link, code and form answer only the active `interactionId`. Method selection without one starts a new flow. Disable interactive paths up front if responses are unsupported. Use trusted input for secrets. Distinguish receipt, verification, authentication and publication. Isolate superseded flows and never resend unknown input.

**Accounts and limits**

The service counts configurations and preparations across pages by unique ID, excluding the current entry. Default to machine login for the first of its type and isolation for subsequent entries only where supported. Account bindings are immutable. Reauthenticate in place. `providerLimits` shows subscription windows for the exact machine, configuration and account. Check query support for active refresh, coalesce matching requests and retain old values with their timestamp on failure. Keep Lody usage separate.

**MCP**

Save shared definitions first. Confirm machine defaults and private values separately. Use the complete effective set on the first toggle. Preserve explicit empty selections in existing sessions and choices outside this page. Credentials, sign-in, cancellation, logout and tool discovery require a supported local channel. Retain public rows after an auth failure. Remote observations expose only state, tool count and time for a matching connection fingerprint.

**Roles and shortcuts**

Bind every Role target to its machine and configuration. Check aliases across pages and preserve other targets’ memory bindings. Automatic reconciliation on startup or reconnect requires the owner, a successful probe matching source and model, and unchanged revision and target content. Preserve unknowns and never recreate deleted entries. Separate local shortcut save from publication. Sync body before index. Repair a missing index alone against the same revision. Match owner, body ID and revision. Do not execute stale text while waiting.

**Provider capabilities**

Authorize each Sorbet action on its channel including reads, credential listing and logout, endpoint editing and reset, probes, model refresh, Host updates and plugin discovery. Pi scans do not execute. Save selections before validation. Import only confirmed local loopback Magpie configuration. Resume partial work by target. Bind static extension inspection, toggles, reload and project settings to the machine and installation revision. Never redirect local operations remotely.

### 10.5 Account, billing and diagnostics

**Identity, credentials and external accounts**

Confirm email completion and verification, name changes, avatar upload and avatar application separately. Setup email, current password verification, password change, revocation of other sessions and local logout have distinct outcomes. List CLI keys by purpose and machine, issue and revoke them. Retry only the trusted handoff after a copy failure. Lists cannot retrieve secrets. Keep GitHub personal authorization, installation, repository enablement and acting on behalf of a user independent.

**Billing and usage**

Check offers, referral attribution or dismissal, reward history and redemption by account. Reconcile checkout and cancellation, portal, interval preview and payment, renewal cancellation or resumption, and invoice lookup and voiding by payer and original transaction. Returning to the app triggers reconciliation only. With only workspace-level lookup or cancellation, show the current billing state but never retry an old cancellation against a later transaction. Former payers retain authorized billing access after workspace deletion without restoring content access. Disabling usage sharing takes effect on the device immediately and retains the pending account preference.

**Diagnostics**

Count, inspect, copy or share local diagnostics by time window. Mark truncation and require confirmation to clear. Export does not authorize telemetry. Recheck policy, device and account for both collection and delivery. Android Nightly can deliver a previous crash batch after restart only for the same verified, still opted-in account. Never reassign unowned or prior-account data.

**Feedback**

Track feedback descriptions, selected machine logs and diagnostic attachments separately. Never request machine logs in unknown or encrypted modes. Encrypted workspaces may include separately previewed local counts. Once created, retry only missing attachments for the same account, workspace and report ID.

## 11. Machines, projects and background work

### 11.1 Machines, projects and source control

Offer an action only when advertised by the target and authorized for the caller. Use views for lists, capabilities and status. Explicit probes, creation and publication can wake machines or change external state. Paging, replacing watches and refreshing cached views must never trigger them.

**Inspect a machine**

`machine/ping` measures one round trip and `machine/sample` requests a fresh sample. Timeouts cannot prove offline status. `session/terminate` targets the observed runtime instance and cannot kill its replacement. Require terminal evidence from the executor. Absence from a truncated sample or page cannot prove exit.

**Manage machines**

Start, inspect and cancel pairing. Polling never approves. Check the old name on rename and confirm offline state before removal. Confirm catalog removal, credential revocation and sharing changes separately with eligible and revoked counts. For cloud machine creation, recovery, resizing, wake, sleep and removal check permission, quota and original job for progress and resulting machine. Sleeping cloud machines remain selectable. This does not apply to offline personal computers. Explicit remote folder browsing, refresh or save may request authorized wake after a bounded wait for provisioning. Cached reads never wake.

**Restart and upgrade**

Never automatically repeat `machine/restart` on reply loss. `machine/upgrade` binds machine generation, target version, recovery target and interruption policy under the managed upgrade contract. Return waiting for idle, acceptance, cancellation, installed version, rollback or uncertainty per machine in a batch. Disconnection cannot establish completion.

**Register folders and projects**

Before a session exists page through roots and directories bound to the machine and cancelable browsing instance. Confirm directory creation, validation and registration, member probes and multi-repository publication separately. Return resolved path and reused project ID. Canceling browsing leaves created folders intact. Installation authorization, enabling repositories, selecting projects and sharing are independent. Hide only the standalone entry while still referenced. After persisting removal requests check cleanup, skipped dirty trees and failures. Preserve original folders.

**Project history and worktrees**

Refresh, import and resolve external history conflicts by source. Return native binding or blocking reason per item. Check authority separately for branch creation, checkout, setup and cleanup scripts, reclaiming and recreating worktrees. Archive cannot establish disk cleanup.

**Manual PR or MR actions**

Check provider, instance, repository, number and observed revision. Support ready for review, close or reopen, comments and inline replies, approve or withdraw, resolve discussions, toggle automatic merge, dequeue and merge. Bind writes to current head, method and applicable discussion anchors. Distinguish queued and merged. Before deleting the source branch recheck merged, same repository and non-base. Unlink changes the session only. A failed refresh cannot replay a comment.

### 11.2 Terminals, web and device preview

**Terminal**

Only authorized local entries can list, open, reattach by instance, resize and close. Report title changes and exit separately. Check the original instance after a lost open reply. Closing a watch leaves the process running. Reading terminal output in history grants no interaction.

**Browser and annotations**

Authorize the exact loopback target. Acquire and release local proxies separately from creating, regenerating, inspecting, renewing in foreground or revoking public links. Status does not renew, leaving does not revoke and revocation does not automatically stop the server. Stopping a process needs separate permission. Locate annotations by session, logical URL and turn. Separate submit, resolve and mark sent. Repair only missing marks after writeback failure.

**Device preview**

List occupancy by platform, owning main session and device. Check capabilities, allocate an operation ID on start and bind resume, quality, capture, control and stop to it. Polls never start work. Request viewer recovery separately. Hiding stops input and decoding. Normal stop keeps devices running. Shutting down the specified device on stop requires a separate, explicit human choice and target support. Agents cannot request it. Private viewer credentials cannot be shared as links. Never replay inputs on reconnect. Release control after native cleanup.

### 11.3 Schedules and automations

**Schedules**

`schedule/save` binds task, request, content revision, activation and destination. Moving machines preserves one-off instants, recurring local times and untouched rules. Distinguish new sessions, dedicated sessions with rollover and specified sessions. Native clients do not edit specified-session definitions. Owners retain read, pause and delete on older machines. Report persistence, execution registration and applicable cloud alarm migration or compensation separately.

**Run now and pause**

`schedule/run` checks the observed revision. Require confirmation for busy or unknown specified destinations. Track acceptance, handoff, start and result by original manual run ID. Pause invalidates queued runs of the old activation. Manual runs stay paused. Resume reauthorizes. Cloud registry must be current and match the definition. In encrypted workspaces verify original signer and any manual requester at both handoff and start. No replay on reconnect.

**Scheduled messages**

Full messages are one-shot with frozen body, attachments, quotes and run configuration. Only plain prompts may repeat. Preserve option types. Check applicable task v2, full message v3, explicit MCP v4 and frozen Role v5 requirements separately. Reschedule the same task. Cancel by disabling. Confirm deletion and bulk cleanup of finished items per target.

**Automations**

Read waits and settings independently by session or tab. A failure cannot erase the other. `automation/configure` sets capacity recovery, archive on merge, idle compaction or auto delivery. Check local and remote control capabilities separately with per-operation remote authorization. Native controls require ordinary workspaces. `automation/cancel` targets the wait ID and unsent continuation only. Preserve running turns and newer waits. A timer triggers a recheck only. PR creation alone cannot enable delivery. Wait for related tabs to idle. Withdraw unsent work when disabled. Encrypted workspaces exclude auto delivery.

### 11.4 Inbox, bots and memory

Respect existing platform, feature and permission checks. Advertise controls only when available.

**Notifications and cards**

Keep cloud notifications separate from the aggregate workspace inbox. Reconcile cloud sharing reminders by source revision. Marking read, dismissing and permanently suppressing a reminder are distinct. In the aggregate replace summaries with live cards by stable source. Submit feedback, dismissal, answers and execution separately. Bind actions to session, turn, message and action. Recheck dispatch, acceptance, archive or PR rights. After an effect repair only the card outcome.

**Cross-member requests**

Other members cannot discover private team Bots. Shared Bots keep member conversations independent. Withdrawal prevents new work through old entries. Track personal primary Bot requests across members, notifications, withdrawal, individual approval or refusal, direct replies and private draft publication or abandonment by original request. No lookup before approval. Restrict drafts to authorized reviewers. Isolated runs can read only mounted Lody Memory.

**Bot lifecycle and triggers**

On creation, reset or moves, distinguish memory migration, conversation creation, read position, binding switch, schedule redirection and archival. Authorize trigger notification or delegation, enablement, immediate run, removal, diagnostics, channel pairing, group authorization, unlink and context reset by machine and Bot. Reuse schedule actions for scheduled triggers.

**Memory**

Manage memory provider profiles by machine. Track installation, login, per-agent connections and uninstall separately. Removing a workspace binding preserves upstream profiles. Bind memory reads, writes, moves and deletions to repository and file versions. Search across authorized repositories. Restore history as a new commit. Distinguish archive, migration and permanent deletion by the owner.

## 12. Host integration and shutdown

### 12.1 Visibility and push

**Who is watching.** Use `surface/update` to publish or withdraw the visible session of this window. The service supplies identity and expiry. Clear on navigation away, disconnection or expiry. Publish only allowed ephemeral presence. Desktop hosts also report whether the app is open and the system asleep or locked. Losing focus does not imply a lock. Suppress mobile outcome and action requests only with the opt-in enabled and fresh evidence that the recipient's desktop app is open, awake and unlocked. Service liveness alone is insufficient. Inbox, desktop notifications and Live Activities remain independent.

**Who can display.** Only one displayed desktop window per workspace receives notifications. Rust filters new candidates by original recipient, event ID, freshness, foreground state and source capability. Handover takes a baseline. Never replay notifications on reconnect or create a durable notification queue. Even on cold start show only authorized summaries for the current recipient. Recheck access on click. Only a restricted local Rust app-server inside the system extension may process encrypted notifications for the original notification purpose. It cannot open the workspace or export subkeys. Use generic text when unverified, unsupported or timed out.

**Push and catalog overlap.** The trusted host passes OS pushes to the personal service for verification by original recipient and purpose. The service owns `attention`. While the catalog is loading or cannot prove coverage of that event, retain authorized, unexpired summaries. Never order opaque revisions. Replace or remove summaries on verified newer state. Lock, revocation and expiry take precedence.

**Registration and account changes.** Trusted hosts use `push/register` and `push/unregister` by deployment, installation, account generation, channel and purpose. The cloud must check binding versions, rejecting late registrations and unregistering only the original binding. Disable old local bindings immediately on account switch. Report unconfirmed remote cleanup separately. On iOS register Live Activity start and per-activity tokens only after APNs binding is confirmed. Reconcile again after rebinding even with unchanged tokens.

### 12.2 Receiving and publishing shares

**Sharing into Lody.** A system extension only receives bounded creation options without credentials for confirmed ordinary workspaces. `share/intake` accepts a manifest reference staged by the trusted host and distinguishes edit only from explicit send. Deduplicate by original account, workspace, manifest and input identity and recheck before opening. Hold unclassified targets without blocking other items. Never deliver to encrypted or unauthorized targets. Explicit iOS sends enter the outbox. Android accepts only text and authorized content references into a new draft with bounded waiting for mode. Check the original submission on repeated wake or unknown outcome. Release source files only after confirmed durable adoption.

**Sharing out.** Distinguish internal links, image delivery and static copies. `share/publish` freezes confirmed relations, content and order. Track upload, sealing and publication separately. Updating retains the link, resetting rotates it and revoking invalidates it. Reconcile lost replies by original request. Abandoning an unpublished item cannot affect an older version. A missing source session still permits management of published items. Updating requires source read access. Administrative revocation never reveals the link. Agent requests require explicit approval and targeted delivery. Generate images from the selection. Usage images default to consumption alone with separate choices for costs and members. Distinguish copy, save and OS handoff.

### 12.3 Local directories, transfer and cloud migration

Select, create, open, close and reopen local directories. Closing preserves files. Missing local folders require relocation, never empty replacement. An explicit move to the cloud keeps the source directory, fixes the destination once uploading begins and can resume after restart. Preserved message IDs cannot restart old work.

**Workspace data.** A trusted host selects files after authorization. Page manifests, previews, gaps and outcomes. Warn about plaintext scope before export. Report local completion and cloud progress separately. Bind reviewed content, destination and plan under the [import contract](workspace-export-import.md). A path or window token alone cannot authorize import. Check required payment and local agent admission before moving to cloud. Expose preparation, pending approval, upload progress, retry and retained source directory separately.

### 12.4 Suspend, resume and reclaim memory

Only the managing host can act on the generation of its local instance. Backgrounding a window releases that window’s watches only. It cannot lock an account or pause a shared service.

| Request | Completion condition |
| --- | --- |
| `runtime/suspend` | Pass the remaining OS budget. Stop admitting work, drain within budget and confirm independent lock release for documents and encrypted storage. Even on early iOS expiry, run the release path before ending the background task. Missing confirmation means failure, with no claim of suspension or durability |
| `runtime/resume` | Cancel a pending suspension if still possible. Once suspended, resume once and recheck identity, permissions and watches |
| `runtime/trimMemory` | Reclaim reloadable copies under byte and room limits, report results and retain pending writes |

### 12.5 Local Agent and instance state

Trusted hosts can watch `runtimeState` for starting, running, suspended, failed and stopped instances. Report the local Agent’s machine identity, readiness, available actions and blocking reasons separately.

- `agent/start`, `agent/stop` and `agent/restart` control local execution without changing preferences. Serialize by instance. Recheck host ownership and the latest preference between restart steps. Resume blocked actions only on readiness of the intended instance. Do not probe external Agents while disabled. Confirm startup-only engine changes on the new instance.
- The service exposes local storage write failures for reinspection. The host checks free space on the data volume. Report a full disk only when both conditions hold. Ignoring the warning only snoozes it. Recheck space before relaunch. Remote write failures cannot trigger local intervention.

### 12.6 Reset, shutdown and upgrade

**Reset has an explicit target.** The installation host consumes an expiring, cancelable local reset request once at startup. Clear only rebuildable copies for a cache reset, preserving login and unique drafts. A separate, explicit hard reset also clears this installation's preferences and signs out. Canceling this restart withdraws its request. Neither deletes projects or revokes cloud devices. Repairing a local Agent binding needs separate trusted confirmation. By account, workspace, machine and `resetId`, reconcile reset of the previous binding, preparation, approval and key delivery separately. Reset alone cannot establish repair.

Closing a window releases its resources. Disabling the local Agent keeps workspaces and authorized remote capabilities available. Reissue ports after a bridge crash. Reconnect a disconnected host before considering restart. Start again only after confirming the old process has exited. Bound automatic recovery and make exhausted retries visible and actionable. Normal shutdown gives unsaved writes a bounded final flush and reports failure.

An attached or superseded host cannot kill the shared process. Upgrades wait for active turns. Long-lived automation waits do not block them. If a protocol mismatch prevents inspection, tell the user to retry when the old process exits. The replacement needs exclusive data-directory ownership before writing.

## 13. Worked examples

Examples show relevant fields and actions only. They omit transport encoding.

### 13.1 Lost reply after submission

On opening a session the SDK watches `sessionState(s1)` and the [tail of `history(s1, messages)`](rust-app-server-views.md#8-example-of-moving-a-watch-between-history-anchors) independently. Seek directly to the last locally visible message and read older pages by cursor on scroll. The window echoes input `i7` immediately. In this diagram the SDK handles wire messages on behalf of the window.

```mermaid
sequenceDiagram
    participant W as Window
    participant R as Local Rust
    participant M as Execution machine
    W->>R: input/submit (i7)
    R--xW: Locally accepted, reply lost
    R->>M: Existing delivery continues
    W->>R: view/read (inputReceipt, i7) after reconnect
    R-->>W: Source found, execution unconfirmed
    W->>R: view/watch again for session state and history tail
    R-->>W: Current page and watch ID for each
    M-->>R: Turn t4 took input i7
    R-->>W: Session changed, update i7 and t4
```

Three identities matter. The request number matches a single reply. `i7` associates input with its delivery receipt. `t4` identifies execution. If a new window lacks even the input ID, page through authorized pending and recently completed work for the account and target first, then read the receipt by the recovered ID. After handoff, the window restores display only.

On reconnect the SDK checks `i7` under the original identity and restores both watches if still visible. Once the reply row appears, [append text with cumulative acknowledgements](rust-app-server-views.md#8-example-of-moving-a-watch-between-history-anchors). Scrolling back moves only the history window. Execution status and pending approvals still update. Closing the session releases both watches and leaves handed-off execution running.

### 13.2 Pressing Reconnect

| Observation | Call | When to update the UI |
| --- | --- | --- |
| Personal service unreachable | `transport.reconnect()` | Rebuild needed watches after handshake. Never inherit the old grant |
| Connected, workspace unopened | `view/read` for `workspaceState(workspaceId)` | May display authorization while waiting for a key. Enable only allowed actions |
| User requests an access or sync check | `workspace/reconnect` | `joined` identifies an existing check. Observe `recovery` and relevant fields until they change |
| Only one session history is blocked | `session/retrySync` | Read that session’s readiness without resubmitting input |

### 13.3 Changing settings with one page loaded

A user sees the first page of MCP configuration. A selection still exists on page two. Removing one item sends a change by stable ID. Explicitly disabling all sends `[]`. Restoring inheritance sends a reset. When upload fails after the owner saved, keep the saved result. If the user changes the choice again, a late response cannot overwrite the new draft.

## 14. Conformance scenarios

Verify through real adapters and target environments. Cover permitted, read-only and unsupported outcomes where applicable. See also [Views §9 Conformance scenarios](rust-app-server-views.md#9-conformance-scenarios) and [Plugins §9 Conformance scenarios](workspace-plugins.md#9-conformance-scenarios).

| Requirement and scenario | Exercise and pass condition | Definition |
| --- | --- | --- |
| R2 / R3 / R5 · From the first implementation | Starting with the first implementation PR, CI builds the actual SDK and service core separately for native and `wasm32-unknown-unknown` targets and checks transitive dependencies. Compare native and browser results step by step with identical synthetic inputs and host outcomes for authorization, initial page, append, acknowledgement, clearing on revocation and uncertain writes. Protocol types or a browser-specific copy cannot substitute. This check is independent of approval for browser custody | [§2.4](#24-sharing-rust-with-web) |
| R1 / R5 · SDK parity | Run the same fixtures through the desktop bridge, Swift, Kotlin and Wasm bindings. Compare visible pages, receipts and errors. Share a watch, navigate independently, release and reconnect. When an echo and update precede a command reply, show one copy and never resubmit automatically | [§2.3](#23-shared-rust-client-sdk) |
| R2 / R5 · Cloud ownership | Start with an empty directory and a delayed subscription. Read first, then change each source independently. Two windows share a live source, one-shot sources allow refresh, missing pages never imply departure. Reopen, change deployment and switch accounts and back. Delay callbacks and push registration and removal. Preserve the new binding. Resume pending writes only after reauthorization under the original deployment and account. Local-only deployments issue no product cloud requests | [§5.9](#59-convex-and-cloud-responsibilities) |
| R1 / R2 / R3 · Web host | Verify that display mode cannot open a local workspace. Before enabling standalone hosting also exercise contending tabs, tab closure, restart, eviction, quota failure and revocation. Report browser, storage mode and combined page and worker peak. Leave unverified capabilities disabled | [§6.8.1](#681-admission-criteria-for-a-standalone-wasm-service) |
| R1 / R6 · Memory and extensions | Use both companion contracts to measure peak renderer memory and verify all reads, independent Today delivery and a new plugin. Claim only verified capabilities. Local or simulated checks cannot establish cross-device outcomes. | [Views §5](rust-app-server-views.md#5-memory-budget-per-renderer) |
| R7 · Local recovery | Stall sync, reject or interrupt a turn, lose a handoff reply, fail credential refresh or optional parsing. Exercise the next safe operation in that session, another session and another workspace. Recover without restarting or duplicating prior effects. Bound retries, queues, logs and retained resources. | [§4.4](#44-outcomes-errors-and-retries) |
| R2 · Independent disconnects | Disconnect a thin client from its host, then separately disconnect sync for workspace A while B stays online. Retry simultaneously from two windows. Restore only rooms still needed in A. Before attachment, check pending approval, enrollment without a key, offline cache, read-only access and explicit revocation, then deliver the old check after an account switch. Never report false write access, delete data in error or restore stale rights. | [§5.8](#58-workspace-reconnection) |
| R2 · Access changes | Start with no workspaces. Add a membership only on the encrypted source. Interrupt refresh, switch accounts and wake a stale window. The membership can appear before attachment. Old replies cannot affect the next account. After device admission hold the ledger head fixed and deliver the first key to an initially empty mailbox without manual refresh. Exercise readable prior keys, expiry of write grace and delivery of the current key. Only corresponding capabilities change without repeating pairing or rotation. | [§5.6](#56-workspace-connectivity-access-and-actions) |
| R2 · Revocation | Answer the same prompt on two devices, then revoke one device. Show only established outcomes. Old answers and pages cannot overwrite newer state. With an unchanged ledger revoke ordinary and encrypted shares independently. Clear even one-shot pages and prevent stale access on offline restart. Other workspaces remain available. | [§6.5](#65-offline-use-revocation-and-cleanup) |
| R2 · Display and migration | Exercise display disconnect separately from loss of cloud connectivity. Edit, reconnect, switch account and revoke. Another execution machine cannot assume display authority or obtain keys. Inspect bridge, FFI, logs, plugin and tool results for raw documents and cryptographic material on display interfaces. Exercise reconnection after a network switch under host lock with and without consent, Lody lock, loss of custody and display lock. Cover retry after an interrupted handshake, ordinary and encrypted workspaces, a sole browser, late edits from an offline browser, partial recovery and interrupted cleanup after revocation. | [§6.6](#66-cross-device-display) |
| R3 · Delivery and recovery | Send an image and text followed by another text message. Disconnect during upload, after local acceptance and after machine admission. Preserve order and known results. Never blindly replay unknown writes. Make `i7` unverifiable. Lose the abandonment reply, restart and deliver a late receipt. Reconcile the original only. Allow `i8` to proceed after redelivery stops. An uncertain first send cannot duplicate Session creation. Recover the pending item from a fresh window with no request ID and no session row in the catalog. Another account must not see it. | [§8.4](#84-stopping-local-redelivery) |
| R3 · Automatic recovery and bursts | Disconnect before delivery and after commit before reply. For atomic acceptance recover automatically, execute once and advance without a click. Zero automatic redeliveries without proof, after steer or after abandonment. With the machine offline send three inputs. Confirm sync for all three before closing the sender and waking the machine. Check order and deduplication. For local-only saves resume the sender first. | [§8.3](#83-reconciliation-and-retry) |
| R2 / R7 · Interrupted verification | With a foreground local UI inject service exit, check timeout and explicit denial separately. Switch sessions after five minutes offline with valid local admission. After local disconnect expiry retain only masked authored drafts. Restore on verified reconnection, never on revocation or account switch. Clear on remote display disconnect, control gap, hard expiry or denial. Revoke while disconnected and clear before new delivery on reconnect. | [§6.5](#65-offline-use-revocation-and-cleanup) |
| R3 · Queue races | A runs with B and C queued. Withdraw B as A finishes naturally. Only machine confirmation guarantees B cannot start. C retains its place and can run. A late Stop for A cannot interrupt C. | [§8.5](#85-queueing-editing-and-withdrawal) |
| R3 · Multi-step work | Move a queue row across pages as another device promotes the head. On stale targets retain the draft and recheck. Disconnect after the first effect of an edit, fork, proposal acceptance or scheduled run. Resume only missing steps on the original target. Cancelling a previous wait cannot stop a new turn. | [§9.2](#92-history-forks-and-proposals) |
| R4 · Shared documents | Two windows open a large document. Edit during transfer, close one window or interrupt the transfer. Open must complete or fail explicitly. The other window can keep editing and stop tasks. Reopen to find the first edited date and saved content. | [§7](#7-documents-and-sync) |
| R5 · Settings | With one page loaded, change members across pages, reset project inheritance, explicitly disable MCP, switch machine and model, replace credentials and switch engines with both canceled and completed restarts. Exercise pre-save failure, post-save upload failure, concurrent edits, offline targets, unknown outcomes and restart. Old replies must preserve newer settings. | [§10.1](#101-changing-a-setting) |
| R5 · Providers | Fetch one provider page with a matching configuration on page two. Reopen during installation, switch machines during sign-in, deliver a late code and fail some refreshes. Prevent repeated installs, account mix-ups, false publication and overwriting newer choices. Never solicit credentials without interactive support. | [§10.4](#104-providers-mcp-and-roles) |
| R5 · OS integration | Wake repeatedly for one share. Retry across suspension, held locks, sign-out, a changed file at the same path and partial import. Never duplicate sends, reuse stale confirmations or claim unproven durability. Keep old notifications, diagnostics and widgets out of a new account. | [§12](#12-host-integration-and-shutdown) |

## A. Implementation gaps and references

These sources document the baseline. Existing interfaces, platform limits and implementation gaps do not change the proposed requirements.

### A.1 Protocol and trust boundary

- Apply the [public cloud contract](../packages/cloud-api/AGENTS.md#L1-L16). The [communication architecture](communication-architecture.zh.md#L42-L53) separates content sync from cloud control.
- [Current protocol types](../apps/cli-rs/crates/lody-app-protocol/src/lib.rs#L1-L22), [mobile projections](../apps/cli-rs/crates/lody-mobile-projection/src/lib.rs#L1-L8) and the [conversation window](../packages/components/src/lib/conversation-view/create-conversation-view-from-reader.ts#L30-L46) are migration starting points. The [mobile bridge](../apps/cli-rs/crates/lody-mobile-uniffi/src/lib.rs#L242-L255) holds the service runtime directly. The shared SDK in §2.3 remains a proposal.
- [Desktop subscriptions](../packages/components/src/providers/cloud-platform-api.ts#L285-L351), [visibility in Main](../apps/electron/src/main/services/native-cloud-access.ts#L566-L588) and membership watches on [iOS](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Auth/WorkspaceMembershipWatch.swift#L76-L100) and [Android](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/auth/WorkspaceMembershipWatch.kt#L12-L43) still live in separate clients. The [Rust control port](../apps/cli-rs/crates/lody-core/src/control_plane.rs#L316-L384) has [desktop](../apps/cli-rs/crates/backend/src/control_backend.rs#L1673-L1686) and [mobile](../apps/cli-rs/crates/lody-mobile-uniffi/src/prod_backend.rs#L320-L338) adapters. Its visibility port currently exposes a one-shot read. Upstream paging and continuous observation still need verification per operation.
- [Native entry dependencies](../apps/cli-rs/bins/lody-app-server/Cargo.toml#L19-L51) and [runtime features](../apps/cli-rs/Cargo.toml#L104-L121) constrain browser builds. The [Wasm feasibility record](../.agents/notes/proposed/architecture/2026-12-29-app-server-operation-recovery.md) identifies the tested subset and remaining gaps.

- This revises active JS document ownership in the [Rust architecture](unified-rust-engine-architecture.zh.md). The [current transport](../apps/cli-rs/bins/lody-app-server/src/transport.rs#L75-L115) is local. Remote display requires a new trust decision before activation. The secure channel follows [TLS 1.3 replay constraints](https://www.rfc-editor.org/rfc/rfc8446.html#section-8).
- Except for the proposed Web transition, retain [personal custody](e2ee/client-custody.md), [desktop custody](e2ee/desktop-custody.md), [bootstrap](../.agents/docs/e2ee-workspace-bootstrap.md), [mobile admission](../apps/mobile/AGENTS.md#L31-L35), [derivation](e2ee-foundations.md), [machine sharing](e2ee/machine-sharing.md), [outage limits](e2ee/execution-freshness-outage.md) and the [platform boundary](../packages/platform/AGENTS.md#L66-L112). [System interactions](../apps/cli-rs/bins/lody-app-server/src/ports.rs#L397-L451) need a trusted host. [Current UI permissions](../apps/cli-rs/crates/lody-app-protocol/src/methods.rs#L1243-L1317), [attachments](../packages/components/src/lib/encrypted-session-attachment.ts#L85-L119), [ACP](../packages/components/src/providers/acp-interaction-crypto.ts#L8-L48) and [machine requests](../packages/components/src/providers/workspace-machine-rpc-facade.ts#L3343-L3385) do not yet meet the proposed boundary.
- The [current status and sync commands](../apps/cli-rs/crates/lody-client/src/commands.rs#L563-L595) read attachment and catalog state and run `sync_all` respectively. [Ephemeral](../apps/cli-rs/crates/lody-client/src/desktop_workspace/ephemeral.rs#L82-L100) `synced` can include denied writes. [Encrypted status](../apps/cli-rs/crates/lody-client/src/e2ee_runtime/desktop_lifecycle.rs#L1334-L1354) needs an open reader. Preserve the [Meta indicator](../packages/components/src/providers/control-connection-state.ts#L4-L44), [wake recovery](../packages/components/src/providers/create-workspace-runtime.ts#L7831-L7913) and [shutdown boundary](workspace-runtime-lifecycle.md).
- At `821ddecef6`, [initial document data](../apps/cli-rs/crates/lody-client/src/desktop_workspace/docs.rs#L603-L667) still travels in a separate notification. [Reply delivery failure](../apps/cli-rs/bins/lody-app-server/src/queue.rs#L768-L803) may still report busy. [Fast wake](../apps/cli-rs/crates/runtime/src/loro_session_runner/rpc_turns.rs#L1158-L1195) may record `accepted` only in memory. [Remote withdrawal confirmation](../packages/components/src/providers/create-workspace-runtime.ts#L7290-L7308) does not yet cover all desktop paths. Without executor evidence, show an unconfirmed outcome.
- [Trade-offs and verification limits](../.agents/notes/proposed/architecture/2026-12-29-app-server-operation-recovery.md) explain the decision against connection-wide replay. These scenarios describe proposed behavior and await implementation and validation.

### A.2 Sessions, settings and execution

- Session details retain [tab closure](session-tab-closure.md) and [goal control](session-goal-control.md). Compare [desktop forks](../packages/components/src/hooks/use-optimistic-session-fork.ts#L521-L608), [read receipts](../packages/components/src/hooks/use-session-read-receipts.ts#L83-L131), [iOS edits](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Messages/EditMessageService.swift#L31-L71), [Android controls](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/chat/ChatRepository.kt#L433-L450) and [proposals](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/cloud-runtime/src/runtime/handlers/proposals.ts#L627-L721).
- Android chat sends [`ForkSession`](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/chat/ChatRepository.kt#L140-L157) with a matching [WebView branch](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/WebViewRuntime.kt#L65-L78). The [Rust adapter](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/rust/RustSessionCommands.kt#L82-L107) handles forks via `MessageAction` and [rejects unmapped commands](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/rust/RustCloudRuntime.kt#L2454-L2458). Exercise both paths from the actual button during migration.
- In that Android revision [settings](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/WebViewRuntime.kt#L35-L52), [schedules](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/WebViewRuntime.kt#L247-L253), [previews and automation](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/WebViewRuntime.kt#L444-L461) in WebView cannot establish equivalent support in the [Rust encoder](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/rust/RustCloudRuntime.kt#L2394-L2458) and [session dispatch](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/rust/RustSessionCommands.kt#L26-L109). Also see [explicit wake](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/home/ProjectAdding.kt#L191-L207), [feedback](../packages/components/src/components/bug-report/bug-report-dialog-container.tsx#L72-L108), [copy range](conversation-context-copy-and-text-attachments.md) and [group operations](../packages/components/src/hooks/use-session-actions.ts#L1938-L1968).
- Retain [machine receipts](machine-lifecycle-ack.md), [multi-repository projects](multi-repo-projects.md), [worktree lifecycle](session-worktree-lifecycle.md), [tunnels](quick-tunnel-preview.md) and [device cleanup](../apps/cli/src/device-preview/AGENTS.md). Compare [manual merge](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/chat/GitHubPullRequestWrites.kt#L438-L479), [explicit shutdown](../apps/cli/src/device-preview/service.ts#L255-L265) and [local terminals](../packages/components/src/components/terminal/electron-terminal-channel.ts#L18-L59).
- [Desktop process exit detection](../packages/components/src/components/settings/machine-agent-settings.tsx#L497-L504) relies on a missing row in a [potentially truncated sample](../apps/cli/src/monitor/cli-resource-monitor.ts#L126-L135). The [iOS adapter](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Cloud/RustRuntimeBackend+Calls.swift#L5-L63) excludes some methods from write tracking by name although [machine settings](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Cloud/MachineSettingsCloud.swift#L19-L65) include rename and remove.
- Configuration covers [settings surfaces](../packages/components/src/components/settings/settings-tab-ids.ts#L1-L24), [workspace catalogs](../packages/shared/src/AGENTS.md#L89-L105), [project defaults](project-default-mcp.md), [run drafts](session-run-config-drafts.md), [machine configuration](machine-owned-agent-config.md) and [index cleanup](../apps/cli-rs/crates/lody-client/src/desktop_workspace/search.rs#L734-L771).
- See [schedule time](schedule-time.md), [task permissions](scheduled-task-permissions.md), [execution registry](../apps/cli/src/lib/schedules/AGENTS.md#L5-L32), [continuations](session-automation-events.md), [auto delivery](session-auto-delivery.md), [Bot collaboration](bot-workspace-collaboration.md) and [memory](lody-memory.md). Compare [iOS schedules](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Schedules/ScheduleService.swift#L96-L120), [Android retries](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/schedules/ScheduleForm.kt#L158-L168), [desktop automation](../packages/components/src/components/sessions/use-local-session-continuation.tsx#L148-L172) and [cloud notifications](../packages/components/src/components/chat/chat-landing.tsx#L1176-L1201).
- [Install progress](../packages/components/src/components/settings/use-agent-binary-status.ts#L131-L208), [sessionless sign-in](../packages/components/src/hooks/use-machine-acp-authentication.ts#L56-L85), [probe cache](acp-capability-refresh-cache.md), [account bindings](agent-account-profiles.md) and [subscription limits](provider-quota-overview.md) need separate evidence. Preserve [local MCP rules](../packages/shared/src/AGENTS.md#L16-L37), [Role reconciliation](agent-role-schema-reconciliation.md), [shortcuts](../packages/shared/src/prompt-shortcuts/runtime.ts#L466-L507), [encrypted machine ownership](../packages/shared/src/e2ee-rpc.ts#L128-L145), [Pi](builtin-pi.md) and [Magpie](magpie-provider-import.md).
- [iOS sign-in](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Settings/AgentProviderAuthController.swift#L120-L164) requires interactive input. The [single-reply Rust path](../apps/cli-rs/crates/lody-client/src/rpc/catalog.rs#L2647-L2649) lacks that capability. [Submission](../apps/cli-rs/crates/lody-client/src/rpc/catalog.rs#L2803-L2810) can return `provider_auth_key_missing`. See [iOS account counting](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Settings/AgentProviderSections.swift#L131-L150) and [Android crash delivery](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/cloud/CrashReports.kt#L32-L81).
- Existing contracts cover [submission](session-files.md), [history](session-history-writes.md), [queues](message-queue.md), [orchestration](session-orchestration.md), [permissions](permission-requests.md), [session access](session-access.md), [session relations](session-relations.md), [local workspaces](local-workspaces.zh.md) and [offline authorization](e2ee/execution-freshness-outage.md).

### A.3 Accounts, devices and hosts

- Retain [desktop sign-in](desktop-browser-login.md), [authentication recovery](auth-recovery.md), [window](desktop-windows.md) and [deep link](deep-links.md) constraints. See account catalogs on [iOS](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Auth/AuthSession.swift#L149-L236) and [Android](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/auth/AccountController.kt#L149-L174). [Member management](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Workspace/WorkspaceMembersController.swift#L17-L28) needs no open session.
- Preserve confirmation rules for [saved creation requests](../packages/components/src/lib/create-e2ee-workspace.ts#L267-L305), [transfer](../packages/components/src/components/settings/workspace-ownership-transfer.tsx#L55-L80), [password and key issuance](../packages/components/src/components/settings/account-setting.tsx#L509-L665), [account closure](../packages/components/src/components/settings/account-setting.tsx#L743-L770) and [renewal](../packages/components/src/components/settings/billing-setting.tsx#L737-L794).
- See [prior epoch reads](e2ee/client-custody.md), [write grace](../packages/e2ee-core/src/internal/ledger/epoch-write-grace.ts#L7), [invitations](e2ee/invitation-trust.md), [removal](e2ee/atomic-removal.md), [vault replacement](e2ee/recovery-vault.md) and [resuming execution](../packages/components/src/components/settings/e2ee/machine-sharing-settings.tsx#L341-L367). Move [desktop ledger byte inspection](../packages/components/src/components/pages/e2ee-workspace-control-page.tsx#L960-L983) to trusted UI.
- The pinned Android Rust adapter lacks [machine approval](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/rust/RustCloudRuntime.kt#L1085-L1093), changes only a cache for [sharing updates](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/rust/RustCloudRuntime.kt#L1556-L1573) and limits [backup, recovery and encrypted creation](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/rust/RecoveryBackupSupport.kt#L5-L21). A visible entry alone cannot establish support.
- Host boundaries follow [iOS suspension](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Cloud/RuntimeLifecycleCoordinator.swift#L146-L222), [Android memory pressure](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/RuntimeLifecycle.kt#L21-L35), [UniFFI](../apps/cli-rs/crates/lody-mobile-uniffi/src/lib.rs#L1333-L1480), [local Agent control](../apps/electron/src/main/services/app-server-runtime.ts#L2591-L2612) and [storage faults](../apps/electron/src/main/services/storage-guard.ts#L1-L7).
- [Local reset](desktop-local-reset.md), [binding repair](../apps/electron/src/renderer/src/local-e2ee-repair-wizard-core.ts#L60-L142) and [startup engine selection](../packages/components/src/components/settings/rust-engine-setting-row.tsx#L12-L65) are separate actions.
- Distinguish hints from evidence in [iOS network callbacks](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Cloud/DataRuntime.swift#L806-L818), [Android endpoint changes](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/catalog/CatalogRepository.kt#L234-L250), [storage guard](../packages/components/src/components/storage-full-guard.tsx#L166-L170), [email completion](../packages/components/src/routes/complete-email.tsx#L113-L129) and [rotation progress](../packages/components/src/components/settings/e2ee/AGENTS.md#L5-L11).
- [iOS static sharing](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Shell/SessionNavigation.swift#L30-L35) requires ordinary workspaces. [Android session sharing](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/chat/ChatScreen.kt#L3150-L3160) sends internal links. See [attachment positions](../packages/shared/src/session-input.ts#L515-L531), [desktop backup restrictions](../packages/components/src/components/settings/workspace-data-setting.tsx#L238-L268) and [current file selection](../apps/electron/src/main/services/workspace-bundle-service.ts#L66-L102).
- Existing requirements include [desktop availability](../packages/components/src/lib/desktop-foreground-presence.ts#L10-L54), [notification scope](../apps/cli/src/lib/notifications/AGENTS.md#L30-L65), [display purpose](e2ee/formats-v1.md), [registration](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Notifications/PushRegistration.swift#L34-L100) and inbound sharing ([iOS](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Shell/NativeShareCoordinator.swift#L306-L368), [Android](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/home/IncomingShare.kt#L156-L192)). Using the restricted Rust service inside notification extensions is proposed.
