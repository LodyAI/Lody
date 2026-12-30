# Independently released workspace plugins

Status: draft
Translation: current

[中文](workspace-plugins.zh.md)

## 1. Requirements and scope

Install a package. A user opens Today from the sidebar, closes it, adds a conversation from a phone and searches folded content through an Agent. Another device follows an old link to an image that moved. Uninstall preserves documents. Reinstall resumes access. Now add LaTeX under an identity Lody has never seen. Keep Lody, Rust, mobile binaries and cloud routing unchanged throughout.

| Need | Required property | Definition |
| --- | --- | --- |
| Independent distribution | After the host exists, new packages install, upgrade, roll back and uninstall independently within supported capabilities | [§4](#4-distribution-installation-and-compatibility) |
| Version skew | User devices and execution machines check runtime, display, data and tools independently. Preserve offline writes from older clients | [§4.2](#42-four-compatibility-decisions) |
| Live collaboration | Documents, comments, indexes and binaries use Rust authorization, sync, cryptography and limits | [§5](#5-data-authorization-and-sync) |
| Local computation | Read pinned versions of a whole project on demand. Other capabilities survive without compute | [§6](#6-optional-local-compute) |
| Existing behavior | Desktop, native iOS, Android, CLI and Agent Tools share semantics and respect platform capabilities | [§7](#7-today-migration-and-behavior) |

This proposes a separate change to the [static extension model](plugin-system.md). Existing workflow sharing, Beta switches and built-ins retain their rules. Independent installation requires the one-time platform work below and explicit enablement for each distribution channel. Sharing, synchronization, import, links and Agent suggestions never install executable code.

This document uses [Protocol §4 Common call rules](rust-app-server-protocol.md#4-common-call-rules), [Protocol §6 Authorization, cryptography and security boundaries](rust-app-server-protocol.md#6-authorization-cryptography-and-security-boundaries) and [Views §5 Memory budget per renderer](rust-app-server-views.md#5-memory-budget-per-renderer). The common contract is exercised by [§7 Today migration and behavior](#7-today-migration-and-behavior) for migration and [§8 LaTeX project example](#8-latex-project-example) for a new plugin.

**Guide** · [§2 Participants and deployment](#2-participants-and-deployment) · [§3 Interface overview](#3-interface-overview) · [§4.2 Four compatibility decisions](#42-four-compatibility-decisions) · [§9 Conformance scenarios](#9-conformance-scenarios) · [§A Implementation gaps and references](#a-implementation-gaps-and-references)

## 2. Participants and deployment

### 2.1 Two installation sites

A package may provide a business Service, UI declarations, tool declarations and static resources. A Service can use TypeScript and runs in an isolated service-side environment without a DOM. The client host renders the UI.

| Site | Installed parts | Authority |
| --- | --- | --- |
| User's app-server | Declarations, headless Service, optional tools and static resources. Install on the local service for desktop or mobile when colocated. The renderer loads plugin views on demand and counts their UI and data copies against its [frontend budget](rust-app-server-views.md#5-memory-budget-per-renderer) | Intersection of user, workspace, display and current action grants. Authorized commands work without open pages |
| Execution machine | Install and enable independently under machine policy only when its Agent tools or background actions are needed | Intersection of machine, session, turn, actual user, plugin and specific tool grants. No borrowing personal device keys or directories |

### 2.2 Call path

```text
Native viewport, CLI, Agent → bound query or command → isolated Service
                                                            ↓
                      Rust verifies grants, reads, budget → transaction or domain command
                                                            ↓
                         bounded projection or invalidation ← receipts, sync evidence, indexes
```

The personal service serves the user’s workspace. The execution machine runs installed tools only within its authorized context. Each side uses its own identity and capabilities. Displaying a page, installing a tool and granting access to data are three separate decisions.

## 3. Interface overview

Names below describe logical contracts. Reads, watches, cancellation, ranges, selection and flow control follow [the view protocol](rust-app-server-views.md). Package declarations fix parameters, results, caller roles, dependencies, maximum cost and allowed filters and orders. Bound calls reject self-asserted package or caller identity and arbitrary method strings.

| Direction | Entry | Contract | Definition |
| --- | --- | --- | --- |
| Package → host | Entry, event and UI declarations | Bind OS entries and controls to verified queries or actions | [§3.1](#31-registration-and-native-ui) |
| UI, CLI or tool → service | `view/read`, `view/watch` | Read projections with the usual watch and cancellation rules | [§3.2](#32-queries-actions-and-system-resources) |
| Authorized caller → service | `plugin/invoke` | Invoke a bound, versioned action and verify by original ID | [§3.2](#32-queries-actions-and-system-resources) |
| Service → Rust | `docs.root`, `docs.resolve(key)`, `docs.newRef()` | Locate a catalog, a business key or a new object. Read by range and edit by version | [§5](#5-data-authorization-and-sync) |
| Service → Rust | `blobs.put(writeId, source, destination)`, `blobs.read(ref, range)` | Separate private staging from workspace objects and reconcile by write identity | [§5.3](#53-objects-directories-and-quotas) |
| Service → host | `pickFolder()`, files, clipboard and system delivery | User-selected scope with paged listing, versioned reads and handle release | [§5.3](#53-objects-directories-and-quotas) |
| Service → host | Scoped domain calls | Reuse member, session, draft, submission and navigation capabilities under separate checks | [§3.2](#32-queries-actions-and-system-resources) |
| Service → personal service | Optional `compute` v1 | Isolated local computation over a manifest, with paged results | [§6](#6-optional-local-compute) |
| Execution machine → package | Declared Agent Tools | Bind tool version and requester to the machine, session and turn | [§7.7](#77-agent-tools-cli-and-migration) |

### 3.1 Registration and native UI

**Entry points and events**

Register navigation slots, screens, commands, shortcuts, system links, context menus, drag and drop, inbox sources, settings, catalog fields, import, export, CLI and tools. Each references a validated query or action. External aliases and legacy names need separate authority. Aliases can bind package-supplied argument parsing and navigation with subsequent target authorization. Retain an address for a missing package without starting code.

**UI and editing**

The Service uses existing list, tree, text, inline reference, grid, media region, calendar, menu and input controls to describe paged views. Native layout, accessibility, focus, composition, gestures, windows and navigation belong to the host. Controls send bound intents only. They cannot construct arbitrary IPC.

### 3.2 Queries, actions and system resources

**Queries and mutations**

`view/read` and `view/watch` may target registered plugin projections. `plugin/invoke` takes a bound action, version, validated arguments and operation identity within its scope. Rust owns transactions, limits, deduplication, audit and receipt lookup. The Service defines semantics, read dependencies and changes. It cannot declare durability.

Plugin views use the [shared Rust Client SDK](rust-app-server-protocol.md#23-shared-rust-client-sdk). The package declares stable row IDs and visible fields. The personal service checks grants and generates [standard deltas](rust-app-server-views.md#42-deltas-and-invalidations). The SDK applies and acknowledges them. Packages cannot emit wire frames, take over watch IDs, access workspace Convex directly or require client-specific merge code. Stop old deliveries on upgrade, instance retirement or revocation. Requery under the new instance.

**System resources**

Combine bounded people, session, picker, status, draft, creation, submission and location capabilities. Shared documents hold permitted references only. Hosts resolve private titles and status per viewer. Authorize cross-resource actions independently. Settings retain their owners.

The package declares tool-callable operations. The machine derives names, arguments, validation and help for the turn from its verified local declarations. It dispatches authorized calls to that Service version. Read-only calls receive read projections only. Writes keep identity, version and reconciliation rules. Without a matching machine implementation, omit the affected tool. Supported personal-service UI remains available.

## 4. Distribution, installation and compatibility

### 4.1 Verification and activation

1. Each host independently checks the publisher, stable package ID, signature and content, version and required permissions. Reject impersonation, conflicting declarations, implicit privilege increases and unapproved downgrades.
2. Activate atomically after verification and retain the old version on failure. Disable or uninstall removes contributions, stops new calls and releases old scopes. The user retains data, confirmed work and pending receipts. Account changes and revocation follow [Protocol §6.5 Offline use, revocation and cleanup](rust-app-server-protocol.md#65-offline-use-revocation-and-cleanup).

### 4.2 Four compatibility decisions

| Check | Evidence | On mismatch |
| --- | --- | --- |
| Can the host run it | Required host interfaces, entries and platform policy | Do not activate without required capabilities. Disable only dependent actions for missing optional capabilities |
| Can the UI render it | Host control versions and required interactions | Expose only lossless operations |
| Can this endpoint read or write | Data format and declared read/write ranges | Preserve unknown data and fields. Allow read-only access when safe writes are unavailable |
| Can this turn invoke it | Compatible query, action and tool schema versions and current authority | Advertise only compatible operations and preserve active turns |

For example, a phone has the new package while an older machine offers only query tools. The phone can edit and the agent can only query. A thin display uses the personal service’s package and the display’s supported controls. Installation on one endpoint cannot upgrade or authorize another.

### 4.3 Instance changes and pending work

Bind each activation to a package content version and a fresh instance. Isolate view grants by instance. Normal updates freeze new input and tasks while allowing the original editor to finish composition and submit delayed edits. For uncertain submissions preserve a recoverable draft under the original source and operation identity or defer the update. After handoff retire old views, cursors and control actions through `scope/invalidated`. Urgent revocation clears the screen immediately and forbids further reads or writes to finish the handoff. Pin the original tool definitions and implementations for an active turn or fail explicitly if they cannot be retained. Never dispatch an old request to a new handler with the same name.

Only recoverable multi-step operations need the original operation, parameter identity and recovery format recorded before the first effect. Retain evidence by step. Handoff requires the same verified package identity, explicit format support and renewed authorization. Otherwise retain the pending item without dispatching it again. For completed effects look up only the original result. Rollback also requires data compatibility.

### 4.4 Data migration and offline writers

**Account for every writer during upgrades.** Include desktop, mobile, offline replicas, executors, CLI, tools and imports for the same data. A handshake covers one connection. Before switching format prove that older writes have stopped and arrived, or that mixed writes preserve competing branches and dependencies before merge or compaction hides them. Otherwise keep a compatible format and disable lossy actions. A separate version remains under the same business key. Rust persists lineage and progress, incrementally resuming late writes at the previous address on demand. Advance only with lossless incorporation or recoverable conflicts. Until older writes are proven complete, uninstall, rollback or a successful catch-up cannot end ingestion, discard the old address or complete migration.

Deduplicate initial conversion and late arrivals by the same provenance. Identify contributions by source document, generation and original operation or stable object identity. Each contributes once to the target generation across devices, retries and overlapping batches. Preserve separate operations with identical text. Commit provenance with its output on the target. Automate conversion only if concurrent results converge to one contribution or a provably exclusive writer commits them. Two writers checking a marker locally before inserting can still duplicate content. Otherwise retain originals as pending by origin.

### 4.5 Existing static extensions

**Existing extensions.** Bind catalogs, queries, changes and controls to the original machine, installation digest, declared project or session scope and permitted channel. Never redirect local-only extensions remotely. Encrypted workflows require separate machine-owner grants by device, project, Role and operation. Check the original grant on revocation. Preview folder recipes, select machine and configuration, resolve conflicts individually and use installation receipts to resume, export or remove. Retain reused resources and never enable schedules automatically.

Plugin and generated controls require both declaration and current authority to fill drafts, send, copy, download, open targets or control sessions. Connectors may request authorized host settings without receiving credentials. InstaBox can use existing grants for nonempty draft and submission signals to wake the selected machine without reading draft text. Check template lookup, takeover, creation, sleep, installation and destruction separately. Reattach to the original installation after interruption.

## 5. Data, authorization and sync

### 5.1 Documents, references and indexes

**Documents and indexes**

`docs.root` locates a unique entry. `docs.resolve(key)` yields a stable reference from a canonical business key. `docs.newRef()` allocates separate offline references. Holding one creates no stream. Read authorized ranges of trees, text, lists and maps, subscribe to changes, locate stable text positions, manage selections and per-origin undo groups and apply conditional batches within one document. Plugins can incrementally maintain rebuildable indexes under the same page and coverage rules.

**Addressing and discovery**

Stable references belong to workspace, verified package identity and data type. Installation and instance generations never enter the address. Concurrent offline first opens of the same key and data generation reach one document. New packages discover content through root or sharded directories with stable IDs and necessary sort fields only. Resolve physical addresses and sync routes inside the protected workspace namespace. No package-supplied stream names, storage paths, credentials or addresses in other namespaces. Sync is independent of local package inventory.

**Indexing and offline retention**

Give the package bounded changes or reads by data version. Record covered version, projection version and origin for indexes and isolate by authority. Gaps, migrations and algorithm changes invalidate the corresponding portions for incremental rebuild. Index deletion cannot lose content. Never build a shared index from cached foreign titles. Rust can register, sync, retain and recover admitted work even with no running plugin. Leave domain writeback pending under original identity for compatible recovery.

### 5.2 Data and invocation authority

- Packages can use only authorized own data and declared host actions. Isolate instances and caches by identity, workspace, package and purpose. Never reuse plaintext across users and turns.
- Bound time, memory, outstanding requests and output per invocation. Isolate failures. No direct network, process, general filesystem, database, key or arbitrary signing access.
- Writers of shared projections cannot receive private session bodies or restricted titles. The host checks origin, target, purpose and consent for embeds, URLs, sharing, copying and model handoff. Plugin-rendered confirmation grants no authority.
- Perform asynchronous I/O outside transactions and recheck revisions on return. Resume multi-document work from saved steps. Never wait for the network or a person under a write lock.

**Sharing boundary**

Configuration or indexes cannot enforce access. Initial plugin data follows shared workspace rights. Comment-only or private projects require an enforcing owner before advertisement. No separate `resource/*`, `asset/*`, general SQL or direct plugin control of synchronization.

### 5.3 Objects, directories and quotas

**Objects and local input**

`blobs.put(writeId, source, destination)`, `blobs.read(ref, range)`, `pickFolder()` and gesture-bound file, clipboard and system delivery. Release directory handles, enumerate pages and read relative paths by version. File, connection and grant identities stay distinct.

**Private staging and explicit publication**

Object writes distinguish invocation-private staging and workspace storage. Isolate private staging by account, instance and action on the user's service. Allow streamed writes, verification and sealing, paged preview and cancellation. Private results cannot be shared references or upload automatically. Reclaim after use. Explicit publication writes to the workspace under a fresh identity and rechecks source availability and permissions.

**Workspace storage**

Local workspace objects stay on the original machine. Cloud collaboration for new plugins uses a verified E2EE workspace. The service encrypts objects before upload to Lody-hosted R2. The backend enforces per-object and cumulative quotas. Deduplicate by principal, workspace, package, purpose and write identity. Content changes require a new identity. Reconcile uncertain uploads first. Return a shared reference only after durable storage.

New documents and histories hold immutable logical references only. Rust retains key-bearing manifests separately and syncs them under protection. References resolve after reinstall. Copying them grants no rights. Disconnect, quota failure, cancellation or late manifests preserve the reference and leave unrelated text editable. An object-service outage disables only dependent operations.

**Reclamation**

The service reclaims unpublished temporary input. Published objects follow their retention and billing rules. Legacy Today images are retained permanently. Even reclaimable objects require proof that all references are gone, including offline edits, history, undo and recovery dependencies. Otherwise retain and count them toward quota. Uninstall, cache eviction and timeouts cannot establish absence of references.

## 6. Optional local compute

`compute` v1 is a capability of the personal service. Packages use `plugin/invoke` to start or cancel a bound computation. `view/read` and `view/watch` provide progress, diagnostics and results. The renderer retains only what it needs to display.

### 6.1 Execution environment

**Execution boundary.** Version 1 runs a `wasi:cli/command@0.2.0` component. The Service can still use TypeScript. The package declares the entry, resources and limits. The host checks signed contents, platform policy and enforceable budgets. Read-only virtual directories `/in` and `/pkg` hold pinned inputs and declared package resources respectively. Only `/out` is writable, in this operation's private staging. Pass validated options only. Charge stdout and stderr to the diagnostic budget. Inherit no environment, terminal or other handles. Deny network access, subprocesses and escapes. If isolation or forced termination is unavailable, withhold the capability and disable only dependent actions.

### 6.2 Input manifest

1. Before the first effect Rust records caller, scope, package and entry versions and parameter identity under the original `operationId`. Return preparing once durable. Repeats resolve the original receipt.
2. The Service selects an authorized directory or document tree and its dependencies. Rust pins a directory version, pages through stable IDs and relative paths and retains each projection or immutable object when obtaining its version. If pinning is unavailable, verify and stage same-version chunks in protected private storage.
3. Reject path collisions, escapes and quota overflow. Mark only rereadable versions available. After sealing the manifest, supply original bytes on demand until work ends. Identify missing required entries and stop. Never substitute newer bytes. A manifest makes no cross-document atomic snapshot guarantee.

### 6.3 Cancellation, sealing and recovery

Rediscover work under the original identity in the paged plugin operation list. Read or watch preparation, running, completion, cancellation, failure or interruption by original ID. Progress may be phase only. Read manifests, diagnostics and artifacts by page or range.

| Event | Result |
| --- | --- |
| Page closure, abandoned read or display disconnect | Computation continues |
| Explicit cancellation concurrent with sealing | Target the original ID with a bound cancel action. Rust serializes cancellation and sealing. Seal output and durably record success together. If sealing wins, retain success. Otherwise prevent sealing and confirm termination before reporting cancellation |
| Wait or execution limit | Bound deadlines, memory, processing time, concurrency, input and output. Terminate only this job |
| Restart, upgrade or disable | After restart reconcile sealing by original receipt, fence old execution and mark unfinished computation interrupted. Explicit recomputation uses a new ID. Never rerun automatically. Finish or interrupt prior work before updating or disabling the package |
| Permission change | Recheck source and destination permissions at input delivery, sealing and result delivery. On loss immediately stop input and delivery and terminate execution |

Release pins and unsealed output at termination. Sealed results follow private staging retention and cleanup. After expiry report the original outcome and its current unavailability.

## 7. Today migration and behavior

### 7.1 One-time compatibility work

Consolidate old entry points, formats, routing and permissions once. Keep existing user data formats. **Legacy addresses require a named owner.**

| Existing contract | Future owner |
| --- | --- |
| `today-<userId>-<date>`, `{workspaceId}:td:{userId}:{date}`, old Meta, image manifests and `today/v1` backups | A platform-signed compatibility binding declares the existing namespace, encoding, fields and object purpose for the original package only. Ordinary packages cannot claim addresses or edit the binding. Rust decodes inside the trust boundary. Never give keys or raw updates to packages. Keep member escaping and parse dates from the end. Hosting can still observe member and date in legacy stream names |
| Image endpoints, retention, historical directories and encryption context | The trusted object provider preserves purpose and grants for old formats. Keep ordinary formats and disallow encryption downgrade. Local images stay on the original machine. Keep retention separate from attachments. Node deletion, undo or package removal cannot reclaim objects prematurely |
| Domains, system URLs, menus, settings keys, CLI, tools and member statistics | The package declares original aliases and mappings. A trusted registry verifies ownership. Register a generic OS entry once and preserve old OS matches. Reject conflicts and takeover. Migrate preferences by original scope and allow old links to resolve after reinstall |
| Client-specific engines, static type dispatch, help and background WebViews | The service provides projections, transactions and bounded calls. Derive commands, tool names, help and validation from one installed version. Native shells need no Today registrations, link parser, image logic or outline commands. Verify pending edits before retiring the old engine. Never run both writers concurrently |

Compatibility bindings belong to trusted platform data adapters with separate authority from packages. Where a verified binding cannot express an old route or sensitive field, first provide an adapter or verified migration while retaining originals. This legacy cost remains. New packages use the standard namespace and object features. Core dispatch, authorization and networking have no Today or LaTeX branches.

### 7.2 Client entries

| Entry | Package | Host |
| --- | --- | --- |
| Desktop and Web connected to a personal service | Localized label, sidebar, command palette, application and global shortcuts, full page, pinned column, separate window, links and drop actions | Support rebinding and removing shortcuts. Hiding an entry does not revoke access. Store per-window pinning, local width and full-width preferences and separate window topmost state independently. A pinned link affects the column only. Reuse or take over one separate window per workspace. Retain member and date, open sessions in the main window and avoid workspace prefetch |
| Native iOS | Home, list and chat menus, date stream, calendar, member switcher, menus, mention popovers, keyboard controls and session creation sheet | Respect existing home collapse and order. Push or pin by native width. Preserve route and right-hand conversation when layout changes. One active editor handles composition, selection, keyboard and drag |
| Native Android | Same service provides entry, tabs, menus, calendar, references and editing actions | Keep platform tabs and narrow and wide layouts. Dispatch generic OS links. Restrict actions by engine, mode, authority and media capabilities |
| Closed page | Inbox, append to the caller's current day, chat cards, GenUI `openToday` date, focus, link and object arguments, CLI, Agents and export | Activate on demand and return a stable open location. Read-only shares cannot navigate into a workspace. Under its existing flag the inbox shows the first 30 unfinished items in the user's day in outline order including folded descendants. Allow completion, undo and focus |

Phones can read images, code and tables. Migration alone does not enable unsupported insertion or structural editing. iOS can use encrypted pages after unlock. Android currently requires a confirmed ordinary workspace. Enable only after verifying unlock, image access, save and revocation throughout that path. Presence of Rust does not prove capability. No background WebView dependency. Web defaults to the trusted display channel. A candidate [Wasm host](rust-app-server-protocol.md#681-admission-criteria-for-a-standalone-wasm-service) must also demonstrate Service isolation and resource limits. Neither page nor package has independent custody, pairing or recovery.

### 7.3 Append from chat and open elsewhere

Appending a session illustrates a call with no Today page open.

```text
Chat menu → plugin/invoke → Service resolves member and date → docs.resolve(key)
→ Rust saves content and pending registration → register date and sync
Other device → view/watch dates → view/read node window → focus linked node
```

1. Capture actual user, local date and zone, session and operation ID at invocation. Even while viewing someone else, append a top-level reference to the caller's own page. Check workspace and session rights. Resolve by member and date, reuse existing copies and merge pending edits. First offline writes for the same day add independently by one key. Until catch-up do not claim complete tree position. Resolve strict tail placement after merge. Retries across midnight and the receipt's Open action retain the original target.
2. Viewing an empty day or clicking a placeholder creates no registration or remote stream. The first meaningful write makes pending registration recoverable together with the body. Preserve standalone image nodes, tables, references, to-dos and content under folded parents even with empty text. Register Meta after persistence, then join sync. Retry unfinished steps only with bounded backoff. Find unregistered local pages after reopen. Keep them across uninstall. If the other endpoint registers first, join even an already-open blank page.
3. Merge authorized local and registered dates. Page descending by member and date range. Calendars query markers only. Start the stream at the viewer's today, support past and future jumps and preserve scroll anchor at midnight. Hide blank prior days only after completing a local-only read or cloud initial catch-up. Offline, limited and failed reads cannot establish emptiness. Keep documents and redirects. Current position, focus and drag pin only required service references and active interaction slices.
4. Resolve `lody://today` and trusted HTTPS links by workspace, member, date and `focus=day` or node ID. Validate origin, parameters, encoding and target. Stable workspace ID takes precedence over mutable names. Edit focused nodes as headings and confine pages and edits to the subtree. Restore the former top row on return. Page breadcrumbs. Check access, cycles and hop limits at every redirect. An uncaught-up destination cannot prove deletion. Tools, chat references and ordinary navigation follow the same rule.

### 7.4 Editor windows, structure and concurrency

- **Input.** Page visible rows, slice long text, window grid rows and columns. Submit node, stable row and column IDs, edit generation, base version, UTF-16 range and replacement. Never split surrogate pairs or atomic references. Retire local echo and restore caret and selection under [protocol §7.2](rust-app-server-protocol.md#72-edit-and-persist). During composition keep pre-edit local while the service retains concurrent changes. Commit once. Hand off input before switching cells, scrolling away, backgrounding or exiting. Late blur cannot edit the new cell. Keep folds per edit source. Structural actions target the expansion state that source saw. For example, Enter at the end of an expanded parent inserts its first child, while a folded parent gets a sibling. New views read shared folds.
- **Structure.** The package handles Enter, leading Backspace, indent, outdent, folding, paste, to-do cycling, block selection, drag and move-to-today against the actual tree. Outdent takes all following siblings including later pages. Identify drops by parent, neighbor IDs and intended depth. Remove duplicate selected descendants across pages. Disable drops where filters make placement ambiguous. Return focus and affected ranges. Preserve code, math blocks, table and Markdown representations.
- **References.** Filter, order and page people, sessions and mixed `@` candidates by their existing rules. Support paste, drag from sidebar and drag to other composers. Use sidebar signals for session state and menus. Reject self-reference drops. Controls and package cooperate on atomic carets, two-step deletion and link recognition. Resolve member profiles by permission. Cards, extraction, search, ancestors, clipboard and tools resolve as the actual viewer, using `Unavailable` for inaccessible and deleted sessions. Authorize state changes separately. Allow desktop embeds only when visible and permitted. Mobile displays links.
- **Concurrent creation.** Stable row and column IDs alone cannot ensure a shared cell. When two peers independently add a row and column, merge and concurrently edit the intersection for the first time, merge into one text container or preserve both inputs as an explicit conflict. The host supports stable child identity by document-local key even during concurrent creation. Independent containers must never silently overwrite each other at one map entry. Apply the same rule to mixed writers and concurrent initial conversion of Markdown tables. Reading the visible cell after merge is insufficient. Rust preserves competing containers at the same key and unapplied changes. Page differences by origin and retain them until reconciled. If unsupported, disable that new write on the original table and keep the table and input.
- **Undo.** Group by page and editor origin. Group typing, undo structural changes in one step and restore caret and block selection. Exclude system and other writers. Inbox actions belong to the initiator. Separate main and auxiliary windows, devices and Agents. Report undo and redo availability. Finish active edits before closing or eviction. A page cache is never authoritative storage.

### 7.5 Copy, cut, move and convert to task

| Action | Processing and interruption |
| --- | --- |
| Copy a day, selection or focus | Extract the versioned selection including folded descendants on the service. Keep Markdown, structured round-trip, HTML, links and permitted images. Deliver text first and allow skipping or canceling images. Check gesture, focus and clipboard generation before asynchronous replacement. Newer copy wins. Never enumerate only visible roots |
| Cut and paste | Write a complete recoverable representation within the grant. Confirm that text and images remain recoverable after deletion and the source selection is unchanged before removing it. Keep the source on limitation, partial copy or unknown receipt. Reauthorize across dates or members. Undo each side independently |
| Move to another day | Freeze source version and neighbors. Persist move ID, entire subtree and ID map on the destination. After satisfying the recovery condition and rechecking pages and images, commit the recoverable original, same move ID, visible subtree removal and redirects for all descendants together on the source. Reconcile both pages by original identity after disconnect. Never paste twice. If either changed or outcome is unknown retain duplicates without automatic deletion. Either unchanged page can perform joint undo or redo, restoring the receiving side first. Ordinary edits then undo independently. Move steps still require recovery proof |
| Convert to task | Extract text, code, tables, to-dos and image node links, including ancestors by default. Lock the ancestor choice once the draft is edited. Use an independent draft with ordinary project, machine, attachment, Role and delivery choices. Show thumbnails and gaps. Offer another machine for inaccessible images without automatic copying. Dismiss immediately on confirmation and reconcile as below |

#### 7.5.1 Recovery for a move across days

**Before removal or replacement, the substitute must be recoverable to the same extent as the source.** A local-only workspace needs machine durability. Cloud workspaces also require evidence that the target body, registration and required objects for this version are recoverable from the cloud. Connectivity, drained queues and initial catch-up are insufficient. Without evidence retain the source and show a pending copy or reference. This protects multi-document handoffs. Intentional deletion and system cut follow their own rules. Undo or redo of a move must prove complete restoration on the other side before deleting either copy. Stop at that step if necessary. Independent undo cannot remove the last copy.

**A peer may already have deleted the destination.** The streams sync independently. Rechecks cover only locally known state. Every removal, including undo and redo, retains a restorable original on that side or pins equivalent history and dependencies. Include structure, unknown blocks, stable identities, position, references and originals of images. Keep source permissions and recovery coverage. Removal cannot take effect or sync ahead of its recovery evidence. A version or redirect alone is insufficient. Completion or a currently clean view cannot establish that all offline edits arrived. While concurrent deletion or late edits remain possible, compaction, cache clearing, uninstall and object collection must preserve a recoverable original and changes on both sides. Otherwise offer copy only and retain the source.

Show pending checks until destination catch-up. Reconcile both sides by move ID. Honor ordinary post-move deletion only with evidence that the deleting writer observed source completion. Seeing the copy, a later timestamp or upload alone cannot prove this. Concurrent or ambiguous deletion, competing moves and missed edits produce a separate pending entry on the source date, discoverable and pageable even on empty pages or broken redirects. Show original and changes within both original and current rights. The user can restore a copy or confirm deletion against a version, deduplicated by operation ID. Resolving a version preserves later arrivals. Never auto-restore. Follow redirects only for absent nodes, within a workspace, at most eight hops.

#### 7.5.2 Writeback after task creation

Keep source page, node, original text and references, writeback identity, session ID and initial input ID with the original submission on the service. Preserve text on creation or first-input save failure. Commit writeback once the session and first input reach the recovery scope above, without waiting for execution. Until then show only a pending preview without consuming the writeback identity. Writeback leaves session grants unchanged. Viewers without read access see only a redacted placeholder.

Replace an ordinary text root only if unchanged and its original text and references remain recoverable under the original rights and scope. Keep folded children. The same source-page mutation can retain a recoverable original. Users may edit the submitted prompt. Neither the saved prompt, compactable history nor one device's writeback record establishes recovery of the original. Prefix the reference while retaining the text if edited or recovery cannot be proven. Keep code, math, table and other non-reference roots intact. Place an adjacent reference with the same writeback identity. Never write again after deletion, prior association, undo or loss of permission. Look up uncertainty first. Repair only the same reference without recreating the session. A pinned view can open the new conversation on the right. Otherwise retain the current location and a way to open it.

### 7.6 Images

Desktop paste, drag, menus and tool imports use trusted input. Keep existing source, format, compression and dimension rules and 10 MB per uploaded image. Preview target size locally with preparation, transfer, retry and cancel. After storage attach conditionally on the original node, version and previous image. Late results cannot reverse replacement or deletion. Keep node and alt text on replacement. Check pending uploads throughout a selection. Never move or submit an incomplete subtree as complete.

Mobile, desktop and tools request permitted thumbnails, originals or tiles by node and version. Handle viewing, expanding tall images, zoom, save-as, copy and shared width separately. The service handles ciphertext chunks, digests, thumbnail generation and decoding. A moved image must remain accessible from the new node without a deleted source. Old versions must keep unknown references and disable lossy reconstruction.

### 7.7 Agent Tools, CLI and migration

Bind tools to the actual execution machine, session, working directory, turn and requesting user. `member` selects a page only. Default to the actual user of this turn. Workspace writers can edit other members' pages. Read-only collaboration exposes only read tools. Resolve relative dates at the entry point before transport using an explicit zone. Require a date or zone if no reliable one exists. Never reinterpret “today” because execution moved to a different machine.

| Existing entry | Required behavior |
| --- | --- |
| `lody_today` | `list` registered dates, `read` a page or `under` subtree including its root and `search` by member, date, text or to-do through folded content. Keep depth 3, 200 nodes per read and 30-day, 50-result search defaults as logical limits over multiple pages. Distinguish depth clipping, continuation, actual scan and sync gaps. `getImage` may write an authorized file at the executor. The MCP outlet renders an image block within existing limits. Text-only channels cannot claim image delivery |
| `lody_today_edit` | `add` defaults to one node. Explicit outline or Markdown requests use the selected structure. `edit` preserves expected-text and mention safeguards. `cell` edits a cell, `todo` sets or toggles, `move` operates within the day, `rm` checks the subtree. `uploadImage`, `removeImage` and `editImage` cover content, alt text and width. Host authorizes paths, URLs and output destinations |
| Tool results | Resolve old links for nodes and neighboring anchors. Retain `moved`, `movedRefs`, current IDs and links. For batch to-do and removal operations crossing pages, return per-page receipts, registration and sync. Do not replay a partially successful batch. Retain only bounded reauthorizable results in history |
| `lody today`, catalog and export | Keep reads, edits, search, full traversal, open, print-link, Markdown and JSON export. `lody_catalog` and member CLI use registered pages for counts and latest date. `lody export` includes all readable Today by default. `--no-today` opts out. Stream results beyond loaded pages |
| Backup, import and cloud move | Separate readable exports, raw backup and `lody migrate --from-oss`. Preview identity, history, references and objects. Scan registered and pending local pages. Reject others' pages in OSS moves. Remap to the target user with history. Rebind and protect cross-workspace objects. Local directory copies cannot establish success. A missing package limits domain access only. Report gaps for incompatible formats, key-bearing history and missing images. Do not claim lossless completion with gaps. Keep the source and prevent replaying old work |

Use the common `plugin/v1` format under [workspace backup](workspace-export-import.md). Rust can preserve verified raw documents, dependencies and objects without installing the package. Omit the entire raw item if Lody keys, managed credentials or key-bearing manifests cannot be excluded from history. Separately offer a lossy copy of current content and readable images. Restore as new independent objects without merging into the original. Structured clipboard, HTML, readable JSON and tool history carry only authorized content and reauthorizable references. Rewrap for the target identity across workspaces. Do not reuse old key manifests.

## 8. LaTeX project example

The package treats a directory as a project. It defines the tree, dependencies, comments and compilation action using the host capabilities already listed.

| Phase | Call path | What reaches the UI |
| --- | --- | --- |
| Open or import | `view/read` → `docs.root`. The host uses `pickFolder()` on import | One page of projects or entries |
| Share and edit | `plugin/invoke` → `docs.newRef()`, document transactions and `blobs.put(writeId, source, destination)` | Edited slices, registration and upload progress |
| Collaborate | `view/watch` → `view/changed`. The SDK applies deltas directly and on `dirty` refreshes via `view/read` | Visible text, matching comment positions and required object ranges |
| Compile | `plugin/invoke` → `compute` → pin directory, file and object versions | Original operation identity and stage |
| Preview and publish | `view/read` → `blobs.read(ref, range)`. Publishing requires separate confirmation | Visible page, diagnostics and output freshness |

1. Install, then open one page of the root directory. Access existing projects by reference without directory permission, an executor or an Agent. To import `paper/` the user selects the full directory. Read host files in place. Confirm any transfer from a display device to the personal host first. Reject escapes, escaping links and normalization conflicts. Local previews do not publish to the workspace.
2. On explicit sharing allocate a project reference and register it as preparing. Record stable file IDs, relative paths, entry, text references, binary references and comment locations in the tree. Open files on demand and use CRDT for text and comments. Allow resuming the import and recheck source changes. Page versioned input status, including stored, pending, over quota, failed and missing, with recovery actions. Mark incomplete while requirements are missing. Keep other content usable. Publish readiness for a version only once all required inputs are recoverable. Check local availability by dependency at the receiver. An early directory or completion marker cannot justify overwriting with an empty project.
3. Another device discovers the project from a cold cache. Preserve comments on rename through file ID and text-relative anchors. Keep orphaned discussion on deletion. Image quota failure affects only dependent inputs. The plugin declares compilation as an action requiring `compute`. Pin the tree, entry `main.tex`, chapters, `refs.bib`, `style.sty`, `figures/plot.pdf`, options and compiler version. Read dependencies on demand. Identify missing required files and stop that compilation. Recheck changes without claiming a multi-document atomic snapshot.
4. Run the bundled compiler in isolation on the personal service machine, reading frozen project inputs only. No arbitrary process execution or external directories. Make computation location clear for a remote display. Write to private staging. Page the sealed preview and diagnostics by file and position. Recheck the manifest at preview and sharing. Mark the result stale if inputs changed and freshness unknown if unverifiable. Upload only on explicit sharing. An older executor exposing queries only contributes read tools for this turn. It cannot take over compilation.

## 9. Conformance scenarios

Freeze Lody applications, native bindings, app-server and hosted service versions. Exercise cold install, upgrade, rollback, disable and reinstall for Today and a package with a previously unknown identity. Keep the core registry, code, sync routes, native bridges, cloud interfaces and builds unchanged. Start each client from empty cache, blank day, existing data and restricted access.

| Scenario | Exercise and pass condition | Definition |
| --- | --- | --- |
| View updates | Use the same SDK for a visible Today edit and LaTeX compile progress. Refresh without push must yield the same result. Enter identical text concurrently and reorder replies and deltas. Each edit appears once after reopen. Upgrade during composition or a delayed save. An old delta cannot affect the same ID in the new instance | [§3.2](#32-queries-actions-and-system-resources) |
| Format change | Convert concurrently on two new devices and deliver overlapping legacy updates twice. Preserve each source through restart and rollback. Merge each contribution once | [§4.4](#44-data-migration-and-offline-writers) |
| Day page | Make the first writes offline on two devices, append with the page closed and forward a legacy image. Recover the original date, content and references | [§7.3](#73-append-from-chat-and-open-elsewhere) |
| Tables and input | Insert columns during composition, edit a new intersection from different versions and upgrade a legacy table concurrently. Preserve input and edits | [§7.4](#74-editor-windows-structure-and-concurrency) |
| Multi-step actions | Interrupt each move step. Delete the target before and after completion on another device, compact and reopen. Edit the task draft and reinstall a newer package after creation to resume writeback. Preserve originals without duplicate creation | [§7.5](#75-copy-cut-move-and-convert-to-task) |
| Tools and migration | Exercise missing tools, interrupted migration, quota and revocation. Compare the same data in paged UI, CLI, tools, exports and a fresh installation | [§7.7](#77-agent-tools-cli-and-migration) |
| Backup and recovery | Export and import while uninstalled, then reinstall. Check history, files and missing objects. Reject raw backup of a legacy page retaining keys after image deletion. Recover a lossy copy without changing the target day | [§7.7](#77-agent-tools-cli-and-migration) |
| New plugin | Operate on a tree across pages from two devices and restore comment anchors using the new package. Cover existing data and an independently installed package | [§8](#8-latex-project-example) |
| Compilation and interruption | Cold-install LaTeX on a frozen, compute-capable personal host. During compilation have another client keep editing `main.tex` and remove a pinned figure. Disconnect and reconnect the display. Find one execution and a stale result matching the original manifest. Race cancellation with completion and exercise restart, resource exhaustion and revocation. No mixed bytes, duplicate execution, delivery after revocation or blocking other workspaces. On a phone host without computation, editing remains available and compilation is visibly unavailable before invocation. | [§6](#6-optional-local-compute) |

## A. Implementation gaps and references

- The [Today product contract](today-outline.md) covers the three clients. Desktop has [date observation](../packages/components/src/providers/today-page-store-cache.ts#L144-L168), [registration and retries](../packages/components/src/lib/today/today-page-store.ts#L93-L152), [engine selection](../apps/cli-rs/crates/lody-client/src/desktop_workspace/meta.rs#L348-L359), [image storage](../.agents/docs/today-rich-nodes.md#L129-L151) and [headless tools](../apps/cli-rs/crates/entry/src/mcp_today.rs#L32-L76). [Electron](../apps/electron/src/renderer/src/app-server-workspace.ts#L295-L310) currently forwards calls to the [Rust dispatcher](../apps/cli-rs/crates/lody-client/src/desktop_workspace/mod.rs#L240-L257).
- [Desktop commits](../apps/cli-rs/crates/lody-client/src/desktop_workspace/docs.rs#L670-L689) import updates individually and return null. [Cross-day moves](../packages/shared/src/today-outline.ts#L1704-L1733) insert and then delete in memory. [Mobile queue processing](../apps/cli-rs/crates/lody-client/src/today/manager.rs#L1957-L1998) may only mark the page offline on failure. Version-specific persistence, link redirects and task reference repair still differ across clients.
- iOS `8ea53b43` has [runtime selection](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Cloud/DataRuntime.swift#L227-L241), [workspace checks](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Cloud/DataRuntime+Today.swift#L10-L35) and [default image handling](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/cloud-runtime/src/runtime/handlers/today.ts#L39-L45). Android `e3c89b0c` has [runtime selection](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/rust/RustRuntimePreferences.kt#L8-L18), [workspace checks](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/rust/RustCloudRuntime.kt#L602-L614) and [default image handling](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/runtime/WebViewRuntime.kt#L204-L216). Both pin the [native interface](https://github.com/LodyAI/Lody/blob/f18b38f797dd05da951daecdb845baba753cefb8/apps/cli-rs/crates/lody-mobile-uniffi/src/today.rs#L745-L928) at `f18b38f797dd`. [Older subtree copies](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/runtime/vendor/cloud-runtime/src/protocol/lody-shared/today-outline.ts#L618-L626) retain only known fields.
- Compare [catalog bindings](../packages/components/src/plugins/workspace-catalog.ts#L25-L64), [workflow grants](../packages/components/src/components/settings/plugin-inspector.tsx#L1414-L1433), [wake signals](../packages/components/src/plugins/builtins/instabox.tsx#L1277-L1292) and [host actions](../packages/components/src/components/ai-gui/genui/genui-capabilities.ts#L191-L217). [Native Android Today](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/today/TodayService.kt#L47-L69) requires ordinary workspaces. Its [task callback](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/home/HomeActivity.kt#L1013-L1015) submits to the outbox. Migration must verify persistence of the first input.
- [Bundled extensions](plugin-system.md) still use static registration. [TS](../packages/shared/src/native-workspace-meta-ipc.ts#L104-L124) and [Rust](../apps/cli-rs/crates/lody-client/src/desktop_workspace/docs.rs#L128-L135) select replicas by known document types. The [Today image contract](../packages/cloud-api/src/today-assets.ts#L14-L39) is purpose-specific. [Rust plugin tool host calls](../apps/cli/src/plugins/rust-worker-mcp.ts#L150-L161) are unavailable. Independent distribution testing requires generic host integration. The public repository cannot establish generic hosted object support.
- [Inbox](../packages/components/src/inbox/sources/today-inbox-source.tsx#L122-L181), [GenUI](../packages/components/src/components/ai-gui/genui/genui-capabilities.ts#L240-L298), [cut](../packages/components/src/components/today/editor/today-editor-controller.ts#L1735-L1784) and [conversion](../packages/components/src/components/today/today-view.tsx#L1558-L1635) depend on data and actions outside a page. [Image nodes](../packages/components/src/components/today/editor/today-editor-controller.ts#L2707-L2722) and [empty checks](../packages/shared/src/today-outline.ts#L869-L895) need alignment.
- [iOS copy](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Today/TodayStreamController.swift#L1331-L1337), [Android date cache](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/today/TodaySnapshotCache.kt#L129-L150) and [OS routing](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/AndroidManifest.xml#L72-L111) cannot establish support for independent packages or a small device.
- [Tool actions](../apps/cli-rs/crates/entry/src/mcp_today.rs#L19-L30), [execution context](../apps/cli-rs/crates/entry/src/session_call_tool.rs#L175-L249), [key-bearing manifest](../packages/shared/src/today-asset-client.ts#L64-L68), [raw backup](../apps/cli/src/lib/workspace-bundle/export.ts#L107-L119) and [OSS moves](../apps/cli/src/lib/oss-migration/source.ts#L109-L138) are distinct paths. Tools still differ in time zone, subtree root and image behavior. This is the target contract. Distribution approval, system support, lossless legacy handling and hosted capabilities still require validation.
- The [WASI command](https://github.com/WebAssembly/wasi-cli/blob/v0.2.0/wit/command.wit) and [imports](https://github.com/WebAssembly/wasi-cli/blob/v0.2.0/wit/imports.wit) define the component shape only. Hosts enforce isolation, budgets and permissions. Distribution eligibility and actual compiler costs on each host remain unverified.
