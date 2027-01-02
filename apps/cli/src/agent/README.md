# apps/cli/src/agent

ACP client side of the CLI: spawning coding agents, talking the Agent Client Protocol to
them, resolving their runtimes, and authenticating them. Binding rules for this directory
live in [AGENTS.md](AGENTS.md); this file is the responsibility index and the background a
reader needs to place a change.

Adapter source repositories and builtin provenance:
[apps/cli/AGENTS.md](../../AGENTS.md). Where updates go after they arrive:
[ACP update handling](../lib/acp/AGENTS.md). V2-native domain core, 1-RTT Detachable Stream Valve negotiation, P1 > P2 > P3 capability routing, and out-of-process `mcp/message` bridging: [ACP v2 dual-driver architecture](../../../../.agents/notes/implemented/architecture/2026-12-01-acp-v2-dual-driver-architecture.md).

| Boundary           | Owner                                                                                                                                                                                   | Responsibility                                                                                                                                                                         |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ACP connection     | [AgentClient](agent-client.ts)                                                                                                                                                          | Negotiates capabilities, tracks raw requests, and classifies steer evidence.                                                                                                           |
| Session runtime    | [AgentSessionRuntime](runtime/session-runtime.ts), [Legacy facade](runtime/legacy-facade.ts)                                                                                            | Native Effect v4 L3 state, `SubscriptionRef` activity, `Clock` deadlines/retries, single-active-turn tracking, and atomic unblock-before-join shutdown.                                |
| Protocol drivers   | [V2 driver](drivers/v2/v2-driver.ts), [V1 driver](drivers/v1/v1-driver.ts), [Negotiation valve](drivers/negotiate-connection.ts), [Extensions](drivers/extensions/lody-extensions.ts)   | Isolates `@agentclientprotocol/sdk` V2/V1 wire connections, detachable stream negotiation with version caching, shared wire codecs, V1 quirks, and `_lody/*` / `ai.lody/*` extensions. |
| Process startup    | [Runner](acp-runner.ts)                                                                                                                                                                 | Spawns agents under the shared startup gate.                                                                                                                                           |
| Runtime resolution | [Managed runtimes](managed-agent-runtime.ts)                                                                                                                                            | Resolves pinned distributions and verifies their artifacts.                                                                                                                            |
| Codex credentials  | [Profiles](codex-profile-store.ts), [vault](codex-credential-vault.ts), [broker](codex-credential-broker.ts)                                                                            | Host-bound homes, owner-only private file vault generations, and redirect-denying user-side API requests.                                                                              |
| Managed profiles   | [Facade](managed-profile.ts), [storage](profile-storage.ts), [leases](profile-process-usage.ts), [agent store](agent-profile-store.ts), [shared assets](agent-profile-shared-assets.ts) | Unified profile resolution, session freeze, isolated env/assets (`claude`, `grok`, `minimax`, `codex`), and durable two-file process leases.                                           |

### ACP v2 terminal history

An agent can announce a terminal before the tool call that owns it. The entity
store retains the command and working directory. The [history projection](drivers/v2/v2-legacy-compat.ts)
waits for the tool call to create the command row and routes output through its
explicit terminal reference. A terminal with no owner gets a separate row on
its first output or exit.

## Files

- `agent-client.ts` — the ACP connection: initialize/session lifecycle, client
  capabilities (fs, elicitation), permission/fs request handling, update callbacks. Lody
  ACP extensions are consumed through `acp-extension-core`, so capability discovery lives
  at `agentCapabilities._meta.lody`, session metadata at `_meta.lody`, and custom methods
  use the Core `_lody/...` names. Session initialization advertises Core answer notes
  alongside standard form elicitation; the shared Ask Question bridge retains the
  selection and separately keyed note through durable permission history. Core forms
  use each property's `description` as the full question and `title` as its short
  header, including single-question forms whose request message is generic. Legacy
  Claude single-question forms retain their request-message prompt. The shared bridge
  maps recognized Droid AskUser labels and custom answers back to its option IDs and
  companion fields ([Droid decision](../../../../.agents/notes/implemented/bug-fix/2026-11-03-droid-ask-user-elicitation.md)).
- `antigravity-background.ts` — identifies Antigravity ACP v1 servers (builtin or custom `Antigravity ACP Server`) while excluding legacy `antigravity-acp`.
- `acp-runner.ts` — process spawn/restart around the client. Spawn + initialize +
  `newSession`/`loadSession` share `acp-session-start-gate.ts`.
- `acp-session-start-gate.ts` — process-wide start semaphore used by
  `Session.createAgent`, `startLocalAcpAgent`, and history-catalog ACP spawn.
- `setting.ts` — launch resolution for every agent kind. Sorbet runs the pinned
  `@sorbetai/acp` (`apps/cli/package.json`) Node stdio entry with Lody's packaged Node runtime.
  Missing artifacts fail with reinstall guidance; launch never downloads a substitute.
  Desktop and SEA staging include its isolated production and peer dependency closure.
  Desktop packaging stages the target esbuild executable at its declared exact version;
  this is a build-time operation, never a launch-time download. ACP initialization,
  not the connector package version, identifies a reused running service; capabilities
  are always probed. Execution and Control share Sorbet's own user-level data directory
  (`SORBET_DATA_DIR`, then `~/.sorbet`) across Lody workspaces; Sorbet owns its format and
  migration, so Lody never parses or rewrites its stores.
  The `dimcode acp` builtin is user-installed. Users manage Dimcode installation and versions; Lody disables
  upstream auto-update in its child process and never downloads a fallback. Credentials
  remain in Dimcode's own configuration or provider environment. Refresh capabilities
  after upgrading. Existing registry configurations retain their saved launch contract.
  Builtin Devin is a bundled proxy over the pinned official runtime; discovery hides duplicate
  registry Devin, Dimcode and Kimi entries while saved configurations keep their launch
  contracts ([decision and ablations](../../../../.agents/notes/implemented/feature/2026-09-30-builtin-devin.md)).
  [Sorbet authentication and control](../../../../.agents/notes/implemented/feature/2026-11-02-sorbet-acp-authentication.md)
  sends interactive sign-in, credential metadata, logout, Provider reads, model refresh,
  model catalog reads, Host settings (including `locale`), and external/Pi plugin scanning and
  `plugins.json` configuration directly through the pinned `@sorbetai/control` package against
  Sorbet's own data directory. Creates, edits and removals use the shared service’s advertised
  custom Provider extension so its live registry and stored definitions change together. Closing
  the management connection does not stop the service. Authentication prompts and progress use
  the protected Machine RPC interaction stream. The daemon verifies the local Provider identity and ignores
  stored launch overrides. Remote management in encrypted workspaces uses signed E2EE owned
  execution when the target advertises `sorbetCredentialsRemote`; the target verifies the signer
  belongs to its owner's membership. In ordinary shared workspaces, any workspace member can use
  the explicit `machine/sorbet-control` allowlist. Its DTOs are sealed to one-time target keys before
  entering the shared stream. Metadata lists saved credential types, not account identities,
  remote validity or environment-provided credentials.
- `deepseek-harness-runtime.ts` — Provider-scoped Harness homes, atomic host bundles,
  and npx launch wrapper around the `packages/acp-extension-dsh` submodule. DSH uses
  a supported standalone Node from the final launch PATH in the target working directory.
  Missing, unsupported or unexecutable Node fails before npx with installation guidance. All session, probe,
  history and protocol-auth launches share this check. `Session.createAgent` runs it
  inside each startup attempt, after shell, credential and memory environment
  merges; the checked environment goes to both executable resolution and sandbox
  spawn. The probe freezes `process.execPath`, so directory-sensitive Node managers
  cannot select a different runtime afterwards. Inaccessible PATH directories are
  skipped; a selected executable failing its probe still fails the launch. See the
  [system Node decision](../../../../.agents/notes/implemented/bug-fix/2026-10-27-dsh-system-node.md). It converts
  the adapter entry to a file URL for Cordis ESM imports, including Windows drive paths,
  while preset and session directories remain filesystem paths. Its Windows bootstrap
  suppresses child consoles inside npm and DSH, including the pinned native Job
  runner; [compatibility scope and verification](../../../../.agents/notes/implemented/bug-fix/2026-09-22-dsh-windows-console-popups.md).
- `managed-agent-runtime.ts` — pinned Codex/Claude Code/Grok native and Kimi Node-package
  `.tar.zst` artifacts, checksums, resumable downloads, the active installation profile's
  `agent-binaries` layout, and best-effort `bin` symlinks for complete native CLIs.
- `acp-authentication.ts` / `acp-authentication-output.ts` — the authentication lifecycle
  and the incremental conversion of bounded provider output into allowlisted authorization
  URLs, device codes, expiry, and Claude's optional browser-returned code input.
- `acp-binary-manager.ts` — registry binary-distribution agents (tar/zip install).
- `npx-cache.ts` — npx cache isolation plus poisoning detection/purge for resilient
  registry launches. Cold initialize timeouts retain downloaded `_cacache` content and
  unrelated installs; only matching package `_npx` directories may be removed before
  the existing cleanup/retry. True npm cache corruption retains the whole Lody-cache
  fallback. [Recovery decision](../../../../.agents/notes/implemented/bug-fix/2026-09-20-acp-authenticate-queue-lane.md).
- `acp-capabilities.ts` / `acp-startup-monitor.ts` / `acp-analytics.ts` — capability probing,
  startup health, analytics. Each capability probe owns a unique writable temporary
  workspace for process startup and `session/new`, independent of the daemon cwd.
  Cleanup follows agent shutdown, including failed/cancelled probes; removal errors
  are diagnostic and do not replace probe results. Provider homes and real-session
  project directories remain unchanged. [Decision and cleanup limits](../../../../.agents/notes/implemented/bug-fix/2026-10-25-acp-probe-workdir.md).
- `login-shell-env.ts` — explicit Legacy cache over the shared native
  LoginShellEnvironment probe; the three-second pending wait is distinct from
  retained failure. [Decision](../../../../.agents/notes/implemented/architecture/2026-10-10-effect-login-shell-probe.md).
- `fixtures/` — synthetic test fixtures.

## Builtin OMP

The `omp` Provider launches the bundled `omp-acp.js` entry. The adapter owns the
stdio RPC child and negotiates the Core extensions. The execution machine supplies
`omp` (`omp.exe` on Windows), its model settings and credentials. The CLI and Rust
launcher both check the final PATH before opening a session. Missing OMP leaves a
retryable setup row. After updating OMP, refresh the Provider to rediscover models
and capabilities. The adapter version in the launch catalog tracks the packaged
adapter, independently of the user's CLI version.

[Adapter ownership and history compatibility](../../../../.agents/notes/implemented/architecture/2027-01-02-builtin-omp.md)

## Background

### ACP file errors

`fs/read_text_file` maps a missing local file to ACP resource-not-found (`-32002`).
Other I/O errors propagate, and session validation runs before file access. Provider
filesystem adapters translate that protocol error to their engine's native missing-file
semantics. In particular, Kimi may enter Plan before a plan file exists; reading its
status must retain the distinction between an absent file and an unreadable one.

### Grok permission handling

Grok's TUI combines the runtime YOLO setting with client-side `AllowOnce` responses.
`drivers/v1/quirks/v1-provider-quirks.ts` owns this V1 compatibility rule for builtin Grok only;
`agent-client.ts` evaluates it against the accepted session config and exposes config
subscriptions. `MessageHandler` persists the selected outcome in the existing permission
history. Enabling Always Approve also drains already waiting requests and clears their UI
state and subscriptions. New requests without `allow_once` stay interactive; the queue
drain cancels such requests, matching the TUI without creating lasting grants. User
questions and other providers do not participate. The Grok adapter passes native requests
through so this durable flow remains their single owner.

### ACP start concurrency

Unbounded concurrent Codex starts each spawn a lody.exe adapter, a Codex app-server, and a
lody.exe MCP child; they contend on `~/.codex` and freeze every in-flight session until
Lody restarts. Hence the shared start gate (default 2,
`LODY_MAX_CONCURRENT_ACP_SESSION_STARTS`).

### The built-in `lody` MCP server has two transports

Agents whose initialize response advertises `mcpCapabilities.http` get a shared HTTP
endpoint served by ONE host subprocess per daemon (`src/mcp/lody-mcp-http-host.ts`,
supervised by `src/mcp/lody-mcp-http-server.ts`); everything else keeps the per-session
stdio entry. The supervisor keeps token and port stable across host restarts because
sessions bake the endpoint into their MCP config at creation; while the host is down, new
sessions silently fall back to stdio.

MCP tools do synchronous SQLite work (`orchestration/operation-store.ts` restricts that to
subprocess boundaries) and one-shot workspace-manager work, either of which would stall the
daemon event loop — which is why they never run inside the daemon process.

On Linux the HTTP host proves the peer socket's uid via `/proc/net/tcp{,6}` because the
bearer token leaks through the agent runtime's `/proc` cmdline there, so failing open would
void it.

Builtin DeepSeek Harness mounts the stdio server per ACP session through the extension's
native `dsh-mcp-client` bridge; the bridge owns namespace collision handling and releases
the MCP child with `session/close` or Agent teardown.

### Workspace MCP resolution is two phases

`loadExternalMcpServers` runs BEFORE `initialize`, and the selector it resolves to applies
the agent's advertised `http` capability at `newSession`. Loading reuses the daemon's
live workspace catalog: only its first baseline may wait, for up to one second,
overlapping spawn and the handshake. If that wait expires but every frozen selected
ID exists locally, startup uses those rows and emits a `configWarning` that the
configuration has not been confirmed with the remote. Local authentication is prepared
only after checking all selected rows. A missing selected row preserves the original
typed cold error; startup rechecks once at provider-session establishment. If still
missing and unconfirmed, initialization rejects before `newSession`/load/resume/fork.
This avoids freezing an incomplete tool selection while allowing offline startup from
persisted configuration. The same reader continues recovering independently, and a
later load after its baseline uses ordinary reads without the cold warning. Existing
startup owners retain process and relay cleanup. Other configuration diagnostics
remain best effort. Empty selections skip the catalog entirely.

Each load also returns an in-memory mount record. Its SHA-256 fingerprint covers, per
selected ID, the catalog row's name, transport and connection, and the connection after
`${VAR}` and passthrough resolution under the owner-only environment rule. Beside it, the
record keeps each server's local credential revision, which `McpAuthenticationLegacy`
advances on user-initiated configure, completed sign-in, sign-out, and whenever those
close one of the CLI account's live relays even if the vault write then fails (never on
token refresh). Only the CLI account's own turns observe revisions, because only they
mount local credentials.
`AgentClient` reports the record when a provider session starts, and for edit-and-resend
only when the prepared candidate is adopted. Before the next prompt or steer, and again
after a starting session becomes ready, session execution compares revisions first, then
the fingerprint recomputed from the local catalog replica; a difference retires the ACP
even when the selected IDs are unchanged. A changed revision retires it even when the
catalog is unreadable; otherwise an unreadable catalog keeps the mounted servers, and a
start that read no catalog records an unknown fingerprint, so the next readable catalog
replaces it. The record hashes resolved secrets and is never persisted, synced or logged.

### Steer delivery classification

AgentClient converts adapter evidence into `applied`, `not-applied`, or `unknown`. The
applied-waiter must wait for the steer request's own answer before giving up on the upstream
turn's response: Codex may finish the interrupted turn before returning its definitive
`failed` response. A closed connection, a dead agent process, or an internal error stays
`unknown`, because the prompt may already be inside the live turn. Session execution consumes
this outcome without interpreting provider errors or interruption state itself.

`pendingPromptCompletion` aggregates raw prompt requests and request-transport steer
submissions, even after a caller stops waiting locally. The session owner drains these before
reuse or confirms termination of the old execution. A prompt response alone cannot release
an unresolved steer submission. Application leases are released even if history projection
fails; ending a local waiter never manufactures a provider refusal.

### DeepSeek Harness is not a managed runtime

`deepseek-harness-runtime.ts` assigns each bound Provider a stable home under
`<Lody data root>/dsh/providers/<encoded Provider ID>` and launches the pinned closure
through `dsh --profile lody-acp`. Its profile composes `@deepseek-ai/dsh-base`, a
content-addressed Lody bundle, the user-owned `cordis.patch.yml`, and a final host guard.
Startup reconciles only the base/host bundle entries, preserving user dependencies,
other package-manager fields and user bundle order. User `pnpm-workspace.yaml`,
lockfiles and patches survive startup and upgrades.

Manage plugins from the local terminal:

```sh
lody dsh plugin add <package-or-path> --agent-config <provider-id>
lody dsh plugin remove <package-name> --agent-config <provider-id>
```

Omit `--agent-config` to choose a local builtin DSH Provider interactively; scripts
must supply the id. Lody must be running so the command can read Provider ids/names
from its local daemon, across active workspaces, without cloud catalog requests.
The command invokes the pinned native `dsh plugin --profile lody-acp …` with that
Provider's `DSH_HOME` and pinned pnpm. It forwards native arguments, terminal I/O,
caller cwd and environment; saved Provider API credentials are not loaded.
Local paths and GitHub/Git specs follow the native DSH/package-manager support.
The selected profile cannot be overridden. Startup and CLI package operations share
a Provider-home file lock; Ctrl-C cancels the child before releasing that lock.
Native DSH owns installation state and error recovery; Lody does not roll back
selected files after a partial package-manager failure. Reconnect sessions after
changes. The UI does not list or manage plugins, and no remote plugin RPC exists.
Stop Lody before running external `dsh plugin` commands against that same profile.
See the [plugin management decision](../../../../.agents/notes/implemented/feature/2026-10-26-dsh-plugin-management.md).
Only missing user patches are created. DSH itself recreates the empty `cordis.yml`
include root; Lody does not duplicate that write. The host guard preserves ACP and
history paths and disables product telemetry, inventory and logging, so the host keeps
the upstream base composition without inheriting the web product surface. Never compose the
product app bundles, and install every launcher package as an exact `name@version` (the Cordis
ecosystem rides its own releases). CLI production and dev
builds copy the extension's pinned official presets beside `deepseek-acp.js`; the generated
roster also discovers `$DSH_HOME/.agent-presets`. The host mounts Harness's file settings
provider for each Provider's `$DSH_HOME/settings.yaml`; refresh provider
capabilities after editing the model catalog. An explicit `DEEPSEEK_BASE_URL` still uses
the endpoint's `/models` list rather than local catalog additions. Official Chat-era
URLs are normalized by the extension to the Messages `/anthropic` root before provider
construction; official model discovery always uses `https://api.deepseek.com/models`. Harness JSONL roots are single-encoding
stores: an empty or zstd root uses upstream's `zstd`, a raw-only legacy root keeps `none`,
and a mixed root fails with both paths named. Existing sessions/query data remain under
the daemon's previous `DSH_HOME` (or `~/.dsh`). During read-only history import, missing
Provider-home images are read from that legacy home's attachment store; new images still
use the Provider store. Old settings/profiles are left untouched;
move desired customizations to the YAML path shown in Provider details. See the
[settings contract](../../../../specs/deepseek-harness-settings.md).

On Windows, both session and probe/title spawns resolve the selected npx shim from
the final child PATH and execute its adjacent `node_modules/npm/bin/npx-cli.js`
with the validated standalone Node. This keeps the full pinned closure out of
`cmd.exe`, whose 8191-character limit is smaller than the package argument list. Native executable
shims remain direct launches; a script shim without the standard npm entry fails
with an actionable error instead of falling through to another installation.
Cache isolation, startup budgets, and retries still see the original npx command
and arguments; conversion happens after those policies, on each spawn attempt.
See the [Windows command-length fix](../../../../.agents/notes/implemented/bug-fix/2026-09-21-dsh-windows-command-length.md).

### Claude upstream 0.84.0 source synchronization

The bundled Claude gitlink includes upstream 0.84.0 while the fork package remains
0.79.0. Lody builds that source directly, with SDK 0.3.354 / Claude Code 2.1.354;
no npm adapter release is required. Lody advertises Core extensions and standard
ACP capabilities, without AIR, terminal-output deltas or session notices. Standard
tool fields and text fallback remain authoritative. Consumer audit and limits:
[compatibility decision](../../../../.agents/notes/implemented/bug-fix/2026-09-29-claude-acp-sparse-updates.md).

### Managed Antigravity

Builtin Antigravity launches the pinned official `agy acp --disable-telemetry`
directly, with `AGY_CLI_DISABLE_AUTO_UPDATE=true`. It intentionally omits
`--process-per-session`: Lody already owns one `agy` process per session, and
pinned `agy` supports HTTP MCP (`mcpCapabilities.http`) in single-process mode
with per-conversation `TurnOverlay` mounting. Under `--process-per-session`,
a worker booted with a session overlay skips `TurnOverlay`, leaving the injected
`lody` MCP server only in the global `McpManager` where a mid-session backend
rebind or global MCP reload drops it (`server name lody not found`) while
keeping local `mcp_config.json` servers. Its only
version/archive pins are in `antigravity-runtime-manifest.json`; downloads use the
same public runtime channel, cache and verification as other managed agents.
`runtimeOverrides.antigravityPath` selects a user-managed binary.
`runtimeOverrides.antigravitySkipPermissions: true` (Provider setting "Skip
permission requests", off by default) appends `--dangerously-skip-permissions`,
so agy approves every tool permission request itself; agy's Auto mode still asks
for non-safe commands without it. The flag is a launch policy, not a runtime
replacement: it keeps the managed runtime, static capabilities, title ownership
and capability cache key, and takes effect when the next agy process starts.
Older daemons reject the field in their strict session schema, so the dialog
offers it only when the machine advertises `antigravitySkipPermissions` v1.
Authentication
uses the official `agy acp --login --disable-telemetry` command. Lody opens
the Google authorization link and forwards the returned code or callback URL to
that command through the existing encrypted remote authentication-input channel.
The command uses the selected managed runtime or `antigravityPath`, keeps its
normal credential store, and disables auto-update.

agy reports some upstream failures as assistant text (`\n⚠ <title>\n`) and ends
the turn normally. AgentClient intercepts its account-verification banner
(`⚠ Verification Required`) during an active prompt and rejects the prompt as an
auth-required error carrying `ChatFailedCode` `antigravity_verification_required`;
the UI shows dedicated verification guidance without the sign-in panel, since
re-authenticating does not clear Google's account requirement. Lody does not
read or persist provider verification URLs/tokens: the failure notice is
code-only, never saved as assistant text, and never used as the session title.

New Provider discovery omits `registry/antigravity-acp`; use the builtin
Antigravity provider instead.

Quota refresh runs the selected agy executable with `--print /usage
--output-format json` and its launch environment. This command reports zero model
turns; its model-group weekly and five-hour fractions become the existing Provider
quota windows.

Capability probes and real new/load/resume session snapshots use the same
normalizer to project the builtin Antigravity quota reader. Session
startup must not erase that declaration while updating the Provider cache;
native Core declarations remain authoritative. Builtin quota display accepts
the updater opt-out and audited proxy and locale environment overrides. Disabled
quota windows are omitted. Credential/home overrides, unknown environment keys,
and Magpie routing remain ineligible.

Native `ask_question` forms use each `qN.title` as the prompt, numbered option
IDs with labels in `oneOf[].title` / `items.anyOf[].title`, and a `qN_other`
custom-answer field. The shared bridge receives explicit builtin Antigravity
provenance, persists readable Core questions/answers, and maps replies back to
the original IDs or custom field. It does not reinterpret other providers'
legacy forms or canonical Core forms.

Native tool updates carry the tool identity in a top-level `name`; AgentClient
projects that bounded value into `_meta.lody.toolName` for history. Existing
canonical metadata takes precedence. Deterministic `update_steps` tool calls
carrying a valid `steps` checklist array are translated in `drivers/v1/quirks/v1-provider-quirks.ts`
into standard ACP `plan` notifications (suppressing redundant `update_steps` tool
rows) while malformed payloads fail open as normal tool calls. In live 1.5.9 Hydrogen experiments,
`search_web`, `invoke_subagent` and `manage_subagents` emitted ordinary tool
start/completion updates without `content` or `rawOutput`. Child activity and
results were reported in parent assistant text, not structured child events;
no `subagentEvents` capability was advertised. Keep these as tool calls rather
than inventing child lifecycle or treating spawn acknowledgement as child success.

A custom Provider whose `initialize` reports `Antigravity ACP Server` gets the same
compatibility as builtin Antigravity; legacy `antigravity-acp` does not. AgentClient
negotiates the `realpath` of the workdir as the ACP `cwd`, because agy compares edit
targets by realpath and would otherwise ask permission for in-workspace edits under a
symlinked path such as macOS `/tmp`.

Lody does not synthesize Core `sessionActivity` from stdout heuristics or `session/list`
polling for `agy`: without an authoritative activity signal from the server, heuristic
counting over-counts in-turn completed background tasks and merged wakeups, locking
sessions in `running` presence and suppressing completion signals for up to 24 hours.
If `agy` advertises Core `sessionActivity` v1 in the future, `AgentClient` will consume
it authoritatively. See the
[background work decision](../../../../.agents/notes/implemented/bug-fix/2026-11-16-antigravity-background-wakeup.md).

`antigravity-usage.ts` projects end-turn `PromptResponse.usage` into disjoint token
buckets. Each submitted request has a fresh accounting scope and freezes its
confirmed session model before dispatch, so later model changes and smaller next
turns do not overwrite earlier totals. Cache reads/writes and reasoning retain
separate buckets; provider cost stays unknown. Standard `usage_update` records
both current occupancy (`used`) and capacity (`size`) in Session metadata for the
composer, including zero occupancy and decreases after compaction. The latest
reported positive capacity also accompanies aggregate token usage as
`usage.contextWindow` for statistics persistence; it is neither summed across
turns nor inferred from token totals. Model-level counters retain only token
buckets. Standard context observations are not cumulative billable tokens. Optional malformed
telemetry cannot fail the prompt. The existing delivery contract remains in
[usage snapshots](../../../../specs/usage-delivery.md).

### Managed runtimes

For callers that opt in with `includeRuntimeUpdate`, `machine/acp-binary-status`
returns `runtimeUpdate` only for a host-installable missing or replacement target.
The installed `version` still identifies what a launch can use. Download progress
comes from the shared installer, including background updates, and observing it
does not start a download. Explicit updates reuse `machine/acp-binary-install`,
so only the daemon's verified pin can be installed. [Download ownership](../../../../.agents/notes/implemented/bug-fix/2026-09-21-acp-auth-runtime-download.md).

Codex version/archive pins come from `codex-runtime-manifest.json`, which the outer
`mirror:agent-runtimes` operator command atomically refreshes from the exact official GitHub
Release when the adapter's `@openai/codex` dependency changes. Claude SDK/runtime archive
pins come from `claude-runtime-manifest.json`; the mirror derives sources and integrity from
the adapter lockfile, regenerates all eight zstd archives after a version change, verifies
the canonical production objects, and then atomically updates the manifest. The CLI checks
the Claude pin against the adapter's SDK metadata, not its own development SDK
([decision](../../../../.agents/notes/implemented/bug-fix/2026-10-13-managed-runtime-sdk-owner.md)).

Grok launches the pinned `acp-extension-grok` compatibility adapter with an official,
unmodified R2-managed runtime in `GROK_PATH`. Archive, executable, and source integrity
pins live in `grok-runtime-manifest.json`. Version changes regenerate all six targets
from exact official npm metadata; the operator updates this manifest only after full
production upload/readback. The CLI rejects adapter/manifest version drift. See the
[automatic pin refresh decision](../../../../.agents/notes/implemented/process/2026-09-25-grok-pin-refresh.md).
The submodule owns the private-wire contract
and minimum official version. Kimi is different: `packages/acp-extension-kimi` owns the
Lody-maintained runtime source and implements the shared `acp-extension-core` contract.
The pinned Kimi runtime includes the
[media-output conversion](../../../../.agents/notes/implemented/bug-fix/2026-11-04-kimi-media-output.md);
the manifest advances only to a published and verified runtime.

Corrupt caches are reported absent with a warning; launch never executes them. Installation
publishes a verified successor in a sibling `<arch>.gen-<uuid>` directory and leaves existing
paths untouched, including same-version replacements. Status, installation and launch share a
selector: filter the base and all completed generations by current pins and host compatibility,
then rank eligible candidates by installedAt and command. Best-effort cleanup conservatively retains corrupt originals and generation trees
because the manager cannot prove their readers have exited. Downloads have a 60-second idle deadline;
progressing transfers have no total deadline. Idle timeout retains partial bytes for Range resume. [Decision](../../../../.agents/notes/implemented/bug-fix/2026-09-21-acp-auth-runtime-download.md).

Completed caches must match metadata schema v1; a pre-v1 cache is invalid and the runtime is
installed again. Repacked Node
packages intentionally publish no convenience link because non-ACP subcommands may be
omitted. A fully validated install that has already crossed the final complete-marker commit
may remain a safe cache hit even though that caller observes cancellation, and network
failures retain the URL plus nested transport cause for diagnostics.

### Authentication

Which authentication path runs is decided by the provider, not the caller: a managed builtin
runs its pinned login command; registry, custom ACP, and builtin Devin and Sorbet open a
temporary standard ACP connection in the same bounded lifecycle. The authentication connection
advertises credential form version 1; forms support text, secret and single-select fields.
Kimi runs `acp --login`; Antigravity runs `acp --login --disable-telemetry`
and waits for a Google authorization code or the final browser URL pasted in
Lody. Only the complete Google sign-in URL is sent as progress, not device
codes inferred from URL parameters or raw terminal output.
Grok runs the official `login --device-auth`; Claude Code runs the official
`auth login --claudeai` subscription flow. Codex ChatGPT runs official
`login --device-auth`; managed API profiles use the existing secret-input interaction,
owner-only private file storage (`codex-credential-vault.ts`, `0700` dir / `0600` atomic files),
and a tools-free Responses probe. [Account profiles](../../../../specs/codex-account-profiles.md)
owns isolation, generation rotation, concurrency and compatibility guarantees.
Each new ChatGPT profile lets Codex use its native credential-storage default inside
the profile's private `CODEX_HOME`; older ready profiles retain their keyring setting.
Spawned authentication child processes suppress host OS browser launching
(`BROWSER=none`, stripping Linux desktop display variables while keeping keyring D-Bus
vars, and prepending a temporary no-op opener shim on Linux/macOS) so Lody's UI remains
the sole owner of opening or pausing authorization pages.
The host never moves a global `auth.json` to switch accounts.
[Builtin agent account profiles](../../../../specs/agent-account-profiles.md) extends
host-bound account isolation (`CLAUDE_CONFIG_DIR`, `GROK_HOME`, `MINIMAX_DATA_DIR`)
to `claude`, `grok`, and `minimax` (excluding `antigravity` and `kimi` per vendor
Terms of Service), marks MiniMax profiles ready after protocol-driven ACP login,
allows in-place re-authentication for all isolated profiles, and optionally mirrors
allowlisted read-only host skills/instructions when `profileSharedAssets` is enabled.

Remote Web transport stores only an ephemeral-ECDH/AES-GCM envelope in the 24-hour request
stream; the target machine keeps the recipient private key in memory and decrypts
immediately before stdin. Local UI and CLI state is in memory. Raw output progress remains
only as a temporary old-renderer compatibility field.

API-key staging preserves the previous active generation until verification commits.
Failures propagate the original error and attempt credential deletion; inactive
generation records remain available to the existing cleanup reconciler. The
[recovery decision and ablations](../../../../.agents/notes/implemented/bug-fix/2026-10-07-codex-credential-failure-recovery.md)
explain why failure handling does not restore the entire metadata snapshot.

[`codex-credential-broker.ts`](codex-credential-broker.ts) owns the entire host-side
Codex API-key HTTP boundary (`startCodexCredentialBroker` and `verifyCodexApiKeyEndpoint`).
Its non-type-enforceable invariants must stay intact:

- **Dual undici dispatchers**: Upstream forwarding uses `fetchWithUndiciDispatcher(..., getGlobalDispatcher())` rather than `globalThis.fetch`, preserving daemon proxy routing without `withCliUserAgent` rewriting Codex's `User-Agent`. Conversely, `verifyCodexApiKeyEndpoint` uses a dedicated direct `undici` `Agent` for its `127.0.0.1` loopback hop so proxy environment variables cannot intercept it.
- **Credential & redirect containment**: Upstream requests enforce `redirect: 'error'` and timing-safe capability checks (`timingSafeEqual`), and never echo upstream error bodies, `Location`, `Set-Cookie`, API keys, or untrusted `/models` IDs into responses or logs.
- **Codex Responses wire & retry contract**: Verification runs after the probe's ACP child shuts down (avoiding overlapping brokers) and sends a tools-free synthetic `POST /responses` (`tools: []`, `store: false`, `stream: true`, structured `input` list, `instructions`, Codex headers, no `max_output_tokens`). Optional `GET /models` discovery has an independent 4 s timeout combined with caller `signal`; only model rejections (`400`/`404`/`422`) or semantic failure responses retry subsequent candidates, while auth/redirect/rate-limit/5xx errors fast-fail.
- **SSE/JSON acceptance & body bounds**: Explicit `failed`/`cancelled` status or non-null `error` rejects (`error: null` is valid); SSE streams closing before `response.completed`/`done`/`incomplete` fail; minimal `response.completed` (only `id`) requires a prior completed output event; `text/plain` SSE fallback is accepted; verification reads cap at 256 KiB and always cancel/release their readers in `finally`.

Grok and Codex authentication requirements come from ACP session creation because
`codex login status` cannot account for custom model providers with
`requires_openai_auth = false`. Because protocol authentication spans launch preparation,
JSON-RPC requests, and process cleanup, the running slot also carries an `AbortController`
that termination raises before any child exists.

The real-process authentication test keeps method selection, versioned secret metadata, form
submission, URL parsing, protocol stdout integrity, and process cleanup on one spawned ACP
connection.

A protocol agent publishes its sign-in methods in the `initialize` response. The capability
probe stores that list on the Provider's capability row (`authMethods`), so the account panel
and the in-conversation auth notice list what the agent supports before anyone starts a
sign-in. Sorbet's probe advertises URL and credential-form discovery; ordinary sessions do
not. Earlier Sorbet probe method lists are ignored and refreshed under the new source version.
Picking a row sends its `methodId` with the `start` request. The daemon re-reads the
advertised list on its own connection, ignores a pick the agent no longer advertises (falling
back to the single method or its own picker), and still runs `authenticate` itself. A machine
that predates `acpAuthenticationMethodSelection` receives no `methodId` at all, because its
strict request schema would reject the whole start. `authRequired` now only describes stored
credentials; it no longer decides whether the panel appears. [Decision and rejected
alternatives](../../../../.agents/notes/implemented/architecture/2026-10-31-acp-advertised-auth-methods.md).

### Capability cache

Default managed builtin Codex/Claude/Kimi/Grok capabilities come from
`getStaticBuiltinAcpCapabilities()` in `@lody/shared` so onboarding, settings, and chat can
render mode/model/config options without spawning adapters or downloading managed runtimes.
DeepSeek's static entry mirrors the bundled adapter's model, reasoning-effort, and permission
selectors. Registry/custom agents and builtin runtime overrides still need the actual ACP
agent.

`machine/acp-capabilities-refresh` resolves the pinned target, then the most recently
installed reusable runtime. When no runtime is installed, only a request with `force` (a
person asked) blocks on `ensureCurrentRuntime()`; an automatic refresh fails without
downloading ([decision](../../../../.agents/notes/implemented/architecture/2026-12-29-agent-runtime-download-on-first-use.md)). `ManagedRuntimeUpdateCoordinator` serially downloads stale targets in the
background and never hot-swaps a running ACP process. Real session creation also normalizes
its `NewSessionResponse` through `acp-capability-normalization.ts`; the session execution
service schedules a non-blocking cache update before the first prompt. Adapters may publish
per-model reasoning-effort ladders on that session response as
`_meta.lody.modelReasoningEfforts`. Normalization merges the map into the cached
`modelReasoningEfforts`, together with the legacy `model[effort]` id derivation for builtin
Codex only — other agents use the same brackets for unrelated variants (Claude's `opus[1m]`
is a context window). Vendor model `_meta` never enters the CLI.

Commands have separate ownership: only independent probes replace the Provider's
startup command preview. Standard ACP agents (Antigravity among them) advertise commands
with `available_commands_update` after `session/new` returns, so a probe without a
response list waits up to `ACP_PROBE_COMMANDS_WAIT_MS` (2 s), overlapped with its other
reads, for that notification. Real sessions retain their commands in `AgentClient` and
publish them through the existing Session runtime-config path; an explicit empty
list clears that Session's menu. The run-config snapshot reads the client's commands at
write time, and a command notification arriving before any assistant entry patches the
snapshot of the same ACP session instead of being dropped. Session capability writes preserve the latest
same-runtime preview without copying project commands into it. A capability entry
without a confirmed probe list is re-probed; an empty probed list is confirmed.

Capability cache versions are freshness markers, not read barriers. A newer client continues
to render understood fields from an older daemon's parsed entry while scheduling a replacement
probe; likewise, an older client may use the understood portion of a newer entry. Runtime
override entries still apply only when their source-version suffix matches the selected override.
Pre-v11 command lists are omitted because they can contain another project's
commands; understood models and other capability fields remain readable.

### Session titles

Except for builtin Codex and Sorbet, Providers advertising Core `agentCapabilities._meta.lody.sessionTitle: { version: 1 }`
own automatic title generation. After the main ACP session initializes, dispatch
uses its live capability to skip `title-generator.ts`; capability cache freshness
cannot cause a duplicate process on the first launch. Probes and normal session
creation persist `sessionTitle` for the settings dialog, including runtime overrides
and custom providers. A custom command's cached source must match before hiding
its title settings.

`session_info_update` with `_meta.lody.titleSource` `generated` or `explicit`
feeds the existing sanitized, conditional title write. Fallback/unset or malformed
tags are rejected; user titles are preserved. The generated tag requires the
capability. Legacy explicit tags remain compatible. Failed provider generation
leaves the draft title; there is no timeout-triggered duplicate generation.

The builtin Claude/Grok identity table remains compatibility for older
managed runtimes. Overrides revoke that fallback, but can independently advertise
the new capability. Only legacy Claude/Grok titles are trusted without a tag.
See the [contract](../../../../specs/acp-session-titles.md) and
[original compatibility decision](../../../../.agents/notes/implemented/architecture/2026-09-08-acp-owned-session-titles.md).

Builtin Codex always uses `title-generator.ts`, including with an old title capability
cache. Its Provider settings expose title configuration; absent a non-empty override,
the isolated session selects `gpt-5.6-luna`, low reasoning, and full access. Unsupported
requested options fail to the existing prompt-derived fallback. The bundled adapter
has no automatic generator, so neither the main nor title session starts an extra
naming turn. Main conversation settings and Provider authentication are preserved.
After startup, Codex title configuration and prompting have a five-minute deadline;
expiry aborts the request, attempts to terminate its isolated process tree and uses the existing
prompt-derived fallback. [Ownership and limits](../../../../.agents/notes/implemented/architecture/2026-10-10-codex-client-titles.md).

Builtin Sorbet (`Lody Agent`) also always uses `title-generator.ts`, including with an old
title capability cache. Lody passes `--no-session-title` in its shared builtin launch spec so
Sorbet does not advertise `sessionTitle` or summarize Role/Config prefixes into titles, and
Lody ignores any `generated` title pushes from builtin Sorbet while still accepting `explicit`
renames.

On-demand title regeneration (`session/generate-title`) reuses the same isolated scratch ACP
session path for every provider, even when the provider owns built-in first-turn titles. It
reads recent user/assistant turns via `selectRecentTitleHistoryPositions`, strips thinking and
internal instructions, redacts token-like values, forwards `userExplicitEnv`, aborts promptly on
caller cancellation or RPC deadline expiry, returns the candidate title without writing
`SessionMeta` or touching `SessionManager`, and returns a structured failure rather than falling
back to raw history text.

When a Provider loses its account reference, session startup and isolated titles use
`CodexProfileStore.isAccountBound`: the durable binding marker precedes the legacy
profile scan. Bound titles skip with a debug message, preserving the draft without
sending task text through native default credentials.

Other isolated title sessions retain the Provider's current model unless a title model
was explicitly saved. Catalog order does not define a model preference; inferred safe
mode and reasoning options remain independent of the model choice.

Isolated title sessions are never resumed. Shutdown sends ACP `session/delete` when the
agent advertises `sessionCapabilities.delete`, so the scratch conversation leaves the
agent's native history; otherwise it sends `session/close` as before. Delete failure only
logs: the title and process termination proceed. What delete removes is agent-defined
(builtin Codex archives the thread for a non-AIR client). Normal sessions never use this
path, because Lody archive is reversible.

Title output accepts normal assistant text with an absent message phase, as Codex
providers do not all emit that optional field. Explicit `commentary` is excluded;
when a final-answer stream exists, it takes precedence over unphased text. Both
buffers are cleared immediately before prompting so startup/configuration banners
are excluded. The selected stream still passes through error-payload and internal
instruction sanitization; failed prompts retain the prompt-derived fallback.

The daemon does not name branches. A worktree session starts on the temporary branch
`worktree-manager.ts` created for it (`session/<id>` for GitHub, `lody/<id>` for shared-local
projects, with collision suffixes). [WorkspaceGitService](../session/workspace-git-service.ts)
observes branch changes independently of GitHub; its lifecycle and activation triggers are
defined by the [checkout branch contract](../../../../specs/workspace-branch-state.md).
`newWorktreeSystemCommands` in `session/session-execution-helpers.ts` asks the agent to
rename that temporary ref before starting the first task in an ordinary new independent
GitHub or local worktree. Execution verifies the actual checkout after setup against this
Session's allocation, then directly requests renaming that ref without an agent inspection.
It applies only on logical first use, including prepared-worktree adoption; direct local directories, child Tabs, prior/resumed ACP
Sessions, later turns, and the separate Fork path are excluded. Existing descriptive
branches are preserved, and rename failures do not block work. This prompt is guidance,
not a daemon-enforced rename; title notifications do not trigger it.

This used to be an automatic prompt-to-branch rename, removed because it could not be made
safe. A branch name is a ref: it reaches the remote as soon as the session opens a PR, so
deriving one from prompt text publishes prompt text, and "rotate the password before Friday"
is an ordinary request. Two filters were tried and both failed for the same reason — a secret
has no reliable shape, since `hunter2` is a password and an ordinary word. Stripping
credential-shaped tokens left everything that did not look like one; failing closed on
credential _syntax_ still let plain prose through, so it fails open on every miss and cannot
be a security boundary. Naming refs after user text needs a source provably isolated from the
prompt, and no such source exists at session-ready: the ACP title has not arrived yet, and the
isolated generator's own fallback is the raw prompt.

### Client system prompts (Bot conversations)

Bot conversations (`SessionMeta.bot: { version: 1 }`) always send a client system
prompt; ordinary non-Bot sessions do not mount Lody Memory.
`AgentClient` receives it as the `systemPrompt` option and puts the unstable ACP field
`systemPrompt: { mode: 'append', content: [{ type: 'text', text }] }` on every
`session/new`, `session/load`, `session/resume` and `session/fork`, including
edit-and-resend replacements, because adapters persist it only on some paths. Append
keeps the provider's own instructions, tools and permissions. `resolveBotSystemPrompt`
in [`bot/bot-system-prompt.ts`](../bot/bot-system-prompt.ts) assembles a layered prompt
from Identity (configured `name`, falling back to `DEFAULT_BOT_NAME`), Soul (`SOUL.md`
truncated to `MEMORY_SOUL_MAX_BYTES`, falling back to `buildDefaultSoulMarkdown` with
`DEFAULT_BOT_SOUL_TONE`), optional Bot Scope & Capabilities, optional Mounted Memory
(`MEMORY.md` bounded and escaped inside `<memory_context untrusted_data="true">` as
reference data), and the context-specific runtime protocol —
[`bot-system-prompt.md`](../bot/bot-system-prompt.md) for interactive `chat`,
[`bot-trigger-system-prompt.md`](../bot/bot-trigger-system-prompt.md) for `trigger`,
[`bot-collab-request-system-prompt.md`](../bot/bot-collab-request-system-prompt.md)
for `collab_request`, and [`bot-channel-system-prompt.md`](../bot/bot-channel-system-prompt.md)
for `channel`. When a Bot mounts Lody Memory, Mounted Memory includes one sentence of
owner-approved standing guidance (writable for `chat`/`trigger`/`channel`, read-only
for `collab_request`), and the bootstrapped `SOUL.md` / `MEMORY.md` snapshot stays
frozen for the lifetime of the resident ACP session to preserve prompt caching.

The [reporting guidance](../../../../.agents/notes/implemented/feature/2026-12-29-bot-visible-replies.md)
distinguishes a finished worker turn from the outcome the user requested.
When no bubble is needed, a brief private status gives the provider a nonempty
final response. Only explicit Bot messages can supply a
[notification excerpt](../lib/notifications/AGENTS.md). External chats also need
a short acknowledgment for longer work because recipients cannot see dispatch records.

Support is read from `initialize`: an object at
`agentCapabilities.sessionCapabilities.systemPrompt` means the agent accepts append mode.
Without it, startup fails with `[ACP_SYSTEM_PROMPT_UNSUPPORTED]` before any session
exists; the prompt is never moved into a user message the way a Role's `promptPrefix`
is. Probes and real session starts record the result as `systemPrompt` on the
capability entry, and the renderer offers only configurations whose entry says `true`
on a machine advertising the `botSessions` protocol capability. Entries written
before this field have no value and count as unsupported until the configuration starts
a conversation or is refreshed. A marker version this build does not know fails with
`[BOT_SESSION_UNSUPPORTED]` instead of running without the prompt.

Adapter source at the pinned submodule commits (2026-11-12) advertises the capability
for Claude (append and override), Codex (append only), DeepSeek Harness, Pi, and Kimi
when its session runtime is bound. The Grok and Devin proxies forward the upstream
CLI's capabilities, and the Lody Agent (Sorbet) ships outside this repository, so for
them only the runtime probe decides. While multiple adapters implement ACP
`systemPrompt`, production Bot execution is restricted to Lody Agent (`builtin:sorbet`;
see [Bot runtime contracts](../bot/AGENTS.md)). Rationale and scope:
[project coordinator note](../../../../.agents/notes/proposed/feature/2026-11-11-project-coordinator-mode.md).

### Local project identity

For local project sessions, `SessionManager` supplies a resolver for the original
root in the local project catalog. `Session` and `createAcpClient` carry it to
`AgentClient`, which invokes it only after the adapter advertises Core
`worktreeProject` version 1 and the final execution directory has been claimed.
The resolved metadata accompanies new/load/resume/fork and replacement sessions;
ACP cwd remains the actual worktree. This also covers local child sessions,
whose execution directory comes from their parent but whose project identity
comes from the local project record. GitHub-only and projectless sessions do not
send a local project identity. See the [draft contract](../../../../specs/local-project-acp-identity.zh.md).

### Startup model selection

`SessionConfig.modelId` carries the driving Turn's choice through prepared and cold creation into `AgentClient`. Core's `_meta.lody.sessionConfig` includes it before new/load/resume/fork. Codex translates the model and reasoning into native startup configuration, so resume does not transiently use a different global model. Live configuration remains necessary for reused sessions and older adapters. See the [startup contract](../../../../specs/acp-startup-model.md).

Magpie Provider launch preparation and isolated native catalogs are owned by
`magpie-runtime.ts`; the public [import contract](../../../../specs/magpie-provider-import.md)
defines its local-only endpoint and confirmation boundary. Claude/Codex/Pi/DSH,
Kimi Code and Grok use their native endpoint/catalog contracts; Bub uses its
OpenAI environment configuration and requires a user-installed ACP plugin.

## Login-shell cache

`login-shell-env.ts` contains only Legacy launcher/binding boundaries. CLI index owns
the native LoginShellCache runtime and waits for its producer at daemon/command exit.
Successful environments remain cached; completed failures retry on the next read after
five seconds. Unconfirmed process release retains its owner and prevents a second probe.

[Ownership decision](../../../../.agents/notes/implemented/architecture/2026-10-10-effect-login-shell-probe.md).

Provider quota refresh uses `queryLocalAcpRateLimits`: initialize a separately owned ACP process, verify Core `rateLimits.query`, query without a session, and await process-tree cleanup; builtin Antigravity instead runs `agy --print /usage --output-format json` with its launch environment. Missing commands, unavailable/malformed quota, cancellation and timeout preserve cached quota. The session execution service owns Provider coalescing and guarded Flock publication. See the [quota refresh decision](../../../../.agents/notes/implemented/architecture/2026-10-13-provider-quota-refresh.md).

Account eligibility for both renderer display and daemon refresh lives in
[`subscription-quota.ts`](../../../../packages/shared/src/subscription-quota.ts).
Codex, Claude and Grok allow ordinary tool environment variables; account/config
overrides, API-key profiles, explicit brands and Magpie routes remain excluded.
Other builtin env policies and custom adapter capability semantics are unchanged.
Keep provider-specific key rules in that module, not in individual UI consumers.
See the [policy and source evidence](../../../../.agents/notes/implemented/bug-fix/2026-10-25-subscription-quota-environment.md).

### Managed account profiles

[`managed-profile.ts`](managed-profile.ts) owns the single CLI entry point for resolving (`resolveProfileForProvider`), session-freezing (`freezeSessionProfile`), spawning (`prepareProfileSpawn`), completing auth (`markProfileAuthenticated`), and reclaiming (`reconcileWorkspaceProfiles`) all isolated profiles (`codex`, `claude`, `grok`, `minimax`), atop shared [`profile-storage.ts`](profile-storage.ts) and [`profile-process-usage.ts`](profile-process-usage.ts). The non-type-enforceable invariants below must stay intact:

- **Schema & disk separation**: Keep `codexAuth` (`<LodyDataDir>/codex-profiles/<profileId>/`) and `accountProfile` (`<LodyDataDir>/agent-profiles/<agentType>/<profileId>/`) separate on wire and disk, along with legacy NUL launch guards (`stripManagedProfileLegacyGuards` in [`agent-account-profile.ts`](../../../../packages/shared/src/agent-account-profile.ts)). Antigravity and Kimi remain excluded per vendor Terms of Service.
- **Two-file process leases & liveness-guarded release**: Both Codex and agent profiles use immutable `<token>.json` registration files plus atomically written `<token>.native.json` PID proofs. `PreparedProfileLaunch.release()` checks `isPidAliveSyncLegacy` whenever a child PID was started and never unlinks a lease while its process still lives; only pre-spawn failures call `abandonBeforeSpawn()`. For Codex ACP (`directNative: false`), `LODY_CODEX_PROCESS_TOKEN` hands `.native.json` ownership to `acp-extension-codex` — never overwrite `.native.json` with the Node wrapper PID.
- **Per-attempt auth retry leases**: Protocol-driven login in `acp-authentication.ts` acquires and releases `PreparedProfileLaunch` inside each `runNpxStartupWithRecovery` attempt (after `terminateAcpProcessTree`) so retries never overwrite an earlier child's PID proof.
- **Canonical home paths**: `ensurePrivateRoot` permits OS-symlinked ancestors (e.g. macOS `/var/folders`), while `ensurePrivateChildDir` / `ensurePrivateHome` enforce real non-symlink `0700` leaf directories with no trailing slash (`CanonicalProfileHome`) because Claude hashes `CLAUDE_CONFIG_DIR` for macOS Keychain lookups.
- **Fail-closed teardown & binding**: `AgentProfileStore.logoutClaudeProfile` must throw when the Claude logout launcher is unavailable or fails, leaving `home/` and `credentialsRemoved` intact for retry rather than stranding Keychain entries. `resolveProfileForProvider` fails closed on missing `isAccountBound` references (`CodexProfileStore` retains a fallback `list()` scan for legacy pre-binding rows; `AgentProfileStore` uses the durable `binding-<hash>.json` marker only). `PreparedProfileLaunch.release()` runs broker close and lease release under `Promise.allSettled`, logging rejections with `logger.warn` without dropping sibling cleanups.
- **Effect v4 boundary**: Profile helpers stay plain Promise TS until L4 `AgentSession` migration; `PreparedProfileLaunch` is designed to lift directly into `Effect.acquireRelease`.
