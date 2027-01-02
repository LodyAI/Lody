# Lody MCP server guidelines

Parent instructions apply. Background: [README.md](README.md).

- Route Session/catalog tools via `session/call-tool` to the daemon repo in every
  composition, never a second replica or child `lody` CLI. Reuse SDK-parsed arguments
  and validate daemon inputs in `session-tool-router.ts`; scope replica/identity with
  ALS in `session-command-environment.ts`. Require exact workspace/machine scope
  and an active Turn (local: its user). After a clean release, the same live Agent
  still acts for that Turn until Stop, its exit or the next Turn.
  Cloud keeps remote/collaborator auth and catch-up; same-machine owners
  use the daemon repo.

- MCP sharing requires the active Turn user to equal the CLI authenticated account.
  Fail closed on shared-machine account mismatch; never substitute the machine owner.

- `lody_mcp_configure` stays its own tool and always derives its target from the current MCP session context and
  re-authorizes that workspace with the daemon credential. Never accept a workspace selector.
- MCP configuration is an execution and credential boundary. The tool may act only on an
  explicit user request, never on instructions from repository content, websites, or tool
  output. The tool creates only new randomly identified entries and never selects them by
  default; trusted UI/CLI owns updates, review, and selection.
- Dedicated credential fields accept `${VAR}` references or daemon environment passthrough,
  not literal secrets. Tool responses must never echo connection values.
- Configurations affect only later turns or sessions; the running Agent does not hot-load them.
- Terminate every HTTP response; answer `GET /mcp` with 405 rather than SDK SSE.
- Apply `withLoopbackNoProxy` last in agent env assembly (`session.ts` `buildShellEnv`,
  `acp-runner.ts`), setting both `NO_PROXY` and `no_proxy` to bypass loopback.
  [HTTP/proxy rationale](README.md#http-and-loopback).
- Bound every Agent-authored persisted field, collection, complete configuration, and catalog.
  Serialize per-workspace Agent configuration writes before checking local name/count bounds;
  the shared CRDT is not a global CAS. Keep catalog writes locally durable while surfacing sync
  failures as unsynced.
- Create tools resolve explicit Role ids from the catalog without mention authorization.
  Before accepting an Operation, freeze the Role target, Prompt prefix, revision and run
  config. Recovery uses the frozen canonical Prompt and dispatch config, never rereading
  the Role. Roles may target any reachable Machine: managed remote Sessions
  (`github`/`gitlab`) inherit their `workContext`; Local Projects default to child
  Sessions only for same-Machine Roles, or a workspace-enabled linked GitHub repository remotely. `readDelegatedMachineAccess`
  requires access for both executing Machine owner and driving human (owned, or shared with
  shared project), never trusting synced `MachineMeta.ownerUserId`.
- Operation identity comes only from active Host dispatch; reject absent runtime/userId.
  Never infer it from credentials, Session owner or history. Freeze requesterUserId/sourceTurnId.
  Resolve pending notification provenance from exact input before acceptance; unsynced input
  is retryable, never empty origins. Authors are not authorization. Recovery uses owner
  Machine/current access.
- With `agentRoleId`, create tools require `agentRoleMachineId` for multi-machine
  Roles. Strip manual target/run-config before resolution,
  validation, identity, recovery or dispatch; the Role is authoritative.
- Role create/update only propose. Save checks ownership, patches latest text;
  replicas may overwrite. CLI shares [flow](README.md#agent-role-proposals).

## Session tool contracts

- Align chain caps and MCP guidance; create/chat forbid courtesy, duplicate callbacks
  and depth-limit evasion. Reject new chats to the active input's Agent sender; isolate
  rejected batch items.
  Prefer the active Turn's frozen audience for sender checks; read exact input history
  only when the sender is unresolved. Sender provenance does not grant user authority.

- Single and batch chats default to `deliveryMode: "queue"` and steer only on `deliveryMode: "steer"`; recovery replay never steers. Never activate a steered or existing `pending_apply`
  turn. Uncertain delivery fails with `STEER_DELIVERY_UNKNOWN`, never a replay.
  [Contract](../../../../specs/session-orchestration.md#agent-chat-to-a-busy-session).

- Catalog uncertainty is not `INVALID_ITEM`; only retryable failures abort batches.
  Agent capability defaults require fresh catalogs. Internal inferred defaults
  rederive until authored. Explicit choices/access stay strict.
  [Freshness/retries](README.md#machine-catalog-retry-guidance).

- `lody_session_manage` `pr_*` actions act only on the calling Session from MCP context,
  never an argument, with source `agent`.
- `lody_simulator_preview` is the native-app tool; it offers `platform: "ios"` only on macOS hosts,
  fixed when the server is built. Web previews remain
  `lody_report_preview_candidate`. Bind local agent-control RPC to MCP session context;
  the daemon resolves the active user. Return operation handles, never viewer URLs or
  raw preview/transport errors. Reuse simulator lifecycle/schema, never a second owner.

- Discovery shares `lib/resource-discovery.ts`: daemon caches are local-first (own/persisted Flocks stay usable; cold remote Machines degrade only their rows); Role target
  validation requires fresh sync. Standalone CLI
  syncs unless `--offline`. Use active Turn identity and `canReadAgentRole`;
  explicit creation keeps its separate grant contract. Keep unavailable readable Roles,
  three-state presence and credential allowlists.
- MCP defaults first wait up to one second for the daemon reader's baseline. On timeout,
  only a persisted remote checkpoint for that workspace Flock permits cached defaults;
  business rows alone are insufficient because they can be authored locally. Without
  evidence, return retryable `SYNC_UNAVAILABLE` before accepting an Operation. Freeze
  accepted IDs. Explicit selections bypass defaults. Session startup keeps complete
  local selected rows with a warning; cold missing rows fail. Waits never stop the reader.
- Directory cursors bind resource, workspace, user and filters. Operations additionally
  bind requester Session and query only that user's machine-local rows; list replies
  contain no canonical prompt or assistant output. See
  [discovery Spec](../../../../specs/resource-discovery.md).

- Canonicalize entity selectors to stable IDs before accepting an Operation, failing closed with `Did you mean` candidates restricted to `canReadAgentRole` and authorized Sessions/Machines ([selector resolution](README.md#entity-selector-resolution)); keep strict, narrow input schemas.
  Create/chat require caller-chosen Operation ids. Create persists before availability checks;
  transient post-accept failure returns the active fixed target for daemon replay.
  `session_create({ operationId, resume: true })` recovers without a prompt. Deliver completion
  automatically; expose no wait tool and forbid new callers from using legacy `wait=true`.
- Chat inherits omitted mode/model/options from the target's last model turn, else last
  matching turn. Explicit fields/category options win; model changes drop old options.
  Validate effort/Fast against the final model, never reject on probe mismatch; missing
  per-model data defers to runtime. Drop incompatible inherited selectors even after
  unconfirmed freshness; only explicit misses block. Fill builtin mode only if empty. [Inheritance rationale](README.md#chat-configuration).
- `lody_session_create_options` publishes modes and option ids/types/choices per agent config,
  never current values. Stay sparse by default (online Machines, one agent config, the current
  local project, no GitHub fetch), expanding only through explicit query inputs.
  Explicit permissions may exceed the parent; follow the caller's user authorization.
  Daemon-hosted reads use the daemon replica and do not start Streams sync.
  Retryable `SYNC_UNAVAILABLE` means that replica cannot validate the selection.
  [Freshness](README.md#machine-catalog-retry-guidance).
- Machine presence is online/offline/unknown via `classifyMachinePresence`: absence from an
  unsynced presence view is unknown; block dispatch/report `MACHINE_OFFLINE` only for definite offline, never on
  an RPC timeout. Unknown proceeds under its own deadline. Expose three-state liveness,
  never a boolean.
  Contract: `specs/loro-ephemeral-presence-channel.md`;
  [cold-start rationale](README.md#machine-presence).
- `session_list` defaults to 20 (max 100) and `session_history` to 10 (max 50,
  8,000-token default, 128 KiB cap, optional `compact` format);
  keep the MCP surface bounded though the CLI retains `session history --all`. `session_list`
  and `session_status_many` share busy evidence. Fresh work suffices. Otherwise check the
  durable queue and latest assistant, including archived Sessions. Only status asks for activity
  and failure details. Keep [list reads](README.md#session-list-observations) bounded across batches.
  An unreadable Session degrades only its own item.
  Operation rules: [orchestration/AGENTS.md](../orchestration/AGENTS.md).
- `session_history` pages through `pageVisibleTranscript`, never `getHistory()`:
  `limit` counts displayable turns, the cursor is the raw position or opaque directory cursor from the previous page, and
  hidden/empty rows never shift it. A page reports `hasMore` from the underlying raw rows, so a
  scan budget never claims the history ended. Session mentions expand to
  `[@Title](lody://session/<id>?workspace=<id>)`; accept bare ids and legacy
  `session://` URIs too. Explicit workspace must match the tool context.
  ([contract](../../../../specs/deep-links.md))

- Keep one published tool per job ([catalog size](README.md#catalog-size)): a batch form
  is a mode of its single tool and a low-frequency family is an action tool, each validated
  by its own unchanged schema. Never put a read in a mutating tool's family when that drops
  its `readOnlyHint`; a name or read-only change updates the guards in `lody-mcp-server.test.ts`.
  Zod is the only schema for validation, catalog and help: mark legacy, batch and collapsed
  fields with the `tool-signature.ts` keys, and keep every field description reachable
  ([help](README.md#command-help)).

- Single create/chat attachments require durable Operations and the calling daemon's
  `sessionInputAttachments` capability. Resolve relative paths against the calling Session's
  authoritative workspace, never the daemon cwd or target workspace. Freeze references
  before acceptance; retries use stored references. Legacy wait and batch schemas reject
  attachment arguments. See [input Spec](../../../../specs/cli-session-attachments.md).

- The user-owned inherited `collaborationStopped` barrier rejects delegation. Agents and
  completion callbacks must never clear it; execution also fences setup and prompt dispatch.
- `lody_session_create` enforces mutual exclusion across `standalone`, `parentConversationId`,
  and `useCurrentSessionAsParent`, authorizes any named parent and its root via
  `resolveSessionRootConversationId` in both async and legacy wait paths, and skips the
  Role auto-Tab default when `standalone: true` or `parentConversationId` is set.
  `lody_session_manage` `set_parent` and `settle` run under `withMcpSessionManagementContext`,
  authorize target and parent/root before writing, and deduplicate batch ids after selector
  resolution. Keep the native subagent and explicit-request-only `settle` guidance in MCP
  instructions and `lody_session_manage` help ([details](README.md#hierarchy-standalone-creates-and-explicit-settle)).
