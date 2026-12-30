# Rust CLI and daemon guidelines

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and [`specs/rust-cli-daemon-architecture.md`](../../specs/rust-cli-daemon-architecture.md) apply.

## Scope and crate boundaries

- Keep `apps/cli-rs` outside `pnpm-workspace.yaml` until release synchronization is explicitly enabled for the Rust executable.
- `crates/kernel` must remain a pure deterministic state machine with zero I/O, zero wall-clock reads, zero async runtime dependencies, and zero internal crate dependencies.
- `crates/ports` defines traits and domain value types only; leaf implementation crates (`sqlite`, `lody-agent`, `worktree`, `engine`, `backend`) depend on `lody-ports` and never on `lody-kernel`, `lody-runtime`, `lody-entry`, or each other.
- `crates/entry` depends only on `lody-app`, `lody-ports`, `lody-env`, `lody-telemetry`, `lody-win-pipe-acl`, and `lody-wire` (`crates/lody-agent` may also use `lody-win-pipe-acl` for Windows Job Object and process-liveness isolation). `bins/lody` and `bins/lody-app-server` are the binary composition roots (`crates/lody-mobile-uniffi` for mobile FFI), and their default builds stay local-only without linking `lody-backend` (`connected` feature only).
- Define and read all environment variable keys and values exclusively inside `crates/env` (`lody-env`); direct calls to `std::env::var*` or `std::env::set_var` outside `lody-env` are forbidden and rejected by `clippy.toml`.
- Keep `[lints] workspace = true` and `#![forbid(unsafe_code)]` on every crate except `lody-mobile-uniffi` and `lody-win-pipe-acl` (which keep workspace Clippy lints, including `await_holding_lock = "deny"`, and `unused_must_use = "deny"`). Keep `cargo test -p lody-arch-check` green to enforce the dependency DAG, `unsafe` isolation, file-size ceiling, no library stdio, and side-effect/error-swallow ratchets.
- Before changing `lody-app-server` or `desktop_workspace` (or their callers), read [`bins/lody-app-server/AGENTS.md`](bins/lody-app-server/AGENTS.md) or [`crates/lody-client/src/desktop_workspace/AGENTS.md`](crates/lody-client/src/desktop_workspace/AGENTS.md).
- Follow the [writer lock lifecycle](A2-INTEROP-INVENTORY.md#local-handoff) for shared storage.
- Only RepoEngine leases [Meta peers](../../.agents/docs/meta-peer-lease.md), including for UniFFI.
- Only RepoEngine syncs rooms with the cloud: one remote per workspace (`default`), configured by `rooms.rs`'s `workspace_remote_config`. A write to the engine is enough; never export or import room data to upload, download or forward it. The daemon reaches rooms through `lody_core::workspace_rooms`, whose module doc lists the invariants.
- Preserve SQLite filenames, schemas, TS custody and bootstrap in shared `LODY_DATA_DIR`. [Persist successful human releases](README.md#returning-to-the-typescript-daemon) before idle. [Check storage](README.md#pairing-and-starting-an-encrypted-workspace-machine) before TS replacement. Restore only independently admitted Rust devices, including those awaiting keys.
- Use only official `loro-repo-engine`, `flock-rs` and Roost adapters in `crates/engine`. Never emulate them in SQLite, JSON or memory.
- Interrupt & Send binds the observed assistant before admission, then cancels with `pauseInbox: false`. Preserve ordinary queue IDs. Reissue paused drafts with fresh IDs.
- [Queued RPCs](README.md#queued-turns-and-stop) wake stored drafts. Never replay RPC copies. After Stop, match IDs during promotion.
- Cross-machine MCP writes the follow-up to the shared queue first. Only the initial submission may publish a matching cancelRequest and lastCanceledTurn after successful sync, and only on machines supporting sessionCancelPolicy. Recovery never targets a later turn. An interrupt_requested receipt confirms publication, not completion.
- For any non-null `bot` marker, [plaintext previews](../../packages/shared/src/notifications/AGENTS.md) use only identified `bot_message` bodies from the completed assistant entry.
- `SessionId` values are globally unique across workspaces; do not add extra path nesting, disambiguation queries, or tests assuming two workspaces share the same `SessionId`.
- Keep `lody_ports::SessionImageMime` in parity with `@lody/shared` `image-sniff.ts` (allowed raster magic bytes, non-image/disallowed-raster rejection, non-ASCII-safe Base64 prefix decode, and unrecognized-byte hint fallback); `SESSION_IMAGE_PROMPT_MAX_RAW_BYTES` (`3.75 MiB` raw / `5 MiB` Base64) matches the client composer budget while Rust ingestion retains the `5 MiB` raw cap.
- Mid-turn steer enforces `SteerConfigPolicy` in `loro_session_runner/steer_config.rs`: fail closed and promote to a new turn when requested agent, MCP, model, mode, or config options do not match live session config (including after `Apply` rejections), and merge applied steer options key-by-key into `ActiveTurnConfig`.
- Session creation branch preflight (`session_branch_preflight.rs`) runs before writing session metadata or inbox turns so missing `--branch` (`BRANCH_NOT_FOUND`) and conflicting `--new-branch` (`BRANCH_ALREADY_EXISTS`) leave zero orphan sessions. Remote preflight fails open on inconclusive probes (`None`) and defers authoritative enforcement to worktree creation after `git fetch`; `WorktreeBranchMode` enforces restore precedence over `new_branch`, and explicit `GitBranchName` collisions fail closed across local and origin refs rather than auto-suffixing.

Ordinary remote Code Collab saves require encrypted parameters and explicit machine-owner write grants. Exclude file contents from public Session envelopes. E2EE saves require journaled owner-signed Feature RPCs. Reauthorize replays.

## Engineering, code style, and testing rules

- Keep designs direct. Do not add defensive code for rare scenarios; let real issues surface and address them when evidenced.
- Prefer mature third-party crates over writing general-purpose functionality yourself; ask the developer when the choice is uncertain.
- Do not call `.clone()` merely to bypass the borrow checker. Consider borrowing (`&T` / slices) or `Rc` / `Arc` first; cloning small values or keeping a clean boundary is fine when deliberate.
- Document public traits, types, and non-obvious invariants with `///` rustdoc, and reserve inline comments for concise non-obvious "why" rationale per the root repository rules.
- Treat 3,000 lines as the single-file complexity ceiling; once any file exceeds 3,000 lines, refactor and split its responsibilities into smaller modules.
- Write tests only for explicit business or logical assumptions independent of implementation mechanics—such as assumed maximum bounds, mutual-exclusion invariants where two states or events must never co-occur, or network-independence assumptions—and omit routine capability tests.
- Conformance sandboxes drive targets through external process boundaries with isolated `LODY_DATA_DIR` and `HOME` directories, use explicit file barriers instead of sleeps, and terminate spawned processes before teardown completes.
- `parity-e2e/mobile-selfhost-server.mts` is the single authoritative Tier-2 self-host backend for mobile and E2EE end-to-end tests; extend it (or the `fake-cloud.mts` / `fake-e2ee-cloud.mts` layers it composes) instead of adding another hand-written fake cloud or standalone journey runner.
- Mobile and E2EE client crates keep two test tiers: fast in-crate pure tests without servers or network, and `lody-mobile-uniffi/tests/selfhost_e2e.rs` against that backend; do not add mid-tier integration tests built on hand-written mock HTTP servers.

## Pre-push checks and targeted testing

- [Rust CI](../../.github/workflows/rust-lody-rs.yml) checks formatting, dependencies, Clippy, architecture and the [Next conversation tests](README.md#lody-next). Keep SDK and service separate and inject external capabilities. Production paths in both crates must remain panic-free.
- Before pushing any change under `apps/cli-rs/`, run the local static gates (`fmt`, `clippy -D warnings`, `lody-arch-check`) and targeted tests covering every modified crate and critical code path. Prefer `cargo nextest run --manifest-path apps/cli-rs/Cargo.toml --locked ...` when `cargo-nextest` is installed (falling back to `cargo test`) for fast parallel execution. Do not rely on CI to execute Rust unit or integration tests, and report the exact local checks and targeted tests run.
- Keep local tests fast: seed large fixtures in batches rather than per-item commit loops, reuse cached workspace binaries (`--locked` + freshness stamp + cross-process lock) instead of repeatedly spawning `cargo build`, and use bounded waits or explicit signals rather than real sleeps or unbounded `yield_now` spins.

## Mobile and E2EE client hard invariants

Desktop member join receipts must match the signed request, relay response and current account, including on retry.

Code outside these modules that touches mobile lifecycle, mode pins, Convex endpoints, E2EE key custody, or Streams remotes must preserve all six invariants below. See module-top `//!` doc comments in `pins.rs`, `runtime.rs`, `e2ee_runtime/mod.rs`, `prod_backend.rs`, and `lody-mobile-uniffi/src/lib.rs`.

1. **Cross-restart pin integrity & corruption quarantine (`R46`)**: Any corrupt entry or parse/schema/server-id failure in `workspace_mode_pins.json` must fail closed and remain quarantined (`corrupt_entries` / `whole_file_error`). Never silently clear valid pins or fall back to `Plaintext`.
2. **Startup ordering & iOS `0xdead10cc` suspension**: Open `RepoEngine` with `default_streams_url: None` so zero remote transport opens before workspace pin verification, E2EE unlock, and Streams grant minting complete. Before iOS backgrounding, drain active work and `suspend` `RepoEngine` and `SqliteE2eeStore` to release SQLite `files.lock`/WAL file locks.
3. **Credential non-leakage & AAD binding**: Never send the 32-byte raw device credential as a Streams bearer token (`token != credential`), never expose it to `RepoClient`, and never log it. KEK wrapping/unwrapping AAD must bind `(server_id, group_id, device_id)`.
4. **Poll never auto-approves**: `e2eeMachineOffer(poll)` is strictly read-only (`autoApproved: false`). `approve` must match the previously displayed, unexpired `claimMac`, `machineId`, and `confirmationSummary`, and transition `ClaimVerified -> Admitting` under lock.
5. **JWT exchange never falls back to raw Better Auth tokens**: When `/api/auth/convex/token` returns `401` or `404`, never forward the raw host Better Auth session token to Convex; on `401`, clear the JWT cache and retry exchange at most once.
6. **Async fencing & deadlock-free lock order**: Re-check generation and active-workspace fencing after every `await` before committing cached or persisted state. Never `await` internal `E2eeRuntime` locks inside a `DeviceCredentialResolver` callback.
