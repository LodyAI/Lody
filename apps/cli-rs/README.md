# apps/cli-rs

Rust CLI (`lody`), execution daemon (`lodyd`), and black-box business conformance harness defined by [`specs/rust-cli-daemon-architecture.md`](../../specs/rust-cli-daemon-architecture.md).

## Workspace layout

- `bins/lody` — CLI/daemon composition root (`lody`). Default build wires the pure local composition without linking `lody-backend`; `--features connected` links vendor-neutral backend implementations.
- `bins/lody-app-server` — Desktop resident app-server composition root (`lody-app-server`) providing three-role isolation, bidirectional JSON-RPC 2.0 + binary frame routing, and schema codegen. Default build stays local-only; `--features connected` enables optional `lody-backend` integration.
- `crates/env` (`lody-env`) — Single source of truth for all environment variable names (`keys`), proxy and loopback `NO_PROXY` forwarding, `ELECTRON_RUN_AS_NODE` filtering, allowlisted `mcp-stdio` spawn environment construction, and typed process environment loaders (`HostEnv`, `McpStdioEnv`, `ConformanceEnv`), enforced workspace-wide via `clippy.toml`.
- `crates/ports` (`lody-ports`) — Pure port traits and shared domain identifiers (`MachineIdentityPort`, `EnginePort`, `ScheduleRepoPort`, `HistoryPort`, `InboxStorePort`, `ScheduleLedgerPort`, `AutomationStorePort`, `AutomationSandboxPort`, `PrPollerStorePort`, `AcpLauncherPort`, `WorktreePort`, `BackendPort`, `McpServerTransport`, `VerifiedPrincipal` including `AgentSession`).
- `crates/kernel` (`lody-kernel`) — Pure deterministic session, turn, bounded 30s late-stream presence lease, native `sessionActivity`, unified-inbox, 5-field POSIX/IANA-TZ Schedule slot planner (DST nonexistent-wall-time skip, misfire, overlap, retry, single-deferred-run capacity gate), Automation wait/continuation receipt transitions, and PR-poller token-bucket/lane-fairness state machines; zero I/O, zero clock, zero async runtime.
- `crates/app` (`lody-app`) — Single application command/query interface and caller authorization (`enforce_command_policy` / `enforce_query_policy`) shared across CLI, MCP, local IPC, and remote RPC.
- `crates/runtime` (`lody-runtime`) — Actor supervision, per-workspace event-driven Schedule & Automation deadline supervisors, automatic delivery of unconsumed delegated results to idle plaintext Loro sessions (including recovery on mount), host-owned managed background runs (`orphan_started_runs` interrupted recovery without duplicate spawn), resource leases, invoking-session owner verification, worktree `base_branch` preservation, per-turn workspace MCP selection alongside the built-in Lody mount, `portable-pty` session terminal manager, GitHub PR/actions HTTP poller client, and execution of `lody-kernel` actions against `lody-ports`.
- `crates/entry` (`lody-entry`) — Pure protocol projections over `lody-app`: CLI commands (including `lody machine restore-id`), stateless `lody mcp-stdio` bridge over `/mcp-control`, local IPC (`probe`, `control` with `/project-control`, `worktree/*`, `/mcp-control`, and `/automation-control` routes, and `terminal.sock` NDJSON PTY server), in-process Streamable HTTP MCP server (`/mcp` projecting `VerifiedPrincipal::AgentSession` for `lody_schedule`, `lody_automation`, and `lody_catalog`), and remote RPC.
- `crates/sqlite` (`lody-sqlite`) — Cross-process `FileStorageLease` (`fd-lock` + yield handoff), 5-tier `LocalMachineIdentityStore` (`credentials.json` v3, `machine-id`, host-fingerprint anchor, deterministic HMAC-SHA256, and offline `restore-id` backups), and single-owner Node-schema-compatible SQLite stores (`operations.sqlite3`, `schedules.sqlite` execution ledger `schedule_cursors` + `schedule_runs`, `pr-poller-state.sqlite3` with corrupt-DB self-healing, `automations/<sha256([machineId, workspaceId])>.sqlite` v4).
- `crates/sandbox` (`lody-sandbox`) — Isolated QuickJS (`rquickjs`) CodeMode condition evaluator (`16 MiB` memory limit, `512 KiB` stack limit, interrupt deadline, `<= 32` host calls, `128 KiB` tool I/O bound, frozen `ctx.read` / unauthenticated `GET`/`HEAD` `ctx.fetch` / workdir-contained no-shell `ctx.exec`).
- `crates/lody-agent` (`lody-agent`) — Machine-level agent runtime and Sorbet control surface (`AgentRuntimePort`, `AgentSessionHandle`, `SorbetControlPort`, `SorbetControlCommand`, `StoreMirrorSink`), `ACP over stdio` client (including `_lody/session/activity_update` v1, acknowledged `steering` capability negotiation & 3-state `Applied | NotApplied | Unknown` handshake, HTTP, stdio, and negotiated SSE `mcpServers` mounting, and isolated `_lody/session/archive` negotiation), process-group containment, and proxy-aware SHA-256 verified managed runtime artifact installer (`reqwest` + offline bundle).
- `crates/worktree` (`lody-worktree`) — Git worktrees with preserved `base_branch`, lightweight git summary, paginated branch queries & guarded branch checkout, root-contained project/worktree file listing & reads (including binary image base64 previews), picker directory browsing & atomic folder creation, `SKILL.md` frontmatter & SHA-256 fingerprint scanning, host-side file path search ranking, `LTD1` v2 FastCDC + `gzip`/`zstd` content-addressed `TurnDiffStore` (`WorktreeBranch` with `git_diff_base_ref_candidates` vs `UncommittedOnly` scopes), and `.gitignore`-aware parallel file tree scanning (`ignore`).
- `crates/engine` (`lody-engine`) — Official Rust `loro-repo-engine` / `flock-rs` / `loro` adapter implementations (`LoroEngineHub`, `RepoEngineClient`, `ExecutionIntentAuthority`, `FlockProjectStore`, `EngineScheduleRepo`, `RoostHistoryStore`, `data_plane`, `roost_transport`, `session_loro`, `session_read`, `agent_store`, and `workspace_bundle`).
- `crates/backend` (`lody-backend`) — Connected and self-hosted implementations (`BackendProfile` auto-discovery, OIDC/CA, negotiated upload, artifact registry, SCM/tunnel, E2EE ledger/custody, Iroh).
- `crates/scripted-acp` (`lody-scripted-acp`) — Pure-Rust deterministic `ACP over stdio` agent double with explicit file barriers.
- `crates/conformance` (`lody-conformance`) — Black-box business behavior harness for single-target runs, A/B baseline-vs-candidate comparison, and shared-directory handoff (`Node -> Rust -> Node`).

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
ordinary Streams read adapter requires a trusted grant verifier and a verified
target context. Production composition leaves it disabled.

An active encrypted RPC worker advertises Browse, Files, DiffList and Diff
in encrypted machine metadata. These hints select a protocol. The host verifies the signed
request, current device and grants on every call. Browse and Files require machine
owner access. Session read access covers retained turn diffs and current diffs on
session-exclusive roots. Shared roots also require machine read access for
current diffs. Each request and reply fits one frame, including the hex-encoded
JSON envelope within 256 KiB. A continuation rechecks the caller, root and
underlying comparison before returning blocks. Remote v3 Save remains disabled. See the [protocol proposal](../../specs/code-collab-v3.md) for rollout requirements.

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

Use an isolated test account and data directory. The experimental Agent store
reads migrated TypeScript v1 files under `agent-configs/` and imports older
Rust files from `loro/` on first use. Run one owner per data directory.
Background setup keeps launch settings private and publishes the display
projection after verification. Per-account isolation is not implemented. A successful probe
alone does not establish that an Agent can complete a turn.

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

### Connected daemon memory benchmark (Linux and macOS)

Run the ignored test explicitly. It starts a real Rust daemon with isolated
credentials and a loopback fake cloud. No provider account or remote service is
needed. The default workload seeds 4,000 sessions (15 keys each), then sends
12 one-session Meta changes from another Flock replica. The first 12 sessions
and any additional updated sessions belong to the daemon. The harness waits for
the stream to resume at the final offset, then reopens the store after shutdown
to verify every change. A separate replica imports the uploaded Meta log and
checks session IDs at the start, middle and end.

```text
seed catalog → start daemon → receive updates → resume stream → sample idle RSS
               └─────────── measure CPU and peak RSS ────────────────┘
verify saved updates and uploaded records in separate stores
```

```sh
BENCH_SESSIONS=4000 BENCH_UPDATES=12 cargo test --manifest-path apps/cli-rs/Cargo.toml \
  --locked --release -j2 -p lody --features connected --test cloud_session_cli_e2e \
  -- meta_sync_pressure --ignored --nocapture
```

Use `mixed_meta_pressure` in place of `meta_sync_pressure` to update both status
and timestamp on every event. Both fields are verified after reopening the store.

Compare the `META_PRESSURE` JSON for identical workloads, build flags, and host
limits. `BENCH_DAEMON_BIN` selects an existing connected binary. Set
`BENCH_ENFORCE=1` to fail at **100,000,000 bytes** or more. This gate requires Linux.
Set `BENCH_MAX_CPU_MS` for a host-specific total CPU time budget.
Linux reads the daemon PID's `VmHWM` (kernel RSS high-water mark, including startup).
macOS samples RSS with `ps` and can miss short peaks. CPU milliseconds are user plus
system time for that PID. Fixture generation and fake-cloud memory are excluded.
The first stream request separates startup from replay. Settled RSS is a snapshot
after the acknowledgement and 500 ms without a CPU counter increase. This
benchmark isolates metadata synchronization by default.

To follow sync with 24 sequential chat turns, build the scripted ACP adapter and
set its absolute path before running the command above:

```sh
cargo build --manifest-path apps/cli-rs/Cargo.toml --locked --release -p lody-scripted-acp
export BENCH_SCRIPTED_ACP_BIN="$PWD/apps/cli-rs/target/release/lody-scripted-acp"
```

The test uses one session through daemon IPC, checking each handled user turn
and its unique assistant reply in history before sending the next prompt.
`CHAT_POINT` samples the daemon after each reply. `CHAT_RESULT` compares the
pre-chat and post-chat samples. The total CPU and peak RSS limits include
chat and history reads, while `sync_cpu_ms` stops before chat. The adapter is
a separate process. Real providers, streaming output and long-running leaks
require separate measurements.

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
