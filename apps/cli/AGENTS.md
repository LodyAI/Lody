# CLI Agent Guidelines

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` applies. Build, PR-poller, and adapter background:
[.agents/docs/cli-overview.md](../../.agents/docs/cli-overview.md). Scoped rules live under
`src/{agent,automations,commands,session,mcp,orchestration,preview,lib}`,
[bot](src/bot/AGENTS.md), and [connectors](src/automations/connectors/AGENTS.md).

## Build and packaging

- Node 22 native TLA only; fixed 4096 MiB. Build CLI/workers then ACP in separate
  Vite processes; ACP preserves dist. Keep maps, flat entries, transitive package
  and CJS chunks; no app in vendor chunks.
- The production bundle inlines `@loro-dev/streams-crdt` into `chunks/`. Its zstd
  runtime resolves `./zstd.wasm` from that module, so `copy:wasm` places it beside each
  referencing emitted module and refuses a CLI-root-only copy.
  Initialization failure rejects and is not cached. A waiter timeout does not
  restart an in-flight or already-started wasm runtime. A pending init retains
  the Loro document held by the snapshot upload.
  [Decision](../../.agents/notes/implemented/bug-fix/2026-11-03-cli-zstd-wasm-init-hang.md).
- A WebAssembly trap leaves Loro's instance broken for later calls. `lib/loro/wasm-runtime-health.ts`
  records the first fault and `start.ts` restarts through the ordinary shutdown; timer-driven Loro
  reads without a caller catch locally and call `reportIfWasmFault`
  ([decision](../../.agents/notes/implemented/bug-fix/2026-11-09-loro-wasm-heap-exhaustion.md)).
  A global-budget `MemoryLimitExceeded` leaves documents intact; catch sites call
  `reportIfLoroMemoryLimit`. Linear memory past its ceiling, or a heap still over budget after
  eviction, drains turns and then restarts the same way when a supervisor will relaunch the
  Worker; foreground `lody start` keeps running degraded. Internal shutdown requests join one
  in flight; only a repeated signal forces exit
  ([decision](../../.agents/notes/implemented/bug-fix/2026-11-30-loro-wasm-budget-recovery.md)).

- Every daemon process pays for each module it evaluates, so keep the bundle graph narrow.
  Rollup applies each workspace package's own `sideEffects` declaration, so keep that field
  accurate. Vendor wasm ships as `dist/assets/*.wasm` read from disk, never as inline base64.
  The `daemon-runner` watchdog composes no Workspace presence and must never open a workspace
  document. Daemon-owned Node children cap glibc arenas, and release the cap before launching
  anything ([decision](../../.agents/notes/implemented/architecture/2026-11-21-daemon-memory-footprint.md)).
- The CLI defaults to local; explicit `LODY_PLATFORM=cloud` consumes caller deployment values
  without dotenv discovery. Never initialize telemetry in local mode even if PostHog env vars
  are set.

- INVARIANT: the dev output layout must match production's — `index.js` plus flat sibling
  `claude-acp.js` / `codex-acp.js` / `*-worker.js` — because worker owners resolve their child by
  FILENAME next to `import.meta.url`. Keep npm packages external by ABSOLUTE path, keep
  `splitting: true`, and keep the no-hoisting assertion.
- Import the CLI's own `version` from `@/pkg`, never a relative `../package.json`; the package
  `name` is `lody` in every composition.
- Optional desktop provenance comes from the compiled constant in `utils/desktop-build.ts`,
  never runtime env vars. File/hybrid log init records it at debug level.
- Keep `prepare:acp-adapters` before `dev-build.mjs` and Vite: skipping it can launch stale
  adapter capabilities from an old `dist/`.
- Keep the [Node security floors](../../.agents/notes/implemented/bug-fix/2026-10-22-node-security-runtime-floor.md)
  aligned across engines/preinstall/CLI. `sqlite-runtime-support.ts` stays first.
  Electron skips only the version floor.
- Read [apps/electron/AGENTS.md](../electron/AGENTS.md) — embedded packaging, native deps/ABI,
  child runtime env, and the three places the Node pin moves together — before changing runtime
  deps, bundle externals, or spawning `process.execPath` with a filtered environment.

## State paths

- INVARIANT: name the state root with `getLodyDataDir()`/`ensureLodyDataDir()`, never literal
  `~/.lody` — only those honor `LODY_DATA_DIR` and the OSS `.lody-oss`, so a literal join names a
  sibling that may not exist. Create it before a path inside reaches git or an ACP cwd; git reports
  only `fatal: Invalid path '<data dir>'`. A path derived from a stored host path keeps THAT path's
  separator — shape decides, never `process.platform` — since `dotlodyPath` crosses machines and
  two spellings of one dir never match
  ([note](../../.agents/notes/implemented/bug-fix/2026-09-14-lody-data-dir-path-root.md)).
- Launch local CLI tests with a disposable `HOME`. Fixtures that touch installation state
  must inject a temporary directory and reject any resolved path outside it before disk I/O.
  For default-path behavior, mock `os.homedir()` directly instead of stubbing only `HOME`.

## Coding rules

- Prefer Effect v4 for new/refactored CLI code; follow the [Effect guide](../../.agents/docs/cli-effect-ts.md).
- Processes use `@lody/shared/node/process` (wiring: `src/platform/process-options`);
  [rules](../../packages/shared/src/node/AGENTS.md), enforced by `check:cli-process-boundary`.
- Strict tsconfig, no `any` or non-null assertions, Zod at every foreign boundary.
- Shared start/probe/load promises share only in-flight attempts or successes; a failure must not be
  cached until restart. An unprovable local fact degrades its own action instead of blocking unrelated
  work, and every user-path wait is bounded ([rules](../../.agents/docs/failure-containment.md#rules)).
- After a remote prompt arrives, only correctness-critical setup may block before ACP
  `agent.prompt`; never await notifications, analytics, or UI summaries.
- Startup order and timing traces live under `startup.*` spans in `src/commands/start.ts` and
  `src/lib/lody-fleet.ts`.
- The daemon file log always keeps `debug`, so a per-token or per-tick `logger.debug` evicts the 20 MB
  rotation window. Move it to `logger.trace` (`LODY_LOG_TRACE=1`) only if its subsystem's failures
  stay diagnosable without it; keep failing/slow branches at `debug`
  ([note](../../.agents/notes/implemented/architecture/2026-09-16-daemon-log-volume.md)).
- File logs use `createFileTransport`; a raw `DailyRotateFile` makes a full disk crash the daemon.
- A sync confirmation that fails on timeout waits ≥ `SYNC_CONFIRMATION_TIMEOUT_MS` (30s); waits
  that continue on timeout may be shorter.
- Read [commands lifecycle](src/commands/AGENTS.md#process-and-daemon-lifecycle) and
  [failure containment](../../.agents/docs/failure-containment.md) before changing local
  ports/sockets, daemon PID state, Electron/daemon startup, Supervisor retries, or Worker shutdown;
  health probes are observation only and never authorize PID killing.
- Read [ACP rules](src/lib/acp/AGENTS.md) and
  [session-data rules](../../packages/shared/src/session-data/AGENTS.md) before changing ACP
  terminal notification handling or history compaction.

## Cross-entry agent contracts

MCP tools and callers must follow [MCP acceptance, reply, execution and consent rules](src/mcp/AGENTS.md).
Before changing Session lists, status batching or refresh, also read
[document ownership](src/lib/loro/AGENTS.md#opening-a-doc-pulls-its-stream).

- Child Sessions are one level deep. An independent Session created inside another persists exact
  provenance in `openedBySessionId`, plus `openedByRootSessionId` when the opener is a child Tab;
  never rewrite the exact opener to the root or treat either as `parentSessionId`.
- INVARIANT: reasoning effort and fast mode are per MODEL. Apply mode, then model, then dependent
  options, for both top-level and config-option selections. A probe's `configOptions` describe only
  its current model; that model and every model a requested refresh read are also kept in
  `acpModelConfigOptions` rows. Validate effort against the TARGET model using `getAcpModelEffortChoices` (the stored
  per-model declaration first, then `modelReasoningEfforts`, then that model's recorded list) and skip the resulting `validatedConfigIds` in
  `validateTurnConfigOptionValues`; dispatch what cannot be checked offline as requested. Keep
  runtime rejections in debug diagnostics. Codex/Claude effort, Fast and Plan rejections stay hidden;
  model rejections always emit `agent_warning` in the GUI. Claude Fable
  models omit Fast, so `fast=false` is skipped as a no-op while `fast=true` is dispatched.
- INVARIANT: `SessionManager` publishes `exit`/`terminated` only for `Session` instances a caller
  received. `MessageHandler` treats them as "the live turn's agent died" and finalizes the turn, so
  a `createAgent` failure detaches the instance BEFORE its cleanup `terminate`; otherwise a
  recovery such as the resume-to-replay fallback loses every update of the replacement agent
  ([note](../../.agents/notes/implemented/bug-fix/2026-09-11-failed-session-create-lifecycle-events.md)).
- Only Bot conversations send ACP `systemPrompt` on start; never fold it into user text
  ([bot rules](src/bot/AGENTS.md), [details](src/agent/README.md#client-system-prompts-bot-conversations)).
- `lody feedback` and MCP `lody_feedback` submit only caller-provided suggestion text and CLI
  version, platform, and architecture — never cwd, paths, hostname, environment, logs, prompts,
  history, or file contents. Keep obvious-secret rejection in the CLI and the hosted API boundary.

## Agents, GitHub, and PR status

- Checkout branch observations belong to `session/workspace-git-service.ts`, independent of
  GitHub/PR support. Publish to the workspace owner, serialize probe plus write, and keep
  startup/file snapshot observation off the prompt/RPC critical path.

- ACP authentication rules: [src/agent/AGENTS.md](src/agent/AGENTS.md). A capability refresh after
  login proves credentials became usable and must finish inside the renderer's 300-second deadline.
- Agent `gh` auth for GitHub repo sessions is set up in `src/session/session-manager.ts`; the
  host-side credential-broker INVARIANT is in [worktree](src/session/worktree/AGENTS.md).
- Built-in provider auto-registration (`src/lib/lody.ts`) must wait for initial meta sync and a
  confirmed `syncMachineFlockDoc()` before `hasAgentConfig`/`createAgentConfig`, or a stale local
  doc creates duplicate configs; unconfirmed sync keeps a deferred backoff retry.
- `DEEPSEEK_BASE_URL` is a capability-bearing launch input: digest its exact value into the
  DeepSeek capability source version and thread the Agent config environment through every
  probe/session source-version derivation, so two endpoint catalogs never share a cache identity.
  Never put the API key or a derivative of it in that cache key.
- Pi extension scanning runs only the pinned runtime's read-only listing entry under a frozen
  default or saved-profile environment — never caller-supplied launch fields. Selections
  require the pinned extension-aware runtime (`piExtensionsProtocolVersion`), not a fallback.
- `src/lib/pr-poller/` owns PR associations and lifecycle reconciliation.
  Authorization: [local PR observation](../../specs/local-github-pr-observation.md);
  invariants: [pr-poller](src/lib/pr-poller/AGENTS.md).
