# Rust app-server demand-driven views

Status: draft
Translation: current

[中文](rust-app-server-views.zh.md)

## 1. Requirements and scope

A workspace has 100,000 messages. A user follows an old quote from the sidebar, opens a large diff and edits Today in another window. The initial screen needs only a sidebar slice, selected session state and messages near the reading position. Each surface needs independent loading, positioning, updates and release.

| Need | Required property | Definition |
| --- | --- | --- |
| Position and traverse | Filter and order authorized data before paging. Indexed positions remain addressable after eviction. Transient scans declare their lookback | [§3](#3-lookup-filtering-and-pagination) |
| Live changes | No gap between baseline and subscription. Append directly to a visible reply. A slow window retains only bounded deltas and a dirty flag | [§4](#4-watch-lifecycle) |
| Small memory footprint | Currently at most 128 MB of Lody frontend memory per renderer at peak, shared by pages, in-flight data, input, media and hidden views | [§5](#5-memory-budget-per-renderer) |
| Every frontend entry | Startup, search, recovery, export, diagnostics, plugins, reverse host calls and errors all support bounded reads | [§6](#6-query-catalog-and-definitions) |
| Files and comparisons | Address roots, files, diff segments and versions. Verify complete saves even for a small edit | [§7](#7-code-collab-v3) |

This document specifies the [read interfaces in the main protocol](rust-app-server-protocol.md#3-interface-overview). Rust owns documents, replicas, indexes, drafts, selections, remote adapters and flow control. Domain modules define queries, ordering and mutations. UIs keep visible slices and bounded interaction state. Desktop, embedded native clients, authorized displays and [plugins](workspace-plugins.md#1-requirements-and-scope) share these rules. A Web display connects through the personal service and cannot independently open or recover a workspace. The candidate [Wasm host](rust-app-server-protocol.md#681-admission-criteria-for-a-standalone-wasm-service) has the same paging and memory limits.

**Guide** · [§2 Interfaces and data model](#2-interfaces-and-data-model) · [§6 Query catalog and definitions](#6-query-catalog-and-definitions) · [§8 Example of moving a watch between history anchors](#8-example-of-moving-a-watch-between-history-anchors) · [§9 Conformance scenarios](#9-conformance-scenarios) · [§A Implementation gaps and references](#a-implementation-gaps-and-references)

## 2. Interfaces and data model

### 2.1 Methods and notifications

| Interface and direction | Input | Output or effect |
| --- | --- | --- |
| `view/read` → Rust | Query and window (optional `refresh: true` on the first account directory page), or watch, observed sequence and baseline revision | One bounded result. Does not create a watch |
| `view/watch` → Rust | Query and window, optional `push` and watch to replace | Initial result, watch and accepted limits. The request number is the `watchId` |
| `view/changed` → SDK | Delta, invalidation or termination for the watch | Apply directly, refresh the window or release the watch |
| `view/ack` → Rust | Contiguous applied sequence and revision for a watch | One-way cumulative acknowledgement without a reply |
| `scope/invalidated` → SDK | Invalid grant scope | Prioritize clearing the display and stopping delivery under [Protocol §6.5](rust-app-server-protocol.md#65-offline-use-revocation-and-cleanup) |
| `watch/close` → Rust | Watch ID | Releases the given watch only |
| `call/cancel` → Rust | Pending `view/read` ID on this connection | The read still needs a result or `cancelled`. A cancellation response cannot settle the read. For writes see [Protocol §4.4](rust-app-server-protocol.md#44-outcomes-errors-and-retries) |

### 2.2 Query, window and result

`Query` selects the data. `Window` identifies a portion. The client specifies where to display and how much it can afford. Rust locates and bounds the result within the caller’s grant.

| Contract | Required meaning |
| --- | --- |
| `Query` | Within a grant choose a typed resource and projection. Its type defines parent, fields, filters, groups, ordering and version. Use published defaults for omissions and reject unknown combinations. No arbitrary expressions, recursive expansion or client callbacks |
| `Window` | Choose a supported head, tail, stable anchor, previous or next window. Anchors can identify an entity, tree node, content position, line or group ordinal in the same indexed snapshot. Bytes and time support intervals. Requests give positive row and byte caps that the service can tighten. A singleton has a row cap of one |
| `Page` | `{revision, items, before, after, consistency, coverage, sync}`. Each row has a stable identity, version and bounded preview. Long fields provide versioned continuation. Both edges are mandatory. `null` denotes a proven boundary, `unavailable` an unsupported direction or unavailable lookback. Report anchor hit or unavailability separately. Page deep ancestry, groups and cells too |
| `Range` | Bind resource, field and version. Return a contiguous prefix of a half-open raw byte interval, its actual start, content and next unread position or `null`. Short reads must advance when nonterminal. Decode at text boundaries and expose base positions. Dedicated binary channels retain these semantics |
| `changed` | Add exactly one payload to `{watchId, seq}`. A delta carries `patch` and a new `revision`. A control notice carries only `state: dirty` or `state: closed`. `seq` orders delivery within this watch. Both scope and watch must match |

## 3. Lookup, filtering and pagination

### 3.1 Evaluation order

```text
Identity and visible fields → filter and deduplicate → relations, groups and aggregates → total order → seek and page
```

**Visibility**

Restrict visible rows and fields before predicates, deduplication, relationship placement, grouping and aggregation, then order and page. Continue group catalogs and rows independently. A placeholder has a display key for navigation only. Exclude it from counts and batch work. Apply identical visibility to counts, suggestions, snippets and highlights. Old indexes, ordering and counts cannot reveal restricted data.

Each query must declare its allowed filters and full sort key.

| Input | Comparison and filter rules |
| --- | --- |
| Set filters | Union within a field, intersection across fields. Omission imposes no restriction. An empty set matches nothing |
| Time | Use half-open intervals. Bind time zone and evaluation time for calendars and relative time |
| Numbers and missing values | Compare numerically. Missing values sort last in either direction |
| Text, paths and IDs | Default text order uses case-sensitive ascending NFC UTF-8 bytes. Paths and IDs use original bytes. Bind a comparator version for localized, natural or relevance order |
| Ties | Append an ascending unique stable key in scope. Respect tree and message order. Reordering one page cannot establish global order |

### 3.2 Consistency and cursors

**Fixed snapshot**

`snapshot` fixes the query version, membership, order, evaluation time and selected projection. Resume exclusively after the full key. Read the nearest preceding slice for reverse paging, returning display order. Seek head, tail and anchors via index. Identify missing anchors explicitly. Offer neighbors only if the former sort position is verifiable. Continue that version or return `stale`. Preserve stable append-only prefixes when possible. Observe changing status separately by row.

**Reading conversation history from the end**

`history` must seek directly to the last locally visible message. The inclusive `tail` position corresponds to an end-relative index of `-1`. Scan backward from the end of the index for up to `rows` messages, then return them oldest first. This requires no total, page number or alignment to pages counted from the beginning. Return local results even during catch-up and report `sync` separately.

`before` and `after` take the nearest older and newer messages respectively, excluding the boundary. Keep the side closest to the starting position when either the row or byte budget binds. Boundaries identify visible messages. A user message and reply projected from a single stored record can land on different pages. Reading history need not wait for a legacy recount. Independently enforce any history integrity checks required to write or execute again.

**Live source**

`live` covers sources that cannot freeze. Merge visible results by source and stable ID. Declare scan order and provisional ranks. Forward-only sources expose direction and retained lookback. Arbitrary backward navigation requires a bounded index in Rust. Otherwise restrict it to retained ranges. Never rescan from the beginning per page.

Inserts and moves may cross a cursor. Exhaustion cannot establish deletion. Exact ordering, full export and select-all require a fixed result or explicit unavailability. Build cold indexes incrementally. Do not claim global order before readiness or repeatedly reset traversal on unrelated updates.

**Cursor reuse and expiry**

Bind cursors to connection, grant generation, resource, normalized query, projection, direction, baseline, version and page budget. Replay returns the same logical page and continuation or explicit expiry. Eviction, engine switches or loss of original capacity yield `stale`. Changed conditions start a fresh query. With current access reopen once by stable anchor. Avoid looping from the beginning. Clear on lost access.

**Continuous viewport.** Join pages only with proven adjacency at the same query revision or proven continuity for a live range. When membership or order changes, start at the reading window and fetch needed neighbors from its new boundaries. Show a gap until adjacency is proven. Never concatenate independently refreshed pages without that evidence.

### 3.3 Coverage and sync

Three independent dimensions determine what a list can establish.

| Field | Meaning | Boundary case |
| --- | --- | --- |
| `before` / `after` | Availability of a page in that direction | Even an empty page may have a successor. Advance over candidates or explicitly report waiting, a limit or an error |
| `coverage` | `partial` leaves unscanned candidates, `complete` proves no omissions within scope, `limited` retains its reason for this traversal | A bidirectional result needs full interval coverage to claim completeness. Scope totals and mark them exact, a lower bound or unknown |
| `sync` | Local, catching up, pending upload or failed | Local completeness cannot establish cloud completeness |

### 3.4 Batched lookup and select all

Batched reads obey the same item and byte limits. Match results by request position. Missing responses remain unknown. Treat hidden and deleted items alike when the caller cannot distinguish them.

1. Compute the actual selectable set for the action and freeze it before adding visual placeholders. Incomplete coverage allows only explicit item selection.
2. The owner retains the exact scope, exceptions and observed versions of large selections and supports paged inspection. Filter changes preserve the set. Keep unloaded members and exclude later additions.
3. Recheck rights, membership and versions before writing. On change, request a new selection or return per-item outcomes as the action requires.

## 4. Watch lifecycle

### 4.1 Create, replace and close

`view/watch` may request `push: {frames, bytes, replace?}`, the maximum outstanding delta count, maximum bytes per delta including the envelope and whether the client accepts whole-window replacement via `patch.window`. If the handshake confirms `viewDelta` version 1, the query permits it and the [SDK](rust-app-server-protocol.md#23-shared-rust-client-sdk) has reserved capacity, the initial response returns two positive limits no higher than requested, and echoes `replace: true` only when whole-window replacement is accepted. Without accepted `replace: true`, use only single-row or append deltas. Without an accepted `push`, signal content changes only through invalidations. Every service must support this baseline.

`view/watch` registers and reads at one cut. The `view/watch` response alone precedes `view/changed` notices for this watch, with no extra client `ready` round-trip. Concurrent writes appear in the result or leave a pending notice. Independent continuation pages keep their snapshot. To move a watch, name the old watch with `replace`, keep its query, window limits and negotiated push settings, read the current version using the new `Window` and replace both cursors. A successful response states the new baseline and actual limits. Reject an unsupported replacement explicitly without silent downgrade.

**Preserve positioning intent.** On a move, refresh or reopen, recompute the boundary when following an edge and use a stable identity when reading a specific row. Resolve cursors and snapshot ordinals to stable identities before changing versions. Follow [§3.2](#32-consistency-and-cursors) for a missing anchor. Report non-seekable live sources explicitly.

Serialize replacement and refresh per watch. Success atomically replaces `w1` with `w2`. Discard any late results for the old ID. Definite failure under a valid grant preserves the original watch and outstanding changes. On an uncertain cancellation or timeout, use `watch/close` on both known IDs and reopen at the current position. Open and close share one ordered channel. The service processes them in arrival order so it can close a pending open before the read completes. Disconnect releases all watches.

**Reclaiming capacity.** A `watch/close` response, successful replacement response or `closed` notice ends transmission for the old watch after its previously sent data. First settle any pending initial read or refresh with a result or a terminal reply without content. The SDK can stop displaying earlier but must drain local copies before reusing capacity. Disconnect the affected logical connection if settlement cannot meet the deadline. Never delay clearing on revocation.

### 4.2 Deltas and invalidations

The initial result has sequence 0. Increment once for each `view/changed` sent in order. Coalesced intermediate states consume no sequence. Project under current authority before sending. The SDK validates in order and applies the entire result atomically before notifying the UI. Command responses and optimistic edits cannot advance this baseline.

| When to use | Payload and effect |
| --- | --- |
| Text grows at the visible end of a row | `patch` contains `base`, `appendText: {id, field, offset, text}` and `meta`. Append a nonempty fragment only if the owner proves an unchanged prefix. `offset` must equal the absolute UTF-8 byte position at the end of the SDK's retained slice, on a character boundary. Never concatenate across edits or an unseen tail |
| An existing row or singleton changes | `patch` contains `base`, `replace: {id, item}` and `meta`. Replace the same ID with its complete bounded projection. This covers status, progress and body previews |
| Membership or order changes with `push.replace` negotiated | `patch` contains `base` and `window`. Allowed only when `push.replace: true` was negotiated on `view/watch` and the updated bounded window fits within one application frame (at most `push.bytes` and 65,536 bytes). Atomically replaces the watched page while preserving positioning intent. Falls back to `dirty` whenever unnegotiated or oversized |
| Direct application is unavailable | `dirty` requests a window refresh. Use it for unnegotiated or oversized membership, insertion, removal, reordering or filter changes, unavailable push or oversized deltas. Keep affected rows and ranges inside the service. No new page revision needs to be computed yet |
| Watch timeout | `state: "closed"` terminates this watch and supersedes a pending invalidation. No refresh or acknowledgement is needed. Other watches continue |

All deltas require the same watch, projection and window limits, and `base` identifies the previous result sent and must match the applied revision at the receiver. `appendText` and single-row `replace` additionally require the same members and order; their `meta` supplies the new row and field versions, continuation and all non-body page metadata including both cursors, coverage and sync. `window` preserves the watch's positioning intent and carries the full replacement page metadata and items. Every delta result must fit the original window and negotiated frame limit and equal a full query at the same cut. Advance only the watched version. Never splice in continuations from an older snapshot. An append preserves everything except its target field and explicitly supplied metadata. Use visible ranges and versioned continuations for long bodies. Never fetch a whole prefix to match an offset.

**Expanded long fields.** A version-pinned `view/read` reads historical slices only. To follow output use `view/watch` for a row ID and field with a byte-limited UTF-8 tail `Window`. Return slice start, field version and contiguous content. A moving start requires whole-slice replacement or invalidation. When a field watch is unavailable, observe the row version and reread only the visible range when it changes. Release on collapse. Never append across a gap.

Push only permitted projections. Exclude raw CRDT operations, private model events and whole documents. The service still merges document edits. Raw terminal bytes, files, media and other lossless channels keep their own delivery rules. Time boundaries, index readiness and available action changes also update the view.

### 4.3 Acknowledgement and recovery

1. **Direct application.** The service may pipeline within the negotiated limits. Once the SDK has applied a contiguous prefix and can accept the corresponding capacity again, send `view/ack {watchId, seenSeq, revision}` without a reread. Coalesce to the latest contiguous sequence but promptly acknowledge the last delta too. Release capacity through that sequence only for a matching sequence and revision among outstanding deltas of this watch. Duplicate, stale, out-of-range or mismatched acknowledgements cannot advance it. An acknowledgement proves no user read, save, sync or execution.
2. **Slow window.** At capacity keep only a dirty flag. On resumption coalesce from the last version sent to the latest available state or invalidate if unable to prove the merge. Control still flows when data capacity runs out. Release watches on suspension. If capacity cannot recover, reopen with a smaller window or report a limitation.
3. **Refresh after invalidation.** Allow one pending `dirty` per watch. Pause further data notices and coalesce changes. After applying earlier deltas and regaining capacity the SDK sends `view/read {watchId, seenSeq, ifRevision}`. Match the current notice sequence and actual baseline revision. `view/ack` cannot cross this notice. A successful refresh covers it and earlier deltas. Send the response with the new baseline before notices for changes after that cut.
4. **Missing baseline.** Ignore duplicates already handled. On a sequence gap, version or offset mismatch, unknown delta, budget violation or uncertain refresh, stop applying and acknowledging, close the watch and reopen with the same positioning intent only if still authorized. Repeated failure falls back to invalidations or reports a limitation without a reopen loop. Disconnect on loss of reliable ordered delivery.
5. **Authority takes priority.** `scope/invalidated` never waits for data, paging, acknowledgement or text composition. Retire the old scope first. Late results, notices and acknowledgements cannot restore it. Reconnection requires a fresh watch.

**Refresh result.** Return `unchanged` and keep the revision only when the entire result including range, cursors, coverage and status still matches. Otherwise return a fresh bounded result with the same positioning intent. Failed or stale refreshes never advance acknowledgement. On a confirmed cancellation of a still-needed page or a definite retryable failure, retain the notice and retry the same sequence with bounded backoff without waiting for another notice. On exhaustion close and report a recoverable error. A timeout ends only that watch. Apply the reopen rules if the window is still needed.

## 5. Memory budget per renderer

### 5.1 Accounting boundary

The current limit for Lody frontend allocations is **128 MB (128,000,000 bytes) per renderer** from cold start to shutdown. Revisit 32 MB during optimization. Use the rendering process as the boundary on Desktop and Web and the equivalent UI layer on native iOS and Android. Windows, connections, plugin UI and dedicated workers of the same renderer share this limit. Hidden but retained allocations still count. Evaluate each renderer separately and also report the combined footprint.

Count allocations caused by Lody features, including startup code and UI. Report the fixed cost of Electron, the browser, OS and runtime, compositor-exclusive frames, the desktop main process and memory exclusive to a native Rust service separately. A dedicated worker hosting service code still counts under [Protocol §6.8.1](rust-app-server-protocol.md#681-admission-criteria-for-a-standalone-wasm-service). Lody cryptographic operations, document replicas, databases, plugin Services and decoding original media stay in the trusted personal service. Remote execution machines gain no decryption authority.

| Owner | Charged allocations |
| --- | --- |
| Lody client | Application code, loaded frameworks, SDK, dedicated workers and Wasm linear memory |
| Connections | Renderer send and receive buffers, outstanding calls, encoding, parsing and bridge copies |
| Data and input | Row models, strings, anchors, caches, edit slices, pending input and composition |
| Presentation | Components, DOM or native views, layout, text, highlights, virtual list indexes and overlapping frames |
| Media | Thumbnails, tiles, animation frames, conversion scratch and texture copies |
| Control and headroom | Cancel, invalidate, revoke, stop, respond, close, finalize input, fragmentation and peak headroom |

All categories share one budget. Reserve space for control and finishing input before data pages and presentation. Shed load under §5.2. If even minimum interaction cannot fit, stop only the affected view, retain recoverable input, record the overage and fail that scenario.

### 5.2 Message limits and flow control

| Unit | Limit | At the limit |
| --- | --- | --- |
| Application message in either direction | 65,536 bytes including envelope | Use the lower per-hop limit. Provide bounded previews and references for long fields, queries, arguments, settings, errors and filenames |
| Control message | 4,096 bytes including envelope | Reserve capacity for invalidations, cancellation and control |
| Ordinary page | 32 rows by default, 128 maximum | Stop at either limit. If even a minimum valid row and cursors cannot fit, return `budgetTooSmall`. Never spin or report truncated data as success |

1. **Reserve before sending.** A renderer divides capacity across connections. The service limits them independently. Reserve the requested result bound for each read, initial result, move and refresh plus all potentially concurrent deltas (`frames × bytes`), retained pages and peak decoding, bridging and merge costs. Reduce reservations only after the initial response confirms smaller limits. Shrink the request first if it would not fit. Stop decoding on overrun.
2. **Return.** Charge applied content to the window while it stays resident. Return transfer credit when temporary copies are released and the same volume can be accepted again, without waiting to replace the row. Bridge receipt cannot confirm SDK application. Cancellation cannot release in-flight capacity early. Clean up before reclaiming after disconnect. Meter continuous streams by actual bytes.
3. **Reduce load.** Reserve notification slots and bound active watches. Input takes priority over prefetch. Stop prefetch, evict distant pages, shrink segments or pause views in that order, retaining live input and resumable positions.
4. **Control priority.** At each hop reserve capacity and scheduling for acknowledgements, cancellation, stop and revocation. Bypass unrelated requests blocked on data credit. Close or cancel cannot overtake the corresponding open or read. If still queued at that hop, atomically withdraw the request and settle both there. Otherwise preserve delivery order. Invalidation and termination also use control capacity but preserve watch order. Revocation may overtake data. Disconnect and clear the affected connection if revocation cannot arrive promptly.

### 5.3 Input and media

Reserve space to finish editing and composition before accepting input. Pause new input when capacity runs out. Input remains charged after `accepted` until `saved` covers it or the user explicitly discards it. Stream large pastes with bounds. Commands use sealed input references and require complete validation before commit. During composition the service merges remote changes. The UI tracks only a revision and refresh flag.

On local disconnect retain displayed windows and input only within [Protocol §6.5](rust-app-server-protocol.md#65-offline-use-revocation-and-cleanup) and keep charging them. Cross-device displays clear immediately on disconnect. Apply [Protocol §6.6](rust-app-server-protocol.md#66-cross-device-display) to display lock, suspension, expiry and revocation.

**Media and whole-object delivery**

Count the buffers the renderer holds. A single 3840 × 2160 copy at four bytes per pixel takes 33,177,600 bytes. Tile it or reduce preview resolution. A frame held solely by the system compositor is outside this budget. Request images at target size or as tiles. Include stride, scaling and double buffering. The trusted service streams conversion, paginates layout, exports and writes authorized destinations. The same applies to paste, long input, parse trees, logs, charts, PDF, Office and full-page captures. If an OS requires a whole payload beyond budget, offer a file or report the limit. Never delete a cut source here. Activate external embeds only when visible. Keep an external link where costs cannot be bounded.

### 5.4 Service-side resource limits

**Warm and cold reads**

Limit per-principal and global resources throughout. Rust separately limits memory, storage, counts and idle time for documents, snapshots, indexes, temporary files, queues, jobs and plugin instances. Hot reads seek and visit just the rows and dependencies needed. Bound candidates, bytes, CPU and concurrency per cold step, returning progress and a continuation. Increment shared indexes and rebuild after eviction. Never rescan the full index for each page, block the first screen on an exact count or traverse from the first page to reach the tail. Explicit jobs such as backup can scan incrementally to a service-owned destination.

### 5.5 Measurement

**Attribute first, then measure simultaneous peak use.** Record Lody allocations during startup, steady state, page changes and shutdown. Deduplicate live allocations at each instant, then take the maximum across the run. Include overlapping pages, decode scratch space and bridge copies. Count each shared allocation once and each independent copy separately. Avoid summing independent peaks.

Compare against the same platform shell without Lody, matching build, windows, pixel ratio and scenario. Cross-check heap retainers, native allocation records, external buffers and worker counters, covering short peaks. Report attributed usage, an upper bound on potentially Lody-owned residuals, sampling gaps and process totals. Fail if the attributed peak exceeds the limit. Pass only with complete coverage and an upper bound within the limit. Otherwise report inconclusive. RSS, JS heap alone, subtracting independent peaks or Lody startup cost, and simulated quotas cannot establish compliance. Existing clients have yet to pass this measurement.

## 6. Query catalog and definitions

[§2.2 Query, window and result](#22-query-window-and-result) and [§3 Lookup, filtering and pagination](#3-lookup-filtering-and-pagination) apply to subsets, groups and details in every row. Existing product matching and ordering rules take precedence. A new query must specify permissions, lookup keys, filters, order, invalidation sources, completeness and large-field access. No unbounded fallback is available.

[§6.1 Entry, workspaces and notifications](#61-entry-workspaces-and-notifications) · [§6.2 Projects, machines and external sources](#62-projects-machines-and-external-sources) · [§6.3 Sessions, navigation and search](#63-sessions-navigation-and-search) · [§6.4 Collaboration, configuration and governance](#64-collaboration-configuration-and-governance) · [§6.5 Documents, files and media](#65-documents-files-and-media)

### 6.1 Entry, workspaces and notifications

| Entry | Selection and ordering | Available without expansion |
| --- | --- | --- |
| Host and account | Read `startup` per window or native entry and `runtimeState` (`Query::RuntimeState` → `RowDetail::RuntimeState`: secret-free `agent`, `access`, `meta`, `permissions`, `cloud`; legacy `agent/status` remains compatible during transition) per local instance. One item each with separate detail pages by source and time | Startup is available before sign-in. Invalidate on changes to sign-in, selection, restrictions, host ownership, storage or engine. Restricted callers see only their own connection information |
| Operation lookup | Filter each owning list by caller, target and phase. Include both pending and recently completed inputs. Order by update time and original ID. Preserve original send order within a session’s outbox and look up sessions by reserved ID even before creation | Return target, phase, last confirmed step, allowed actions and original receipt locator only. Respect declared retention bounds. Identity changes invalidate results immediately. A missing record cannot prove non-execution |
| Startup, workspaces, catalogs | Local or account, visibility, state and name, pinned and recent order. `workspaceCatalog` (`Query::WorkspaceCatalog` → `RowDetail::WorkspaceCatalog`: tagged union of `pinSection`, `mcpServer`, `agentRole`, `bot`, `projectGroup`, `gitCommitIdentity`). Query members, machines, projects, repositories, branches, worktrees and directories by parent, availability, role, prefix or name | Verify [refresh and coverage](rust-app-server-protocol.md#54-discovery-selection-and-creation) per account. Direct lookup by ID or slug. Resolve current rights, pending items, selection and available actions even if the caller is off page. Meta or Flock changes and resets invalidate affected queries only |
| [Connection and admission](rust-app-server-protocol.md#56-workspace-connectivity-access-and-actions) | `workspaceState(workspaceId)` reads one item. Filter the workspace list by connection or admission state in the existing list order | Each list page includes summaries at the same revision without per-row requests or watches. Changes to connectivity, retry, admission, keys, lock or available actions invalidate affected items and filtered pages |
| Notifications, badges and widgets | `attention` aggregates all eligible sessions by authorized account, workspace and system purpose. Return only counts and bounded summaries. Deduplicate [push and catalog](rust-app-server-protocol.md#121-visibility-and-push) by event ID and invalidate even for offscreen changes | Desktop folds children into in-scope roots with approvals before unread. Android counts questions, approvals, running and unread across the user's unarchived, open entries, returning up to four in that priority order. Within a tier keep existing order then use recent activity and ID. iOS reports verification and expiry separately for catalog, machine and usage sources |

**Catalog and prefetch.** A gap rebuilds only the affected baseline. Old heartbeats, pending creations and local caches cannot confirm a remote refresh. Rust selects at most 20 prefetch candidates using foreground watches and the activity index. Process one at a time under existing rules, checking synced progress first. Cancel relevant warming when hidden or opened in the foreground. Preserve pending local edits. The frontend never enumerates every visible ID.

Ordinary workspace system summaries may be cached for display only while account, selected workspace and purpose still match. Withdraw on unknown mode, lost eligibility, disabling or expiry. Stale catalogs cannot overwrite a newer push. Reading widgets, warming windows and seeing notifications never advance read position.

### 6.2 Projects, machines and external sources

| Entry | Selection and ordering | Available without expansion |
| --- | --- | --- |
| Git providers | By provider, authorization origin, machine or account, repository and revision query branches, tree, paths, PR or MR, commits, review and CI. Branch file search works before session creation. Page commits in source order. Select one or a continuous cross-page range | Service resolves and fixes both SHAs. Fetch changed paths, renames and sides on demand without a session root or substituting the current worktree. A local summary grants no provider details. Preflight new and existing branches separately. Save automatic delivery by initiating session, selected PRs or MRs, repair options and merge method. Observe progress per target. An absence of reported checks does not establish success. Recheck target, rights and conditions before merge |
| Hosted summaries and mentions | Check workspace mode, instance and repository first. Ordinary workspaces allow supplemental lookup within existing authorization. Encrypted workspaces use authorized machine summaries only without falling back to public lookup | Group PRs and MRs by project or session, identifying source failures. Keep source boundaries. For iOS GitHub mentions classify after fetching up to 200 recently updated open issues and PRs. Indicate limited coverage when there may be more |
| Machines and resources | `machineState` by machine and `machineFlock` (`Query::MachineFlock` → `RowDetail::MachineFlock`: optional bounded `families` filter; secret-free `agentConfig`, `localProject`, `dotlodyPath`, `capability` metadata). Page sessions by status, user, resource use or recent activity. Check terminal state by stable instance | Ownership, permission, capabilities, configuration progress, power, live reachability, latency, sample time and coverage. Machine, daemon and session CPU and memory may be unknown. Stop optional sampling when unobserved. Declare truncation on older sources |
| External ACP history | Isolate by machine, project, Agent type, Provider configuration and native session ID. Take the existing latest 100 by descending update time with ascending title ties, check import status, count and filter by title and status before paging. Report upstream scope | Separate available, imported and conflict. Select-all only includes filtered importable items. Keep selections separate per Provider. Preserve existing bindings and older capability rules. Refresh, continuation and fork retain real origin and supported boundary |

### 6.3 Sessions, navigation and search

| Entry | Selection and ordering | Available without expansion |
| --- | --- | --- |
| Sidebar, tabs, archive | Mine or team, multiple assignees and machines. Group by project, recent or status. Manual order for pinned, custom and focus. Later by ascending wake time, settled by descending completion. Archive by project or flat. Search title, repo, branch, member, local name and path. Sort by activity either way or title | Parent, children, direct tabs, folded badges, hidden counts and approval exceptions across pages. Placeholders never count. Refresh by clock without synthetic messages. Move by parent and neighbors. Plan archive, restore and deletion by their own relationship rules |
| Home and cross-page navigation | `navigation` binds filters, grouping, expansion and time zone. Group by recent project activity or local time buckets. Locate a group by ordinal in the same snapshot then read by group key. Sort machines local first, then other owned machines, then teammates. Preserve hidden entries in manual project order by workspace and machine | Group counts, neighbors, first nine distinct targets, direct lookup and eligible parents. Skip placeholders. Use the root project, merge direct tab alerts into the row and count collapsed logical children separately. Offscreen approvals also invalidate parent and group |
| Sessions, history and live output | Session, turn, message, block, subagent, type and interval. Page in both directions in owner-defined logical order. Find quotes by identity or original evidence and preserve permitted fallback snapshots | Title, current model, execution, goal, plan, timeline outline, queue, unread, offscreen interactions and pending input. Follow tail, restore a row or locate the last nonqueued user message. Expand tools, reasoning, attachments, diffs and output individually |
| Session actions | Watch `sessionState` by ID independently of history invalidations. Watch or read pending interactions via `interactions` (`Query::Interactions` → `RowDetail::Interaction`: `requestId`, opaque keyed-MAC `bindingToken`, `title`, `kind`, `options`, `requestedAtMs`, `deadlineMs`, zero raw tool inputs or CAS tuples). Read details by input, queue row, proposal card, interaction or target session ID | Separate history, control and send readiness and sync progress. Execution and failure IDs, actions, suggestions, drafts and quota. Allow preview, reservation and release without taking foreground. Fetch edit sources, proposal differences, answers and target choices on demand |
| Search, command palette and mentions | Fuzzy title, project and branch. Group local user text, replies and plans by session with recent-match or relevance order. Within-session search may include collapsed reasoning. Exclude internal Bot content. Mentions filter by category and current project or all, include child tabs and exclude self and archived | Progress, unsynced scope, counts and latest two snippets, message and block positions, previous and next hits across groups. Load roughly 30 messages on either side on demand. Cancel superseded searches. Disambiguate over all visible candidates |
| Input candidates | `candidates` binds new or existing session, project, machine, agent, trigger and preceding text. Distinguish commands, shortcuts, skills, files and plugin sources. Filter by context before ranking with declared relevance and stable keys | Return source, target ID, revision, disabled reason and insertion or action. Never offer start-only agent commands inside prose. Invalidate on target change. Same names do not substitute. Version project and global skills separately and pin remote sources to a commit |

**Navigation scope.** Native Mine retains visible conversation groups with matching members. Explicit assignee filters override it and matching children can stand alone when parents are filtered. Follow the status contract for global Later and Settled groups in time and project views. Home search has its own archive option independent of list filters. The desktop palette includes four recent non-tab sessions for empty input and at most eight sessions mixed with commands for a query. Rank slash items across sources before taking the first thirty. All such limits permit smaller pages.

### 6.4 Collaboration, configuration and governance

| Entry | Selection and ordering | Available without expansion |
| --- | --- | --- |
| Inbox, Bots and delegation | `bots` (`Query::Bots` → `RowDetail::Bot`: catalog metadata plus bounded work-item summaries). Merge sources by identity and dedupe key. Actions and current context first, then time descending. Group cross-repo sessions by work item, status and latest message descending. Query by thread root, source operation and hierarchy | Category counts, exact reply relations, unread and PR, individual target states, time-located observability events and failed sources |
| Scheduled work, timed messages and automation | `schedules` (`Query::Schedules` → `RowDetail::Schedule`: registry rows and runtime status without raw prompts or secrets). Type, owner, project and status. Search name, content and role. Sort by next run ascending, recent or creation descending or name ascending. Find schedules by destination session. List runs by schedule and locate a reused session by run marker | Zone, next occurrence, latest result, wait conditions, source and activity continuations. Retain distinct trigger sequence and time plus ID order |
| Settings, configuration, plugins and Agents | Filter by scope, owner, binding, capability, section, state and text. Use section, manual or name order. Separately query models, accounts, permissions, Roles, MCP, memory, tools and menus | Effective value, source, restriction, unpublished status and revision. Locate selection by ID independently of candidates. Read long rules, prompts and help on demand |
| Memory, diagnostics and feedback | Read directories, paths and file history by machine and memory repository, newest commit first. Search authorized repositories by relevance. Query diagnostics by device, time range and severity. Query personal feedback by resolution and recency | Look up bindings and source profiles separately. Fetch content, differences, diagnostic text and attachments on demand. Preserve log truncation and feedback source limits. Look up each report and attachment outcome |
| Setup and limits | Read phases and interaction summaries from `providerSetup` by machine, configuration or installation attempt. Locate options by model ID. Read `providerLimits` windows and resets by machine, configuration, account, limit and model | Same-type existence, available account modes, sharing and refresh eligibility and last success. Coalesce and throttle foreground refresh across all eligible entries. Scope display caches by account and workspace and exclude launch arguments and sign-in interactions. One page cannot replace unrelated machines or configurations |
| Admission and control | Before attach, query creation, invitations, pairing, backup, recovery and repairs by account, workspace, attempt, device or approval state. Order pending items by expiry and creation and locate outcomes by stable target | Read available actions and progress separately from failures, gaps and continuation requirements by target. Verification codes appear only in permitted trusted interactions. Approval and recovery events invalidate the affected admission state and directory |
| Ledger, shares and activity | By principal, device, target, state and time range. Proof order for ledger. Recent first for activity and shares. Filter static copies by publisher and status. List Agent publication requests separately | Admission, pending actions, revocation and coverage. Calendar, quotas and year summaries computed by owner. Post-filtered upstream pages may be empty and still continue. Never infer exact totals |
| Usage and billing | Query hourly and daily aggregates, timelines and authorized model, member and day detail separately. Isolate day caches by login session, workspace and UTC day. Payers look up subscriptions, billing periods and invoices by original workspace and transaction ID. Order rewards by time and ID | Show plan and entitlements separately. Sources report interval, timestamp, failures and pricing coverage separately. Unpriced usage cannot count as zero. Separate `sendEligibility`, remaining context and provider limits |

Approval choices, batch errors, share management, export results and capabilities can all span pages. Loading a page cannot mark as read, start execution, backfill external history or expand all dependents. Mark boundaries for streams and point commands without navigable history. Live frames do not need synthetic pages.

### 6.5 Documents, files and media

| Entry | Selection and ordering | Available without expansion |
| --- | --- | --- |
| Editors and workspace documents | Parent, tree anchor, date, range, fold state, row and column, status or search. Define separate tree and hit order | Breadcrumb, [source-specific echo and matching selection](rust-app-server-protocol.md#72-edit-and-persist), sync and undo status. Slice long nodes, wide tables and comments. Owner handles full subtree actions |
| Attachments, shares, export and import | Manifests and failures by message, order, type, stage and status. Message captures follow session order | Separate metadata, thumbnail, preview and original. Even a 100 MiB attachment avoids UI reassembly. Confirm scope, freeze visible relationships, produce in pieces and publish only after sealing. Preserve independent limits and gap reporting |
| Terminal, preview and runtime | List by session, machine, instance, endpoint, time and severity. Ordered events and interval-based scrollback | Connection, owner, dimensions, state and progress. Flow-controlled terminal, tunnels and simulator media. Repaint the original terminal at current size. No key replay. Discard stale frames only for replaceable visuals. No silent ordered byte loss |
| File and preview origins | Address by authorized session and actual project root, worktree, individually selected local file or attachment reference. Filter annotations by session, logical URL, state, turn and position | Copyable working directory or reason unavailable. Copying a path grants no read access. Device operations, endpoints and processes have separate identities, states and lifetimes. Keep public web access separate from private control credentials |

The displayed session can differ from the attachment's storage session. Rust resolves the authorized original reference and checks the relationship, scope and current read rights. A window-supplied storage ID is insufficient. Isolate HTML and Markdown preview origins. Only authorized project documents may resolve relative resources within their root, with count, total byte and concurrency caps. Standalone attachments cannot use relative links to read machine files. Release those reads when the preview closes.

## 7. Code Collab V3

File listing, file content, change listing and change content are four projections. Saving is a command. Rust owns upstream cursors, handles, comparisons, decoding, indexes and drafts. UI gets authorized service references only. Keep the remote [V3](code-collab-v3.md) semantics. A local page can expose part of a remote response if Rust retains the unsent portion or explicitly invalidates it.

| Client need | Capability in Rust | Position or continuation | Definition |
| --- | --- | --- | --- |
| Directories and search | `Browse` | Root, directory, path or search cursor | [§7.2](#72-directories-search-and-file-reads) |
| Open file or go to line | `Files` | File version, line or byte offset | [§7.2](#72-directories-search-and-file-reads) |
| List changes | `DiffList` | Registered root, comparison, filters and order | [§7.3](#73-comparison-and-diff-reads) |
| Inspect change | `Diff` | Path, side and range within one comparison | [§7.3](#73-comparison-and-diff-reads) |
| Save | `Save` | Original digest, target identity, draft revision and save identity | [§7.4](#74-save-and-reconciliation) |

### 7.1 Routing, authorization and read-only behavior

Authorize the child session before resolving the owner. Establish context per registered root. Intersect end-to-end `Local`, `Streams` and `E2ee` support for `Browse`, `Files`, `DiffList`, `Diff` and `Save` independently. Listing grants no body access. Save requires Files on the same plane. Bind principal, workspace, machine, session and owner, root, instance, capability and grant generations, source and methods at every hop. Handles, digests, caches and supplied paths grant no access.

Ordinary workspaces distinguish synced history from historical Turn Diff served by the machine. The current Rust client selects ordinary Streams V3 only for machine owners. For other users check issuer and Host support under [V3 section 3](code-collab-v3.md). Missing support disables only the affected reads.

| Action | Ordinary workspace | Encrypted workspace |
| --- | --- | --- |
| Historical Turn Diff | Session read rights and a route that verifies scope | Session read rights |
| File browsing and reading | Owner-confirmed registered root scope or independent machine rights, including for Guests | Machine-owner read authority |
| Live Diff | Same as file reading | Also requires machine read rights on nonexclusive roots or when exclusivity is unknown |
| Every save step | Machine write authority, call proof and corresponding execution registration. No Guest writes | Same requirements with encrypted workspace proof rules |

Revalidate each page, chunk, inline result, cache hit, replay and delivery. Check root and target identity for each path and protect sensitive paths.

Only positive initial evidence of inapplicable capability plus existing policy permits a separately authorized compatibility path. Never downgrade after V3 selection, failure, denial, overflow, unknown evidence or mismatch. Renegotiate a read at most once on context mismatch and discard stale references. Reconcile writes by original identity only. Mobile can remain read-only. Shared Rust alone cannot advertise new writing capabilities.

Pure V3 reads cannot activate filesystem watches, publish shared indexes, create directories or migrate evidence stores. The host owns watches. Any explicit index write on an older path requires separate authority and cannot run as part of read-only viewing or continuation. Clients querying only the main root can report only that root’s coverage.

### 7.2 Directories, search and file reads

**Directories and search**

Page `query(dir)` per directory. Use `search` per root and `check` for at most 128 paths in request order. V3 defaults to 64 rows, maximum 128 subject to actual envelope limits. Main root first then member roots by ID. Root and path identify each entry. Continue directories and roots independently. Expose actual root coverage. Cold order is discovery. Folder-first and name order require a matching index. Merge hot results by descending integer score, root and path bytes only if rank versions match and every root has a candidate or has ended. Present provisional results by root when missing or incomparable. Avoid any dependence on full file inventories, `query(index)` or re-sorting accumulated pages.

**Files, line lookup and refresh**

Open known paths via `query(file)`. Verify metadata and optional inline in one context. Resume `read` via `nextOffset`. Use one-based `locateLine` and incrementally build a sparse index via `seekCursor`. Handle UTF-8, CRLF, BOM, mixed endings, long lines and EOF across blocks. Keep `knownDigest` refresh separate from seek. An unchanged result cannot advance a draft baseline. Absolute paths, home paths and standalone files require separate grants.

### 7.3 Comparison and diff reads

**Change list**

`diff` distinguishes branch, uncommitted, default root policy and selected Turn. Freeze `comparisonId`, baseline, membership and both versions per root. Default to path byte order. Filter by status or path prefix. Group flat, by directory or status. Rust indexes fixed comparisons for filters or sorts unavailable upstream and reports interim coverage. List metadata, proven statistics and selection only. Distinguish gaps, root failures, caps, binaries, mode changes, renames, additions, deletions and missing sides. Only a complete successful branch set can replace sidebar state. Retain comment positions. Never substitute current bytes for historical evidence.

**Change details**

1. Look up a known Turn and path directly. Expand old rows with the original comparison. Fetch one or up to 16 path descriptors and page hunks by file.
2. `diff-read` allows up to 16 ranges within a comparison. Resume via `nextIndex` and `nextOffset`. On a short last item request only its suffix and preserve subsequent original endpoints. Reject the entire batch on cross-scope references, stale comparison or revocation.
3. Verify source, side, range and content key. Validate the entire side or an independently verifiable patch segment before decoding. Inline saves a read with identical checks. Defer over-budget work. Never present a slice as complete content, line counts or full copy.
4. Refresh baseline and location on invalidation. Isolate individual file failures. Cache only in the authorized domain under existing retention rules. No unapproved encrypted-workspace plaintext on disk.

### 7.4 Save and reconciliation

1. Rust verifies all bytes under `requireDigest` and retains the source version, format and digest. The UI edits addressed slices. Freeze the draft revision and validate the complete result.
2. Use `single` if it fits, otherwise `begin → put → commit` with at most 640 chunks. Pin `saveId`, target identity, original version and both digests.
3. Reconnect with a new request number for `status`. Check the upload generation and bitmap. Send only missing chunks. Serialize `abort` with commit. An unknown outcome forbids changing IDs, switching protocols or automatic overwrite. `content_matches` proves content equality only.
4. On conflict keep the draft and read authorized disk content through `diskRef`. Save under a new baseline only after user merge or overwrite confirmation. A reply acknowledges the frozen version and preserves intervening edits.

### 7.5 Transport limits

| V3 unit | Limit |
| --- | --- |
| Complete message per direction per hop | 262,144 bytes including envelope |
| Each block | 65,536 raw bytes |
| Each response | Up to 16 blocks totaling at most 262,144 raw bytes |
| Text, saves and each side of a Diff | 10 MiB |
| Standard binary preview | 5 MiB |
| Large reads with independent capability and entitlement | Up to 100 MiB, with 25 MiB for Office preview. Tighter client limits still apply |

Bound decompression and check length, version, continuity and digest per block. Remeasure outer frames. Stream verified bytes to the destination. Do not bypass authorization or reassemble in the UI.

These limits apply between Rust and its V3 peer. The personal service still pages or chunks results for the renderer under [§5.2 Message limits and flow control](#52-message-limits-and-flow-control). A valid V3 response need not fit one UI page.

## 8. Example of moving a watch between history anchors

The SDK can watch just the tail when a conversation opens. These requests share the `history(s1, messages)` query. Assume the local snapshot contains `m1` through `m100` and 30 messages fit. `B71` and `A70` stand for server-issued cursors. Clients must never derive them from message IDs.

| Action | Method | `window` | Display order |
| --- | --- | --- | --- |
| Open and follow the tail | `view/watch` | `{"at":"tail","rows":30,"bytes":32768}` | `m71` through `m100` |
| Scroll up using the previous `before` | `view/read` | `{"at":{"before":"B71"},"rows":30,"bytes":32768}` | `m41` through `m70` |
| Scroll down using this page’s `after` | `view/read` | `{"at":{"after":"A70"},"rows":30,"bytes":32768}` | `m71` through `m100` |

One-shot reads create no watch. If `m101` arrives during paging, the live tail moves to `m72` through `m101`. Old cursors still refer to the previous snapshot or return `stale`. Never concatenate pages from different versions.

When following a quote, `history(session, messages)` reads 24 rows around user message `m7`. A row carries tool name, state and an output reference. Expanding requests the first range of output version `v4`. Continue an append at the confirmed offset only with proof of unchanged prefix. Re-read edits from the earliest affected position. Never splice different content versions. Collapse cancels pending reads.

After insertion, a refreshed `around(m7)` stays at `m7` while another window following `tail(1)` shows the new last row. Watch the tail of an expanded long reply separately. When the start moves from 0 to 3, even one new character cannot be appended to the previous slice in place.

```text
w1 → view/watch {query: history(s1, messages), window: around(m7), rows: 24, bytes: 32768,
                 push: {frames: 2, bytes: 1024}}
  ← {scopeId: g2, push: {frames: 2, bytes: 1024}, page: {revision: r3, items: […, {id: a7, body: "好"}], …}}
  ← view/changed {watchId: w1, seq: 1, revision: r4,
                   patch: {base: r3, appendText: {id: a7, field: body, offset: 3, text: "的"}, meta: …}}
  ← view/changed {watchId: w1, seq: 2, revision: r5,
                   patch: {base: r4, appendText: {id: a7, field: body, offset: 6, text: "。"}, meta: …}}
   → view/ack {watchId: w1, seenSeq: 2, revision: r5}
  ← view/changed {watchId: w1, seq: 3, state: dirty}
q1 → view/read {watchId: w1, seenSeq: 3, ifRevision: r5}
  ← {scopeId: g2, page: {revision: r7, items: […], before: c, after: d, consistency: snapshot, coverage: partial, sync: local}}
w2 → view/watch {replace: w1, window: around(m9)}
  ← {scopeId: g2, push: {frames: 2, bytes: 1024}, page: {revision: r8, …}}
```

Reply `a7` is already visible. Each of “好” and “的” takes three UTF-8 bytes. Two appends display “好的。” with one acknowledgement. The SDK refreshes only after an insertion changes the order. Another change occurs during refresh. Result `r7` includes both changes. After moving to `m9`, process only `w2`. The example omits row revisions, full metadata and connection context.

## 9. Conformance scenarios

| Scenario | Exercise and pass condition | Definition |
| --- | --- | --- |
| Cold and warm paths | Hold viewport fixed and multiply rows by ten, testing cold and warm opens separately. Warm first-screen transfer, row objects and reads cannot grow linearly with total size. A cold screen waits only for its dependencies. Search and totals report progress. Record latency percentiles for first usable page, echo, navigation, Stop and clearing on revocation. Separate service cost and round trips. | [§5.4](#54-service-side-resource-limits) |
| Live output | Delay acknowledgement locally and remotely. Display two pipelined appends without a reread. Measure first output, successive refresh and catch-up latency, round trips and peak in-flight data. Exercise disabled push, duplicates, gaps, bad multibyte offsets, reorder, full windows and slow consumers. Change two rows in sequence. A slow listener notified once must see both changes. Recover or terminate explicitly after `Busy` during refresh even without further changes. Compare every repaired result to the same-cut query | [§4.3](#43-acknowledgement-and-recovery) |
| Concurrency and revocation | Watch the tail and an old page in separate windows. Write during refresh and navigation. Invalidate before the initial result, at capacity and after closure. Revocation must still clear the screen behind a stalled data queue. Close while the open is queued and again in a separate run after transmission. Leave no orphan subscription. Terminate a watch during refresh. No retired data may reappear. The other permitted view still progresses. Never infer read state or handoff from acknowledgement | [§4](#4-watch-lifecycle) |
| Ordered traversal | Compare tied and missing keys, cross-page children, direction changes, empty intermediate pages, oversized rows, concurrent changes and time boundaries against the full authorized snapshot. A complete traversal at every supported page budget must match item for item. Reject late results after navigation, expiry, filter change, revocation and closure. | [§3](#3-lookup-filtering-and-pagination) |
| Cross-page operations | Jump to group 200 with one loaded group. A 101st process falling outside the sample cannot prove exit. A new approval in a collapsed child invalidates parent and badge. Check the distinct sets for mark-all-read and expanded-item deletion under account, time zone and filter changes. | [§6](#6-query-catalog-and-definitions) |
| Renderer peak | In one renderer simultaneously scroll history, compose Chinese, page a 30,000-node outline, view a 16-megapixel image and read a large Diff. Exercise an initial response in flight alongside all allowed deltas, a move while the previous page remains, double buffering, frequent changes, slow channels, window churn, reconnect and prolonged reverse scrolling. Lody frontend allocations must stay within 128 MB at peak. Memory cannot grow with pages visited or allocate the full image, tree or both file bodies. Exhaust ordinary capacity and still stop, close and revoke. | [§5](#5-memory-budget-per-renderer) |
| V3 reads and saves | Cross desktop and both native clients with local, ordinary remote and encrypted V3. Include old capabilities, missing roots, expired Turns, changed baselines, short reads, read-only operation and lost save replies. Check the server avoids reconstructing the entire comparison on every page. | [§7](#7-code-collab-v3) |

## A. Implementation gaps and references

- Follow [group permissions](pinned-session-sections.md), [status](sidebar-status-view.md), [command candidates](command-mention-triggers.md), [prefetch](session-background-prefetch.zh.md) and [usage caching](usage-detail-cache.md). [Desktop](../packages/components/src/components/sidebar-updated-session-list.tsx#L436-L452) separates Later and Settled. Time or project groups on [iOS](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Sessions/InboxSections.swift#L624-L644) and [Android](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/home/ChatListModel.kt#L270-L288) currently extract only Settled. Test the shared rule during migration.
- Compare [GitHub mentions](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Cloud/GitHubMentions.swift#L23-L39), [mark-all-read](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/home/ChatListModel.kt#L436-L565), [project index](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/home/ProjectIndex.kt#L128-L185), [feedback source](../packages/components/src/components/settings/feedback-setting.tsx#L320-L336) and [reminder scope](../packages/components/src/hooks/use-session-actions.ts#L997-L1104).
- Keep [sidebar](sidebar-status-view.md), [relationships](session-relations.md), [reading position](conversation-scroll.md), [search](conversation-search.md), [static sharing](session-sharing.md), [automatic delivery](session-auto-delivery.md), [backup](workspace-export-import.md) and [V3](code-collab-v3.md) behavior. Service-side full preparation preserves consent and freeze order. [Agent resource discovery](resource-discovery.md) retains its separate public live cursor contract.
- [Repository paths](../packages/components/src/lib/repo-file-paths-cache.ts#L126-L140), [PR selection](../packages/components/src/lib/github-pr-diff.ts#L8-L55) and [MR content](../packages/components/src/hooks/use-gitlab-mr-diff.ts#L61-L95) are independent of V3 session roots. [External history](imported-acp-session-identity.md) has its own [catalog order](../apps/cli/src/lib/local-project-history-sync-service.ts#L312-L335).
- Distinguish [file paths and host actions](local-file-link-actions.md), [storage session](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Cloud/DataRuntime+Sessions.swift#L10-L47), [HTML references](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/chat/HtmlFilePreview.kt#L145-L176) and [monitor sampling](../packages/components/src/hooks/use-machine-monitor.ts#L31-L46).
- Aggregates follow [desktop badges](../packages/components/src/hooks/use-workspace-badge.ts#L20-L46), [notification deduplication](../packages/components/src/lib/terminal-notification-consumer.ts#L102-L114), [iOS widgets](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Widgets/HomeWidgetCoordinator.swift#L125-L151) and [Android ongoing notifications](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/notifications/ConversationLiveActivities.kt#L398-L470).
- At `821ddecef6`, [initial Meta](../apps/cli-rs/crates/lody-client/src/desktop_workspace/meta.rs#L842-L881), [Flock export](../apps/cli-rs/crates/lody-client/src/desktop_workspace/flock.rs#L228-L241), [history](../apps/cli-rs/crates/lody-client/src/desktop_workspace/roost.rs#L781-L890) and [range reads](../packages/components/src/providers/native-remote-session-store.ts#L523-L558) still use whole payloads or scans. [Search](../apps/cli-rs/crates/lody-client/src/desktop_workspace/search.rs#L505-L522) has coverage gaps. Existing [frame](../apps/cli-rs/crates/lody-app-protocol/src/frame.rs#L9-L19) and [bridge](../packages/shared/src/app-server-wire.ts#L242-L246) limits do not bound peak renderer memory.
- [V3 limits](../packages/shared/src/code-collab-v3.ts#L5-L24), [capability choice](../apps/cli-rs/crates/lody-client/src/streams_remote_rpc/plain_reads.rs#L182-L205) and [ordinary transport](../packages/loro-streams-rpc/README.md#L17-L68) impose independent constraints. [Current text caches](../packages/components/src/lib/code-collab-session-file-provider.ts#L121-L127) and [file reconstruction](../packages/components/src/lib/code-collab-v3-content.ts#L690-L703) can exceed this budget.
- [iOS directories](https://github.com/LodyAI/lody-ios/blob/8ea53b43e0e70cf88bf3aaab903416e295f479f4/packages/LodyKit/Sources/LodyKit/Files/LodyFilesController.swift#L170-L175), [Android paging](https://github.com/LodyAI/lody-android/blob/e3c89b0c368693655cb3af7e8486fc787bd8b403/app/src/main/kotlin/app/lody/android/chat/CodeCollabPaging.kt#L102-L115) and [pinned Rust](https://github.com/LodyAI/Lody/blob/f18b38f797dd05da951daecdb845baba753cefb8/apps/cli-rs/crates/lody-client/src/rpc/collab/paging.rs#L56-L77) take different paths. Functionality and peak renderer memory under the proposed protocol are unverified.
