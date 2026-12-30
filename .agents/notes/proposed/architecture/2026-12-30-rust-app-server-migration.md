# Rust app-server implementation and migration DAG

Status: proposed
Translation: current
PR: [#5539](https://github.com/LodyAI/Lody/pull/5539)

[中文](2026-12-30-rust-app-server-migration.zh.md)

## Abstract

Current clients combine presentation, cloud access, document editing and operation recovery. A single replacement would make transport, authority, handoff and business failures hard to distinguish. We propose proving a recoverable Desktop conversation in a fresh local workspace first and transferring ownership per client, workspace mode and feature. Cloud, native, plugin and Web work can start in parallel. The graph gives dependencies and acceptance criteria, with memory, upstream guarantees, lossless transfer and independent distribution still to be verified.

[First delivery](#first-delivery) · [Complete graph](#complete-graph) · [Cutover](#cutover-and-rollback-per-scope) · [Work packages](#work-packages-and-acceptance) · [Coverage](#interface-coverage) · [Starting points](#code-starting-points-and-trade-offs)

## First delivery

**Open T1 experimentally first.** In a fresh local workspace with a configured local Agent, open a session seeded with a long synthetic history, read its tail, send text and stream the reply. Reopen after a disconnect, find the original input and verify a single execution. Check window isolation and peak memory per Renderer. This exposes conflicts between the protocol, SDK, documents and memory early, without migrating accounts, old data or Today first.

| Parallel start | First reviewable result | Work it opens |
| --- | --- | --- |
| A1 Contract and executable slice | One synthetic conversation through the real SDK and portable service core. Compare authorization, initial page, append, acknowledgement, revocation clearing and unknown outcome step by step on native and browser. Host results may be synthetic | Split F1 dispatch, F2 client and F3 scopes. Start F4 and E1 once A2 is available |
| A2 Data and writers | Inventory readers, writers, formats, recovery credentials and pending work by installation, account, workspace and store. Reopen a synthetic legacy store | Document leases, custody, imports and process handoff consume the relevant inventory. Conversion need not block fresh storage |
| A3 Cloud capabilities | Record observation, paging, write preconditions, deduplication, receipts and gaps per deployment. Separate existing capabilities, work for upstream and unavailable actions | Ordinary access, encrypted admission and objects proceed separately. Upstream changes can run outside the public repository |
| A4 Memory and response | Measure the cold shell, first long-history page and paging with common attribution rules. Use the empty shell only to isolate platform costs | Desktop, mobile bindings, Wasm page and watch flow control share fixtures and measure independently |

A1 runs a minimal scenario. F1–F4 and V1–V2 extend it to real adapters, concurrency, isolation and recovery. Maintain declarations and synthetic inputs together so clients can develop against them. Compare native and `wasm32-unknown-unknown` on every expansion. Browser custody approval is independent.

**T1 has just 14 prerequisites.** Each row gives the earliest possible dependency level. Advance as soon as the relevant direct parents are ready, without waiting for the whole row.

| Level | Work on the local path | Join |
| --- | --- | --- |
| 0 | A1, A2, A4 | A3 can run alongside |
| 1 | F1 dispatch, F2 client, F3 authority, F4 receipts | F4 also needs A2 |
| 2 | V1 queries, D1 leases, H1 Desktop bridge | V1 only needs F3. D1 needs A2 and F3. H1 can prototype with a simulated service |
| 3 | V2 watches and deltas, S1 catalog and tail, S2 text send | S1 and S2 share D1, connecting to queries and receipts respectively |
| 4 | T0 integration | Combine V2, S1 and S2 and exercise lost replies, disconnects and window changes |
| 5 | T1 two-window check | Join T0 and H1. Use only fresh, isolated storage |

**Subsequent work branches out.** T0 feeds T1, T2, T3 and W2. H3 and H4 can proceed independently from H2. Ordinary and encrypted clients join T2 and T3 respectively. The six pilots are independent. Code Collab V3 reads start at K3. Saves use file authority and receipts independently of attachments. Plugin hosts can use test packages after F3 and F4. Today and LaTeX have distinct acceptance criteria.

### Example parallel assignments

Assume T1 and A3 and all their parents are complete. The following **11 items** are mutually independent. Start any of them earlier when its own prerequisites allow. Give shared dispatch, generated bindings and parent pins a single integration point each so parallel PRs can concentrate on their own domains.

| Parallel area | Ready items | Later joins |
| --- | --- | --- |
| Clients and runtime | H2 mobile bindings, H5 lifecycle, W1 page SDK | H2 branches to H3 and H4. W1 can lead straight to W2 |
| Cloud and devices | C1 login and catalog, E1 custody | C1 enables C2 ordinary access and C3 cloud write evidence. E1 and C1 together enable E2 |
| Documents and files | D2 editing, D3 objects | Join at D4 and P2. Verify local and declared capabilities first and track missing hosted capabilities separately |
| Messages and configuration | S3 queues and sessions, K1 settings | K1 enables K2 and joins D3 at S4 |
| Machines and code | K3 machines, projects and repositories | V3 browsing, K4 channels and K5 background work can proceed together |
| Extensions | P1 isolation | P3 tools and P6 distribution can proceed separately. P2 also waits for D2, D3 and K1 |

These sets describe dependencies. Effort can vary. For example, after T1 and A3 the ordinary Desktop pilot needs only C1 → C2 → T2 → J1. iOS adds H2 → H3 in parallel and joins H3 with T2 at J2. If A3 finds a hosted write lacks receipts, keep the action restricted while C2 reads existing workspaces.

## Complete graph

69 work packages and 159 direct dependencies. Arrows run from prerequisites to consumers. All incoming edges are required. Each node is a verifiable outcome and may take multiple PRs. Edges constrain integration acceptance. Fixtures, interface design and independent adapters may start earlier. Levels express order. Duration depends on staffing, existing data and upstream gaps.

```mermaid
flowchart LR
  A1["A1  Contract and fixtures"]
  A2["A2  Data and writer inventory"]
  A3["A3  Upstream capability audit"]
  A4["A4  Memory and latency baseline"]
  A1 --> F1["F1  Service dispatch and prompts"]
  A1 --> F2["F2  Rust SDK and reconnect"]
  A1 --> F3["F3  Grant scope and clearing"]
  A1 & A2 --> F4["F4  Operation identity and receipts"]
  A1 & A2 --> E1["E1  Rust custody handoff"]
  F3 --> V1["V1  Bounded query and seek"]
  F1 & F2 & A4 --> H1["H1  Desktop bridge"]
  F2 & A4 --> H2["H2  Shared UniFFI bindings"]
  F1 & A2 --> H5["H5  Runtime and lifecycle"]
  A2 & F3 --> D1["D1  Document leases and lazy open"]
  A3 & F3 --> C1["C1  Account and directory"]
  F3 & F4 --> P1["P1  Package host and isolation"]
  F2 & A4 --> W1["W1  Unprivileged Web SDK"]
  V1 & F1 & F2 & A4 --> V2["V2  Watch, delta and flow control"]
  H2 --> H3["H3  iOS host"]
  H2 --> H4["H4  Android host"]
  D1 & V1 & F4 --> D2["D2  Editing and durable anchors"]
  V1 & F4 & A3 --> D3["D3  Objects and attachments"]
  V1 & D1 --> S1["S1  Catalog and history"]
  D1 & F4 --> S2["S2  Text send and recovery"]
  C1 & D1 & V1 --> C2["C2  Ordinary access and sync"]
  C1 & F4 --> C3["C3  Evidence for cloud writes"]
  E1 & C1 & F4 --> E2["E2  Ledger, pairing and recovery"]
  V1 & F4 --> K1["K1  Settings and inheritance"]
  V1 & F4 --> K3["K3  Machines and projects"]
  P1 --> P6["P6  Independent distribution"]
  K3 --> V3["V3  V3 reads and diffs"]
  D2 & D3 --> D4["D4  Transfer and import"]
  S1 & S2 --> S3["S3  Queues and session actions"]
  S2 & D3 & K1 --> S4["S4  Drafts and rich sends"]
  C3 --> C4["C4  Cloud writes per action"]
  E2 & D1 & V1 --> E3["E3  Encrypted access and sync"]
  K1 & F1 --> K2["K2  Providers and extensions"]
  K3 & F1 --> K4["K4  Terminal and preview"]
  K3 & S2 --> K5["K5  Schedules and bots"]
  C3 & K1 --> K6["K6  Account operations"]
  C3 & S1 & F1 --> K7["K7  Push and live activity"]
  V2 & S1 & S2 --> T0["T0  Conversation integration"]
  P1 & D2 & D3 & V2 & K1 --> P2["P2  Plugin data and controls"]
  P1 & S2 --> P3["P3  Tools and CLI"]
  W1 & D2 & E1 & C1 --> W4["W4  Standalone Worker study"]
  V3 --> V4["V4  V3 save and reconcile"]
  C3 & S4 & F1 --> K8["K8  Share intake and publishing"]
  S3 & S4 & K3 & F1 --> K9["K9  Existing static extensions"]
  T0 & H1 --> T1["T1  First local desktop pilot"]
  T0 & C2 --> T2["T2  Ordinary conversation"]
  T0 & E3 --> T3["T3  Encrypted conversation"]
  P2 --> P4["P4  Today compatibility"]
  P2 & P3 & P6 --> L1["L1  Cold-install LaTeX"]
  P2 --> L2["L2  Optional local compute"]
  W1 & T0 --> W2["W2  Trusted display"]
  T2 & H1 --> J1["J1  Desktop ordinary"]
  T2 & H3 --> J2["J2  iOS ordinary"]
  T2 & H4 --> J3["J3  Android ordinary"]
  T3 & H1 --> J4["J4  Desktop encrypted"]
  T3 & H3 --> J5["J5  iOS encrypted"]
  T3 & H4 --> J6["J6  Android encrypted"]
  P4 & P3 & S3 & S4 --> P5["P5  Today parity"]
  L1 & L2 --> L3["L3  Compile a project tree"]
  W2 & D4 --> W3["W3  Legacy Web handoff"]
  H5 & D4 & K2 & K4 & K5 & K6 & K7 & K8 & K9 & V4 & C2 & C4 & E3 & V2 --> Z1["Z1  Domain coverage audit"]
  P5 & P6 & D4 --> P7["P7  Today handoff drill"]
  T1 & J1 & J2 & J3 & J4 & J5 & J6 --> Z2["Z2  Cross-platform pilot audit"]
  Z1 & Z2 --> Z3["Z3  Retire old core paths"]
  P7 & H5 & Z2 --> Z4["Z4  Retire old Today entry"]
  classDef gAFVD fill:#e9f1ff,stroke:#6d91d7,color:#1b3b79
  class A1,A2,A3,A4,F1,F2,F3,F4,V1,V2,V3,V4,D1,D2,D3,D4 gAFVD
  classDef gHSCEK fill:#e6f6f3,stroke:#459a95,color:#0e5551
  class H1,H2,H3,H4,H5,S1,S2,S3,S4,C1,C2,C3,C4,E1,E2,E3,K1,K2,K3,K4,K5,K6,K7,K8,K9 gHSCEK
  classDef gTJ fill:#ffeeda,stroke:#d18b45,color:#783f0b
  class T0,T1,T2,T3,J1,J2,J3,J4,J5,J6 gTJ
  classDef gPLW fill:#f2edff,stroke:#9883ce,color:#513a96
  class P1,P2,P3,P4,P5,P6,P7,L1,L2,L3,W1,W2,W3,W4 gPLW
  classDef gZ fill:#e5ebf2,stroke:#6c7e91,color:#203751
  class Z1,Z2,Z3,Z4 gZ
```

Z1 and Z2 collect evidence. Z3 covers retirement of old native core paths and Z4 covers legacy Today. They proceed independently and retain paths with remaining consumers or recovery duties. L1 verifies a new plugin and L3 adds optional compute. W3 rehearses moving existing Web clients to display mode. W4 studies an independent Worker. Independent release, compilation and Web approval each require their own evidence.

## Cutover and rollback per scope

**A cutover covers one client, one workspace mode and one feature.** Bind the actual transfer to the deployment, installation, account, workspace and data owner. Features sharing an indivisible writer or custody store must transfer together. Two interfaces can initially use the same sole writer. UI selection cannot change write ownership. Solid arrows show normal flow. Dashed arrows show abort or failure branches.

```mermaid
flowchart LR
  A["Matching client and mode"] --> R["Read-only comparison"]
  B["Feature and upstream evidence"] --> R
  C["Existing data and recovery check"] --> R
  R --> Q["Stop and drain old writer"]
  Q --> X["Record and transfer sole ownership"]
  X --> Y["Limited rollout and restart"]
  Y --> Z["Expand or retire per scope"]
  Q -.-> U["Abort before transfer"]
  X -.-> V["Freeze and reconcile after transfer"]
  Y -.-> V
```

| Target | Combine these packages | Evidence still needed in the actual environment |
| --- | --- | --- |
| Desktop local text to attachments | T1 + H5 + S4. Add S3 for queues and session management | Interrupted image upload, later text, upgrade and restart. Existing drafts and attachments resume correctly |
| Ordinary sessions on each client | Pick J1, J2 or J3 for the client and add H5 | Catalog changes, cloud outage, narrowing shares and revocation in the same deployment and account. Add C4 for governance writes |
| Encrypted sessions on each client | Pick J4, J5 or J6 for the client and add H5 | Verify custody, offline authority, recovery and pending actions per device. A new device cannot sign as the old identity |
| Android ordinary Diff | H4 + C2 + V2 + H5 + V3. Add S1 when navigating from session history | Page by root and comparison version. Cover deletion, missing pages and revocation. Reuse applicable J3 evidence. Keep read-only access |
| Desktop encrypted file save | H1 + E3 + V2 + H5 + V4 | Save with actual machine authority and original file version. Query the original operation on reply loss. No fallback |
| Encrypted Today on iOS | J5 + H5 + P7. Integrate the relevant K5 source for inbox | Check real distribution rules, legacy installs, remote tool versions and cold caches. A drill cannot authorize an unavailable mode |
| Existing Web to display | W3 + matching personal host + H5 + (T2 or T3) + feature | Check alternative access, late edits, device revocation and local cleanup per browser installation. Requires a product decision. W4 cannot substitute |

T1 and J1–J6 supply conversation evidence. An isolated read-only feature may combine only the underlying components it uses. Include D4 for old formats, import, export or cloud migration. Check C3 per cloud write and P6 per plugin distribution platform. Verify standalone sign-in, invitations, billing and static shares separately under protocol §6.8.3. Revise the existing contract before transferring static copy verification.

1. **Compare.** Record versions, entries, allowed actions, current readers and writers, recovery evidence and pending work. Start with synthetic old stores. Compare authorized results for the same identity at comparable revisions. Check row identity, order, ranges, continuation contents, coverage, denials and receipts. Opaque cursor bytes can differ. Read-only comparison cannot open another writer, send, mark read, publish an index or duplicate keys. When parallel reads are unsafe, use isolated fixtures and check the final position at handoff.
2. **Drain.** Stop accepting new writes in scope. Finish composition, drafts, document transactions, background work and extension requests. Preserve original proof for saved but unsynced content, unknown outcomes and work tied to the prior identity. Retain the only recovery route. Confirm authority and readability in the new service and record the final position.
3. **Transfer.** Use existing storage and process exclusion. After the old writer stops, persist new ownership before allowing new writes. Kill the process at each boundary. Reopen against committed ownership and progress, blocking writes if ambiguous. Track custody transfer, device revocation and old key removal independently.
4. **Limit rollout.** Exercise allowed, read-only, denied, unavailable, offline, reconnect, account swap and revoked cases on the target build. Check immediate feedback and retryable failures. Use the same viewport with ten times the rows, long scrolling, concurrent page changes, media and hidden views. Measure simultaneous peak Lody frontend allocations from cold start to exit, time to first actionable page, key response, stop and clearing under Views §5. Allow 128,000,000 bytes per renderer today. Report platform and exclusive service costs separately. Ambiguity that could change the outcome, missing measurements or an overage block acceptance.
5. **Abort or retire.** Before transfer restart the old writer only after proving the new one has not written and the old one still has authority. After transfer freeze affected actions and reconcile by original identity. Disable the new UI or repair forward. Reverse migration requires a fresh transfer with format, authority and pending-work checks. Never dual-write, replay unknown actions, revive revoked grants or move decryption to the Renderer. Retire an old entry only when no consumer, late write, pending result or recovery obligation remains.

Keep a verifiable record per cutover with scope, builds, upstream capabilities, previous and new ownership, final progress, outcome and memory evidence, failure handling and retained paths. Use existing release records and durable owner evidence to avoid introducing a global business log.

## Work packages and acceptance

Section references use [M Protocol](../../../../specs/rust-app-server-protocol.md), [V Views](../../../../specs/rust-app-server-views.md), [P Plugins](../../../../specs/workspace-plugins.md). Only direct prerequisites appear. Each package must also meet the applicable scenarios in its cited sections.

### Baselines, SDK and service

| Package | Direct parents | Deliverable and key check | Sections |
| --- | --- | --- | --- |
| **A1** Contract and fixtures | — | Type roles, requests, business IDs, errors and capabilities in Rust. Exercise the actual SDK and portable core on native and Wasm from the first implementation PR. Compare behavior on every increment. | M§2.3 M§2.4 M§4 M§14 |
| **A2** Data and writer inventory | — | Map writers, storage formats, custody, pending edits and work by scope. Reopen synthetic legacy stores and enumerate outstanding work including creation with only a request ID. Prove per-channel atomic ID and fingerprint deduplication, ordered commit and retention. No automatic resubmission without proof. | M§4.4 M§6.7 M§12.3 |
| **A3** Upstream capability audit | — | Check ordinary and encrypted directories, grants, billing, push, objects and self-hosted endpoints for paging, observation, conditional writes and receipts. Record gaps and degraded paths. Local IDs cannot supply upstream guarantees. | M§5.9 M§10.5 |
| **A4** Memory and latency baseline | — | Measure empty shell, first screen and long scrolling per client, separating service costs. Capture peak, first usable page, typing, stop and clear latency. Use the empty shell to cross-check platform overhead. | V§5 V§9 |
| **F1** Service dispatch and prompts | A1 | Reuse handshake and dispatch. Bind roles, request IDs and prompts per window. Reject spoofed roles, cross-window answers and late responses after reload. | M§4.1 M§4.5 M§5.1 M§6.1 |
| **F2** Rust SDK and reconnect | A1 | Implement typed read, observe, commands and local transport state. Coalesce reconnects, retire handles by generation and prove with a simulated peer that reconnect restores only active watches without replaying writes. | M§2.3 M§5.2 |
| **F3** Grant scope and clearing | A1 | Extend existing access checks to issue scopes by principal and visible fields. Fence delivery and stale caches before clearing. Cover invalidation before initial results, one-shot reads and an unaffected window. Distinguish local outage, confirmed denial and remote display. Exercise the local retention ceiling. | M§6.1 M§6.4 M§6.5 |
| **F4** Operation identity and receipts | A1 A2 | Reuse each owner's originals and receipts for targeted lookup, safe retries and unknown outcomes. Without deduplication evidence after a crash never replay. Only identical atomic acceptance can resume under Protocol §8.3. Avoid a global message log. Separate lookup, identical acceptance recovery and sender ordering. Test both loss before delivery and reply loss after commit. | M§4.4 M§8.1 |

### Demand-driven views and shared data

| Package | Direct parents | Deliverable and key check | Sections |
| --- | --- | --- | --- |
| **V1** Bounded query and seek | F3 | Authorize before filtering, ordering and aggregation. Implement two-way cursors, anchors, versioned ranges and coverage. Preserve contiguous windows across insertions, empty intermediate pages and stale cursors. | V§2 V§3 V§6 |
| **V2** Watch, delta and flow control | V1 F1 F2 A4 | Register and read at one cut. Start with invalidation and refresh, then append, replace and cumulative acknowledgement. Budget initial and in-flight data together. Slow listeners recover by refresh. Revocation, cancellation and close progress at capacity. | V§4 V§5.2 V§8 |
| **D1** Document leases and lazy open | A2 F3 | Preserve RepoEngine ownership of Meta, Flock, Roost and rooms. Share opens and catch-up within a scope. Load only page dependencies. Releasing one window preserves other leases and pending edits. Register and read locally for both catalog and history. Start sync separately. Add a local observation entry upstream if observation waits for a cold pull. Stall the remote indefinitely while delivering local content and concurrent local changes. | M§5.7 M§7.1 M§7.3 |
| **D2** Editing and durable anchors | D1 V1 F4 | Implement single-document transactions, per-source echo, selection, comments and undo. Require durable evidence for saves. Preserve identical concurrent edits and re-resolve stale positions without replay on restart. | M§7.2 V§6.5 |
| **D3** Objects and attachments | V1 F4 A3 | Connect local files, Streams references and hosted R2 where supported. Scope chunks by purpose, version and grant. Exercise quotas, short reads, cancellation and resumption with protected fixtures that expose no keys. | M§8.2 V§5.3 P§5.3 |
| **D4** Transfer and import | D2 D3 | Inventory directories, documents, objects, pending work and legacy addresses. Dry-run, resume and verify by readback. Preserve sources on gaps, late offline edits, partial import and cloud transfer. | M§12.3 P§4.4 |

### Bindings and hosts

| Package | Direct parents | Deliverable and key check | Sections |
| --- | --- | --- | --- |
| **H1** Desktop bridge | F1 F2 A4 | H1 supplies the minimal Wasm binding. Run the unprivileged Rust SDK as Wasm in each renderer. Main brokers restricted channels and manages window identity and revocation. Separate connections, bound bytes at each hop and acknowledge only after SDK application. Charge the SDK to its renderer. Freeze one window and update another. Isolate stale ports, backlog and encoding failures per window. | M§2.3 M§5.1 M§12.6 |
| **H2** Shared UniFFI bindings | F2 A4 | Expose bounded handles, release, errors, integers and byte limits beside the existing mobile bridge. Verify values and cancellation visible to Swift and Kotlin against the same fixtures. | M§2.3 M§4.3 |
| **H3** iOS host | H2 | Bind scenes, custody, push and suspension. Drain document and custody stores before backgrounding and revalidate on foreground. A retired scene cannot receive a prompt. | M§6.1 M§12.4 |
| **H4** Android host | H2 | Bind activities, custody, connectivity and process recovery. Publish the catalog only after same-generation verification. Reject stale WebView callbacks, retired activities and old accounts. | M§6.1 M§12.4 |
| **H5** Runtime and lifecycle | F1 A2 | Handle network changes, suspension, resume, trimming, quit, upgrades and local Agent control. Require one writer per data directory and confirmed process retirement before takeover. | M§12.4 M§12.5 M§12.6 |

### Messages and sessions

| Package | Direct parents | Deliverable and key check | Sections |
| --- | --- | --- | --- |
| **S1** Catalog and history | V1 D1 | Implement session state, history tail, content slices, indexed search and targeted restoration. Compare empty pages, filters, relationships and unread state against the old catalog without loading every body. | M§9.1 V§6.3 |
| **S2** Text send and recovery | D1 F4 | Use a configured executor. Key send, handoff, stop and lookup by input identity. Separate acceptance, save, sync, handoff and final outcome. Recover after reply loss and window replacement without confusing local abandonment with cancellation. Also test ordered durable bursts while the machine is offline and subsequent sync. | M§8.1 M§8.3 M§8.4 M§8.6 |
| **S3** Queues and session actions | S1 S2 | Wire queue locks, steering, prompts, delegation, forks, proposals, goals, read state, titles, tabs and bulk management. Race promotion against withdrawal. Late stop cannot hit a newer turn. Keep cross-page selection stable. | M§8.5 M§8.6 M§9 |
| **S4** Drafts and rich sends | S2 D3 K1 | Freeze content, attachment order, references and configuration. Interrupt image then text delivery, partially fail uploads and resume after restart. Retry only missing steps. Keep sources and drafts until confirmed. | M§8.2 M§10.3 |

### Convex transfer and encryption

| Package | Direct parents | Deliverable and key check | Sections |
| --- | --- | --- | --- |
| **C1** Account and directory | A3 F3 | Move deployment, login, renewal and both membership sources behind typed service ports. Read before subscription readiness and watch empty directories. Discard old callbacks after account switch. Local mode makes no product cloud calls. | M§5.3 M§5.4 M§5.9 |
| **C2** Ordinary access and sync | C1 D1 V1 | Connect ordinary grants and sync credentials. Never replace complete visibility with one page. Recover separately from upstream, bridge and room failures. Clear one-shot results on narrower sharing. | M§5.6 M§5.8 M§6.4 |
| **C3** Evidence for cloud writes | C1 F4 | Map deduplication, version preconditions and reconciliation to the upstream capability of each action. Report available, limited or unknown. Race identical writes by two administrators and isolate work across deployments. | M§4.4 M§5.9 |
| **C4** Cloud writes per action | C3 | Migrate creation, invites, members, seats, governance and deletion. Stop the old writer at handoff. Resume by original request. Degrade or defer actions missing conditional writes or receipts. Current values never identify a write. | M§5.4 M§5.5 M§5.9 |
| **E1** Rust custody handoff | A1 A2 | Isolate custody adapters and verify device identity, trust anchors and pending records. Rehearse unsuccessful handoff with synthetic old stores. Keep original access available. Service owns cryptography and signature checks. | M§6.2 M§6.7 |
| **E2** Ledger, pairing and recovery | E1 C1 F4 | Connect admission, first-key mailbox, rotation, revocation, machine sharing, audit, backup and recovery. Test delayed keys and withdrawal of sharing without a ledger change. Empty mailboxes never trigger duplicate pairing. | M§5.7 M§6.3 M§6.4 |
| **E3** Encrypted access and sync | E2 D1 V1 | Connect verified devices to ledger, documents and executors. Exercise authorized offline windows, prior-epoch reads, write suspension, restart and revocation. No content, keys or stale caches reach unapproved identities. | M§5.6 M§5.8 M§6.5 M§7 |

### Configuration, execution, Code Collab V3 and OS integration

| Package | Direct parents | Deliverable and key check | Sections |
| --- | --- | --- | --- |
| **K1** Settings and inheritance | V1 F4 | Read by section, owner and key. Submit changed fields against observed versions. Separate inheritance, clear, save, sync, effect and restart. Editing the first page preserves unseen choices. | M§10.1 M§10.2 |
| **K2** Providers and extensions | K1 F1 | Cover installation, probing, login, models, MCP, roles, prompts and project defaults. Keep credentials with trusted hosts. Test canceled login, machine changes and frozen input configuration. | M§10.4 |
| **K3** Machines and projects | V1 F4 | Expose visible machines, projects, repositories, worktrees, conflicts, PR/MR and running instances. Bind operations to machine generation and execution identity. Stale work cannot target a new owner. | M§11.1 V§6.2 |
| **V3** V3 reads and diffs | K3 | Project directory, search, file, line, diff list and side ranges into bounded views. Exercise empty pages, short reads, baseline changes and legacy peers. Shared history alone grants no live root access. | V§7.1 V§7.2 V§7.3 V§7.5 |
| **V4** V3 save and reconcile | V3 | Use file versions and execution grants for single or chunked save. Preserve upload identity and query original status. Avoid blind retries on lost replies, conflict, read-only access or revocation. Attachment rights never grant file writes. | V§7.4 V§7.5 |
| **K4** Terminal and preview | K3 F1 | Keep independent flow, framing and release rules for dedicated channels. Redraw terminals without replaying keys. Annotation grants no extra access. Reduce or suspend device previews. | M§11.2 V§6.5 |
| **K5** Schedules and bots | K3 S2 | Migrate schedules, automations, inbox, bots, triggers and memory. Reconcile the original run after restart. Cancel only the intended wait. Closing the UI preserves authorized background work. | M§11.3 M§11.4 |
| **K6** Account operations | C3 K1 | Connect profiles, linked accounts, billing, entitlements, usage, diagnostics and feedback. Verify payer, transaction and redaction. Never cancel a newer checkout via an older command. | M§10.5 |
| **K7** Push and live activity | C3 S1 F1 | Migrate visibility, badges, push and Live Activities. Exercise old registration and removal after account switch, cold start, push before catalog and generic fallback when unable to decrypt. | M§12.1 M§12.2 V§6.1 |
| **K8** Share intake and publishing | C3 S4 F1 | Bind OS shares to installation, manifest and input. Honor explicit send on iOS, draft-only intake on Android and confirmation of static copies. No duplicate sends on reentry or timeout. | M§12.2 M§6.8.3 |
| **K9** Existing static extensions | S3 S4 K3 F1 | Migrate workflow sharing, folder recipes, generated controls, connectors and InstaBox. Verify original machine, install and grants. Wake events omit content. Interrupted imports resume without activating schedules. | P§4.5 M§10.4 M§11.1 |

### Shared integration and independent pilots

| Package | Direct parents | Deliverable and key check | Sections |
| --- | --- | --- | --- |
| **T0** Conversation integration | V2 S1 S2 | Connect SDK and service on isolated data. Read 24 rows around an anchor. Acknowledge two appends together. Refresh only the active page after an insertion changes the order. Lose the send response, disconnect, reopen and reconcile the input. Observe one turn. | M§13.1 M§13.2 V§8 |
| **T1** First local desktop pilot | T0 H1 | Use a configured local Agent and a fresh local workspace with no product cloud requests. Exercise two windows scrolling, typing and reconnecting. Measure per-renderer peak. Keep an experimental path if the target is missed. Cover list, history, text send, streaming, stop and reconnect reconciliation. S3 owns interrupt-and-send and steer UI. H5 owns full instance restart. | M§13 M§14 V§9 |
| **T2** Ordinary conversation | T0 C2 | Use an authorized test workspace and remote executor. Check initial directory load, deltas, read-only shares, revocation, reconnect and single delivery. Switch only actions with verified capabilities. | M§5.9 M§8 M§14 |
| **T3** Encrypted conversation | T0 E3 | Rehearse same-identity custody transfer, delayed keys, offline service, remote execution, restart after revocation and plaintext boundaries. Never retire the only recovery path. | M§6.5 M§6.7 M§14 |
| **J1** Desktop ordinary | T2 H1 | Two windows share upstream reads but navigate independently. Leaving and reloading clear only the old scope. No stale body or direct cloud write survives bridge loss. | M§5 M§12 V§9 |
| **J2** iOS ordinary | T2 H3 | Exercise first page, tail, uncertain login redemption, suspension and input lookup in the native app before updating the parent pin. | M§5 M§12 V§9 |
| **J3** Android ordinary | T2 H4 | Verify process death, network changes, catalog recovery, back stack and input lookup natively. Exclude old callbacks before updating the parent pin. | M§5 M§12 V§9 |
| **J4** Desktop encrypted | T3 H1 | Verify custody, share withdrawal, isolation of another window and stale-cache retirement. Inspect the bridge, logs and renderer for raw keys and documents. | M§6 M§12 V§9 |
| **J5** iOS encrypted | T3 H3 | On device pin, unlock and synchronize the ledger before activation. Release storage locks in background. The push extension handles only authorized summaries without opening a workspace. | M§6 M§12 V§9 |
| **J6** Android encrypted | T3 H4 | On device verify secure custody, device changes, warm resume and cold start. Reboot offline after device revocation. No stale access or callbacks crossing activities. | M§6 M§12 V§9 |

### Plugins, Today and LaTeX

| Package | Direct parents | Deliverable and key check | Sections |
| --- | --- | --- | --- |
| **P1** Package host and isolation | F3 F4 | Use a trusted fixture for manifests, sandboxed Services, capabilities, activation and recovery. Dispatch bound actions only. Preserve pending work without routing old calls to a replacement of the same name. | P§2 P§3 P§4 |
| **P2** Plugin data and controls | P1 D2 D3 V2 K1 | Wire document references, transactions, comments, objects, folders, paged controls and settings. Drive desktop and native controls through standard watches. No keys, cloud credentials or raw CRDT enter the Service. | P§3 P§5 |
| **P3** Tools and CLI | P1 S2 | Install independently on the executor. Intersect package, caller, session, tool and turn permissions. Pin active implementations. Expose only compatible tools and never borrow personal credentials for a missing package. | P§3.2 P§4.2 P§7.7 |
| **P4** Today compatibility | P2 | Reserve legacy namespaces, streams, image, backup and link bindings for the original package. Read old data from a cold cache, retain offline edits and avoid creating an empty date. | P§7.1 P§7.2 P§7.6 |
| **P5** Today parity | P4 P3 S3 S4 | On a frozen test host, run three client, tool and CLI scenarios for chat append, inbox, GenUI, dates, folds, IME, undo, images, tables, cross-day moves and task conversion. Hand off edits before upgrade and clear immediately on revocation. | P§7 P§9 |
| **P6** Independent distribution | P1 | Review publisher trust, platform permission and distribution separately. Verify signatures, cold install, update, revocation, rollback and reinstall per permitted host. Keep trusted distribution where external packages are unavailable. | P§4 P§9 |
| **P7** Today handoff drill | P5 P6 D4 | Rehearse per candidate client and mode. Check unregistered dates, images, pending work, mixed writers and backup readback. Drain the old engine. Keep ingestion for late data until retirement is safe. | P§4.3 P§4.4 P§7.7 P§9 |
| **L1** Cold-install LaTeX | P2 P3 P6 | Freeze hosts, bridges, service and cloud routes before installing an unfamiliar package. Import a tree, rename, comment, sync and query via tools without a new RPC. Editing works without compute. | P§8 P§9 |
| **L2** Optional local compute | P2 | Isolate compute on the personal host. Read a pinned manifest and limit time, memory, output and grants. Separate cancellation, publication, disconnect recovery and restart interruption from editing. | P§6 |
| **L3** Compile a project tree | L1 L2 | Repeat cold install on a frozen compute-capable host. Pin entry, chapters, bibliography, styles and figures. Change sources mid-run. Mark the original-version output stale and never rerun implicitly. | P§6 P§8 P§9 |

### Two Web deployments

| Package | Direct parents | Deliverable and key check | Sections |
| --- | --- | --- | --- |
| **W1** Unprivileged Web SDK | F2 A4 | Reuse H1’s minimal binding, supplied by whichever integration starts first. Expose the shared SDK in the browser with bounded windows. Keep workspace credentials, databases and direct cloud access off the page. Exercise close, reconnect and memory on a simulated transport. | M§2.4 M§6.6 |
| **W2** Trusted display | W1 T0 | Establish a distinct personal display grant. Reuse built-in views and intents. Test short leases, disconnect clearing, lock, file direction and revocation. Execution machines cannot become personal services. | M§6.6 M§14 |
| **W3** Legacy Web handoff | W2 D4 | Rehearse transfer per installation, partition, account and workspace. Include the only recovery route, request-level work and preflight. Preserve existing access until approval, verified mode and a working replacement. | M§6.7 M§6.8.2 |
| **W4** Standalone Worker study | W1 D2 E1 C1 | Use synthetic data only to test custody isolation, transactions, one writer across tabs, quotas and suspension. Keep Lody allocations across page and worker within 128 MB. The default 64 MiB password operation stays native. A same-origin Worker does not prove isolation from the page. This study grants no takeover. | M§6.8.1 V§5 |

### Coverage and retirement

| Package | Direct parents | Deliverable and key check | Sections |
| --- | --- | --- | --- |
| **Z1** Domain coverage audit | H5 D4 K2 K4 K5 K6 K7 K8 K9 V4 C2 C4 E3 V2 | Audit all 72 named entries outside plugin invocation, plus other actions, channels and query families. Record applicable clients, upstream capabilities, positive and denied results and old paths remaining. Keep gaps explicit. | M§3 M§14 V§9 P§4.5 |
| **Z2** Cross-platform pilot audit | T1 J1 J2 J3 J4 J5 J6 | Reconcile local and six independent pilots. Compare one input's state and receipt on three clients, large stores, scrolling, account changes, revocation and recovery. No pilot waits on this audit. | M§14 V§9 |
| **Z3** Retire old core paths | Z1 Z2 | Verify actual per-client and per-mode outcomes, retained data and peak for all supported actions. Remove only unused legacy proxies, subscriptions and bypasses with no pending writes or recovery duties. Isolate remaining Today or Web dependencies. | M§4.3 M§5.9 M§12.6 |
| **Z4** Retire old Today entry | P7 H5 Z2 | Remove old Today entries, special bridges and duplicate writers after applicable installations transfer. Preserve required bindings, ingestion and repair for stored or offline data. Browser custody is a separate decision. | M§12.6 P§4.4 P§9 |

## Interface coverage

Primary responsibility follows protocol §3. The 67 requests, three notifications and three local adapter methods appear once each. Calls use F2, dispatch and authority use F1 and F3, and resumable operations use F4. For example, C2 wires `workspace/reconnect` and E3 verifies its encrypted branch. S2 handles text in `input/submit` and S4 adds attachments.

| Owner | Protocol entry |
| --- | --- |
| F2 | `transport.state()` `transport.watch()` `transport.reconnect()` |
| F3 | `scope/invalidated` |
| V1 | `view/read` `call/cancel` |
| V2 | `view/watch` `view/changed` `view/ack` `watch/close` |
| H5 | `runtime/networkChanged` `runtime/suspend` `runtime/resume` `runtime/trimMemory` `agent/start` `agent/stop` `agent/restart` |
| D1 | `workspace/attach` `workspace/detach` |
| S1 | `session/retrySync` |
| S2 | `input/submit` `input/retry` `input/abandon` `turn/stop` |
| S3 | `queue/move` `queue/edit` `queue/promote` `queue/withdraw` `interaction/respond` `session/editAndResend` `session/fork` `session/goal` `proposal/decide` `session/markRead` `session/markUnread` `session/acknowledgeFailure` `session/suggestTitle` `session/setTabClosed` `session/setCollaborationStopped` `session/setParent` `session/setStatus` `session/undoStatus` |
| C1 | `auth/start` `auth/cancel` `auth/retry` `auth/signOut` `workspace/select` |
| C2 | `workspace/reconnect` |
| C4 | `workspace/create` |
| E2 | `pairing/start` `admission/decide` `machine/resolveConflicts` `ledger/audit` `ledger/compare` |
| K1 | `settings/change` |
| K2 | `provider/install` `provider/probe` `provider/authenticate` |
| K3 | `session/terminate` `machine/ping` `machine/sample` `machine/restart` `machine/upgrade` |
| K5 | `schedule/save` `schedule/run` `automation/configure` `automation/cancel` |
| K7 | `surface/update` `push/register` `push/unregister` |
| K8 | `share/intake` `share/publish` |
| P1 | `plugin/invoke` |

**Other entries.** Verify semantics by §3.5 boundary as well as method coverage. V1 and V2 implement shared reads and watches across the five selector families in §3.1. Each domain supplies columns, filters, stable ordering, positioning, coverage and window limits.

| Boundary | Packages | Boundary | Packages |
| --- | --- | --- | --- |
| Both peers | F1 F2 F3 | Execution setup | K2 |
| Display and personal host | W2 | Accounts and services | C1 K6 |
| Service → trusted host | F1 H1 H3 H4 | Machines and projects | K3 |
| Workspace administration | C4 | Dedicated channels | K4 |
| Devices and keys | E1 E2 E3 | Background work | K5 |
| Session access | F3 C2 E3 K3 V3 | Inbox and bots | K5 |
| Documents | D1 D2 | OS notifications | K7 |
| Send preparation | D3 S4 | OS sharing | K8 |
| Execution and delegation | S2 S3 K5 | Data transfer | D4 |
| Session administration | S3 | Installation host | H5 |
| Drafts | S4 K1 | — | — |

For §3.6, P1 owns registration and actions, P2 controls, `docs`, `blobs` and `pickFolder`, P3 executor tools and CLI, and L2 `compute`. V3 covers `Browse`, `Files`, `DiffList` and `Diff`. V4 covers `Save`. These capabilities use existing entries without a new generic passthrough.

## Code starting points and trade-offs

The split uses revision `31ea88f92b`. See [Operation recovery and data ownership](2026-12-29-app-server-operation-recovery.md). Work packages describe proposed changes. Existing modules provide starting points.

| Area | Starting points | Reason for the split |
| --- | --- | --- |
| Protocol, service and SDK | [Methods](../../../../apps/cli-rs/crates/lody-app-protocol/src/methods.rs), [handshake](../../../../apps/cli-rs/crates/lody-app-protocol/src/handshake.rs), [dispatch](../../../../apps/cli-rs/bins/lody-app-server/src/router_dispatch.rs), [workspace](../../../../apps/cli-rs/crates/lody-client/src/desktop_workspace/mod.rs) | Preserve role and denial rules. Existing `lody-client` manages workspaces. The new SDK has caller duties only. Extract portable logic and host interfaces first to avoid building the entire native program for browsers. Retired `doc-bridge/*` and Today forwarding stay disabled |
| Three UIs | [Electron bridge](../../../../apps/electron/src/main/app-server-bridge.ts), [wire](../../../../packages/shared/src/app-server-wire.ts), [UniFFI](../../../../apps/cli-rs/crates/lody-mobile-uniffi/src/lib.rs), [mobile projections](../../../../apps/cli-rs/crates/lody-mobile-projection/src/lib.rs) | Retain components and navigation. Replace data sources, observation and actions first. Keep bindings, OS interaction and presentation in TS, Swift and Kotlin. Follow [mobile repository rules](../../../../apps/mobile/AGENTS.md) for independent builds, tests and commits before moving parent pins |
| Cloud and access | [Public DTOs](../../../../packages/cloud-api/src/index.ts), [control port](../../../../apps/cli-rs/crates/lody-core/src/control_plane.rs), [access](../../../../apps/cli-rs/crates/lody-client/src/desktop_workspace/access.rs), [membership](../../../../packages/components/src/hooks/use-desktop-workspace-membership-sync.ts), [session access](../../../../packages/components/src/providers/cloud-session-access.ts) | Move initial Convex reads and shared observation first, then writes per action. The Rust personal service owns credentials, authority, cryptography and upstream connections. Default local builds make no product cloud requests. Cloud builds use public ports with no private imports |
| Messages, documents and files | [Input](../../../../packages/components/src/lib/session-accepted-inputs.ts), [conversation view](../../../../packages/components/src/lib/conversation-view/create-conversation-view-from-reader.ts), [session sync](../../../../apps/cli-rs/crates/lody-client/src/session_sync.rs), [turns](../../../../apps/cli-rs/crates/lody-client/src/roost_turns.rs), [V3 content](../../../../packages/components/src/lib/code-collab-v3-content.ts) | Migrate a page and a real submission first. Full mirrors hide paging costs. Dual writes can turn one input into two executions. Preserve business identity, receipts and distinct file authority |
| Today and new packages | [Today manager](../../../../apps/cli-rs/crates/lody-client/src/today/manager.rs), [editor binding](../../../../packages/components/src/components/today/editor/loro-lexical-binding.ts), [legacy object protocol](../../../../packages/cloud-api/src/today-assets.ts), [tools](../../../../apps/cli-rs/crates/entry/src/mcp_today.rs) | Use Today for existing data, aliases and behavior on three clients. Installing a previously unknown LaTeX package on a frozen host provides independent evidence of extensibility. Existing Today objects do not establish hosted support for generic objects |

Review A1's actual call boundary, A2's sole writer, A3's upstream gaps and A4's minimum footprint first. These determine interfaces, safe units of transfer, guarantees and viable UI designs respectively.
