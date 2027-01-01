# apps/cli-rs

Rust CLI (`lody`), execution daemon (`lodyd`), and black-box business conformance harness defined by [`specs/rust-cli-daemon-architecture.md`](../../specs/rust-cli-daemon-architecture.md).

## Workspace layout

- `bins/lody` — CLI/daemon composition root (`lody`). Default build wires the pure local composition without linking `lody-backend`; `--features connected` links vendor-neutral backend implementations.
- `bins/lody-app-server` — Desktop resident app-server composition root (`lody-app-server`) providing three-role isolation and bidirectional JSON-RPC 2.0 + binary frame routing. Default build stays local-only; `--features connected` enables optional `lody-backend` integration.
- `crates/env` (`lody-env`) — Single source of truth for all environment variable names (`keys`), proxy and loopback `NO_PROXY` forwarding, `ELECTRON_RUN_AS_NODE` filtering, allowlisted `mcp-stdio` spawn environment construction, and typed process environment loaders (`HostEnv`, `McpStdioEnv`, `ConformanceEnv`), enforced workspace-wide via `clippy.toml`.
- `crates/ports` (`lody-ports`) — Pure port traits and shared domain identifiers (`MachineIdentityPort`, `EnginePort`, `ScheduleRepoPort`, `HistoryPort`, `InboxStorePort`, `ScheduleLedgerPort`, `AutomationStorePort`, `AutomationSandboxPort`, `PrPollerStorePort`, `AcpLauncherPort`, `WorktreePort`, `BackendPort`, `McpServerTransport`, `VerifiedPrincipal` including `AgentSession`).
- `crates/kernel` (`lody-kernel`) — Pure deterministic session, turn, bounded 30s late-stream presence lease, native `sessionActivity`, unified-inbox, 5-field POSIX/IANA-TZ Schedule slot planner (DST nonexistent-wall-time skip, misfire, overlap, retry, single-deferred-run capacity gate), Automation wait/continuation receipt transitions, and PR-poller token-bucket/lane-fairness state machines; zero I/O, zero clock, zero async runtime.
- `crates/app` (`lody-app`) — Single application command/query interface and caller authorization (`enforce_command_policy` / `enforce_query_policy`) shared across CLI, MCP, local IPC, and remote RPC.
- `crates/runtime` (`lody-runtime`) — Actor supervision, per-workspace event-driven Schedule & Automation deadline supervisors, automatic delivery of unconsumed delegated results to idle plaintext Loro sessions (including recovery on mount), host-owned managed background runs (`orphan_started_runs` interrupted recovery without duplicate spawn), resource leases, invoking-session owner verification, worktree `base_branch` preservation, per-turn workspace MCP selection alongside the built-in Lody mount, `portable-pty` session terminal manager, GitHub PR/actions HTTP poller client, and execution of `lody-kernel` actions against `lody-ports`.
- `crates/entry` (`lody-entry`) — Pure protocol projections over `lody-app`: CLI commands (including `lody machine restore-id`), stateless `lody mcp-stdio` bridge over `/mcp-control`, local IPC (`probe`, `control` with `/project-control`, `worktree/*`, `/mcp-control`, and `/automation-control` routes, and `terminal.sock` NDJSON PTY server), in-process Streamable HTTP MCP server (`/mcp` projecting `VerifiedPrincipal::AgentSession` for `lody_schedule`, `lody_automation`, and `lody_catalog`), and remote RPC.
- `crates/sqlite` (`lody-sqlite`) — Cross-process `FileStorageLease` (`fd-lock` + yield handoff), 5-tier `LocalMachineIdentityStore` (`credentials.json` v3, `machine-id`, host-fingerprint anchor, deterministic HMAC-SHA256, and offline `restore-id` backups), and single-owner Node-schema-compatible SQLite stores (`operations.sqlite3`, `schedules.sqlite` execution ledger `schedule_cursors` + `schedule_runs`, `pr-poller-state.sqlite3` with corrupt-DB self-healing, `automations/<sha256([machineId, workspaceId])>.sqlite` v5).
- `crates/sandbox` (`lody-sandbox`) — Isolated QuickJS (`rquickjs`) CodeMode condition evaluator (`16 MiB` memory limit, `512 KiB` stack limit, interrupt deadline, `<= 32` host calls, `128 KiB` tool I/O bound, frozen `ctx.read` / unauthenticated `GET`/`HEAD` `ctx.fetch` / workdir-contained no-shell `ctx.exec`).
- `crates/lody-agent` (`lody-agent`) — Machine-level agent runtime and Sorbet control surface (`AgentRuntimePort`, `AgentSessionHandle`, `SorbetControlPort`, `NodeSorbetControl`, `SorbetControlCommand`, `StoreMirrorSink`), `ACP over stdio` client (including `_lody/session/activity_update` v1, acknowledged `steering` capability negotiation & 3-state `Applied | NotApplied | Unknown` handshake, HTTP, stdio, and negotiated SSE `mcpServers` mounting, and isolated `_lody/session/archive` negotiation), process-group containment, and proxy-aware SHA-256 verified managed runtime artifact installer (`reqwest` + offline bundle).
- `crates/worktree` (`lody-worktree`) — Git worktrees with preserved `base_branch`, lightweight git summary, paginated branch queries & guarded branch checkout, root-contained project/worktree file listing & reads (including binary image base64 previews), picker directory browsing & atomic folder creation, `SKILL.md` frontmatter & SHA-256 fingerprint scanning, host-side file path search ranking, `LTD1` v2 FastCDC + `gzip`/`zstd` content-addressed `TurnDiffStore` (`WorktreeBranch` with `git_diff_base_ref_candidates` vs `UncommittedOnly` scopes), and `.gitignore`-aware parallel file tree scanning (`ignore`).
- `crates/engine` (`lody-engine`) — Official Rust `loro-repo-engine` / `flock-rs` / `loro` adapter implementations (`LoroEngineHub`, `RepoEngineClient`, `ExecutionIntentAuthority`, `FlockProjectStore`, `EngineScheduleRepo`, `RoostHistoryStore`, `data_plane`, `session_loro`, `session_read`, `agent_store`, and `workspace_bundle`).
- `crates/backend` (`lody-backend`) — Connected and self-hosted implementations (`BackendProfile` auto-discovery, OIDC/CA, negotiated upload, artifact registry, SCM/tunnel, E2EE ledger/custody, Iroh).
- `crates/scripted-acp` (`lody-scripted-acp`) — Pure-Rust deterministic `ACP over stdio` agent double with explicit file barriers.
- `crates/conformance` (`lody-conformance`) — Black-box business behavior harness for single-target runs, A/B baseline-vs-candidate comparison, and shared-directory handoff in both directions.

## Lody Next

The [Next protocol](crates/lody-app-protocol/src/next.rs) connects [`lody-client-sdk`](crates/lody-client-sdk/src/lib.rs) (per-window call IDs, displayed pages, UTF-8 patches, acks, refresh, clear) and [`lody-app-service`](crates/lody-app-service/src/lib.rs) (authorization, subscriptions, flow control, [input recovery](crates/lody-app-service/src/delivery.rs)). One connection serves each authenticated window generation; retiring the old channel precedes the next, failed observations drop projections, and `RefreshError::Invalidated` broadcasts over reserved control capacity. History windows open with `Window::tail(30, 32768)` via `Connection::observe` or `Connection::read` with query- and budget-pinned cursors; the [local adapter](crates/lody-app-service/src/history.rs) seeks in scan order and returns display order without a total count. The [Wasm binding](crates/lody-next-wasm/src/lib.rs) runs the SDK in each renderer while the [native host](bins/lody-app-server/src/next/mod.rs) runs the service over authenticated `UiClient`. See the [architecture proposal](../../.agents/notes/proposed/architecture/2026-12-30-lody-next-architecture.md) ([中文](../../.agents/notes/proposed/architecture/2026-12-30-lody-next-architecture.zh.md)) and [A2 inventory](A2-INTEROP-INVENTORY.md).

Both local CLIs can read a running Rust daemon with `session history <id> --workspace local --limit 50 --json` (pass `nextCursor` as `--cursor` while `hasMore` is true, keep cursors session-scoped, use `--all` separately for bounded full reads).

From the repository root with workspace dependencies, matching `wasm-bindgen` CLI and Playwright Chromium (or `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`) installed, run the portable synthetic-storage check:

```sh
rustup target add wasm32-unknown-unknown
cargo test --locked --manifest-path apps/cli-rs/Cargo.toml -p lody-app-protocol -p lody-client-sdk -p lody-app-service -p lody-arch-check
node apps/cli-rs/scripts/check-next-parity.mjs
```

Use `--quick` for iteration (reuses `apps/cli-rs/target/next-quick`); keep Cargo target/build directories private per worktree and share only the compiler cache. The [trace example](crates/lody-app-service/examples/next_trace.rs) runs natively and as Wasm in offline Chromium; changes to either side should also cover [history](crates/lody-app-service/tests/history.rs) and [delivery](crates/lody-app-service/src/delivery/tests.rs) failure recovery.

### Local Desktop (`desktop-next`)

The parallel `LODY_NEXT=1` renderer shell (`apps/electron/src/renderer/src/next/`) has been retired. Run `bash apps/cli-rs/scripts/check-main-desktop-canonical.sh` from the repository root (Xvfb on headless Linux) to build the canonical app server, CLI, scripted ACP agent, Wasm client, and standard `main.tsx` Electron E2E bundle. Run `bash apps/cli-rs/scripts/check-next-handoff.sh` separately for shared-directory handoff.

- **Boundary and authorization**: Requires an isolated, non-default local plaintext `$LODY_DATA_DIR` (`isolated_local_dir` in [mod.rs](bins/lody-app-server/src/next/mod.rs), rejecting default Local/Cloud profiles and symlinks). Owner, workspace and machine derive exclusively from the active daemon on `UiClient`; every handler rechecks `Host::verify()` and visibility, never accepting executables, env vars, raw secrets or disk paths from the renderer. Ordinary profiles, encrypted workspaces, external plugin hosts/installation and remote push registration remain out of scope (daemon notification previews stay under [Notification previews](#notification-previews)).
- **Implemented local scope** (experimental; not full migration parity):
  - **Read-only legacy Loro history**: explicit `historyBackend: "loro"` sessions owned by the local plaintext user appear with `readOnly: true` via `visible_history` (`local_roost.rs`) for history/header reads only (missing/unknown backends, fences, private and cross-owner rows stay rejected); `visible` stays strictly `"roost"`-only, so sends, stops, queue edits and other writes remain unsupported. Windows ([docs.rs](crates/lody-client/src/desktop_workspace/docs.rs)) cap at `64` rows and `512 KiB` (trims overshoot, rejects an oversized first row with `next_loro_history_budget_exceeded`, checks `expected_room_tx_id`), use `Anchor::Loro(u64)` cursors and reject `Position::Anchor(_)`; truncated rows expand bodies on demand via host-only `LoroBodyHint` pointers (`(room_tx_id, idx)`, no cached body text, still bounded by `512 KiB`), and `blocks.rs` serves allowlisted, paginated read-only thought/tool blocks on demand without raw inputs/outputs, tokens or paths; `docs_history_watch.rs` provides coalesced path-only wakeups after a `Snapshot` baseline and stops on close/access change.
  - **Conversations, auto-read, child sessions and approvals**: session management, organize (`markUnread` incl. quiet-session `unreadMessageAt` lifts, `<= 20`-item batch incl. visible non-read-only checkbox selection frozen by ID, `<= 64`-item read-only related lookup; no fabricated tags/favorites/pin sections), queue/steer/edit (`editStart`/`editSave`/`editCancel`), `send`/`queue`/`interruptAndSend` with `nextPending` frozen-ID tracking (no plaintext or auto-retry; `dismiss` keeps bounded anti-replay tombstones), edit-and-resend (`nextRewrite`), per-connection memory drafts, on-demand paginated blocks, goals, bounded in-session search (`<= 8` windows, `<= 50` hits, `32 KiB`; no secondary DB or full-history scan), and read-only proposals (`decide` returns `Unsupported`). Auto-read (`auto-read.ts`) runs only while connected, visible, focused, idle and tail-visible with no open modals/popovers, errors, stale pages, or pending sends/edits, with per-window suppression. Child sessions/delegations use point Meta lookups and the requester-private SQLite cursor index (`relations.rs`); fork/parent edits fail closed on unsupported creation (`branch.rs`). Live approvals (`interaction.rs`, plus an inline card in active `waiting_permission` sessions) bind to session/turn/tool/request/generation (no separate `ask_user` protocol). Targeted terminate (`terminate.rs`) requires the exact observed `(runtimeId, agentInstanceId, activeTurnId)` snapshot (explicit `null` when idle).
  - **Attachments, assets and Today**: chunked staging (`attachments.rs`: `32 KiB` chunks, `64` originals/session, `4 MiB` manifest) promotes only on explicit `Submit` and never auto-offers on reopen. Indeterminate `begin` replies retain the `inputId` and files without auto-retry; `Resume` checks `status` first and replays `begin` with the same `inputId` only on confirmed `stale`. Only unsubmitted drafts and resolved/dismissed entries expire after `7 d`; unconfirmed submitted originals survive expiry and fail closed if `prepared` metadata is missing. Assets (`assets.rs`) stay read-only/local. Today (`doc.rs`, `doc_receipts.rs`) scopes edit tickets to the window with ID-only receipt journals and no auto-resubmit.
  - **Config, rename, workflows, Bots and repo**:
    - Composer (`composer.rs`: revision CAS; unconfirmed originals stay in `next-originals`/`next-pending`), bounded model/option paging (`composer-model.ts`: `20`/page, `32`-cursor history), typed preferences (`preferences.rs`), user catalog (`catalog.rs`), and redacted agent/provider setup (`agents.rs`, `provider.rs`: bundled `codex`/`kimi`/`grok` only).
    - Local plaintext owner `rename` routes to internal `agent_store.rs` `_rename` (`<= 128` UTF-8 bytes, no control chars, `expectedRevision >= 1`) without expanding public `machine/agent-config`. An actual rename updates only `name` + `revision` and **clears `setup_revisions[id]`** (ending the setup window so null-revision saves can no longer overwrite it); same-name no-ops leave revision and marker intact. Preserves sensitive `env`, `customAcp`, `options`, `limits`, `runtimeOverrides`, timestamps, unknown fields, and `rateLimit` rows; rejects missing/deleted/other-machine/`providerSetup`/`pending_review`, and nests `{ _rename, result }` inside `Receipt.result` for Node Zod compatibility (idempotent across reopen, `conflict` on mismatch/cross-action reuse).
    - Read-only Bots (`bots.rs`), role/prompt/schedule workflows (`workflow.rs`: no recipe preview/install), CAS schedules (`schedule.rs`), safe local Git (`repository.rs`), project picker (`projects.rs`, `project_dialog.rs`) with `@` suggestions, local PTY (`terminal.rs`), inbox (`inbox.rs`), and allowlisted diagnostics (`diagnostics.rs`).
    - Code Collab v3 (`files.rs`, `diff.rs`, `save.rs`): directory/search paging (`32`/page, `32`-cursor history, mixed-revision/cycle rejection, `complete`/`partial`/`limited` coverage), `32 KiB` read pages (`24 KiB` inline budget), read-only `32 KiB` UTF-8 offset windows for `> 10 MiB` files (`requireDigest: false`), read-only lock on `mixed_eol`/integrity errors, and `saveId`-tracked staged saves preserving drafts on `unknown`.
    - Session automation (`automation.rs`, `automation_settings.rs`, `delivery_runner.rs`): paginated SQLite run history (`20` default, `50` max), sanitized wait inspection/CAS cancel (`expectedState`, `expectedUpdatedAt`, optional `expectedInvocationId`), per-session settings (`<= 32` entries), and **only two** boolean flags (`recoverCapacity`, `archiveAfterMerge`) checked with **both `expected` and `expectedRevision`** CAS (rejects `MAX_SAFE_REVISION`), re-verifying live owner/storage/`visible` (write) or `visible_history` (read) policy.
    - Stop/steer outcome inspection (`roost_steer.rs`): `inspect_roost_existing_steer_outcome_sync` runs inside `spawn_blocking` (no async lock held across reads), checks Meta `steerOperationLedger` first (skipping Roost on hit), and point-reads `roost_read_raw_entry` (falling back to a full scan only on a non-user ID collision).
    - Local deep links (`app.nextSessionTarget`) carry no raw URLs or authority; the host rechecks owner, workspace, and `Query::Session`.
- **Managed host lifecycle and shared bindings (partial)**: The spawning Electron main process can opt into `desktop-next-host-v1` on `DesktopHost` for `agent/{status,start,stop,restart}` ([agent_control.rs](bins/lody-app-server/src/agent_control.rs): no force flag; active turns block stop/restart) and `runtime/{networkChanged,suspend,resume,trimMemory}` ([host_lifecycle.rs](bins/lody-app-server/src/host_lifecycle.rs): suspend requires local mode, disabled Agent, no attached workspace and no observers; reconnect runs `runtime/resume` before `daemon/start`; network samples Electron `net.online` on bind/focus/wake; trim reacts to explicit OOM/eviction events and reports `trimmedBytes: 0`). Shared bindings in [`lody-client-sdk`](crates/lody-client-sdk/src/window.rs) and [`lody-mobile-uniffi`](crates/lody-mobile-uniffi/src/next.rs) expose generation-scoped directory/history handles only; standalone `transport.rs` and unwired plugin pilot primitives (`plugin.rs`, `plugin_tools.rs`: trusted packages only, no external install) do not replace the default production entry.
- **Incremental list, SDK deltas, cold tail and catch-up**: Shared owner-scoped [session catalog](bins/lody-app-server/src/next/list.rs) (`4,096`-session delta log, 40-row pages, `FacetIndex` for project/`unreadOnly`/status/archived, and `{ unread, waiting }` badge aggregation across child sessions with `waiting` precedence); cold build performs one Meta `session-*` scan (pre-seeding the default view), and delta-log wrap triggers rebuild only on `badge()` / `children_page(after=None)` / `page(seek=None)` while cursor seeks return `Stale`. Streaming history uses validated `Delivery::Append` deltas (mismatches raise `gap` and close the watch). Initial history sources differ and are not uniformly zero-scan: [cold tail](crates/lody-client/src/desktop_workspace/roost_cold.rs) serves only the initial reverse page via `ReadMode::LocalOnly` with `partial: true` (patches/supersessions/duplicates beyond `512` raw rows stay unseen until catch-up); non-tail cursor paging runs bounded segmented catch-up ([roost_next.rs](crates/lody-client/src/desktop_workspace/roost_next.rs): `<= 8` steps × `512` events, `~6 s` budget), preserves `lody_mc_supp_v1`, and leaves `rebuilding` set if interrupted; legacy Loro reads bounded windows (`<= 64` rows, `512 KiB`). Renderer retains up to three 24-row pages (`128 MiB` CDP trial budget, excluding RSS); per-connection drafts/saves clear on disconnect, and Next-only files stay under `<data_dir>/next-{pending,composer,originals}/v1/` without schema changes. Checks: [main-desktop-canonical.spec.ts](../electron/e2e/main-desktop-canonical.spec.ts), [assembled_stack.rs](bins/lody-app-server/tests/app_server_e2e/assembled_stack.rs), and [next-node-handoff.mts](parity-e2e/next-node-handoff.mts) (`phase2-loro-preview` exercises read-only legacy Loro visibility, paging and rejected writes).

### Cloud Desktop (`connected`)

Opt-in cloud workspace access behind `desktop-next` + `connected` Cargo features via `nextCloud` (`UiClient` only; default and local Next builds reject it). Covers directory browsing, plaintext/encrypted Roost history reads, personal device pairing, plaintext session creation, and single-turn text send/stop/receipt checks.

- **Auth and isolation**: Requires a live Better Auth personal host session; Rust exchanges it for short-lived Convex JWTs without forwarding cookies or exposing tokens, cookies, or local paths to the renderer. Each window holds its own `scopeId`; sign-out, preemption, epoch change, or revocation cancels active requests and clears window state.
- **Billing, account and limits**: Pre-send/create entitlement checks query `billing:getWorkspaceBillingEntitlement` and fail closed on `null`, malformed payloads, `checkoutPending`, or identity mismatch. No auto-retry or cancel-marker fallback; send/create evidence stays process-local (restart reports `unknown`). Read-only account queries (`cloud_account.rs`: profile, entitlement, usage with masked email only and no raw IDs, tokens, cookies, profile URLs or other-member usage) exclude governance, checkout/billing mutations, push, and generic objects.
- **Verify** (loopback fixtures only; do not use real accounts): `cargo test --locked --manifest-path apps/cli-rs/Cargo.toml -p lody-backend control_backend::tests`.
- **Cloud self-test launcher (`start-cloud-next-selftest.sh`)**: Run `bash apps/cli-rs/scripts/start-cloud-next-selftest.sh` with the four cloud endpoint variables in the environment or an uncommitted `.lody-cloud-selftest.env` / `$HOME/.config/lody/cloud-next-selftest.env`. The launcher defaults to `LODY_SELFTEST_PROFILE=release` (optimized `lody`, `lody-app-server` with `desktop-next,connected` and no `dev-custody`, and release `lody-next-wasm`); pass `LODY_SELFTEST_PROFILE=debug` for faster incremental Rust rebuilds. Artifacts are stamped in `apps/electron/.cache/cloud-next-selftest-profile.json`, so `LODY_SKIP_BUILD=1` verifies the profile and digests instead of mixing debug and release outputs. To upgrade an existing self-test checkout without clearing its isolated data/profile directories, pull the new commit and re-run `bash apps/cli-rs/scripts/start-cloud-next-selftest.sh` without `LODY_SKIP_BUILD=1`.
- **Links**: [cloud.rs](bins/lody-app-server/src/next/cloud.rs) · [cloud_port.rs](bins/lody-app-server/src/next/cloud_port.rs) · [cloud_pairing.rs](bins/lody-app-server/src/next/cloud_pairing.rs) · [cloud_send.rs](bins/lody-app-server/src/next/cloud_send.rs) · [cloud_create.rs](bins/lody-app-server/src/next/cloud_create.rs) · [Electron guide](../electron/README.md#canonical-desktop-renderer).

## Agent session identity

User ACP launches follow the [CLI session identity contract](../cli/README.md#agent-session-identity).
The runtime sets the Lody Session and workspace owner after merging launch environments.
A Tab keeps its own Session id and uses its parent as workspace owner. The adapter's
ACP id is for protocol calls such as resume and fork. Title generation runs separately.

## Steer history

A running turn can accept multiple Steers. Each accepted input keeps its own
user turn ID while the latest input owns the active invocation. The runtime
tracks the IDs accepted in that generation and writes their terminal status
to Loro or Roost before publishing the last input's completion pointer. An
unrelated queued or unconfirmed input stays outside that set. The mobile
[self-host diagnostic](../mobile/ios/apps/ios/verification/e2e/README.md#message-recovery)
checks both histories against a real daemon and scripted ACP.

## Notification previews

For plaintext workspaces, the [notification dispatcher](crates/runtime/src/notifications.rs)
reads only the completed assistant entry. In a Bot conversation the preview uses
the last nonempty `bot_message` body. Ordinary conversations use top-level `text`.
[Reply selection](../../.agents/notes/implemented/feature/2026-10-23-notification-reply-preview.md)
is independent of notification eligibility.

## Code Collab v3

Electron probes `code-collab/v3-context` over authenticated local IPC. The Rust
daemon advertises Browse and DiffList independently. `v3-query` pages directory
entries, search hits and path checks. `v3-diff` pages current or retained Turn
metadata. Both cap the complete request and response at 262,144 bytes each.
Continuation and replay recheck access to the session and registered root.
An expired Turn cannot substitute a comparison with current disk contents.

Local Files and Diff use verified references, optional inline content and
independently encoded blocks of up to 64 KiB. A completed range ends even if
the file continues. An omitted inline range requests the first block.
Local Save requires a working receipt store. Small edits use a single conditional
write. Larger edits stage blocks under a save ID before committing. A lost reply
is resolved by querying that ID. Conflicts return metadata and an optional read
handle while the client keeps its draft.

These requests do not start watches or publish FI or FIS. Turn settlement
refreshes owner and member statistics with a conditional Meta write. The
ordinary Streams read adapter is enabled by default on connected Rust hosts.
Set `LODY_CODE_COLLAB_V3_STREAMS_READ=0` to disable it. Only an unset value
or an explicit `1` enables it. It requires an HTTPS grant
verifier and successful registration of the current capability
snapshot. Older backends can still register the machine without v3.
The host verifies each signed RPC locally and checks the target and parent
Sessions. Concurrent reads share the backend decision for the same identity
and Session. Authorization expires at the backend deadline, within two minutes.
The response uses a secret shared by the broker with the requesting device
and target host over HTTPS. AES-GCM binds the result to the exact signed
request. The public Session-derived key wraps read requests. Ordinary workspace
stream readers can observe read parameters.
No revocation subscription is required. Known local revocation and archival
still stop delivery immediately.

Ordinary remote saves default on for connected Rust hosts with reads enabled.
Set `LODY_CODE_COLLAB_V3_STREAMS_SAVE=0` on the host to disable saves alone.
Only an unset value or exactly `1` enables saves. Disabling reads also disables
saves. Restart the daemon after changing either setting. Saves require a working
receipt ledger and successful registration of the Save capability. Hosts retry
read-only registration when a backend rejects Save.
Only a non-guest machine owner with a separate write grant can save. The
client encrypts each save payload with a machine key derived for this request
and signs the ciphertext. The Host caches read and write grants separately,
checks the device proof for every operation and rechecks access before
replacement. On a lost reply, query the original save ID before retrying.
If the outcome is unknown, preserve the draft.

An active encrypted RPC worker advertises Browse, Files, DiffList and Diff
in encrypted machine metadata. These hints select a protocol. The host verifies the signed
request, current device and grants on every call. Browse and Files are reserved for
the machine owner; that guarantee does not cover this daemon yet, and the rule remains its
requirement. Session read access covers retained turn diffs and current diffs on
session-exclusive roots. Shared roots also require machine read access for
current diffs. Each request and reply fits one frame, including the hex-encoded
JSON envelope within 256 KiB. A continuation rechecks the caller, root and
underlying comparison before returning blocks.

The worker advertises Save when the execution journal and receipt ledger are ready. Each
owner-only save operation uses a signed, encrypted Feature RPC with its own
execution claim. Upload blocks stay in memory until commit or expiry. The
daemon rechecks access and the target under the replacement lock. If a reply
is lost, query the original save ID. See the [protocol](../../specs/code-collab-v3.md).

### Native mobile reads

For ordinary workspaces, the Rust mobile client checks the authenticated
machine directory for a unique owner entry with read capabilities. It shares
that result across machines and pages for up to two minutes within one
workspace and login. It signs each request with an ephemeral device key and
accepts only a reply bound to the signature and target machine. Switching
workspaces or accounts discards the cached directory and credentials.

The client uses the signed E2EE read methods when both the
machine and the active encrypted worker advertise the matching version.
`listDir` and `workspaceChanges` accept a limit of 1–128 entries. Follow
`nextCursor` even on an empty page. A `limited` result cannot establish a
complete total. A stale cursor requires reopening the first page.

`fileDiff` and `turnDiff` return appendable UTF-8 windows for each side.
The client verifies v3 block digests and checks each completed side.
`readFile` never reports a prefix as a complete file. Larger previews use
`readFileChunk` with the same revision. For hosts with only DiffBlobs v1,
the client reads the selected file in 64 KiB ranges and verifies a whole
side before display, with a 1 MiB limit per side. Legacy methods remain
available on older hosts. Verification failures never select a weaker
protocol. These reads do not subscribe to file-index streams.

## Single-file CLI and Web preview

After installing the workspace dependencies and initializing the ACP submodules,
run `pnpm --dir apps/cli run build:rust` from the repository root. Ship only
`apps/cli-rs/target/release/lody` (`lody.exe` on Windows). The build prepares
adapters, then compresses and embeds the JavaScript payloads. For a local-only
build run `pnpm --dir apps/cli run build:rust-assets` first and build the Rust
binary with `--features embedded-js` alone. Cargo-only developer builds can omit
this feature and retain the external adapter layout.

Release packaging (`apps/electron/scripts/rust-cli-packaging.mjs`) builds Linux
binaries with `cargo zigbuild --target <triple>.2.28`, so they load on glibc 2.28
hosts such as Debian 10, RHEL 8 and Ubuntu 20.04. A plain `cargo build` on a new
distribution links that host's newer glibc symbols (GLIBC_2.38 on Ubuntu 24.04).
Packaging fails when `readelf` reports a required GLIBC or GLIBCXX version above
the floor. CI installs the pinned zig toolchain from
`apps/electron/scripts/linux-zig-toolchain.txt`.

On first use, Preview and Node-based built-ins share one verified Node distribution
under `$LODY_DATA_DIR/runtimes/node/<archive-sha256>`. No system Node, TypeScript or
npm is required. The host needs tar and initial download access. The public channel
falls back to the pinned upstream Node distribution. A configured mirror must serve
`/api/runtimes/node/<version>/<archive>`. Cached runtimes are reusable across daemon
upgrades. Embedded JS unpacks into a separate content-addressed directory.
DeepSeek, MiniMax and Sorbet may also need npm registry access on first launch.
Sorbet on Linux also needs a working OS sandbox with bubblewrap, socat and
ripgrep. Provider sign-in and model configuration are still separate.

The preview worker starts on demand and exits when idle. No Node daemon or Node
MCP server is required.

Rust handles session access, local IPC, ordinary workspace RPC and Loro updates.
The worker uses the CLI PreviewService for loopback probes, the authenticated
local proxy and Quick Tunnels. Remote process termination and encrypted workspace
preview control are outside this integration. Without the worker bundle, the
standalone binary retains the legacy local candidate interface.

## Queued turns and Stop

`lody session chat <sessionId> --delivery-mode queue --prompt-file - --json`
reads a UTF-8 prompt from standard input. Both CLIs resolve an existing session
before admission. The `local` selector searches local workspaces only. Each lookup
uses the account bound to that workspace. Only a missing Session permits trying
the next workspace. A queued input keeps its `userTurnId` in history while the
current turn runs. The editable draft queue can therefore be empty.

`lody session history <sessionId> --all --json` reads the complete visible
transcript in one authorized snapshot. The default is the latest 50 entries.
Use `--limit` for a different count. MCP callers retain their token and page limits.

The first `session/dispatch-turn` request can arrive before or after its Loro
queue row. Once the daemon sees that row, the request only wakes the queue.
The stored message supplies the content. Withdrawing it also retires its pending
request, so a retry cannot submit the original text.

A legacy plaintext `session/steer` can reach the Rust host before its history
row. Loro and Roost share the Session lock and record the attempt in
`steerOperationLedger` before calling the Agent. New receipts bind the verified
sender, input and target. A matching retry reuses an applied result or an
explicit refusal. After a refusal the Loro client must publish the follow-up
before recovery can show it as queued. The Roost host owns that step. A
conflicting retry or an uncertain delivery stays unresolved. History dispatch
and queue promotion both honor `steerTurnStatuses` when a late row arrives.

A workspace scan can finish after a newly created Session accepts input.
Before releasing a missing Session, the daemon reads its current Meta entry.
A live Session on this machine goes through the usual account and dispatch
checks. An account change still retires the previous owner's work.

After Stop, a request may promote only its own unpaused, unedited row at the
front of the ready queue. The daemon checks the turn ID while holding the session
document lock. If the row disappeared, the next draft stays in place. Natural
completion can still advance to the next ready message.

### Versioned queue operations

A plaintext Rust Session owner advertises `sessionQueueOperations: 1`. A supporting
client sends [queue operations](../../packages/shared/src/session-queue.ts) through
`session/queue-operation`. The host verifies the caller, workspace, Session, machine
and history backend. The Session document lock orders changes at that owner. This
requires one active owner. It provides no cross-machine lease during reassignment.

An owner also advertising `sessionInputOwnership: 1` accepts direct sends and
Steers as `dispatch` operations. The client saves the resolved input, original
assistant (when steering), route and operation ID before submitting. The host
stores the revision and claim together. A repeated storage request with the same
ID and body returns its decision. A conflicting request cannot take it over.
Once claimed, the owner resumes from document sync or startup even if the caller
never sees the receipt. No second execution RPC is required.

The mobile SDK advertises `sessionInputProtocol: 1` through local runtime
capabilities. This lets a native client distinguish a library that understands
frozen requests from one that would ignore the extra fields. The target
machine must independently advertise the relevant operation. The WebViews
and desktop use the [shared decoder](../../packages/shared/src/session-input-delivery.ts).
Rust [projects the same decisions](crates/lody-mobile-projection/src/session_input.rs)
from both history backends. The projection depends only on the pure
[port types](crates/ports/src/input_queue.rs) within the workspace. Its validated
receipt reader checks the same claim, head and delivery for display and recovery.
The [shared events](../../packages/shared/src/session-input-vectors.json)
exercise missing, partial and late evidence, including a reply before the claim.
The SDK and WebViews also verify the full frozen request on a repair.

The host stores complete revisions in `inputQueue`, separate from legacy `mq`.
`inputQueueHeads` selects the latest decision for each input. Editing with a lease
compares the revision supplied by the client. Changing the input or pausing it
issues a fresh revision, even if the user restores an earlier value. Before
sending a dispatch or enqueue operation, clients persist the complete request
and revision locally. After a lost reply they inspect that operation and can
resubmit the identical request if the host has no record of it. Older clients
left only a route marker in `inputQueueOffers`. For these markers, `resolveEnqueue`
can find the recorded input or reserve the unused ID against a late delivery.

`inputQueueReceipts` binds each operation ID to a request fingerprint. A consumer
claims one revision through `inputQueueClaims` in the same durable commit as its
receipt. Automatic and manual delivery share the following checkpoints.

| Checkpoint | Evidence and recovery |
| --- | --- |
| `claimed` | The source remains recoverable. Only the recorded winner can advance. |
| `history_accepted` | The destination matches the stored revision, user, timestamp, ordered blocks and resolved prompt. A Roost append can precede this checkpoint. |
| `request_published` | Ordinary delivery conditionally publishes `queueActivation` with the operation, input and revision IDs. A Steer request names the original assistant. |
| `queue_consumed` | The matching source has left the queue. Its receipt now tracks execution separately from storage. |

If a Steer wins a queue revision, a concurrent Send can settle only when that
Steer reaches a terminal outcome. The original target stays attached to the
winning operation. A different target or a newer revision cannot settle it.

The activation check reads the Session's base object and its per-field overrides
in one conditional read set. Mobile can create the entire Session in the base
object. A concurrent field change must invalidate the same check.

The host binds the input to an assistant in `inputExecutions`. Steers also
bind the active generation. Preparation can outlive the host's assignment.
Inside the provider worker, after the last wait, the runner checks the stored
binding, history fingerprint, current owner, cancellation and active turn again.
A verified Stop can settle without a call. An unverifiable binding withholds
the call and leaves recovery to the owner. The check cannot recall an external
call that has already started.

On restart `inputSubmissions` identifies interrupted work. A bound call with no result stays unknown. On Roost the owner looks up
the submitted user entry even if a finished reply is newer. That reply alone
cannot settle the submission. A lost reply or a later turn
cannot authorize another call. An unbound Steer could not have reached the Agent.

Only proven non-application permits one ordinary follow-up. The first cancellation
policy controls this decision. Stop allows it. Edit & Resend preserves the input.
The decision activates that revision even if a newer pointer exists. Applied
Steers inherit the terminal result of their execution, including when a verdict
arrives after the run ends. A canceled or failed start closes its input even
when no Agent call took place. Other inputs keep their own outcomes.

A paused source maps once to `queue-resend:<inputId>`. Legacy writers keep their
own queue. The daemon skips copies of reserved IDs there. A change of owner,
a conflicting body or an unavailable capability leaves the handoff unresolved.
Encrypted workspaces continue to use their signed path.

#### Upgrade and rollback

Upgrade readers first, then the Session owner. Enable a writer only when its
runtime and the owner both support the chosen operation. Losing either
capability leaves an existing request frozen. Restore support before repairing
the original operation. A release of a mobile SDK is separate from updating
the protocol sources.

Check the history format separately. Roost readers limited to wire v1 can
retain earlier messages while rejecting wire v2 updates. Upgrade those
readers before enabling v2 writes. On upgrade, [discard stale download
positions](../../packages/shared/src/roost-download-state.ts) and read the
stream again. Rolling back to a v1 reader can leave its view incomplete.

The [Roost interop driver](crates/engine/tests/fixtures/ts_3878436b5_roost_interop.mjs)
takes `--roundtrip --ts-dir <installed-3878436b5-checkout>`. It uses the
pinned CLI to write the original history, Rust to extend it, and the pinned
reader to verify rejection of newer batches. The current CLI then reopens
that reader's database, replays all batches and checks the visible history,
receipts and sealed turns against fresh Node and native readers.

Older daemons can execute `latestUserMsgId` or synthesize a continuation from
`processingUserMsgId`. Owned sends leave these legacy fields alone. They keep
the history row `prepared` or `pending_apply` while the owner records progress
in its receipt and `processingOwnedInputId`. Before advancing the completion
watermark, the host remembers an already handled legacy activation in
`settledActivationUserMsgId`.

A Session queue head can arrive before its wake-up timestamp. Meta can also
arrive before the head. Either record reserves both the original and paused
resend IDs against legacy dispatch and status repair. If history arrives
first, the daemons check the revision on the full entry. None of these
signals alone authorizes a fresh claim, a negative receipt or execution.
An older client can continue independent legacy work. Its view can omit
frozen inputs until the supporting reader returns.

The [runtime tests](crates/runtime/tests/assumptions/input_delivery.rs) exit a
child process at each handoff, during ordinary and Steer calls, after application
and after settlement. They reopen its stores and check Agent calls, retained
revisions and subsequent work on each backend. [Queue tests](crates/engine/src/session_loro/input_queue.rs)
and the [TypeScript watcher](../cli/tests/session-dispatch-watcher.test.ts)
also cover early markers and late legacy rows. These tests model process loss.
They cannot establish power-loss behavior of a device or exactly-once effects
at an external provider.

For legacy `mq`, both daemons pin the same source fingerprint in
[`queuePromotionLedger`](../cli/src/session/README.md#queue-promotion). A daemon
that takes over an interrupted promotion keeps a changed row. If an activation
receipt arrives before history, it waits for the user entry. Older receipts
without a fingerprint cannot prove which edit the earlier daemon observed.

## Returning to the TypeScript daemon

In ordinary workspaces, the Rust daemon records each successfully answered human
input in the same machine's `operations.sqlite3` before publishing idle. The
TypeScript daemon checks `inbox_inputs.finished` even when a pending history row
syncs before its reply and a newer turn has replaced `lastHandledUserMsgId`.
The same transaction records a normal release for the Rust assistant ID in
`inbox_releases`. This lets [Node reconcile partial history](../cli/src/session/README.md#rust-completion-receipts)
without treating an answer as an interruption. Older Node versions enforce the
input fence but may still report a failed send. Neither record contains a prompt
or starts work.

## Pairing and starting an encrypted-workspace machine

`lody pair --offer <token> --start` pairs this machine to an encrypted workspace and then
starts the daemon detached for the paired workspace, the same as
`lody daemon start --paired-workspace <reference>`. The daemon starts even when the receipt
reports that the workspace key is not installed yet: the daemon's periodic sync is what
receives the key once a desktop delivers it. If pairing succeeds but the daemon does not
start, the receipt is still printed (`daemonStarted: false` with `--json`), the error goes to
stderr, and the exit code is non-zero. Only the `lody` binary honors `--start`. After a reboot
run `lody daemon start`; nothing starts the daemon at boot.

Approving Rust on the same machine replaces the TS device authorization. Before claiming
an offer with TS custody present, Rust requires the session-matched response to
`POST /api/e2ee/machine-pairing/describe` to carry
`X-Lody-E2EE-Content-Bucket: lody-ec`. The relay must derive this header from the
workspace's actual encrypted content grant configuration. Keep the v2 JSON unchanged.
A different bucket stops pairing even on a new machine. An absent header still allows
a fresh installation without TS custody.

For `e2ee_pairing_storage_incompatible` or `e2ee_pairing_storage_unconfirmed`, keep
the existing profile and run `lody start --paired-workspace <account/workspace>`
with the original TS CLI. No new approval is needed for an active TS device. Changing
the server bucket does not move history. After a compatible upgrade Rust keeps the TS
activation, device, signed routing record and matching binding intact. Alongside TS
custody, local pairing writes `rust-activation.json` and remote pairing writes
`rust-remote-bootstrap.json`. Rust records the pairing source in its device index
so a TS routing record cannot redirect a local restart. Remote restart requires
the Rust device's signed record. Older indexes select remote verification when a
routing record exists and otherwise require a matching local `activation.json`. Returning to TS
after replacement requires new approval. See the [pairing decision](../../.agents/notes/implemented/feature/2026-10-27-e2ee-remote-machine-pairing.md#rust-cli-upgrades).

After a rotation, the paired daemon can receive its encrypted key directly from the
verified publication's staged group, even if the publisher closes before mailbox
delivery. The normal mailbox remains available when staging fails or the machine
joined later. In `lody doctor --daemon --json`, `currentKeyPending` indicates
that the active key is missing. During write grace, `allowsWrites` can be true
while messages encrypted with the new key still await delivery. The daemon retries
automatically.

Internal testers install the nightly single-file binary on macOS or Linux with
`curl -fsSL <installer url> | sh -s -- --channel nightly --runtime rust [--e2ee-offer <token>]`
(see [SEA.md](../cli/SEA.md#experimental-rust-daemon)). A standalone install has no deployment
environment, so release builds set `LODY_BUILD_PLATFORM`, `LODY_BUILD_AUTH_URL`,
`LODY_BUILD_AUTH_SITE_URL` and `LODY_BUILD_SERVER_URL` at compile time. `lody-env` applies them
only to variables the environment leaves unset; an ordinary build sets none of them.

## GitHub session worktrees

The connected daemon checks the workspace repository catalog before preparing a
missing checkout on the execution machine. For an enabled private repository,
the cloud adapter requests a repository credential with the workspace CLI login.
Git receives a URL-scoped authorization header only for clone, fetch and default
branch discovery. The credential is never saved in the remote URL or Git config.
If authorization fails, check the workspace GitHub App's repository access.
Public repositories continue to use non-interactive host Git. Each new session gets its own branch based on the requested remote
branch. Reopening an existing checkout preserves local edits without fetching.
If only the checkout was removed, recovery uses the recorded branch and fails
when it is gone instead of silently starting over.

## Managed cloud schedules

The daemon reads `LODY_MACHINE_HOST_TYPE` at startup. The exact value `cloud`
after trimming whitespace publishes a managed machine in workspace metadata.
All other values publish a user machine, including when `LODY_PLATFORM=cloud`
selects the connected backend.

Only set this on a platform-provisioned host. Scheduled wake needs a backend
alarm for that machine and a workspace service identity for execution. A
personal CLI login on a Tonbo VM cannot supply that identity.

## Experimental cloud provider management

The connected daemon publishes resource samples in machine presence and handles
ordinary workspace requests for machine status, Agent configuration, built-in
runtime installation, capability refresh and sign-in. The local build does not
start this listener. Sign-in may still require the provider CLI on the host.

Use an isolated test account and data directory. Run one owner per data directory.
Ordinary workspaces share TypeScript v1 files under `agent-configs/` and import
older Rust files from `loro/` on first use.

Encrypted workspaces keep a separate file under `agent-configs/encrypted/` for
each workspace, genesis, machine and machine device identity. Restarting with
the same identity retains its settings. Pairing a new identity starts without
the previous device's custom Agents or execution approvals. Older Rust files
have no device binding. Even on the same machine, upgrading leaves those files
untouched and requires setting up custom Agents and approvals again.

Background setup keeps launch settings private and publishes the display
projection after verification. Per-account isolation is not implemented. A successful probe
alone does not establish that an Agent can complete a turn.

## Mobile Recovery Vault

The `e2eeRecovery` RPC uses an independent recovery device (R) for each
workspace membership. `vaultSetup` seals the unlocked encrypted workspaces.
With `method: "file"`, save the returned `recoveryFileB64` as decoded, canonical
`vault-v1` bytes. Supplying `newPassword` adds an alternative unlock method for
the same vault. Password-only setup uses `method: "password"`.

For `vaultRestore`, supply the workspace ID and either `fileBase64` or
`password`; without either, the host asks for the vault's passkey. The runtime verifies the package against the signed ledger and
retrieves R's epoch envelope. R signs a fresh personal device admission.
`vaultReplace` with a workspace ID and the current file or password rotates R for
that unlocked workspace within the same vault. It keeps the file and password valid.
`vaultReplace` with `method`, `newPassword` or `compromised`, or without a workspace
ID, replaces the whole account vault. `vaultContinueReplacement` resumes an
interrupted whole-vault replacement and `vaultAbandonReplacement` drops it.

The Convex append uses `signerCredential` for R and `credentialHash` for the
new device. Mailbox fetch uses `credential`. The self-host server keeps a
digest for append retries so it can compare requests without retaining the
signer secret. Never log recovery inputs or file results.

## Mobile device reset after revocation

After a completed wipe, `get_state` reports `phase: "revoked"`. Only on explicit
confirmation, send the E2EE action `reset_revoked_identity` with `confirm: true`,
the pinned `genesisHash` and that state's `persistedRevision` as `expectedRevision`.
Require `supportsRevokedReset` on the state and `identityReset` with a new locked
revision in the reply. Ordinary lock and pending-wipe completion retain revocation.
The old device remains revoked. Request a new pairing code and obtain separate
approval from a current device before opening content.

## Local namespace storage

Following [whitepaper §1.2](../../specs/e2ee/whitepaper.md#12-scope-and-assumptions),
the daemon, app server and mobile client keep local namespace databases in standard
SQLite (`schema_version = 1`), readable by local tools. On first access after unlock,
the engine atomically decrypts legacy `schema_version = 2` files in place using the
original device custody. A missing or incorrect key leaves the file sealed for retry.
Subsequent opens need no storage key. Workspace unlock, device key protection and
encrypted sync still apply.

Older desktop builds could restore the local machine before personal unlock.
On the first writable personal unlock, a cloud workspace with no machine keyring
owner or configured remote can recover when its plaintext Meta contains only the
local machine's existence marker and its plaintext machine document has never
been written. The hub saves the original
Meta snapshot under `loro/pre-pairing-<hex workspace id>-*.flock` before replacing
the placeholders. No archived registers are imported. Additional Meta entries
or edits to the plaintext document leave both rooms intact and block recovery.

## Build and verification

Build and test both default (`local`) and `connected` compositions:

```sh
cargo test --manifest-path apps/cli-rs/Cargo.toml --workspace
cargo test --manifest-path apps/cli-rs/Cargo.toml --workspace --all-features
```

Verify that the default local binaries do not link `lody-backend`:

```sh
cargo tree --manifest-path apps/cli-rs/Cargo.toml -p lody
cargo tree --manifest-path apps/cli-rs/Cargo.toml -p lody --features connected
cargo tree --manifest-path apps/cli-rs/Cargo.toml -p lody-app-server
cargo tree --manifest-path apps/cli-rs/Cargo.toml -p lody-app-server --features connected
```

### Encrypted Roost catch-up

Run `cargo bench --locked --manifest-path apps/cli-rs/Cargo.toml -p lody-app-server --bench roost_decrypt`
on an idle machine. This benchmark creates 2,000 Roost messages and seals each
in a separate content-v1 envelope. The app-server hub already has the workspace
key and has admitted the sender. The timed runs unpack, verify and decrypt the
same envelopes through the serial and batched paths. Each run checks the
plaintext bytes and order. The native keyring shares up to 12 worker threads
across rooms. Private sessions still open both layers one envelope at a time.

The separate empty-replica measurement includes the engine's pull from in-memory
Streams and import into a fresh SQLite store. It also reports the total through
reading all 2,000 messages. Neither measurement includes Electron or a network
round trip. Local messages already in the store do not need a Streams decryption.

## Running conformance checks

Run the business conformance suite against a single CLI target:

```sh
LODY_CONFORMANCE_BIN="node apps/cli/dist/index.js" \
  cargo test --manifest-path apps/cli-rs/Cargo.toml -p lody-conformance
```

Run A/B differential comparison plus shared-data-directory handoff (`baseline -> candidate -> baseline`):

```sh
LODY_CONFORMANCE_BASELINE_BIN="node apps/cli/dist/index.js" \
LODY_CONFORMANCE_CANDIDATE_BIN="apps/cli-rs/target/debug/lody" \
  cargo test --manifest-path apps/cli-rs/Cargo.toml -p lody-conformance
```

### Local history handoff

For a fast Unix run, use `bash apps/cli-rs/scripts/check-next-handoff.sh` in a checkout without whitespace in its path. This rebuilds the Node CLI while Cargo prepares the local CLI and the test harness in separate worktree-local directories. It checks that the named scenario actually ran. Each Cargo process uses up to six jobs by default. On a large host, set `CARGO_BUILD_JOBS` to a per-process budget. The script disables dependency optimizations and debug info for this run.

The script reuses those builds for two Next round trips, first with the [ordinary Rust CLI](parity-e2e/next-legacy-downgrade.mts) and then with the [Node daemon](parity-e2e/next-node-handoff.mts). Each creates a temporary local project and conversation, checks that Next cannot take over a live data directory, and stops the original daemon. Next reads the history and runs a turn. The original daemon then reopens the same directory, verifies the project, identity and messages, and sends another turn.

To run only the Rust-first CLI scenario from the repository root, use absolute paths for both targets. The harness runs in temporary projects. It starts Rust, checks both CLI pagers, opens the same data in Node, continues the conversation in Rust and checks all three turns in Node.

```sh
VITE_LODY_PLATFORM=local LODY_E2E=1 pnpm --dir apps/cli run dev:build
cargo build --locked --manifest-path apps/cli-rs/Cargo.toml -p lody
LODY_CONFORMANCE_BASELINE_BIN="node $PWD/apps/cli/dist-dev/index.js" \
LODY_CONFORMANCE_CANDIDATE_BIN="$PWD/apps/cli-rs/target/debug/lody" \
  cargo test --locked --manifest-path apps/cli-rs/Cargo.toml -p lody-conformance \
  --test conformance rust_first_shared_data_dir_handoff -- --ignored --exact
```

The [Node-first journey](parity-e2e/local-workspace-legacy.e2e.mts) covers Loro and Roost histories, attachments, replaced history, restart after an interrupted reply, and continuation across both engines. Set `LODY_PARITY_LEGACY_NODE_ENTRY` to the absolute path of an earlier build’s `apps/cli/dist-dev/index.js` to create the store with that version and reopen it for another turn after handoff. The current Node daemon must import the Rust changes once before rolling back.
