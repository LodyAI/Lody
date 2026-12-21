# apps/cli/src/lib — file responsibilities

Binding rules live in [AGENTS.md](AGENTS.md) and in the scoped `AGENTS.md` of each
subdirectory; this file is the navigation index. Cross-module explanations live in
[`.agents/docs/`](../../../../.agents/docs/AGENTS.md).

## Bound Session command access

Ordinary daemon-hosted Session history and metadata management borrow the existing
workspace admission. A same-account caller on that daemon's own machine can use its
local owner capability, corroborated by the current machine row; Session authorship
never supplies this permission. Revoked workspace access still refuses. Other
accounts and target machines use control-plane authorization, and missing cloud
configuration refuses only that dependent operation. Encrypted workspaces retain
their verified-ledger path. Roost sessions owned by this daemon keep the installed
local backend; remote history still requires a signed proof.

Cloud authorization adapters own endpoint validation. Tests inject synthetic
endpoints or the authorization adapter itself, so a mocked port is not gated by a
process-global deployment variable. Release CLI builds inject cloud endpoints;
embedded clients pass them at startup, while local builds do not require them.

## Local persistence

- `private-credential-file.ts` — publishes complete owner-only credential files
  using an exclusive temporary file and rename, so an interrupted write keeps the
  earlier file. Login, Git broker and Agent state share it; on POSIX, replacement
  also removes permissive legacy file modes.

- `local-workspace-catalog.ts` — cached workspace/identity discovery; mutations
  compose native FileLocks and keep the file write inside its lease. Read-cache
  refresh orchestration remains Promise-based. Existing application entrypoints
  provide the lock through the shared `fileLocksLegacy` runtime until daemon
  composition migrates. Encrypted discovery uses a separate account/machine-bound sidecar.
  Only authenticated online-list reconciliation can archive a corrupt sidecar and
  rebuild it behind the invalid marker; offline and ordinary operations retain the error.
  [Recovery decision](../../../../.agents/notes/implemented/bug-fix/2026-10-27-e2ee-catalog-recovery.md).

- `machine-identity-restore.ts` — retained daemon restart intent and credential
  backup/publication. Only the next supervised daemon worker commits the accepted
  cloud operation, before opening runtimes. Unknown results retain their original
  request and credentials. This remains in the existing Promise-based startup and
  lifecycle boundary; it does not migrate Fleet or restart ownership to Effect.

## Resource discovery

- `workspace-command-manager.ts` — overlapping standalone commands borrow one
  document manager through `command-runtime.ts`; the last callback awaits its
  cleanup. Authorization scopes stay separate; a failed cleanup is reported once
  and never blocks later commands. Daemon-executed commands borrow the daemon's
  replica through `session-command-environment.ts` instead.
  Workspace cleanup errors identify failed stages and recognized safe causes;
  document failures also report unconfirmed persistence. Unknown raw error text
  is not copied into messages that may reach MCP or synced history.
- `discovery-query.ts` — strict query schemas, scope-bound keyset pagination and
  shared Session title/Machine/Agent/Role filters.
- `resource-discovery.ts` — readable directory projections, Role availability,
  sensitive-field exclusion and list/get behavior shared by MCP and CLI.
  List inputs are validated here against resource-specific allowlists derived from
  the shared query schema; the CLI only translates flags and resolves selectors.
- `resource-discovery-runtime.ts` — workspace readers and caller-specific authorization.
  Daemon reads wait briefly for the first baseline, then return cached results with
  `catalog_syncing` uncertainty until confirmed; later reads never force catch-up.
  `loro/workspace-catalog-sync.ts` holds metadata, workspace and authorized Machine
  readers on the existing Promise Repo using its public room and replica leases.
  Failed baseline barriers retry with capped backoff on the same binding, so a
  temporary storage error can recover without replacing the reader or reconnecting.
  `workspace-catalog-sync-legacy.ts` owns the manager-facing Scope and closes it
  before Repo shutdown; transport recovery keeps live rooms current.
  Role create/update proposals require confirmed metadata/workspace synchronization;
  creation also confirms the authorized target catalog before publishing a card.
  Standalone CLI calls synchronize unless `--offline`. Authorization and cloud presence
  remain online-aware independently of the catalog read policy.
  Intent and limits: [resource discovery](../../../../specs/resource-discovery.md).
- `workspace-mcp-store.ts` — workspace MCP persistence, default selection reads and
  the shared first-baseline wait. Daemon-hosted default resolution waits up to one
  second for that reader. Reader ownership is detected on the manager, including
  Schedule validation outside Session ALS. If still cold, a persisted remote checkpoint for the same
  workspace Flock permits empty or nonempty cached defaults; locally authored rows
  alone do not establish remote history. No evidence returns retryable
  `SYNC_UNAVAILABLE` before Operation acceptance. These are authoring preferences,
  not authorization verdicts; accepted Operations freeze their selected IDs.
  Startup separately waits briefly for the shared baseline, then may use
  complete selected rows locally with a config warning. Missing selected rows retain
  the typed cold error for one recheck at provider-session establishment; continued
  uncertainty rejects initialization rather than silently omitting selected tools.
  Request timeout never cancels the reader. Explicit selections bypass default
  resolution, and standalone CLI synchronization retains its existing behavior.
- `agent-role-create.ts` — Agent Role catalog read and create-path resolution
  shared by the MCP create tools and CLI `session create --agent-role`: the Role
  row is authoritative for machine, agent config, run config and prompt prefix,
  and the create freezes Role id/revision/snapshot as provenance.

## Message hub and transports

`message-processor.ts` separates health reads, cancellation, per-provider refreshes
and per-agent installs from slow probes; restart/upgrade share one lifecycle lane.
Unlisted requests retain their existing ordering. [Local control lane decision](../../../../.agents/notes/implemented/bug-fix/2026-09-20-acp-authenticate-queue-lane.md).

`e2ee/acp-interaction-owner.ts` owns encrypted remote ACP capability probes and
interactive authentication for one workspace and machine. The signed feature RPC
requires the target machine owner's current authority and binds subsequent controls to
the initiating device. `start` prepares an interaction; `activate` starts the probe or
login; `poll` acknowledges ordered progress; `submit` and `cancel` control the same
interaction. A probe is execution and uses the feature journal's duplicate protection.
The requesting device supplies an ephemeral response key: progress and results use a
separate recipient envelope, while input uses the target's ephemeral key. Both directions
bind the workspace, machine, device and interaction; the workspace epoch alone does not
protect these values from other members. The owner bounds interaction lifetime and queued
progress, cancels work on revocation or shutdown, and retains unfinished work until it
settles. A lost response does not authorize repeating an uncertain execution.

- `github-script-launcher.ts` — managed Git, HTTP adapters, gh and checkout
  helpers use the CLI interpreter even when PATH contains no Node. A short
  `/bin/sh` header runs the same script that Windows cmd launchers load directly.
  The wrappers remove Electron's Node mode before starting native tools.

- `github-git-transport.ts` — generated Git wrapper and HTTP credential adapters.
  HTTP helper redispatch preserves the parent operation's read/write context;
  independent commands classify themselves, and missing/invalid helper context
  conservatively requires write access. Credential probes precede the single
  native transfer. The one-time `git --exec-path` probe result is recorded in a
  `lody-git-transport.json` marker: matching markers skip the probe, transient
  spawn errors retry with bounded backoff, and a probe that still fails reuses
  any usable recorded layout rather than blocking session startup. Materialization
  replaces confirmed dangling helper links while preserving usable entries and
  reporting other filesystem errors.

- `gh-pr-create-script.ts` — REST creation for managed `gh pr create/new` with
  explicit title and body/body-file; retains the selected credential for metadata.
  Infers a current head only when its SHA is already published in the target repo,
  and base from `branch.<current>.gh-merge-base` or the repository default.
  Fill, interactive, attachment and push/fork modes retain native gh with an App
  attribution warning. Creation outcomes are never replayed; print the created
  URL before optional metadata can fail. See the [decision](../../../../.agents/notes/implemented/bug-fix/2026-10-11-github-pr-app-attribution.md).

- `usage/usage-tracking-service.ts` — cumulative usage snapshot staging and
  acknowledgement-based retry retention; deltas are never added again.
  Scope and limits: [usage delivery](../../../../specs/usage-delivery.md). Codex
  attributes each turn's new tokens to its submitted model:
  [decision](../../../../.agents/notes/implemented/bug-fix/2026-09-15-codex-per-model-attribution.md).

- `message-handler.ts` — the CLI's central message hub (largest file): session chat
  handling (`handleSessionChat`), ACP update buffering/flush, Code Collab v2 machine
  RPC wiring, local project control, session file upload/send, and the turn cloud
  side-effect gate. Turn execution itself lives in
  `../session/session-execution-service.ts`.
  Context occupancy writes to workspace metadata show the first valid value
  immediately, then at most once per 10 seconds when capacity changes or usage
  differs from the last queued value by at least `max(1024 tokens, 1% of capacity)`.
  Smaller changes remain buffered; permission wait and turn finalization flush
  the exact latest value, including the completed-turn value used by idle compaction.
  Machine registration passes the daemon's `TZ` hint to `getDeviceTimeZone`:
  when Intl exposes no zone name, named zoneinfo paths and fixed whole-hour
  POSIX zones such as `HKT-8` are resolved before the legacy UTC fallback.
  See the [timezone decision](../../../../.agents/notes/implemented/bug-fix/2026-10-18-linux-schedule-timezone.md).
- `machine-runtime.ts` — machine runtime bootstrap; still hosts the DEPRECATED hosted
  WS control-plane listener, and serializes remote bridge attach/detach/revoke through
  `runBridgeTransition`.
- `machine-lifecycle.ts` — remote lifecycle verification and upgrade intents; runs the
  fixed npm install through the shared process layer’s `startProcessLegacy` so Windows `npm.cmd` shims use the command
  interpreter. It resolves the installed package through that npm's global root
  and verifies its entry/version. `../commands/daemon-runner.ts` owns restart and
  handoff to that explicit entry, including matching-version readiness.
- `cloud-cli-port.ts` — the sole official-build composition root for cloud clients,
  endpoint-derived adapters, and their lifecycle. `start.ts` validates
  identity/deployment configuration once and injects the resulting `CloudPort` through
  Fleet → Lody → MachineRuntime → MessageHandler/Loro/session services. Its native
  Streams token factory requires the caller's Scope; it retains Legacy token
  providers until cloud disposal and reports failed cleanup. Existing durable and
  Machine RPC consumers keep the visible Legacy token port until their owners migrate.
  Epoch staging reads project native locators onto the four-field wire key
  (`genesis`, `epoch`, `commitment`, `recordHash`); local publication signer metadata
  stays outside the request. The receiver still verifies the returned originals and HPKE.
- `cloud-pr-association.ts` — hosted PR association HTTP requests and shared failure
  cooldowns; independent of GitHub observation and publication.
- `local-loro-data-plane-server.ts` — Electron renderer ↔ CLI local Loro data plane
  (protocol v7). The explicitly Legacy room engine consumes the native process-wide
  writer and awaits disconnect release; Node write/drain stays one adapter. Room
  message ordering remains Promise orchestration. Design:
  [`.agents/docs/cli-lib-local-loro-data-plane.md`](../../../../.agents/docs/cli-lib-local-loro-data-plane.md).
- `local-ipc-socket-server.ts`, `local-control-handler.ts`, `local-session-control.ts`,
  `local-project-control-service.ts`, `local-project-control-client.ts` — the local
  daemon socket surface and its clients.

## Sessions, files, and attachments

- `session-image-download.ts` — CLI-side prompt image download through the injected
  attachment capability, including short retries before converting bytes to ACP image
  blocks.
- `session-file-blob-store.ts`, `session-file-attachments.ts`,
  `session-file-backfill.ts`, `acp-agent-attachments.ts` — the attachment lifecycle;
  see
  [`.agents/docs/cli-lib-session-files.md`](../../../../.agents/docs/cli-lib-session-files.md).
- `session-gc-manager.ts` — idle cleanup plus memory-pressure reclamation. Idle also
  asks the native agent (`AgentClient.getNativeWork`, from Core `sessionActivity`)
  whether it still runs or waits on background tasks
  ([decision](../../../../.agents/notes/implemented/bug-fix/2026-10-18-gc-respects-native-agent-work.md)),
  and probes descendant OS process CPU deltas (`session-child-process-activity.ts`) on
  demand so agents without `sessionActivity` keep active background children alive for up
  to `activeChildProcessMaxIdleMs` (default 2 hours, including during Loro WASM pressure)
  and are deprioritized behind purely idle sessions under memory pressure. Per-OS
  measurement rationale:
  [`.agents/docs/cli-lib-memory-pressure.md`](../../../../.agents/docs/cli-lib-memory-pressure.md).
  GC inspects the latest goal through local storage queries. See the
  [goal-query decision and measurements](../../../../.agents/notes/implemented/architecture/2026-10-30-application-memory-attribution.md).
- `session-transient-store.ts` — buffered ACP updates and their turn ownership;
  each active epoch retains independent event/content facts through flush. The
  image owner drains before content is read and records successful history writes. Classification: [ACP rules](acp/AGENTS.md).
- `session-activity-status.ts`, `session-live-status.ts` — derived busy/idle state.

## Projects and providers

The remote folder picker sends `local-project/create-directory` with a workspace,
absolute parent and one name. `message-handler.ts` and `lody-fleet.ts` check the
target machine/workspace before `LocalProjectControlService.createDirectory`
canonicalizes the parent and uses non-recursive mkdir. Collisions never overwrite
files or links. Creation does not write project metadata; Add still uses prepare-add.
See the [creation decision](../../../../.agents/notes/implemented/feature/2026-10-14-remote-directory-creation.md)
for error handling and the existing UI ownership limitation.

Local-project observation and branch commands use shared `LocalProjects` native
Effect workflows through the visible `localProjectsLegacy` facade while these
entrypoints remain Promise-based. Worktree setup/GC and Session lifecycle still
need their own migration; the facade is removed once the application runtime
provides LocalProjects. See the [decision](../../../../.agents/notes/implemented/architecture/2026-10-10-effect-local-project-git.md).

- `local-project-history-sync-service.ts` / `local-project-history-precheck.ts` —
  Provider-bound local-project ACP history catalogs, import and refresh. Catalogs
  separate configurations; legacy transcript identifiers remain stable.
- `local-project-removal.ts` — local project deletion, session archiving, and optional
  Lody-created worktree cleanup.
- `provider-setup-manager.ts` — durable builtin provider setup; managed runtimes are installed before verification, while user-installed Bub is only published after a successful live probe.

## Subdirectories

- `acp/` — ACP notification → session history pipeline ([AGENTS.md](acp/AGENTS.md)).
- `loro/session-agent-writes.ts` — agent output policy over the shared HistoryWriter;
  mixed tool/subagent batches resolve original ownership and use nested item windows.
  Storage responsibilities: [history writes](../../../../.agents/docs/session-history-writes.md).
- `code-collab/` — unified Code Collab v2 filesystem RPC service
  ([AGENTS.md](code-collab/AGENTS.md)).
- `file-preview/` — the `file/preview` (File Preview v3) read path
  ([AGENTS.md](file-preview/AGENTS.md)).
- `loro/workspace-presence.ts` — native workspace/remote-generation owner;
  `presence-replica.ts` keeps synchronous origin-partitioned CRDT state and
  `presence-legacy.ts` is its application-runtime execution door. Product doc/bridge
  consumers borrow the CLI application registry and one native
  token provider; the platform adapter uses streams-crdt 0.17.0. See the
  [owning scope](../../../../.agents/notes/implemented/architecture/2026-10-12-effect-workspace-presence.md).
- `loro/` — Loro repo/runtime layer, presence, machine flock rooms, and connection
  recovery ([AGENTS.md](loro/AGENTS.md)). `session-model-summary.ts` projects actual
  assistant models through shallow scalar/count reads of already-open documents.
  It compares current catalog metadata on each reconciliation so stale overwrites
  are repaired on the next history change or flush.
  At startup the daemon configures Loro's WASM-wide budget. Reclamation starts
  at 200 MiB of live allocations and aims for 160 MiB. Loro checks a 512 MiB
  hard limit on live allocations and a separate 2 GiB limit on linear memory,
  which stays reserved until exit. The daemon logs both. Pressure and
  global-budget rejections unload idle docs at once; past either hard limit a
  supervised daemon drains turns and restarts, and foreground `lody start` keeps running degraded
  ([memory pressure](../../../../.agents/docs/cli-lib-memory-pressure.md#loros-webassembly-heap)).
  Loro and LoroRepo preserve received remote updates that are still
  waiting for causal dependencies through the existing SQLite journal. A durable
  save does not establish complete synchronization or advance another replica's
  cursor. See the [persistence decision](../../../../.agents/notes/implemented/bug-fix/2026-10-22-loro-pending-persistence.md).
  One-shot document reads allow 30 seconds without new HTTP bytes and 240 seconds
  overall by default, including time waiting for a cold reader. Explicit caller
  deadlines stay fixed. Cold commands use a file lock and revalidate persisted
  data before resuming. An unchanged pending import can delay another attempt by
  30 seconds ([cursor ownership and recovery](../../../../.agents/notes/implemented/architecture/2026-09-27-loro-repo-flock-persistence-migration.md)).
  Released streams-crdt and LoroRepo builds own storage-failure recovery: a failed save no
  longer spins the live-read loop ([read-loop decision](../../../../.agents/notes/implemented/bug-fix/2026-10-19-streams-read-loop-spin.md))
  or re-downloads applied updates ([release adoption](../../../../.agents/notes/implemented/bug-fix/2026-10-23-storage-recovery-release-adoption.md)).
  `sqlite-lock-diagnostics.ts` logs, at most once a minute, which processes hold a
  workspace `repo.sqlite3` open when loro-repo or streams-crdt reports
  `database is locked`; it only observes (`lsof`) and never retries or blocks.
  `streams-transport.ts` connects safe failure diagnostics to the existing logger;
  it registers the typed error formatter without adding Repo/WASM imports to the
  generic error utility used by standalone workers.
  The [shared helper](../../../../packages/shared/src/loro-sync-errors/README.md)
  owns the same safe projection used by renderer error details.
- `pr-poller/` — PR discovery, lifecycle, CI rollup, and merge-state reconciliation
  ([AGENTS.md](pr-poller/AGENTS.md)).
- `analytics/`, `git/`, `notifications/`, `session-export/`, `usage/` — supporting
  services.
- `workspace-bundle/` — lossless workspace export/import bundles
  ([AGENTS.md](workspace-bundle/AGENTS.md)).

### Session active presence

`loro/session-active-presence.ts` owns scoped native Turn leases, heartbeat and
initialization-stall signals. `loro/session-active-presence-legacy.ts` is the
MessageHandler construction/analytics entry. Visible Turns acquire the native lease;
other lifecycle callbacks may update phases but cannot release it. Shutdown awaits
those leases before closing documents. See the [presence guide](../../../../.agents/docs/cli-lib-loro-presence.md).

## Managed daemon updates

`managed-daemon-release.ts` verifies product/distribution signatures, bounds and
resumes downloads, and owns versioned installations and per-operation records.
`managed-daemon-ipc.ts` carries preparation over existing private supervisor IPC.
`managed-process-observation.ts` records owned process groups and refuses a clean
drain receipt when their termination is unknown. The fixed entry in
`commands/daemon-runner.ts` owns selection, the uninterrupted Host lease and rollback;
`session/machine-turn-admission.ts` pauses new turns across all workspaces.
