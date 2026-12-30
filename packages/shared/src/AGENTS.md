# Shared source contracts

- New quote spans require `messageQuotes` v1 on the target machine. Execution
  includes the full snapshot as ordinary ACP text, independently of Agent identity.

- The package barrel (`index.ts`) only re-exports and declares types. Put runtime code in a
  module it re-exports, as `loro-streams-routing.ts` does: a bundle that imports a binding the
  barrel defines reaches every module the barrel re-exports, and each daemon process then
  evaluates their Zod schemas ([decision](../../../.agents/notes/implemented/architecture/2026-11-21-daemon-memory-footprint.md)).

- Encrypted Web must await a matching `sessionInputWithdraw` v2 receipt from the machine before removing an active human draft from the queue.

Parent contracts apply. Before changing MCP catalog serialization, also read
[the authorization decision](../../../.agents/notes/implemented/architecture/2026-10-26-mcp-oauth-local-credentials.md).

- MCP definitions retain workspace synchronization; authentication values never enter
  shared rows. All writers call `assertPublicMcpServer`; literal token/header/env values
  go through local authentication RPC. Exact `${VAR}` references may remain shared.
- `authentication: 'local'` describes a service requirement, never a shared login state
  or machine binding. Read normalization strips legacy secrets without importing them
  into another user's vault or claiming to erase CRDT history.
- Keep local authentication DTOs separate from workspace catalog DTOs. Never add a
  workspace/remote RPC fallback for authentication configuration or tokens.
- Each official MCP template is one self-contained entry (connection, sign-in, every
  language's description, logo); surfaces derive everything from the list, so adding
  a service never needs per-surface keys or counts.
- Official MCP templates (`official-mcp-catalog.ts`) only seed ordinary catalog rows;
  rows never carry a template id, and surfaces recognise them by endpoint. Machine Flock
  `mcpReadiness` rows hold the machine owner's latest observation (state, tool count,
  connection fingerprint, time) and nothing else: no token, header, URL, authorization
  link or account. The only reader, `getMachineFlockMcpReadiness`, takes the entry and
  ignores a row whose fingerprint no longer matches its connection.

- MCP settings consumers save definitions before authorization and use only supported
  local-daemon authentication RPC. Private values never enter catalog writes; only an
  explicit authorization action opens the browser. Cancel owned attempts on editor
  disposal, fence late replies, and omit the scope helper line.

## Sorbet store mirror rows

- `machine-flock.ts` `sorbetStore` rows (`credentials`, `providers`, `models`) publish what
  a machine's daemon read from its own Sorbet store, so a client without Machine RPC can
  draw its Providers. Descriptors only, never a secret; the rows carry no config id because
  one store serves every config, and the machine's own doc supplies the machine half of the
  key. Writers replace a whole family so a deletion converges; a reader treats a missing
  family as unpublished, never as empty, and keeps each family's `mirroredAt` honest.
  Sorbet's control facade has no change notification, so the daemon re-reads after every
  store RPC write, on a five-minute probe, and at start; `mirroredAt` is the honest
  staleness bound of any row.

## Encrypted feature RPC

- `e2ee-rpc.ts` `E2EE_RPC_POLICIES` is the one exhaustive table of admitted methods: its
  lane (read, or write with an execution claim) and scope decide who may sign and which
  authority the receiving machine applies. Signer preparation, reply verification and
  the receiver derive from it; a new Machine RPC method must be classified there
  or named local-only. `machine` work stays the machine owner's membership;
  `ownerOnly` entries refuse shared members with `e2ee_machine_not_owned`.
  `session` and `project` work may come from a shared member, is authorized against what
  it names and runs as the verified signer passed beside the request, never a
  requested user. `session-read` methods also accept a current, revocable Session read
  grant ([session access](../../../specs/session-access.md)), rechecked per frame;
  an unknown Session is a denial. Guests never sign writes or project reads.
- `remoteControl` methods need the target's `e2eeRemoteControl` capability: the shared
  adapter refuses before signing, because an older machine drops the frame unread. A
  steer refused that way returns `unsupported`, a proven non-delivery that becomes a
  follow-up message. CLI senders of an encrypted workspace use only its signed channel and never
  the plaintext Machine RPC token.

Encrypted Roost syncs directly over `lody-ec` (`LSCE v2` `roost-update`, updates only),
gated by `e2eeRoostStreams` v1; encrypted `session/history-read` and
`session/history-write` RPCs are removed. User entries (`entry.e2eeIntent`) and
permission responses (`outcome.e2eeIntent`, kind `4`) verify at execution.

## Code Collab

- [Code Collab v3](../../../specs/code-collab-v3.md) requires per-plane negotiation.
  Keep context local. E2EE Save requires Files, Save and journaled machine-owner writes.
  Cap envelopes at 256 KiB. Only confirmed pre-dispatch incompatibility permits
  fallback. Reconcile writes by save ID.
- `codeCollabDiffBlobs` v1 gates manifest/blob RPCs and opaque `[path, 'v']` siblings.
  Preserve strict legacy rows. Only owner-scoped RPCs carry hashes. Reserve siblings
  against index row/byte and every publication batch budget before selecting paths.
- Encrypted manifest/blob reads use `session-read` without execution claims or write logs.
  Guests need current read grants and cannot write. File failures, including containment,
  affect individual files. Authorization and validation failures reject the request.
  [Rationale](../../../.agents/notes/implemented/architecture/2026-10-31-remote-diff-transport.md).

## Workspace MCP / Roles

- Catalog/project defaults: workspace Flock; machine defaults: Machine Flock `mcpDefault`;
  selections: turns. Defaults resolve at authoring in order project > machine > workspace,
  where `[]` disables all; catalog connections stay unbound to machines. Preserve
  `mcpServerIds: []`; send the driving turn's selection to ACP, never reread history.
- MCP/Role catalog writes resolve on local Flock durability, followed by explicit
  upload. Settings neither await nor report upload; its failure never fails or rolls
  back a durable write. CLI reports its sync result. See
  [catalog explanation](../../../.agents/docs/workspace-catalog-durability.md).
- Roles use one workspace Flock `agentRole` family; sharing changes `visibility`.
  No secrets, API keys, MCP selections or memory contents. Apply
  `isSensitiveAgentRoleConfigOptionKey` on read/write. Permission pins use
  `runConfig.modeId` or `_permission`: hide the composer permission button,
  keep warning-tone markings. No Role-level auto-approval policy.
  Settings/mentions use `canReadAgentRole`/`canManageAgentRole`; explicit MCP
  lookup needs no mention grant.
- Each Role target binds `machineId + agentConfigId`; never guess or fall back. One
  target is a v1 row, more are v2 ([Spec](../../../specs/agent-role-machine-targets.md)).
  Unavailable targets stay listed, unmentionable; only a retired mode pin counts, when a runtime probe lists alternatives. Model pins never block and fall back on rejection. Freeze prompt/target/revision/config
  at acceptance; retries ignore edits. Session Role metadata: provenance only.
  Keep composed Config/Role/plugin prefixes in `inputConfig.prompt`/`executionPrompt` only (pass authored `inputBlocks` separately to `buildInitialHistoryEntry`): execution reads `resolveSessionExecutionInputBlocks`, while visible history, draft titles (`deriveDraftSessionTitle`), and analytics read authored `inputBlocks` (`resolveSessionAuthoredText`).
- Memory stores provider/id references, frozen per turn; daemon/env rules:
  [memory contract](../../../specs/agent-role-memory.md).
- Keep `author`, human `userId`, and recipient execution config separate.
  [Contract](../../../specs/message-author-identity.md).

## Message schemas (message-schemas.ts)

- Only machines advertising `managedRuntimeUpdates` accept `includeRuntimeUpdate`. Return `runtimeUpdate` only when requested.
- Wire schemas are strict: unknown fields fail validation, never pass through.
  `.brand()` marks branded id types; transport-local DTOs stay separate from
  durable history shapes.
- `planSessionImageCompression` keeps screenshots, PNG, WebP, transparent,
  animated, and long (`>= 3:1`) images lossless at original dimensions (`supportsTrueLossless`
  only for verified bit-exact encoders, never browser Canvas WebP) and routes
  oversized protected or animated inputs above `SESSION_IMAGE_PROMPT_MAX_RAW_BYTES`
  (`3.75 MiB` raw / `5 MiB` Base64) to `fallback-file`, while keeping
  `SESSION_IMAGE_MAX_SIZE_BYTES` at `5 MiB` for storage/wire compatibility.
  Keep `image-sniff.ts` and Rust `lody-ports::image_sniff` aligned: bytes win
  over declared MIME, non-images/disallowed rasters fail or degrade, and
  unrecognized bytes preserve normalized hints.
- ACP extension dictionaries retain declared `_meta`/extension keys; closed
  execution configuration still selects declared fields.
- `resolveSessionAcpTargetId` never returns `pendingAcpFork` (prevents resume/archive hijacking parent threads); use `resolveForkableAcpOrigin` for native fork and `resolveSessionAcpIdentity` for dispatch mode.
- Agent-switch contracts: `isAgentIdentityDifferent` intentionally tolerates omitted `agentConfigId` on `candidate`, whereas `areConcreteAgentIdentitiesEqual` is symmetric and trims IDs; every switch-boundary check (replay, fork, edit-and-resend, UI) uses `isAgentSwitchedEntry`. Cross-provider replay stays bounded in memory (`O(1)` retained turns and collected paths), strips `thought` blocks and raw tool/terminal bodies while leaving message prose unredacted (matching conversation export), escapes leading `/command` lines, and downgrades `resume` across `agent_switched` notices. `AgentSwitchedMeta.notSubmittedAcpSessionIds` remains mutable `string[]` for Immer sharing `AgentSwitchedMetaSchema`'s 32-entry cap, and `pendingAgentSwitchHandover` parses forward-compatibly via `resolvePendingAgentSwitchHandover`.

## Today headless ops (`today-outline-ops.ts`, `today-types.ts`, `session-link.ts`)

- Traverse `outline.getAllNodes()`, never `getSnapshot().visible`, so folded subtrees stay visible and guarded by `recursive`.
- `hydrateTodayText` skips fenced code and rejects foreign-workspace links; `editTodayOutlineNode` blocks mention drops unless `allowDropMentions` is true.
- `buildTodayLink` and `parseTodayLink` enforce canonical `userId` and `TodayFocus` encoding.

## Session relations and unread

- Keep `SessionMeta.parentSessionId` (workspace containment for Tabs/Side Chats),
  `openedBySessionId` (immutable creation provenance, never overwritten on reparent
  or detach), and `parentConversationId` (`SessionId | null | undefined`, mutable
  logical parent) strictly separate.
- Preserve tri-state `null` versus `undefined` across every reader, normalizer, and
  writer: `parentConversationId: null` means detached standalone (never falling back
  to `openedBySessionId`), and `unreadMessageAt: null` means quiet Agent-consumed
  session (never falling back to `lastMessageAt`); normalize through
  `resolveSessionLogicalParentId` and `normalizeUnreadMessageAt`.
- `session-relations.ts` is the sole authority for relation traversal and validation:
  `resolveSessionTreeParentId` enforces containment precedence (`parentSessionId`
  over logical parent), `validateSetParentConversation` and
  `filterValidParentConversationCandidates` reject child Tabs, archived targets,
  self-parenting, and cycles, and `collectSessionArchiveTargets` /
  `collectSessionTreeTargets` drive operation-target discovery.
- `_lodyStandaloneCreate: true` on `SessionTurnInputConfig` applies to the initial
  created turn only and is never inherited onto follow-up turns.
  `LodyOperationItemSchema` enforces `standalone: true` XOR `assistantTurnId`.
- `computeActivityWatermarkPatch` in `status-view/meta.ts` is the sole monotonic
  patch planner for `lastMessageAt`, `unreadMessageAt`, `settledAt`, and
  `snoozedUntil`.

## Bots

- Update `SessionMeta.bot` with `patchSessionBotMarker` (`bot-session.ts`) to preserve `botId`, `contextKind`, and `contextKey` (`null` clears pending-decision fields; `undefined` retains them).
- Verify Workspace Flock `WorkspaceBot` rows with `verifyWorkspaceBot` (`workspace-bot.ts`, returning branded `VerifiedWorkspaceBot`) before trusting `kind`, `ownerUserId`, or primary `workspaceId`.
- Normalize persisted MCP selections with `normalizeMcpServerIdSelection` (`workspace-mcp.ts`) so absent (`undefined`) stays distinct from empty (`[]`).
- Serialize JSON inside XML prompt envelopes with `escapeJsonForXmlTag` or `formatJsonTagEnvelope` (`bot-envelope.ts`), escaping `<` as `\u003c`.

## ACP history application

Before changing ACP history application or its provider payload consumers, read
[the ACP contracts](acp/AGENTS.md).

See [agent-domain contracts](agent-domain/AGENTS.md) for the protocol-neutral subpath.
